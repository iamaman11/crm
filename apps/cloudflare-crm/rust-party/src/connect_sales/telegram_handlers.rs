//! Connect boundary for Telegram account management and persistent MTProto authorization.
//! Tenant and human identity come only from the verified Access actor.
//! The domain owner remains crm-communications; Runtime is a private transport.
use super::*;
use crate::telegram_runtime_contract::{
    AuthPhase, AuthProgress, ControlMetadata, ControlResult, FailureCode,
};
use crm_communications::{
    AccountAssignment, AccountMode, ActorIdentity, GrantId, GrantPermission, GrantSubject,
    TeamReference, TelegramAccountId, TelegramUserId,
};

fn owner_error(error: telegram_accounts::OwnerConnectionError) -> ConnectError {
    use telegram_accounts::OwnerConnectionError as E;
    match error {
        E::NotAuthorized | E::IdentityMismatch => {
            ConnectError::permission_denied("TELEGRAM_NOT_AUTHORIZED")
        }
        E::InvalidAccount | E::InvalidInput => {
            ConnectError::invalid_argument("TELEGRAM_INPUT_INVALID")
        }
        E::InvalidState => ConnectError::invalid_argument("TELEGRAM_STATE_CONFLICT"),
        E::VersionConflict => ConnectError::invalid_argument("TELEGRAM_VERSION_CONFLICT"),
        E::Storage | E::CommitUnconfirmed | E::Runtime(_) => {
            ConnectError::unavailable("TELEGRAM_OPERATION_UNAVAILABLE")
        }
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
    })
}

fn timestamp_seconds(value: i64) -> Option<Timestamp> {
    (value >= 0).then_some(Timestamp {
        seconds: value,
        nanos: 0,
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
        owner_identity: item.owner_identity.clone(),
        expected_telegram_user_id: item
            .expected_user
            .as_deref()
            .and_then(|v| v.parse().ok())
            .into(),
        telegram_user_id: item
            .telegram_user_id
            .as_deref()
            .and_then(|v| v.parse().ok())
            .into(),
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
        ControlResult::Recovery { .. } => {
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
        original_request_id: Some(value.original_request_id.clone()).into(),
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
        original_request_id: Some(operation_id.to_owned()).into(),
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
        let assignment = account_assignment(input.personal_assignment.as_ref())?;
        let saved = telegram_accounts::start_account(
            &self.env,
            &self.actor,
            telegram_accounts::StartAccount {
                account_id: id.clone(),
                owner,
                mode,
                assignment,
                expected_user,
            },
            &self.request_id,
            &key,
        )
        .await
        .map_err(owner_error)?;
        let snapshot = telegram_accounts::account_snapshot(&self.env, &self.actor, id.as_str())
            .await
            .map_err(owner_error)?;
        Ok(RpcResponse::ok(
            telegram_wire::CreateTelegramAccountResponse {
                account: Some(account(&snapshot)?).into(),
                receipt: Some(receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            },
        ))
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
        Ok(RpcResponse::ok(
            telegram_wire::StartOwnerConnectionResponse {
                account: Some(account(&snapshot)?).into(),
                login_uri: projection.login_uri.into(),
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
            },
        ))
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
        Ok(RpcResponse::ok(
            telegram_wire::PollOwnerConnectionResponse {
                account: Some(account(&snapshot)?).into(),
                login_uri: projection.login_uri.into(),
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
            },
        ))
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
        Ok(RpcResponse::ok(
            telegram_wire::CompleteAccountPasswordResponse {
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
            },
        ))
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
            return Ok(RpcResponse::ok(
                telegram_wire::ConfirmAccountConnectionResponse {
                    account: Some(account(&snapshot)?).into(),
                    changed: false,
                    connection_phase: projection.phase.into(),
                    failure_code: projection
                        .failure_code
                        .unwrap_or_else(|| "telegram_identity_not_verified".to_owned()),
                    ..Default::default()
                },
            ));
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
        Ok(RpcResponse::ok(
            telegram_wire::ConfirmAccountConnectionResponse {
                account: Some(account(&snapshot)?).into(),
                receipt: Some(receipt(&saved, &self.request_id)).into(),
                changed: true,
                connection_phase:
                    telegram_wire::TelegramConnectionPhase::TELEGRAM_CONNECTION_PHASE_VERIFIED
                        .into(),
                ..Default::default()
            },
        ))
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
        Ok(RpcResponse::ok(
            telegram_wire::GetAccountConnectionStatusResponse {
                account: Some(account(&snapshot)?).into(),
                connection_phase: projection.phase.into(),
                failure_code: projection.failure_code.unwrap_or_default(),
                ..Default::default()
            },
        ))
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
        let subject = grant_subject(input.subject.as_ref())?;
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
        Ok(RpcResponse::ok(telegram_wire::SetAccountGrantResponse {
            grant: Some(grant(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            ..Default::default()
        }))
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
        Ok(RpcResponse::ok(telegram_wire::RevokeAccountGrantResponse {
            grant: Some(grant(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            ..Default::default()
        }))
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
        Ok(RpcResponse::ok(telegram_wire::DisconnectAccountResponse {
            account: Some(account(&snapshot)?).into(),
            receipt: Some(receipt(&saved.receipt, &self.request_id)).into(),
            local_access_revoked: snapshot.status == "revocation_pending"
                || snapshot.status == "revoked",
            provider_logout_confirmed: saved.state == telegram_accounts::DisconnectState::Revoked,
            ..Default::default()
        }))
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
        Ok(RpcResponse::ok(
            telegram_wire::ListAccessibleAccountsResponse {
                accounts,
                page_info: Some(core_v2::PageInfo {
                    next_page_token: next.unwrap_or_default(),
                    ..Default::default()
                })
                .into(),
                ..Default::default()
            },
        ))
    }
}
