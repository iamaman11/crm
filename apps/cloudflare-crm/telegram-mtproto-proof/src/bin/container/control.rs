//! Private, generation-fenced HTTP boundary. CRM policy is enforced by
//! the calling Worker; the Container has no business database access.
use super::AppState;
use axum::{
    Json,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use crm_telegram_mtproto_proof::{
    AuthProgress as NativeProgress, AuthState, ProofRuntime, ProviderError, ProviderHold,
    RecoveryCheckpoint, RecoveryOutcome as NativeRecoveryOutcome, ReplyIntent, SendReadiness,
    runtime_contract::{
        AuthPhase, AuthProgress, ControlMetadata, ControlRequest, ControlResponse, ControlResult,
        FailureCode, GENERATION_HEADER, MAX_PASSWORD_BYTES, REQUEST_ID_HEADER, RecoveryOutcome,
        RuntimeCommand, RuntimeSendOutcome, RuntimeStatus, VERSION_HEADER,
    },
};
use zeroize::Zeroizing;

fn metadata(headers: &HeaderMap) -> Result<ControlMetadata, StatusCode> {
    let value = |name| headers.get(name).and_then(|value| value.to_str().ok());
    ControlMetadata::from_headers(
        value(VERSION_HEADER).ok_or(StatusCode::BAD_REQUEST)?,
        value(GENERATION_HEADER).ok_or(StatusCode::BAD_REQUEST)?,
        value(REQUEST_ID_HEADER).ok_or(StatusCode::BAD_REQUEST)?,
    )
    .ok_or(StatusCode::BAD_REQUEST)
}

fn phase(value: AuthState) -> AuthPhase {
    match value {
        AuthState::New => AuthPhase::New,
        AuthState::Waiting { .. } => AuthPhase::Waiting,
        AuthState::PasswordRequired { .. } => AuthPhase::PasswordRequired,
        AuthState::Verified => AuthPhase::Verified,
        AuthState::Failed => AuthPhase::Failed,
        AuthState::ReauthRequired => AuthPhase::ReauthRequired,
        AuthState::Revoked => AuthPhase::Revoked,
    }
}

fn rejected(error: ProviderError) -> ControlResult {
    let (code, retry_after_seconds) = match error {
        ProviderError::ProviderHeld(ProviderHold::FloodWait { seconds }) => {
            (FailureCode::FloodWait, seconds)
        }
        ProviderError::ProviderHeld(ProviderHold::PeerFlood) => (FailureCode::PeerFlood, None),
        ProviderError::ReauthRequired
        | ProviderError::ProviderHeld(ProviderHold::ReauthRequired) => {
            (FailureCode::ReauthRequired, None)
        }
        ProviderError::InvalidConfiguration => (FailureCode::InvalidConfiguration, None),
        ProviderError::InvalidTransition => (FailureCode::InvalidTransition, None),
        ProviderError::AuthorizationFailed => (FailureCode::AuthorizationFailed, None),
        ProviderError::UnexpectedLoginToken => (FailureCode::UnexpectedLoginToken, None),
        ProviderError::IdentityMismatch => (FailureCode::IdentityMismatch, None),
        ProviderError::SessionStorage => (FailureCode::SessionStorage, None),
        ProviderError::ProviderRead => (FailureCode::ProviderRead, None),
        ProviderError::InvalidPrivatePeer => (FailureCode::InvalidPrivatePeer, None),
        ProviderError::InvalidReply => (FailureCode::InvalidReply, None),
        ProviderError::JournalUnconfirmed => (FailureCode::JournalUnconfirmed, None),
        ProviderError::RevocationUnconfirmed => (FailureCode::RevocationUnconfirmed, None),
        ProviderError::RecoveryCursorInvalid => (FailureCode::RecoveryCursorInvalid, None),
        ProviderError::RecoveryCheckpointAbsent => (FailureCode::RecoveryCheckpointAbsent, None),
        ProviderError::RecoveryGapActive => (FailureCode::RecoveryGapActive, None),
        ProviderError::RecoveryCommitUnconfirmed => (FailureCode::RecoveryCommitUnconfirmed, None),
        ProviderError::RecoveryPeerUnresolved => (FailureCode::RecoveryPeerUnresolved, None),
        ProviderError::UnexpectedPasswordChallenge => {
            (FailureCode::UnexpectedPasswordChallenge, None)
        }
        ProviderError::OwnerPasswordRejected => (FailureCode::OwnerPasswordRejected, None),
        ProviderError::InvalidOwnerPassword => (FailureCode::InvalidOwnerPassword, None),
        ProviderError::RunnerUnavailable => (FailureCode::RunnerUnavailable, None),
        ProviderError::UpdateStreamClosed => (FailureCode::UpdateStreamClosed, None),
        ProviderError::ClockInvalid => (FailureCode::ClockInvalid, None),
        ProviderError::UnresolvedSend => (FailureCode::UnresolvedSend, None),
    };
    ControlResult::Rejected {
        code,
        retry_after_seconds,
    }
}

fn progress(value: NativeProgress) -> ControlResult {
    let progress = match value {
        NativeProgress::OwnerConfirmation(challenge) => AuthProgress::Waiting {
            login_uri: challenge.uri().to_owned(),
            expires_at: challenge.expires_at(),
        },
        NativeProgress::PasswordRequired { expires_at } => {
            AuthProgress::PasswordRequired { expires_at }
        }
        NativeProgress::Verified { telegram_user_id } => {
            AuthProgress::Verified { telegram_user_id }
        }
    };
    ControlResult::Auth { progress }
}

fn auth_state(runtime: &ProofRuntime) -> ControlResult {
    let diagnostics = runtime.diagnostics();
    let progress = match diagnostics.auth {
        AuthState::New => AuthProgress::New,
        AuthState::Waiting { .. } => return rejected(ProviderError::InvalidTransition),
        AuthState::PasswordRequired { expires_at } => AuthProgress::PasswordRequired { expires_at },
        AuthState::Verified => {
            let Some(telegram_user_id) = diagnostics.telegram_user_id else {
                return rejected(ProviderError::IdentityMismatch);
            };
            AuthProgress::Verified { telegram_user_id }
        }
        AuthState::Failed => AuthProgress::Failed,
        AuthState::ReauthRequired => AuthProgress::ReauthRequired,
        AuthState::Revoked => AuthProgress::Revoked,
    };
    ControlResult::Auth { progress }
}

fn response(metadata: ControlMetadata, result: ControlResult) -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(ControlResponse::new(metadata, result)),
    )
}

async fn run(runtime: &mut ProofRuntime, mut request: ControlRequest) -> ControlResult {
    match request.command {
        RuntimeCommand::StartQr => runtime.begin_qr().await.map_or_else(rejected, progress),
        RuntimeCommand::PollQr => match runtime.poll_login_progress().await {
            Ok(Some(value)) => progress(value),
            Ok(None) => auth_state(runtime),
            Err(error) => rejected(error),
        },
        RuntimeCommand::InitializeRecovery => {
            let result = match runtime.checkpoint() {
                Ok(RecoveryCheckpoint::Absent) => runtime.initialize_recovery().await,
                Ok(RecoveryCheckpoint::Current(_)) => Ok(()),
                Ok(RecoveryCheckpoint::Gap) => Err(ProviderError::RecoveryGapActive),
                Err(error) => Err(error),
            };
            match result {
                Ok(()) => ControlResult::Recovery {
                    outcome: RecoveryOutcome::Initialized,
                },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::RecoverOnce => match runtime.recover_once().await {
            Ok(value) => ControlResult::Recovery {
                outcome: match value {
                    NativeRecoveryOutcome::CaughtUp => RecoveryOutcome::CaughtUp,
                    NativeRecoveryOutcome::More => RecoveryOutcome::More,
                    NativeRecoveryOutcome::SyncGap => RecoveryOutcome::SyncGap,
                },
            },
            Err(error) => rejected(error),
        },
        RuntimeCommand::Revoke => match runtime.revoke_in_place().await {
            Ok(()) => ControlResult::Auth {
                progress: AuthProgress::Revoked,
            },
            Err(error) => rejected(error),
        },
        RuntimeCommand::Status => {
            let diagnostics = runtime.diagnostics();
            ControlResult::Status {
                status: RuntimeStatus {
                    telegram_user_id: diagnostics.telegram_user_id,
                    auth_phase: phase(diagnostics.auth),
                    runner_alive: diagnostics.runner_alive,
                    send_ready: diagnostics.send == SendReadiness::Ready,
                },
            }
        }
        RuntimeCommand::ListMessages => {
            match runtime.messages_after(request.after, request.limit.unwrap_or(100)) {
                Ok((items, next_cursor, has_more, revision)) => ControlResult::Messages {
                    items,
                    next_cursor,
                    has_more,
                    revision,
                },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::AcknowledgeMessages => {
            let Some(through) = request.after else {
                return rejected(ProviderError::InvalidReply);
            };
            match runtime.acknowledge_messages(through) {
                Ok(()) => ControlResult::MessagesAcknowledged { through },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::ListAcceptedReplies => {
            match runtime.accepted_replies(request.limit.unwrap_or(100)) {
                Ok(receipts) => ControlResult::AcceptedReplies { receipts },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::AcknowledgeReplies => {
            match runtime.acknowledge_replies(&request.accepted_replies) {
                Ok(()) => ControlResult::RepliesAcknowledged {
                    receipts: std::mem::take(&mut request.accepted_replies),
                },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::SendReply => {
            let peer_user_id = request.peer_user_id.unwrap_or_default();
            let inbound_message_id = request.inbound_message_id.unwrap_or_default();
            let random_id = request.random_id.unwrap_or_default();
            let Some(text) = request.text.take() else {
                return rejected(ProviderError::InvalidReply);
            };
            let intent = match ReplyIntent::new(
                peer_user_id,
                inbound_message_id,
                random_id,
                Zeroizing::new(text),
            ) {
                Ok(intent) => intent,
                Err(error) => return rejected(error),
            };
            match runtime.send_reply(intent).await {
                Ok(outcome) => ControlResult::SendOutcome {
                    random_id,
                    outcome: runtime_send_outcome(outcome),
                },
                Err(error) => rejected(error),
            }
        }
        RuntimeCommand::GetReplyOutcome => {
            let random_id = request.random_id.unwrap_or_default();
            if random_id == 0 {
                return rejected(ProviderError::InvalidReply);
            }
            match runtime.outcome(random_id) {
                Ok(outcome) => ControlResult::ReplyOutcome {
                    random_id,
                    outcome: outcome.map(runtime_send_outcome),
                },
                Err(error) => rejected(error),
            }
        }
    }
}

fn runtime_send_outcome(outcome: crm_telegram_mtproto_proof::SendOutcome) -> RuntimeSendOutcome {
    match outcome {
        crm_telegram_mtproto_proof::SendOutcome::Accepted { message_id } => {
            RuntimeSendOutcome::Accepted { message_id }
        }
        crm_telegram_mtproto_proof::SendOutcome::Unknown => RuntimeSendOutcome::Unknown,
        crm_telegram_mtproto_proof::SendOutcome::Held(hold) => {
            let (code, retry_after_seconds) = match hold {
                ProviderHold::FloodWait { seconds } => (FailureCode::FloodWait, seconds),
                ProviderHold::PeerFlood => (FailureCode::PeerFlood, None),
                ProviderHold::ReauthRequired => (FailureCode::ReauthRequired, None),
            };
            RuntimeSendOutcome::Held {
                code,
                retry_after_seconds,
            }
        }
    }
}

pub(super) async fn execute(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<ControlRequest>,
) -> Result<impl IntoResponse, StatusCode> {
    let metadata = metadata(&headers)?;
    let runtime = state.runtime.ok_or(StatusCode::NOT_FOUND)?;
    let mut runtime = runtime
        .try_lock()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    if runtime.diagnostics().generation != metadata.generation {
        return Err(StatusCode::CONFLICT);
    }
    let result = run(&mut runtime, request).await;
    Ok(response(metadata, result))
}

pub(super) async fn complete_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<impl IntoResponse, StatusCode> {
    // Own and clear the password before any fallible validation or await.
    let password = Zeroizing::new(body.to_vec());
    if let Ok(mut raw) = body.try_into_mut() {
        raw.as_mut().fill(0);
    }
    let metadata = metadata(&headers)?;
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        != Some("application/octet-stream")
    {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
    if password.is_empty() || password.len() > MAX_PASSWORD_BYTES {
        return Err(StatusCode::BAD_REQUEST);
    }
    let runtime = state.runtime.ok_or(StatusCode::NOT_FOUND)?;
    let mut runtime = runtime
        .try_lock()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
    if runtime.diagnostics().generation != metadata.generation {
        return Err(StatusCode::CONFLICT);
    }
    let result = runtime
        .complete_owner_password(password)
        .await
        .map_or_else(rejected, progress);
    Ok(response(metadata, result))
}
