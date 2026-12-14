//! Connect boundary for Telegram account management and persistent MTProto authorization.
//! Tenant and human identity come only from the verified Access actor.
//! The domain owner remains crm-communications; Runtime is a private transport.
use super::*;
use crate::telegram_accounts;
use crate::telegram_inbox::{self, ConversationFilter, ConversationView, EntryKind, TimelineView};
use crate::telegram_messages;
use crate::telegram_runtime_contract::{
    AuthPhase, AuthProgress, ControlMetadata, ControlResult, FailureCode,
};
use crm_communications::{
    AccountAssignment, AccountMode, ActorIdentity, ConversationId, ConversationStatus, GrantId,
    GrantPermission, GrantSubject, MessageDirection, MessageOrigin, MessageState, OutboxState,
    PartyLinkSource, TeamReference, TelegramAccountId, TelegramUserId,
};

fn owner_error(error: telegram_accounts::OwnerConnectionError) -> ConnectError {
    use telegram_accounts::OwnerConnectionError as E;
    match error {
        E::PreferenceRestricted(code) => ConnectError::permission_denied(code),
        E::NotAuthorized | E::IdentityMismatch => {
            ConnectError::permission_denied("TELEGRAM_NOT_AUTHORIZED")
        }
        E::InvalidAccount | E::InvalidInput => {
            ConnectError::invalid_argument("TELEGRAM_INPUT_INVALID")
        }
        E::InvalidState => ConnectError::invalid_argument("TELEGRAM_STATE_CONFLICT"),
        E::VersionConflict => ConnectError::invalid_argument("TELEGRAM_VERSION_CONFLICT"),
        E::Storage
        | E::CommitUnconfirmed
        | E::Runtime(_)
        | E::RuntimeRejected(_)
        | E::ProviderWaitUntil(_) => ConnectError::unavailable("TELEGRAM_OPERATION_UNAVAILABLE"),
    }
}

fn timestamp_nanos(value: &str) -> Option<Timestamp> {
    let value = value.parse::<i64>().ok()?;
    if value < 0 {
        return None;
    }
    Some(Timestamp {
        seconds: value / 1_000_000_000,
        nanos: (value % 1_000_000_000) as i32,
        ..Default::default()
    })
}

fn timestamp_seconds(value: i64) -> Option<Timestamp> {
    (value >= 0).then_some(Timestamp {
        seconds: value,
        nanos: 0,
        ..Default::default()
    })
}

fn account_status(
    value: &str,
) -> std::result::Result<telegram_wire::TelegramAccountStatus, ConnectError> {
    use telegram_wire::TelegramAccountStatus as S;
    match value {
        "pending_qr" => Ok(S::TELEGRAM_ACCOUNT_STATUS_PENDING_QR),
        "pending_identity_review" => Ok(S::TELEGRAM_ACCOUNT_STATUS_PENDING_IDENTITY_REVIEW),
        "active" => Ok(S::TELEGRAM_ACCOUNT_STATUS_ACTIVE),
        "sync_gap" => Ok(S::TELEGRAM_ACCOUNT_STATUS_SYNC_GAP),
        "reauth_required" => Ok(S::TELEGRAM_ACCOUNT_STATUS_REAUTH_REQUIRED),
        "revocation_pending" => Ok(S::TELEGRAM_ACCOUNT_STATUS_REVOCATION_PENDING),
        "revoked" => Ok(S::TELEGRAM_ACCOUNT_STATUS_REVOKED),
        "disabled" => Ok(S::TELEGRAM_ACCOUNT_STATUS_DISABLED),
        _ => Err(ConnectError::internal("TELEGRAM_ACCOUNT_STATUS_INVALID")),
    }
}

fn account(
    item: &telegram_accounts::AccountSnapshot,
) -> std::result::Result<telegram_wire::TelegramAccount, ConnectError> {
    use core_v2::actor_or_team_owner::Owner;
    let mode = match item.mode.as_str() {
        "shared" => telegram_wire::TelegramAccountMode::TELEGRAM_ACCOUNT_MODE_SHARED,
        "personal" => telegram_wire::TelegramAccountMode::TELEGRAM_ACCOUNT_MODE_PERSONAL,
        _ => return Err(ConnectError::internal("TELEGRAM_ACCOUNT_MODE_INVALID")),
    };
    let personal_assignment = match (
        item.assignment_kind.as_deref(),
        item.assignment_id.as_deref(),
    ) {
        (None, None) => None,
        (Some("employee"), Some(value)) => Some(core_v2::ActorOrTeamOwner {
            owner: Some(Owner::AssigneeIdentity(value.to_owned())),
            ..Default::default()
        }),
        (Some("team"), Some(value)) => Some(core_v2::ActorOrTeamOwner {
            owner: Some(Owner::TeamId(value.to_owned())),
            ..Default::default()
        }),
        _ => {
            return Err(ConnectError::internal(
                "TELEGRAM_ACCOUNT_ASSIGNMENT_INVALID",
            ));
        }
    };
    Ok(telegram_wire::TelegramAccount {
        account_id: item.account_id.clone(),
        auto_case_queue_id: item.auto_case_queue_id.clone(),
        owner_identity: item.owner_identity.clone(),
        expected_telegram_user_id: item.expected_user.as_deref().and_then(|v| v.parse().ok()),
        telegram_user_id: item
            .telegram_user_id
            .as_deref()
            .and_then(|v| v.parse().ok()),
        mode: mode.into(),
        personal_assignment: personal_assignment.into(),
        status: account_status(&item.status)?.into(),
        version: item.version.parse().unwrap_or_default(),
        created_at: timestamp_nanos(&item.created_at).into(),
        updated_at: timestamp_nanos(&item.updated_at).into(),
        ..Default::default()
    })
}

fn grant(
    item: &telegram_accounts::GrantSnapshot,
) -> std::result::Result<telegram_wire::TelegramAccountGrant, ConnectError> {
    use core_v2::actor_or_team_owner::Owner;
    let subject = match item.subject_kind.as_str() {
        "employee" => Owner::AssigneeIdentity(item.subject_id.clone()),
        "team" => Owner::TeamId(item.subject_id.clone()),
        _ => return Err(ConnectError::internal("TELEGRAM_GRANT_SUBJECT_INVALID")),
    };
    let permission = match item.permission.as_str() {
        "read" => telegram_wire::TelegramAccountPermission::TELEGRAM_ACCOUNT_PERMISSION_READ,
        "reply" => telegram_wire::TelegramAccountPermission::TELEGRAM_ACCOUNT_PERMISSION_REPLY,
        _ => return Err(ConnectError::internal("TELEGRAM_GRANT_PERMISSION_INVALID")),
    };
    let status = match item.status.as_str() {
        "active" => telegram_wire::TelegramAccountGrantStatus::TELEGRAM_ACCOUNT_GRANT_STATUS_ACTIVE,
        "revoked" => {
            telegram_wire::TelegramAccountGrantStatus::TELEGRAM_ACCOUNT_GRANT_STATUS_REVOKED
        }
        _ => return Err(ConnectError::internal("TELEGRAM_GRANT_STATUS_INVALID")),
    };
    Ok(telegram_wire::TelegramAccountGrant {
        grant_id: item.grant_id.clone(),
        account_id: item.account_id.clone(),
        subject: Some(core_v2::ActorOrTeamOwner {
            owner: Some(subject),
            ..Default::default()
        })
        .into(),
        permission: permission.into(),
        status: status.into(),
        version: item.version.parse().unwrap_or_default(),
        created_by: item.created_by.clone(),
        created_at: timestamp_nanos(&item.created_at).into(),
        updated_at: timestamp_nanos(&item.updated_at).into(),
        ..Default::default()
    })
}

struct ConnectionProjection {
    phase: telegram_wire::TelegramConnectionPhase,
    login_uri: Option<String>,
    expires_at: Option<Timestamp>,
    failure_code: Option<String>,
}

fn runtime_failure_code(code: FailureCode) -> &'static str {
    match code {
        FailureCode::RunnerUnavailable => "runner_unavailable",
        FailureCode::InvalidConfiguration => "invalid_configuration",
        FailureCode::InvalidTransition => "invalid_transition",
        FailureCode::AuthorizationFailed => "authorization_failed",
        FailureCode::IdentityMismatch => "identity_mismatch",
        FailureCode::SessionStorage => "session_storage",
        FailureCode::ProviderRead => "provider_read",
        FailureCode::RevocationUnconfirmed => "revocation_unconfirmed",
        FailureCode::OwnerPasswordRejected => "owner_password_rejected",
        FailureCode::InvalidOwnerPassword => "invalid_owner_password",
        FailureCode::FloodWait => "flood_wait",
        FailureCode::PeerFlood => "peer_flood",
        FailureCode::ControlOutcomeUnknown => "control_outcome_unknown",
        FailureCode::ControlReplayRequiresStatus => "control_replay_requires_status",
        FailureCode::ControlRequestConflict => "control_request_conflict",
        _ => "telegram_runtime_rejected",
    }
}

fn connection_projection(
    result: ControlResult,
) -> std::result::Result<ConnectionProjection, ConnectError> {
    use telegram_wire::TelegramConnectionPhase as P;
    let (phase, login_uri, expires_at, failure_code) = match result {
        ControlResult::Auth { progress } => match progress {
            AuthProgress::New => (P::TELEGRAM_CONNECTION_PHASE_NEW, None, None, None),
            AuthProgress::Waiting {
                login_uri,
                expires_at,
            } => (
                P::TELEGRAM_CONNECTION_PHASE_WAITING_FOR_QR,
                Some(login_uri),
                timestamp_seconds(expires_at),
                None,
            ),
            AuthProgress::PasswordRequired { expires_at } => (
                P::TELEGRAM_CONNECTION_PHASE_PASSWORD_REQUIRED,
                None,
                timestamp_seconds(expires_at),
                None,
            ),
            AuthProgress::Verified { .. } => {
                (P::TELEGRAM_CONNECTION_PHASE_VERIFIED, None, None, None)
            }
            AuthProgress::Failed => (
                P::TELEGRAM_CONNECTION_PHASE_FAILED,
                None,
                None,
                Some("authentication_failed".to_owned()),
            ),
            AuthProgress::ReauthRequired => (
                P::TELEGRAM_CONNECTION_PHASE_REAUTH_REQUIRED,
                None,
                None,
                Some("reauth_required".to_owned()),
            ),
            AuthProgress::Revoked => (P::TELEGRAM_CONNECTION_PHASE_REVOKED, None, None, None),
        },
        ControlResult::Status { status } => {
            let phase = match status.auth_phase {
                AuthPhase::New => P::TELEGRAM_CONNECTION_PHASE_NEW,
                AuthPhase::Waiting => P::TELEGRAM_CONNECTION_PHASE_WAITING_FOR_QR,
                AuthPhase::PasswordRequired => P::TELEGRAM_CONNECTION_PHASE_PASSWORD_REQUIRED,
                AuthPhase::Verified => P::TELEGRAM_CONNECTION_PHASE_VERIFIED,
                AuthPhase::Failed => P::TELEGRAM_CONNECTION_PHASE_FAILED,
                AuthPhase::ReauthRequired => P::TELEGRAM_CONNECTION_PHASE_REAUTH_REQUIRED,
                AuthPhase::Revoked => P::TELEGRAM_CONNECTION_PHASE_REVOKED,
            };
            (phase, None, None, None)
        }
        ControlResult::Rejected { code, .. } => (
            P::TELEGRAM_CONNECTION_PHASE_FAILED,
            None,
            None,
            Some(runtime_failure_code(code).to_owned()),
        ),
        ControlResult::Recovery { .. }
        | ControlResult::Messages { .. }
        | ControlResult::MessagesAcknowledged { .. }
        | ControlResult::AcceptedReplies { .. }
        | ControlResult::RepliesAcknowledged { .. }
        | ControlResult::SendOutcome { .. }
        | ControlResult::ReplyOutcome { .. } => {
            return Err(ConnectError::internal("TELEGRAM_CONNECTION_RESULT_INVALID"));
        }
    };
    Ok(ConnectionProjection {
        phase,
        login_uri,
        expires_at,
        failure_code,
    })
}

fn receipt(value: &telegram_accounts::Confirmation, request_id: &str) -> core_v2::MutationReceipt {
    core_v2::MutationReceipt {
        request_id: request_id.to_owned(),
        resource_version: value.version,
        replayed: value.replayed,
        original_request_id: Some(value.original_request_id.clone()),
        ..Default::default()
    }
}

fn control_operation_id(
    precondition: Option<&core_v2::MutationPrecondition>,
) -> std::result::Result<String, ConnectError> {
    let (value, _) = wire_precondition(precondition, true)?;
    if ControlMetadata::new(&value, 1).is_some() {
        Ok(value)
    } else {
        Err(ConnectError::invalid_argument(
            "TELEGRAM_OPERATION_ID_INVALID",
        ))
    }
}

fn control_receipt(
    snapshot: &telegram_accounts::AccountSnapshot,
    request_id: &str,
    operation_id: &str,
    failure_code: Option<&str>,
) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
    let replayed = matches!(
        failure_code,
        Some(
            "control_replay_requires_status"
                | "control_request_conflict"
                | "control_outcome_unknown"
        )
    );
    Ok(core_v2::MutationReceipt {
        request_id: request_id.to_owned(),
        resource_version: snapshot
            .version
            .parse()
            .map_err(|_| ConnectError::internal("TELEGRAM_ACCOUNT_VERSION_INVALID"))?,
        replayed,
        original_request_id: Some(operation_id.to_owned()),
        ..Default::default()
    })
}

fn control_generation(
    snapshot: &telegram_accounts::AccountSnapshot,
) -> std::result::Result<u64, ConnectError> {
    snapshot
        .generation
        .parse()
        .map_err(|_| ConnectError::internal("TELEGRAM_SESSION_GENERATION_INVALID"))
}

struct SensitiveBytes(Vec<u8>);

impl Drop for SensitiveBytes {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

fn account_id(value: &str) -> std::result::Result<TelegramAccountId, ConnectError> {
    TelegramAccountId::try_new(value)
        .map_err(|_| ConnectError::invalid_argument("TELEGRAM_ACCOUNT_ID_INVALID"))
}

fn account_assignment(
    value: Option<&core_v2::ActorOrTeamOwner>,
) -> std::result::Result<Option<AccountAssignment>, ConnectError> {
    use core_v2::actor_or_team_owner::Owner;
    match value.and_then(|owner| owner.owner.as_ref()) {
        None => Ok(None),
        Some(Owner::AssigneeIdentity(value)) => Ok(Some(AccountAssignment::Employee(
            ActorIdentity::try_new(value.clone())
                .map_err(|_| ConnectError::invalid_argument("TELEGRAM_OWNER_INVALID"))?,
        ))),
        Some(Owner::TeamId(value)) => Ok(Some(AccountAssignment::Team(
            TeamReference::try_new(value.clone())
                .map_err(|_| ConnectError::invalid_argument("TELEGRAM_TEAM_INVALID"))?,
        ))),
    }
}

fn grant_subject(
    value: Option<&core_v2::ActorOrTeamOwner>,
) -> std::result::Result<GrantSubject, ConnectError> {
    use core_v2::actor_or_team_owner::Owner;
    match value.and_then(|owner| owner.owner.as_ref()) {
        Some(Owner::AssigneeIdentity(value)) => Ok(GrantSubject::Employee(
            ActorIdentity::try_new(value.clone())
                .map_err(|_| ConnectError::invalid_argument("TELEGRAM_GRANT_SUBJECT_INVALID"))?,
        )),
        Some(Owner::TeamId(value)) => Ok(GrantSubject::Team(
            TeamReference::try_new(value.clone())
                .map_err(|_| ConnectError::invalid_argument("TELEGRAM_GRANT_SUBJECT_INVALID"))?,
        )),
        None => Err(ConnectError::invalid_argument(
            "TELEGRAM_GRANT_SUBJECT_REQUIRED",
        )),
    }
}

fn grant_permission(
    value: buffa::EnumValue<telegram_wire::TelegramAccountPermission>,
) -> std::result::Result<GrantPermission, ConnectError> {
    if value == telegram_wire::TelegramAccountPermission::TELEGRAM_ACCOUNT_PERMISSION_READ {
        Ok(GrantPermission::Read)
    } else if value == telegram_wire::TelegramAccountPermission::TELEGRAM_ACCOUNT_PERMISSION_REPLY {
        Ok(GrantPermission::Reply)
    } else {
        Err(ConnectError::invalid_argument(
            "TELEGRAM_GRANT_PERMISSION_REQUIRED",
        ))
    }
}

impl telegram_wire::TelegramAccountService for TelegramV2Service {
    #[worker::send]
    async fn create_telegram_account(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::CreateTelegramAccountRequest>,
    ) -> ServiceResult<telegram_wire::CreateTelegramAccountResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let owner = ActorIdentity::try_new(input.owner_identity.clone())
            .map_err(|_| ConnectError::invalid_argument("TELEGRAM_OWNER_INVALID"))?;
        let mode = if input.mode == telegram_wire::TelegramAccountMode::TELEGRAM_ACCOUNT_MODE_SHARED
        {
            AccountMode::Shared
        } else if input.mode == telegram_wire::TelegramAccountMode::TELEGRAM_ACCOUNT_MODE_PERSONAL {
            AccountMode::Personal
        } else {
            return Err(ConnectError::invalid_argument(
                "TELEGRAM_ACCOUNT_MODE_REQUIRED",
            ));
        };
        let expected_user = input
            .expected_telegram_user_id
            .map(TelegramUserId::try_new)
            .transpose()
            .map_err(|_| ConnectError::invalid_argument("TELEGRAM_USER_ID_INVALID"))?;
        let assignment = account_assignment(input.personal_assignment.as_option())?;
        let saved = telegram_accounts::start_account(
            &self.env,
            &self.actor,
            telegram_accounts::StartAccount {
                account_id: id.clone(),
                owner,
                mode,
                assignment,
                expected_user,
                auto_case_queue_id: input.auto_case_queue_id,
            },
            &self.request_id,
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::CreateTelegramAccountResponse {
            account: Some(account(&snapshot)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn configure_account_intake(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ConfigureAccountIntakeRequest>,
    ) -> ServiceResult<telegram_wire::ConfigureAccountIntakeResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_accounts::configure_intake(
            &self.env,
            &self.actor,
            &id,
            input.auto_case_queue_id.as_deref(),
            version.unwrap_or_default(),
            &self.request_id,
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::ConfigureAccountIntakeResponse {
            account: Some(account(&snapshot)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn start_owner_connection(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::StartOwnerConnectionRequest>,
    ) -> ServiceResult<telegram_wire::StartOwnerConnectionResponse> {
        let input = req.to_owned_message();
        let operation_id = control_operation_id(input.precondition.as_option())?;
        let id = account_id(&input.account_id)?;
        let result = telegram_accounts::connection(
            &self.env,
            &self.actor,
            id.as_str(),
            &operation_id,
            telegram_accounts::OwnerRead::Start,
        )
        .await
        .map_err(owner_error)?;
        let projection = connection_projection(result)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::StartOwnerConnectionResponse {
            account: Some(account(&snapshot)?).into(),
            login_uri: projection.login_uri,
            login_uri_expires_at: projection.expires_at.into(),
            connection_phase: projection.phase.into(),
            receipt: Some(control_receipt(
                &snapshot,
                &self.request_id,
                &operation_id,
                projection.failure_code.as_deref(),
            )?)
            .into(),
            generation: control_generation(&snapshot)?,
            failure_code: projection.failure_code.unwrap_or_default(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn poll_owner_connection(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::PollOwnerConnectionRequest>,
    ) -> ServiceResult<telegram_wire::PollOwnerConnectionResponse> {
        let input = req.to_owned_message();
        let operation_id = control_operation_id(input.precondition.as_option())?;
        let id = account_id(&input.account_id)?;
        let result = telegram_accounts::connection(
            &self.env,
            &self.actor,
            id.as_str(),
            &operation_id,
            telegram_accounts::OwnerRead::Poll,
        )
        .await
        .map_err(owner_error)?;
        let projection = connection_projection(result)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::PollOwnerConnectionResponse {
            account: Some(account(&snapshot)?).into(),
            login_uri: projection.login_uri,
            login_uri_expires_at: projection.expires_at.into(),
            connection_phase: projection.phase.into(),
            receipt: Some(control_receipt(
                &snapshot,
                &self.request_id,
                &operation_id,
                projection.failure_code.as_deref(),
            )?)
            .into(),
            generation: control_generation(&snapshot)?,
            failure_code: projection.failure_code.unwrap_or_default(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn complete_account_password(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::CompleteAccountPasswordRequest>,
    ) -> ServiceResult<telegram_wire::CompleteAccountPasswordResponse> {
        let mut input = req.to_owned_message();
        let mut password = SensitiveBytes(std::mem::take(&mut input.password));
        let operation_id = control_operation_id(input.precondition.as_option())?;
        let id = account_id(&input.account_id)?;
        if password.0.is_empty()
            || password.0.len() > crate::telegram_runtime_contract::MAX_PASSWORD_BYTES
        {
            return Err(ConnectError::invalid_argument("TELEGRAM_PASSWORD_INVALID"));
        }
        let result = telegram_accounts::complete_password(
            &self.env,
            &self.actor,
            id.as_str(),
            &operation_id,
            std::mem::take(&mut password.0),
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        let projection = connection_projection(result)?;
        RpcResponse::ok(telegram_wire::CompleteAccountPasswordResponse {
            account: Some(account(&snapshot)?).into(),
            connection_phase: projection.phase.into(),
            receipt: Some(control_receipt(
                &snapshot,
                &self.request_id,
                &operation_id,
                projection.failure_code.as_deref(),
            )?)
            .into(),
            generation: control_generation(&snapshot)?,
            failure_code: projection.failure_code.unwrap_or_default(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn confirm_account_connection(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ConfirmAccountConnectionRequest>,
    ) -> ServiceResult<telegram_wire::ConfirmAccountConnectionResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let status = telegram_accounts::connection(
            &self.env,
            &self.actor,
            id.as_str(),
            &self.request_id,
            telegram_accounts::OwnerRead::Status,
        )
        .await
        .map_err(owner_error)?;
        let projection = connection_projection(status)?;
        if projection.phase
            != telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_VERIFIED
        {
            let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
                .await
                .map_err(owner_error)?;
            return RpcResponse::ok(telegram_wire::ConfirmAccountConnectionResponse {
                account: Some(account(&snapshot)?).into(),
                changed: false,
                connection_phase: projection.phase.into(),
                failure_code: projection
                    .failure_code
                    .unwrap_or_else(|| "telegram_identity_not_verified".to_owned()),
                ..Default::default()
            });
        }
        let saved = telegram_accounts::confirm_connection(
            &self.env,
            &self.actor,
            id.as_str(),
            &self.request_id,
            version.unwrap_or_default(),
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::ConfirmAccountConnectionResponse {
            account: Some(account(&snapshot)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            changed: true,
            connection_phase:
                telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_VERIFIED.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_account_connection_status(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetAccountConnectionStatusRequest>,
    ) -> ServiceResult<telegram_wire::GetAccountConnectionStatusResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        if !telegram_accounts::can_view_account(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?
        {
            return Err(ConnectError::permission_denied("TELEGRAM_READ_NOT_GRANTED"));
        }
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        let projection = if snapshot.owner_identity == self.actor.identity
            && snapshot.status != "revoked"
            && snapshot.status != "disabled"
            && snapshot.status != "revocation_pending"
        {
            connection_projection(
                telegram_accounts::connection(
                    &self.env,
                    &self.actor,
                    id.as_str(),
                    &self.request_id,
                    telegram_accounts::OwnerRead::Status,
                )
                .await
                .map_err(owner_error)?,
            )?
        } else {
            ConnectionProjection {
                phase: match snapshot.status.as_str() {
                    "pending_qr" => telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_NEW,
                    "pending_identity_review" | "active" | "sync_gap" => telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_VERIFIED,
                    "reauth_required" => telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_REAUTH_REQUIRED,
                    "revocation_pending" | "revoked" | "disabled" => telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_REVOKED,
                    _ => telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_FAILED,
                },
                login_uri: None,
                expires_at: None,
                failure_code: None,
            }
        };
        RpcResponse::ok(telegram_wire::GetAccountConnectionStatusResponse {
            account: Some(account(&snapshot)?).into(),
            connection_phase: projection.phase.into(),
            failure_code: projection.failure_code.unwrap_or_default(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn set_account_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::SetAccountGrantRequest>,
    ) -> ServiceResult<telegram_wire::SetAccountGrantResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let subject = grant_subject(input.subject.as_option())?;
        let permission = grant_permission(input.permission)?;
        let saved = telegram_accounts::set_grant(
            &self.env,
            &self.actor,
            &id,
            &subject,
            permission,
            &self.request_id,
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot =
            telegram_accounts::grant_snapshot(&self.env, &self.actor, saved.grant_id.as_str())
                .await
                .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::SetAccountGrantResponse {
            grant: Some(grant(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revoke_account_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::RevokeAccountGrantRequest>,
    ) -> ServiceResult<telegram_wire::RevokeAccountGrantResponse> {
        let input = req.to_owned_message();
        let id = GrantId::try_new(input.grant_id.clone())
            .map_err(|_| ConnectError::invalid_argument("TELEGRAM_GRANT_ID_INVALID"))?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_accounts::revoke_grant(
            &self.env,
            &self.actor,
            id,
            version.unwrap_or_default(),
            &self.request_id,
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot =
            telegram_accounts::grant_snapshot(&self.env, &self.actor, saved.grant_id.as_str())
                .await
                .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::RevokeAccountGrantResponse {
            grant: Some(grant(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn disconnect_account(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::DisconnectAccountRequest>,
    ) -> ServiceResult<telegram_wire::DisconnectAccountResponse> {
        let input = req.to_owned_message();
        let id = account_id(&input.account_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_accounts::disconnect_account(
            &self.env,
            &self.actor,
            id.as_str(),
            &self.request_id,
            version.unwrap_or_default(),
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::DisconnectAccountResponse {
            account: Some(account(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            local_access_revoked: snapshot.status == "revocation_pending"
                || snapshot.status == "revoked",
            provider_logout_confirmed: saved.state == telegram_accounts::DisconnectState::Revoked,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_account_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetAccountMutationReceiptRequest>,
    ) -> ServiceResult<telegram_wire::GetAccountMutationReceiptResponse> {
        let id = account_id(req.account_id)?;
        let saved = telegram_accounts::recover_account_mutation(
            &self.env,
            &self.actor,
            &id,
            req.receipt_idempotency_key,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::GetAccountMutationReceiptResponse {
            confirmed_mutation: saved
                .map(|value| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: value.version,
                    original_request_id: value.original_request_id,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_account_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListAccountGrantsRequest>,
    ) -> ServiceResult<telegram_wire::ListAccountGrantsResponse> {
        let id = account_id(req.account_id)?;
        let limit = inbox_page_size(req.page.page_size)?;
        let (items, next) = telegram_accounts::list_account_grants(
            &self.env,
            &self.actor,
            &id,
            req.page.page_token,
            limit,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::ListAccountGrantsResponse {
            grants: items
                .iter()
                .map(grant)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_accessible_accounts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListAccessibleAccountsRequest>,
    ) -> ServiceResult<telegram_wire::ListAccessibleAccountsResponse> {
        let page_size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if page_size > 100 {
            return Err(ConnectError::invalid_argument("TELEGRAM_PAGE_SIZE_INVALID"));
        }
        let after = req.page.page_token;
        if !after.is_empty() {
            account_id(after)?;
        }
        let (items, next) =
            telegram_accounts::list_accessible_accounts(&self.env, &self.actor, after, page_size)
                .await
                .map_err(owner_error)?;
        let accounts = items
            .iter()
            .map(account)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(telegram_wire::ListAccessibleAccountsResponse {
            accounts,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}

type InboxResult<T> = std::result::Result<T, ConnectError>;

fn invalid_inbox_record() -> ConnectError {
    ConnectError::internal("TELEGRAM_INBOX_RECORD_INVALID")
}

fn required<T>(value: Option<T>) -> InboxResult<T> {
    value.ok_or_else(invalid_inbox_record)
}

fn number<T: std::str::FromStr>(value: &str) -> InboxResult<T> {
    value.parse().map_err(|_| invalid_inbox_record())
}

fn optional_number<T: std::str::FromStr>(value: Option<&str>) -> InboxResult<Option<T>> {
    value.map(number).transpose()
}

fn conversation_id(raw: &str) -> InboxResult<ConversationId> {
    ConversationId::try_new(raw)
        .map_err(|_| ConnectError::invalid_argument("TELEGRAM_CONVERSATION_ID_INVALID"))
}

fn inbox_page_size(size: u32) -> InboxResult<u32> {
    match size {
        0 => Ok(25),
        1..=100 => Ok(size),
        _ => Err(ConnectError::invalid_argument("TELEGRAM_PAGE_SIZE_INVALID")),
    }
}

fn status_filter(
    value: Option<buffa::EnumValue<telegram_wire::TelegramConversationStatus>>,
) -> InboxResult<Option<ConversationStatus>> {
    use telegram_wire::TelegramConversationStatus as S;
    match value {
        None => Ok(None),
        Some(value) if value == S::TELEGRAM_CONVERSATION_STATUS_OPEN => {
            Ok(Some(ConversationStatus::Open))
        }
        Some(value) if value == S::TELEGRAM_CONVERSATION_STATUS_CLOSED => {
            Ok(Some(ConversationStatus::Closed))
        }
        Some(value) if value == S::TELEGRAM_CONVERSATION_STATUS_SUPPRESSED => {
            Ok(Some(ConversationStatus::Suppressed))
        }
        _ => Err(ConnectError::invalid_argument(
            "TELEGRAM_CONVERSATION_STATUS_INVALID",
        )),
    }
}

fn conversation(item: ConversationView) -> InboxResult<telegram_wire::TelegramConversation> {
    use core_v2::actor_or_team_owner::Owner;
    use telegram_wire::TelegramConversationLinkSource as L;
    use telegram_wire::TelegramConversationStatus as S;
    let status = match item.status {
        ConversationStatus::Open => S::TELEGRAM_CONVERSATION_STATUS_OPEN,
        ConversationStatus::Closed => S::TELEGRAM_CONVERSATION_STATUS_CLOSED,
        ConversationStatus::Suppressed => S::TELEGRAM_CONVERSATION_STATUS_SUPPRESSED,
    };
    let party_link_source = match item.party_link_source {
        None => L::TELEGRAM_CONVERSATION_LINK_SOURCE_UNSPECIFIED,
        Some(PartyLinkSource::VerifiedIdentity) => {
            L::TELEGRAM_CONVERSATION_LINK_SOURCE_VERIFIED_IDENTITY
        }
        Some(PartyLinkSource::ManualReview) => L::TELEGRAM_CONVERSATION_LINK_SOURCE_MANUAL_REVIEW,
        Some(PartyLinkSource::Imported) => L::TELEGRAM_CONVERSATION_LINK_SOURCE_IMPORTED,
    };
    let assignment = match (item.assigned_kind.as_deref(), item.assigned_id) {
        (None, None) => None,
        (Some("employee"), Some(id)) => Some(wire_owner(Owner::AssigneeIdentity(id))),
        (Some("team"), Some(id)) => Some(wire_owner(Owner::TeamId(id))),
        _ => return Err(invalid_inbox_record()),
    };
    Ok(telegram_wire::TelegramConversation {
        conversation_id: item.conversation_id,
        account_id: item.account_id,
        peer_user_id: number(&item.peer_user_id)?,
        peer_username: item.peer_username,
        peer_display_name: item.peer_display_name.unwrap_or_default(),
        party_id: item.party_id,
        contact_point_id: item.contact_point_id,
        party_link_source: party_link_source.into(),
        assigned_to: assignment.into(),
        status: status.into(),
        unread_count: number(&item.unread_count)?,
        last_message_at: item
            .last_message_at
            .as_deref()
            .and_then(timestamp_nanos)
            .into(),
        version: number(&item.version)?,
        created_at: Some(required(timestamp_nanos(&item.created_at))?).into(),
        updated_at: Some(required(timestamp_nanos(&item.updated_at))?).into(),
        ..Default::default()
    })
}

fn timeline_entry(item: TimelineView) -> InboxResult<telegram_wire::TelegramConversationEntry> {
    use telegram_wire::telegram_conversation_entry::Entry;
    let row = item.row;
    let body_text = item
        .body_text
        .map_or_else(String::new, |text| text.to_string());
    let entry = match row.kind {
        EntryKind::Message => {
            use telegram_wire::{
                TelegramMessageDirection as D, TelegramMessageOrigin as O,
                TelegramMessageStatus as S,
            };
            let direction = match required(row.direction)? {
                MessageDirection::Inbound => D::TELEGRAM_MESSAGE_DIRECTION_INBOUND,
                MessageDirection::Outbound => D::TELEGRAM_MESSAGE_DIRECTION_OUTBOUND,
            };
            let origin = match required(row.origin)? {
                MessageOrigin::Telegram => O::TELEGRAM_MESSAGE_ORIGIN_TELEGRAM,
                MessageOrigin::CrmReply => O::TELEGRAM_MESSAGE_ORIGIN_CRM_REPLY,
            };
            let status = match required(row.message_state)? {
                MessageState::Received => S::TELEGRAM_MESSAGE_STATUS_RECEIVED,
                MessageState::AcceptedByTelegram => S::TELEGRAM_MESSAGE_STATUS_ACCEPTED_BY_TELEGRAM,
                MessageState::Edited => S::TELEGRAM_MESSAGE_STATUS_EDITED,
                MessageState::Tombstoned => S::TELEGRAM_MESSAGE_STATUS_TOMBSTONED,
            };
            use telegram_wire::TelegramMediaKind as M;
            let media_kind = match row.media_kind.as_deref() {
                None => M::TELEGRAM_MEDIA_KIND_UNSPECIFIED,
                Some("photo") => M::TELEGRAM_MEDIA_KIND_PHOTO,
                Some("document") => M::TELEGRAM_MEDIA_KIND_DOCUMENT,
                Some("unsupported") => M::TELEGRAM_MEDIA_KIND_UNSUPPORTED,
                _ => return Err(ConnectError::internal("TELEGRAM_MEDIA_KIND_INVALID")),
            };
            let attachment = row
                .media_source_id
                .as_deref()
                .map(|source| {
                    use crate::telegram_runtime_contract::RuntimeAttachment;
                    let metadata = RuntimeAttachment {
                        source_id: source.to_owned(),
                        media_type: row.media_type.clone(),
                        size_bytes: row.media_size_bytes.clone(),
                    };
                    if !metadata.valid()
                        || !matches!(
                            media_kind,
                            M::TELEGRAM_MEDIA_KIND_PHOTO | M::TELEGRAM_MEDIA_KIND_DOCUMENT
                        )
                        || status == S::TELEGRAM_MESSAGE_STATUS_TOMBSTONED
                    {
                        return Err(ConnectError::internal("TELEGRAM_ATTACHMENT_INVALID"));
                    }
                    Ok(telegram_wire::TelegramAttachmentMetadata {
                        attachment_id: crate::telegram_messages::stable_id(
                            "telegram-attachment",
                            &[&row.id, row.media_kind.as_deref().unwrap_or_default(), source],
                        ),
                        source_message_id: row.id.clone(),
                        provider_source_id: source.to_owned(),
                        media_kind: media_kind.into(),
                        media_type: metadata.media_type,
                        size_bytes: optional_number(metadata.size_bytes.as_deref())?,
                        availability: telegram_wire::AttachmentAvailability::ATTACHMENT_AVAILABILITY_METADATA_ONLY.into(),
                        ..Default::default()
                    })
                })
                .transpose()?;
            Entry::Message(
                telegram_wire::TelegramMessage {
                    message_id: row.id,
                    auto_case_id: row.auto_case_id,
                    conversation_id: row.conversation_id,
                    provider_message_id: number(&required(row.provider_message_id)?)?,
                    sender_user_id: number(&required(row.sender_user_id)?)?,
                    direction: direction.into(),
                    origin: origin.into(),
                    actor_identity: row.actor_identity,
                    actor_membership_version: optional_number(
                        row.actor_membership_version.as_deref(),
                    )?,
                    reply_permit_id: row.reply_permit_id,
                    body_text,
                    status: status.into(),
                    media_kind: media_kind.into(),
                    attachment: attachment.into(),
                    occurred_at: Some(required(timestamp_nanos(&row.sort_at))?).into(),
                    recorded_at: Some(required(
                        row.recorded_at.as_deref().and_then(timestamp_nanos),
                    )?)
                    .into(),
                    edited_at: row.edited_at.as_deref().and_then(timestamp_nanos).into(),
                    deleted_at: row.deleted_at.as_deref().and_then(timestamp_nanos).into(),
                    version: number(&row.version)?,
                    ..Default::default()
                }
                .into(),
            )
        }
        EntryKind::Outbox => {
            use telegram_wire::TelegramOutboxStatus as S;
            let status = match required(row.outbox_state)? {
                OutboxState::Queued => S::TELEGRAM_OUTBOX_STATUS_QUEUED,
                OutboxState::Claimed => S::TELEGRAM_OUTBOX_STATUS_CLAIMED,
                OutboxState::Sending => S::TELEGRAM_OUTBOX_STATUS_SENDING,
                OutboxState::RetryScheduled => S::TELEGRAM_OUTBOX_STATUS_RETRY_SCHEDULED,
                OutboxState::AcceptedByTelegram => S::TELEGRAM_OUTBOX_STATUS_ACCEPTED_BY_TELEGRAM,
                OutboxState::Unknown => S::TELEGRAM_OUTBOX_STATUS_UNKNOWN,
                OutboxState::Failed => S::TELEGRAM_OUTBOX_STATUS_FAILED,
                OutboxState::Cancelled => S::TELEGRAM_OUTBOX_STATUS_CANCELLED,
            };
            Entry::OutboxItem(
                telegram_wire::TelegramOutboxItem {
                    outbox_id: row.id,
                    account_id: row.account_id,
                    conversation_id: row.conversation_id,
                    actor_identity: required(row.actor_identity)?,
                    actor_membership_version: number(&required(row.actor_membership_version)?)?,
                    status: status.into(),
                    provider_message_id: optional_number(row.provider_message_id.as_deref())?,
                    error_code: row.error_code,
                    dispatch_attempts: required(row.dispatch_attempts)?,
                    retry_after: row.retry_after.as_deref().and_then(timestamp_nanos).into(),
                    body_text,
                    created_at: Some(required(timestamp_nanos(&row.sort_at))?).into(),
                    updated_at: Some(required(
                        row.updated_at.as_deref().and_then(timestamp_nanos),
                    )?)
                    .into(),
                    version: number(&row.version)?,
                    ..Default::default()
                }
                .into(),
            )
        }
    };
    Ok(telegram_wire::TelegramConversationEntry {
        entry: Some(entry),
        ..Default::default()
    })
}

impl telegram_wire::TelegramInboxService for TelegramInboxV2Service {
    #[worker::send]
    async fn get_reply_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetReplyReceiptRequest>,
    ) -> ServiceResult<telegram_wire::GetReplyReceiptResponse> {
        let id = conversation_id(req.conversation_id)?;
        let saved = telegram_messages::recover_reply_receipt(
            &self.env,
            &self.actor,
            &id,
            req.receipt_idempotency_key,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::GetReplyReceiptResponse {
            confirmed_mutation: saved
                .map(|value| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: value.version,
                    original_request_id: value.original_request_id,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn recheck_reply_outcome(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::RecheckReplyOutcomeRequest>,
    ) -> ServiceResult<telegram_wire::RecheckReplyOutcomeResponse> {
        let input = req.to_owned_message();
        let id = conversation_id(&input.conversation_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_messages::recheck_reply_outcome(
            &self.env,
            &self.actor,
            &id,
            &input.outbox_id,
            version.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        let view = telegram_inbox::get_outbox(&self.env, &self.actor, &id, &input.outbox_id)
            .await
            .map_err(owner_error)?;
        use telegram_wire::telegram_conversation_entry::Entry;
        let Some(Entry::OutboxItem(item)) = timeline_entry(view)?.entry else {
            return Err(invalid_inbox_record());
        };
        RpcResponse::ok(telegram_wire::RecheckReplyOutcomeResponse {
            outbox_item: Some(*item).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn queue_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::QueueReplyRequest>,
    ) -> ServiceResult<telegram_wire::QueueReplyResponse> {
        let input = req.to_owned_message();
        let id = conversation_id(&input.conversation_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let text = zeroize::Zeroizing::new(input.text);
        let saved = telegram_messages::queue_reply(
            &self.env,
            &self.actor,
            &id,
            &key,
            text.as_str(),
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        let view = telegram_inbox::get_outbox(&self.env, &self.actor, &id, &saved.outbox_id)
            .await
            .map_err(owner_error)?;
        use telegram_wire::telegram_conversation_entry::Entry;
        let Some(Entry::OutboxItem(item)) = timeline_entry(view)?.entry else {
            return Err(ConnectError::internal("TELEGRAM_OUTBOX_PROJECTION_INVALID"));
        };
        RpcResponse::ok(telegram_wire::QueueReplyResponse {
            outbox_item: Some(*item).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_channel_inbox(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListChannelInboxRequest>,
    ) -> ServiceResult<telegram_wire::ListChannelInboxResponse> {
        use telegram_wire::channel_inbox_entry::Target;
        let limit = inbox_page_size(req.page.page_size)?;
        let token = req.page.page_token.to_owned();
        let input = req.to_owned_message();
        let page = if input.content_query.is_empty() {
            telegram_inbox::list_channel_inbox(
                &self.env,
                &self.actor,
                &input.search,
                input.party_id.as_deref(),
                &token,
                limit,
            )
            .await
        } else {
            if !input.search.is_empty() {
                return Err(owner_error(
                    telegram_accounts::OwnerConnectionError::InvalidInput,
                ));
            }
            telegram_inbox::search_channel_content(
                &self.env,
                &self.actor,
                &input.content_query,
                input.party_id.as_deref(),
                &token,
                limit,
            )
            .await
        }
        .map_err(owner_error)?;
        let entries = page
            .items
            .into_iter()
            .map(|row| {
                let target = match row.kind.as_str() {
                    "telegram" => Target::TelegramConversationId(row.record_id),
                    "email" => Target::EmailDraftId(row.record_id),
                    "observation" => Target::EmailObservationId(row.record_id),
                    "web_chat" => Target::WebChatThreadId(row.record_id),
                    "sms" => Target::SmsThreadId(row.record_id),
                    "telephony" => Target::TelephonyThreadId(row.record_id),
                    _ => return Err(invalid_inbox_record()),
                };
                Ok(telegram_wire::ChannelInboxEntry {
                    account_id: row.account_id,
                    label: row.label,
                    party_id: row.party_id,
                    sort_at: Some(required(timestamp_nanos(&row.sort_at))?).into(),
                    target: Some(target),
                    telegram_entry_key: row.telegram_entry_key,
                    web_chat_entry_id: row.web_chat_entry_id,
                    phone_record_id: row.phone_record_id,
                    ..Default::default()
                })
            })
            .collect::<InboxResult<Vec<_>>>()?;
        RpcResponse::ok(telegram_wire::ListChannelInboxResponse {
            entries,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_conversations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListConversationsRequest>,
    ) -> ServiceResult<telegram_wire::ListConversationsResponse> {
        let limit = inbox_page_size(req.page.page_size)?;
        let token = req.page.page_token.to_owned();
        let input = req.to_owned_message();
        let account_id = input
            .account_id
            .map(TelegramAccountId::try_new)
            .transpose()
            .map_err(|_| ConnectError::invalid_argument("TELEGRAM_ACCOUNT_ID_INVALID"))?;
        let page = telegram_inbox::list_conversations(
            &self.env,
            &self.actor,
            ConversationFilter {
                account_id,
                status: status_filter(input.status)?,
                search: input.search,
                assigned_to_me: input.assigned_to_me,
                party_id: input.party_id,
            },
            &token,
            limit,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::ListConversationsResponse {
            conversations: page
                .items
                .into_iter()
                .map(conversation)
                .collect::<InboxResult<Vec<_>>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn assign_conversation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::AssignConversationRequest>,
    ) -> ServiceResult<telegram_wire::AssignConversationResponse> {
        use telegram_wire::telegram_assignment_patch::Operation;
        let input = req.to_owned_message();
        let id = conversation_id(&input.conversation_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let assignment = match input
            .assignment
            .as_option()
            .and_then(|value| value.operation.as_ref())
        {
            Some(Operation::Set(value)) => Some(grant_subject(Some(value))?),
            Some(Operation::Clear(true)) => None,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "TELEGRAM_ASSIGNMENT_REQUIRED",
                ));
            }
        };
        let saved = telegram_inbox::assign_conversation(
            &self.env,
            &self.actor,
            &id,
            assignment.as_ref(),
            version.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        let item = telegram_inbox::get_conversation(&self.env, &self.actor, &id)
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::AssignConversationResponse {
            conversation: Some(conversation(item)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn link_conversation_to_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::LinkConversationToPartyRequest>,
    ) -> ServiceResult<telegram_wire::LinkConversationToPartyResponse> {
        let input = req.to_owned_message();
        let id = conversation_id(&input.conversation_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_inbox::link_party(
            &self.env,
            &self.actor,
            &id,
            telegram_inbox::PartyLink {
                party_id: &input.party_id,
                contact_id: &input.contact_point_id,
            },
            version.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        let item = telegram_inbox::get_conversation(&self.env, &self.actor, &id)
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::LinkConversationToPartyResponse {
            conversation: Some(conversation(item)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn mark_conversation_read(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::MarkConversationReadRequest>,
    ) -> ServiceResult<telegram_wire::MarkConversationReadResponse> {
        let input = req.to_owned_message();
        let id = conversation_id(&input.conversation_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = telegram_inbox::mark_conversation_read(
            &self.env,
            &self.actor,
            &id,
            version.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        let item = telegram_inbox::get_conversation(&self.env, &self.actor, &id)
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::MarkConversationReadResponse {
            conversation: Some(conversation(item)?).into(),
            receipt: Some(receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_conversation_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetConversationMutationReceiptRequest>,
    ) -> ServiceResult<telegram_wire::GetConversationMutationReceiptResponse> {
        let id = conversation_id(req.conversation_id)?;
        let saved = telegram_inbox::recover_conversation_mutation(
            &self.env,
            &self.actor,
            &id,
            req.receipt_idempotency_key,
            &self.request_id,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::GetConversationMutationReceiptResponse {
            confirmed_mutation: saved
                .map(|value| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: value.version,
                    original_request_id: value.original_request_id,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_conversation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetConversationRequest>,
    ) -> ServiceResult<telegram_wire::GetConversationResponse> {
        let id = conversation_id(req.conversation_id)?;
        let item = telegram_inbox::get_conversation(&self.env, &self.actor, &id)
            .await
            .map_err(owner_error)?;
        let can_reply = telegram_messages::can_reply(&self.env, &self.actor, &item)
            .await
            .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::GetConversationResponse {
            conversation: Some(conversation(item)?).into(),
            can_reply,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_messages(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListMessagesRequest>,
    ) -> ServiceResult<telegram_wire::ListMessagesResponse> {
        let id = conversation_id(req.conversation_id)?;
        let page = telegram_inbox::list_messages(
            &self.env,
            &self.actor,
            &id,
            req.content_query,
            req.page.page_token,
            inbox_page_size(req.page.page_size)?,
            req.exact_entry_key,
        )
        .await
        .map_err(owner_error)?;
        RpcResponse::ok(telegram_wire::ListMessagesResponse {
            entries: page
                .items
                .into_iter()
                .map(timeline_entry)
                .collect::<InboxResult<Vec<_>>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}

fn email_error(error: crate::email_inbox::Error) -> ConnectError {
    use crate::email_inbox::Error as E;
    match error {
        E::Forbidden => ConnectError::permission_denied("COMMUNICATIONS_EMAIL_NOT_AUTHORIZED"),
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_EMAIL_INPUT_INVALID"),
        E::Conflict => ConnectError::invalid_argument("COMMUNICATIONS_EMAIL_VERSION_CONFLICT"),
        E::Unconfirmed | E::Storage => {
            ConnectError::unavailable("COMMUNICATIONS_EMAIL_OPERATION_UNAVAILABLE")
        }
    }
}

fn email_id(value: &str) -> std::result::Result<crm_communications::EmailAccountId, ConnectError> {
    crm_communications::EmailAccountId::try_new(value)
        .map_err(|_| email_error(crate::email_inbox::Error::Invalid))
}

impl EmailInboxV2Service {
    fn email_op<'a>(&'a self, key: &'a str) -> crate::email_inbox::Mutation<'a> {
        crate::email_inbox::Mutation {
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }

    fn email_receipt(
        &self,
        saved: &crate::email_inbox::StoredReceipt,
    ) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.version().map_err(email_error)?,
            replayed: saved.original_request_id != self.request_id,
            original_request_id: Some(saved.original_request_id.clone()),
            ..Default::default()
        })
    }
}

fn email_account(
    row: crate::email_inbox::AccountView,
) -> std::result::Result<telegram_wire::EmailAccount, ConnectError> {
    use telegram_wire::EmailAccountMode as M;
    let mode = match row.mode.as_str() {
        "personal" => M::EMAIL_ACCOUNT_MODE_PERSONAL,
        "shared" => M::EMAIL_ACCOUNT_MODE_SHARED,
        _ => return Err(email_error(crate::email_inbox::Error::Storage)),
    };
    Ok(telegram_wire::EmailAccount {
        account_id: row.account_id,
        owner_identity: row.owner_identity,
        address: row.address,
        mode: mode.into(),
        transport:
            telegram_wire::EmailTransportAvailability::EMAIL_TRANSPORT_AVAILABILITY_UNAVAILABLE
                .into(),
        can_read: row.can_read == 1,
        can_reply: row.can_reply == 1,
        ingress_adapter_identity: row.ingress_adapter_identity,
        auto_case_queue_id: row.auto_case_queue_id,
        version: row
            .version
            .parse()
            .map_err(|_| email_error(crate::email_inbox::Error::Storage))?,
        ..Default::default()
    })
}

fn email_grant(
    row: crate::email_inbox::GrantView,
) -> std::result::Result<telegram_wire::EmailAccountGrant, ConnectError> {
    use core_v2::actor_or_team_owner::Owner;
    use telegram_wire::EmailGrantPermission as P;
    let subject = match row.subject_kind.as_str() {
        "employee" => Owner::AssigneeIdentity(row.subject_id),
        "team" => Owner::TeamId(row.subject_id),
        _ => return Err(email_error(crate::email_inbox::Error::Storage)),
    };
    let permission = match row.permission.as_str() {
        "read" => P::EMAIL_GRANT_PERMISSION_READ,
        "reply" => P::EMAIL_GRANT_PERMISSION_REPLY,
        _ => return Err(email_error(crate::email_inbox::Error::Storage)),
    };
    Ok(telegram_wire::EmailAccountGrant {
        grant_id: row.grant_id,
        account_id: row.account_id,
        subject: Some(core_v2::ActorOrTeamOwner {
            owner: Some(subject),
            ..Default::default()
        })
        .into(),
        permission: permission.into(),
        revoked: row.status == "revoked",
        version: i64::from(row.version),
        ..Default::default()
    })
}

fn email_draft_id(
    value: &str,
) -> std::result::Result<crm_communications::EmailDraftId, ConnectError> {
    crm_communications::EmailDraftId::try_new(value)
        .map_err(|_| email_error(crate::email_inbox::Error::Invalid))
}

fn email_draft(
    item: &crate::email_inbox::DraftView,
) -> std::result::Result<telegram_wire::EmailDraft, ConnectError> {
    Ok(telegram_wire::EmailDraft {
        account_id: item.account_id.clone(),
        draft_id: item.draft_id.clone(),
        thread_id: item.thread_id.clone(),
        parent_draft_id: item.parent_draft_id.clone(),
        parent_observation_id: item.parent_observation_id.clone(),
        party_link: item
            .party_link
            .as_ref()
            .map(|link| telegram_wire::EmailDraftPartyLink {
                party_id: link.party().to_owned(),
                contact_point_id: link.contact().to_owned(),
                customer_account_id: link.account().map(str::to_owned),
                ..Default::default()
            })
            .into(),
        recipient: item.content.recipient().as_str().to_owned(),
        subject: item.content.subject().to_owned(),
        author_identity: item.actor_identity.clone(),
        created_at: Some(
            timestamp_nanos(&item.created_at)
                .ok_or_else(|| email_error(crate::email_inbox::Error::Storage))?,
        )
        .into(),
        state: telegram_wire::EmailDraftState::EMAIL_DRAFT_STATE_LOCAL_ONLY.into(),
        version: item.version,
        ..Default::default()
    })
}

fn email_thread_state_wire(
    state: Option<crate::email_inbox::ObservationThreadState>,
) -> telegram_wire::EmailThreadState {
    match state {
        Some(crate::email_inbox::ObservationThreadState::Root) => {
            telegram_wire::EmailThreadState::EMAIL_THREAD_STATE_ROOT
        }
        Some(crate::email_inbox::ObservationThreadState::Resolved) => {
            telegram_wire::EmailThreadState::EMAIL_THREAD_STATE_RESOLVED
        }
        Some(crate::email_inbox::ObservationThreadState::PendingReference) => {
            telegram_wire::EmailThreadState::EMAIL_THREAD_STATE_PENDING_REFERENCE
        }
        Some(crate::email_inbox::ObservationThreadState::Ambiguous) => {
            telegram_wire::EmailThreadState::EMAIL_THREAD_STATE_AMBIGUOUS
        }
        None => telegram_wire::EmailThreadState::EMAIL_THREAD_STATE_UNSPECIFIED,
    }
}

fn email_observation(
    item: &crate::email_inbox::ObservationView,
    account: &crm_communications::EmailAccountId,
) -> std::result::Result<telegram_wire::EmailObservation, ConnectError> {
    use telegram_wire::EmailObservationDirection as D;
    let direction = match item.direction {
        crm_communications::MessageDirection::Inbound => D::EMAIL_OBSERVATION_DIRECTION_INBOUND,
        crm_communications::MessageDirection::Outbound => D::EMAIL_OBSERVATION_DIRECTION_OUTBOUND,
    };
    Ok(telegram_wire::EmailObservation {
        observation_id: item.message_key.clone(),
        account_id: account.as_str().to_owned(),
        message_id: item.payload.message_id.clone(),
        sender: item.payload.sender.clone(),
        recipients: item.payload.recipients.clone(),
        subject: item.payload.subject.clone(),
        direction: direction.into(),
        occurred_at: Some(required(timestamp_nanos(&item.occurred_at))?).into(),
        observed_at: Some(required(timestamp_nanos(&item.observed_at))?).into(),
        root_message_id: item.root_message_id.clone(),
        thread_state: email_thread_state_wire(item.thread_state).into(),
        read_by_me: item.read_by_me,
        auto_case_id: item.auto_case_id.clone(),
        ..Default::default()
    })
}

fn email_attachment_metadata(
    item: &crate::email_inbox::ObservationView,
) -> std::result::Result<(bool, Vec<telegram_wire::EmailObservationAttachmentMetadata>), ConnectError>
{
    use crm_communications::AttachmentAvailability as A;
    use telegram_wire::AttachmentAvailability as W;
    let observed = item.attachments.is_some();
    let attachments = item
        .attachments
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(|attachment| {
            let availability = match attachment.metadata.availability() {
                A::MetadataOnly => W::ATTACHMENT_AVAILABILITY_METADATA_ONLY,
                A::Quarantined => W::ATTACHMENT_AVAILABILITY_QUARANTINED,
                A::Deleted => return Err(email_error(crate::email_inbox::Error::Storage)),
            };
            Ok(telegram_wire::EmailObservationAttachmentMetadata {
                attachment_id: attachment.attachment_id.clone(),
                source_observation_id: item.message_key.clone(),
                media_type: attachment.metadata.media_type().to_owned(),
                size_bytes: attachment.metadata.size_bytes(),
                availability: availability.into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    Ok((observed, attachments))
}

fn email_thread_message(
    item: &crate::email_inbox::ObservationView,
    account: &crm_communications::EmailAccountId,
) -> std::result::Result<telegram_wire::EmailThreadMessage, ConnectError> {
    let (attachment_metadata_observed, attachments) = email_attachment_metadata(item)?;
    Ok(telegram_wire::EmailThreadMessage {
        observation: Some(email_observation(item, account)?).into(),
        body: item.payload.body.clone(),
        in_reply_to: item.payload.in_reply_to.clone(),
        references: item.payload.references.clone(),
        attachment_metadata_observed,
        attachments,
        ..Default::default()
    })
}

impl telegram_wire::EmailInboxService for EmailInboxV2Service {
    #[worker::send]
    async fn ingest_email_observation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::IngestEmailObservationRequest>,
    ) -> ServiceResult<telegram_wire::IngestEmailObservationResponse> {
        use crate::email_inbox::{
            ObservationAttachmentPayload, ObservationPayload, SenderEvidence,
        };
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if !input.attachment_metadata_observed && !input.attachments.is_empty() {
            return Err(email_error(crate::email_inbox::Error::Invalid));
        }
        let payload = ObservationPayload {
            message_id: input.message_id,
            source_id: input.source_id,
            sender: input.sender,
            recipients: input.recipients,
            subject: input.subject,
            body: input.body,
            in_reply_to: input.in_reply_to,
            references: input.references,
            sender_evidence: input.sender_evidence.as_option().map(|e| SenderEvidence {
                authenticated_address: e.authenticated_address.clone(),
                contact_point_id: e.contact_point_id.clone(),
                contact_version: e.contact_version,
                evidence_ref: e.evidence_ref.clone(),
            }),
            attachments: input.attachment_metadata_observed.then(|| {
                input
                    .attachments
                    .into_iter()
                    .map(|item| ObservationAttachmentPayload {
                        source_reference: item.source_reference,
                        media_type: item.media_type,
                        size_bytes: item.size_bytes.map(|size| size.to_string()),
                    })
                    .collect()
            }),
        };
        let saved = crate::email_inbox::ingest_observation(
            &self.env,
            &self.email_op(&key),
            &email_id(&input.account_id)?,
            payload,
            input.occurred_at_unix_nanos,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::IngestEmailObservationResponse {
            observation_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn mark_email_observation_read(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::MarkEmailObservationReadRequest>,
    ) -> ServiceResult<telegram_wire::MarkEmailObservationReadResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = crate::email_inbox::mark_observation_read(
            &self.env,
            &self.email_op(&key),
            &email_id(&input.account_id)?,
            &input.observation_id,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::MarkEmailObservationReadResponse {
            observation_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_email_observations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListEmailObservationsRequest>,
    ) -> ServiceResult<telegram_wire::ListEmailObservationsResponse> {
        let account = email_id(req.account_id)?;
        let limit = inbox_page_size(req.page.page_size)?;
        let page = crate::email_inbox::list_observations(
            &self.env,
            &self.actor,
            &account,
            req.exact_message_id,
            req.content_query,
            req.page.page_token,
            limit,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::ListEmailObservationsResponse {
            observations: page
                .items
                .iter()
                .map(|item| email_observation(item, &account))
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_email_threads(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListEmailThreadsRequest>,
    ) -> ServiceResult<telegram_wire::ListEmailThreadsResponse> {
        let account = email_id(req.account_id)?;
        let limit = inbox_page_size(req.page.page_size)?;
        let page = crate::email_inbox::list_threads(
            &self.env,
            &self.actor,
            &account,
            req.page.page_token,
            limit,
        )
        .await
        .map_err(email_error)?;
        let threads = page
            .items
            .iter()
            .map(|item| {
                Ok(telegram_wire::EmailThreadSummary {
                    thread_id: item.thread_id.clone(),
                    state: email_thread_state_wire(Some(item.state)).into(),
                    message_count: item.message_count,
                    latest_observation: Some(email_observation(&item.latest, &account)?).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(telegram_wire::ListEmailThreadsResponse {
            threads,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_email_observation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetEmailObservationRequest>,
    ) -> ServiceResult<telegram_wire::GetEmailObservationResponse> {
        use crm_communications::EmailThreadResolution as R;
        use telegram_wire::EmailThreadState as S;
        let account = email_id(req.account_id)?;
        let limit = inbox_page_size(req.page.page_size)?;
        let (item, resolution, thread_page) = crate::email_inbox::get_observation_thread(
            &self.env,
            &self.actor,
            &account,
            req.observation_id,
            req.page.page_token,
            limit,
        )
        .await
        .map_err(email_error)?;
        let (state, root) = match resolution {
            R::Root(key) => (S::EMAIL_THREAD_STATE_ROOT, Some(key)),
            R::Resolved(key) => (S::EMAIL_THREAD_STATE_RESOLVED, Some(key)),
            R::PendingReference(_) => (S::EMAIL_THREAD_STATE_PENDING_REFERENCE, None),
            R::Ambiguous => (S::EMAIL_THREAD_STATE_AMBIGUOUS, None),
        };
        let (attachment_metadata_observed, attachments) = email_attachment_metadata(&item)?;
        let thread_messages = thread_page
            .items
            .iter()
            .map(|message| email_thread_message(message, &account))
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(telegram_wire::GetEmailObservationResponse {
            observation: Some(email_observation(&item, &account)?).into(),
            body: item.payload.body,
            in_reply_to: item.payload.in_reply_to,
            references: item.payload.references,
            thread_state: state.into(),
            root_message_id: root.map(|key| key.root_message().as_str().to_owned()),
            attachment_metadata_observed,
            attachments,
            thread_messages,
            page_info: Some(core_v2::PageInfo {
                next_page_token: thread_page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_email_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::CreateEmailDraftRequest>,
    ) -> ServiceResult<telegram_wire::CreateEmailDraftResponse> {
        use crm_communications::{EmailAddress, EmailDraftContent};
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let address = EmailAddress::try_new(&input.recipient)
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let content = EmailDraftContent::try_new(address, input.subject, input.body)
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let party_link = input
            .party_link
            .as_option()
            .map(|link| {
                crm_communications::EmailDraftPartyLink::try_new(
                    &link.party_id,
                    &link.contact_point_id,
                    link.customer_account_id.as_deref(),
                )
            })
            .transpose()
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let saved = crate::email_inbox::create_draft(
            &self.env,
            &self.email_op(&key),
            crate::email_inbox::CreateDraft {
                account: email_id(&input.account_id)?,
                id: email_draft_id(&input.draft_id)?,
                parent: input
                    .parent_draft_id
                    .as_deref()
                    .map(email_draft_id)
                    .transpose()?,
                observation: input.parent_observation_id,
                content,
                party_link,
            },
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::CreateEmailDraftResponse {
            draft_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_email_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::UpdateEmailDraftRequest>,
    ) -> ServiceResult<telegram_wire::UpdateEmailDraftResponse> {
        use crm_communications::{EmailAddress, EmailDraftContent};
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected = expected.ok_or_else(|| email_error(crate::email_inbox::Error::Invalid))?;
        let recipient = EmailAddress::try_new(&input.recipient)
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let content = EmailDraftContent::try_new(recipient, input.subject, input.body)
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let saved = crate::email_inbox::change_draft(
            &self.env,
            &self.email_op(&key),
            &email_id(&input.account_id)?,
            &email_draft_id(&input.draft_id)?,
            expected,
            crate::email_inbox::DraftChange::Update(content),
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::UpdateEmailDraftResponse {
            draft_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn discard_email_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::DiscardEmailDraftRequest>,
    ) -> ServiceResult<telegram_wire::DiscardEmailDraftResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected = expected.ok_or_else(|| email_error(crate::email_inbox::Error::Invalid))?;
        let saved = crate::email_inbox::change_draft(
            &self.env,
            &self.email_op(&key),
            &email_id(&input.account_id)?,
            &email_draft_id(&input.draft_id)?,
            expected,
            crate::email_inbox::DraftChange::Discard,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::DiscardEmailDraftResponse {
            draft_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_email_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetEmailDraftRequest>,
    ) -> ServiceResult<telegram_wire::GetEmailDraftResponse> {
        let item = crate::email_inbox::get_draft(
            &self.env,
            &self.actor,
            &email_id(req.account_id)?,
            &email_draft_id(req.draft_id)?,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::GetEmailDraftResponse {
            draft: Some(email_draft(&item)?).into(),
            body: item.content.body().to_owned(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_email_drafts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListEmailDraftsRequest>,
    ) -> ServiceResult<telegram_wire::ListEmailDraftsResponse> {
        let limit = inbox_page_size(req.page.page_size)?;
        let token = req.page.page_token.to_owned();
        let input = req.to_owned_message();
        let thread = input.thread_id.as_deref().map(email_draft_id).transpose()?;
        let page = crate::email_inbox::list_drafts(
            &self.env,
            &self.actor,
            &email_id(&input.account_id)?,
            thread.as_ref(),
            &token,
            limit,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::ListEmailDraftsResponse {
            drafts: page
                .items
                .iter()
                .map(email_draft)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_email_account(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::CreateEmailAccountRequest>,
    ) -> ServiceResult<telegram_wire::CreateEmailAccountResponse> {
        use crm_communications::EmailAddress;
        use telegram_wire::EmailAccountMode as M;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let mode = if input.mode == M::EMAIL_ACCOUNT_MODE_PERSONAL {
            AccountMode::Personal
        } else if input.mode == M::EMAIL_ACCOUNT_MODE_SHARED {
            AccountMode::Shared
        } else {
            return Err(email_error(crate::email_inbox::Error::Invalid));
        };
        let saved = crate::email_inbox::create_account(
            &self.env,
            &self.email_op(&key),
            crate::email_inbox::CreateAccount {
                id: email_id(&input.account_id)?,
                owner: ActorIdentity::try_new(input.owner_identity)
                    .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?,
                address: EmailAddress::try_new(&input.address)
                    .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?,
                mode,
                ingress_adapter: input
                    .ingress_adapter_identity
                    .map(ActorIdentity::try_new)
                    .transpose()
                    .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?,
                auto_case_queue_id: input.auto_case_queue_id,
            },
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::CreateEmailAccountResponse {
            account_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn configure_email_intake(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ConfigureEmailIntakeRequest>,
    ) -> ServiceResult<telegram_wire::ConfigureEmailIntakeResponse> {
        let input = req.to_owned_message();
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = crate::email_inbox::configure_intake(
            &self.env,
            &self.email_op(&key),
            crate::email_inbox::ConfigureIntake {
                account: email_id(&input.account_id)?,
                adapter: input
                    .ingress_adapter_identity
                    .map(ActorIdentity::try_new)
                    .transpose()
                    .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?,
                queue: input.auto_case_queue_id,
                expected: version.unwrap_or_default(),
            },
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::ConfigureEmailIntakeResponse {
            account_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_email_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::CreateEmailGrantRequest>,
    ) -> ServiceResult<telegram_wire::CreateEmailGrantResponse> {
        use telegram_wire::EmailGrantPermission as P;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let subject = grant_subject(input.subject.as_option())
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let permission = if input.permission == P::EMAIL_GRANT_PERMISSION_READ {
            GrantPermission::Read
        } else if input.permission == P::EMAIL_GRANT_PERMISSION_REPLY {
            GrantPermission::Reply
        } else {
            return Err(email_error(crate::email_inbox::Error::Invalid));
        };
        let saved = crate::email_inbox::create_grant(
            &self.env,
            &self.email_op(&key),
            crate::email_inbox::CreateGrant {
                id: GrantId::try_new(input.grant_id)
                    .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?,
                account: email_id(&input.account_id)?,
                subject,
                permission,
            },
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::CreateEmailGrantResponse {
            grant_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revoke_email_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::RevokeEmailGrantRequest>,
    ) -> ServiceResult<telegram_wire::RevokeEmailGrantResponse> {
        let input = req.to_owned_message();
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let id = GrantId::try_new(input.grant_id)
            .map_err(|_| email_error(crate::email_inbox::Error::Invalid))?;
        let saved = crate::email_inbox::revoke_grant(
            &self.env,
            &self.email_op(&key),
            &email_id(&input.account_id)?,
            &id,
            version.unwrap_or_default(),
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::RevokeEmailGrantResponse {
            grant_id: saved.resource_id.clone(),
            receipt: Some(self.email_receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_email_accounts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListEmailAccountsRequest>,
    ) -> ServiceResult<telegram_wire::ListEmailAccountsResponse> {
        let account = req.account_id.map(email_id).transpose()?;
        let page = crate::email_inbox::list_accounts(
            &self.env,
            &self.actor,
            req.manage,
            req.search,
            req.page.page_token,
            inbox_page_size(req.page.page_size)?,
            account.as_ref(),
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::ListEmailAccountsResponse {
            accounts: page
                .items
                .into_iter()
                .map(email_account)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_email_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::ListEmailGrantsRequest>,
    ) -> ServiceResult<telegram_wire::ListEmailGrantsResponse> {
        let page = crate::email_inbox::list_grants(
            &self.env,
            &self.actor,
            &email_id(req.account_id)?,
            req.page.page_token,
            inbox_page_size(req.page.page_size)?,
        )
        .await
        .map_err(email_error)?;
        RpcResponse::ok(telegram_wire::ListEmailGrantsResponse {
            grants: page
                .items
                .into_iter()
                .map(email_grant)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next_page_token.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_email_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, telegram_wire::GetEmailMutationReceiptRequest>,
    ) -> ServiceResult<telegram_wire::GetEmailMutationReceiptResponse> {
        let saved =
            crate::email_inbox::recover(&self.env, &self.actor, req.receipt_idempotency_key)
                .await
                .map_err(email_error)?;
        let Some(saved) = saved else {
            return RpcResponse::ok(telegram_wire::GetEmailMutationReceiptResponse::default());
        };
        RpcResponse::ok(telegram_wire::GetEmailMutationReceiptResponse {
            resource_id: saved.resource_id.clone(),
            confirmed_mutation: Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: saved.version().map_err(email_error)?,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
