use crate::{ProviderError, ProviderHold, reply::SendGate};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use grammers_client::{Client, SignInError, client::PasswordToken, peer::Peer};
use grammers_mtsender::{
    ConnectionParams, InvocationError, NoRetries, SenderPool, SenderPoolRunner,
};
use grammers_session::{
    Session,
    types::{PeerId, PeerInfo},
    updates::UpdatesLike,
};
use grammers_tl_types as tl;
use std::{error::Error, sync::Arc};
use tokio::sync::mpsc::Receiver;
use zeroize::{Zeroize, Zeroizing};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    New,
    Waiting { expires_at: i64 },
    PasswordRequired { expires_at: i64 },
    Verified,
    Failed,
    ReauthRequired,
    Revoked,
}

/// Ephemeral owner-only credential. Intentionally not Debug, Clone or Serialize.
pub struct LoginChallenge {
    uri: Arc<Zeroizing<String>>,
    expires_at: i64,
}

impl LoginChallenge {
    pub fn uri(&self) -> &str {
        self.uri.as_str()
    }

    pub fn expires_at(&self) -> i64 {
        self.expires_at
    }

    fn duplicate(&self) -> Self {
        Self {
            uri: Arc::clone(&self.uri),
            expires_at: self.expires_at,
        }
    }
}

pub enum AuthProgress {
    OwnerConfirmation(LoginChallenge),
    PasswordRequired { expires_at: i64 },
    Verified { telegram_user_id: i64 },
}

pub(crate) trait IdentitySession: Session {
    fn bind_telegram_identity(&self, telegram_user_id: i64) -> Result<(), ProviderError>;
}

/// One native sender pool, one session, one update receiver and one
/// identity-verified Telegram account with multiple private conversations.
pub struct NativeTransport<S: Session> {
    pub(crate) client: Client,
    pub(crate) session: Arc<S>,
    api_id: i32,
    api_hash: Zeroizing<String>,
    pub(crate) allow_qr: bool,
    pub(crate) account_id: Option<PeerId>,
    pub(crate) phase: Phase,
    pub(crate) send_gate: SendGate,
    pub(crate) recovery_ready: bool,
    current_challenge: Option<LoginChallenge>,
}

impl<S: IdentitySession> NativeTransport<S>
where
    S::Error: Error + Send + Sync + 'static,
{
    pub(crate) fn new(
        session: Arc<S>,
        api_id: i32,
        api_hash: Zeroizing<String>,
        expected_account_id: Option<i64>,
        allow_qr: bool,
    ) -> Result<(Self, SenderPoolRunner, Receiver<UpdatesLike>), ProviderError> {
        if api_id <= 0
            || api_hash.len() != 32
            || !api_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            || expected_account_id.is_some_and(|id| id <= 0 || PeerId::user(id).is_none())
        {
            return Err(ProviderError::InvalidConfiguration);
        }
        let account_id = expected_account_id
            .map(|id| PeerId::user(id).ok_or(ProviderError::InvalidConfiguration))
            .transpose()?;
        let proxy_url = match std::env::var("CRM_TELEGRAM_SOCKS5_PROXY") {
            Ok(proxy) if proxy == "socks5://127.0.0.1:1080" => Some(proxy),
            Ok(_) | Err(std::env::VarError::NotUnicode(_)) => {
                return Err(ProviderError::InvalidConfiguration);
            }
            Err(std::env::VarError::NotPresent) => None,
        };
        let SenderPool {
            handle,
            runner,
            updates,
        } = SenderPool::with_configuration(
            Arc::clone(&session),
            api_id,
            ConnectionParams {
                retry_policy: Box::new(NoRetries),
                proxy_url,
                ..ConnectionParams::default()
            },
        );
        let client = Client::new(handle);
        Ok((
            Self {
                client,
                session,
                api_id,
                api_hash,
                allow_qr,
                account_id,
                phase: Phase::New,
                send_gate: SendGate::Ready,
                recovery_ready: false,
                current_challenge: None,
            },
            runner,
            updates,
        ))
    }

    /// The caller must drive the runner and retain the same update receiver.
    /// A repeated start reuses a live challenge; only acceptance or expiry
    /// permits a second export.
    pub async fn begin_qr(&mut self, now: i64) -> Result<AuthProgress, ProviderError> {
        if now <= 0 {
            return Err(ProviderError::InvalidTransition);
        }
        // A connected account never exports another QR. Returning the already
        // verified identity makes repeated connect actions harmless.
        if self.phase == Phase::Verified {
            let telegram_user_id = self
                .account_id
                .and_then(|account| account.bare_id())
                .ok_or(ProviderError::IdentityMismatch)?;
            return Ok(AuthProgress::Verified { telegram_user_id });
        }
        if !self.allow_qr {
            return Err(ProviderError::InvalidTransition);
        }
        match self.phase {
            Phase::New => {}
            Phase::Waiting { expires_at } if now < expires_at => {
                return self
                    .current_login_challenge(now)
                    .map(AuthProgress::OwnerConfirmation)
                    .ok_or(ProviderError::InvalidTransition);
            }
            Phase::Waiting { .. } => {
                return self
                    .on_expiry(now)
                    .await?
                    .ok_or(ProviderError::InvalidTransition);
            }
            Phase::PasswordRequired { expires_at } if now >= expires_at => {
                self.phase = Phase::New;
            }
            Phase::Failed => {
                self.phase = Phase::New;
            }
            _ => return Err(ProviderError::InvalidTransition),
        }
        self.phase = Phase::Failed;
        if self
            .client
            .is_authorized()
            .await
            .map_err(|_| ProviderError::AuthorizationFailed)?
        {
            return self.complete_identity().await;
        }
        self.export_step(now).await
    }

    pub(crate) fn current_login_challenge(&self, now: i64) -> Option<LoginChallenge> {
        if !matches!(self.phase, Phase::Waiting { expires_at } if now > 0 && now < expires_at) {
            return None;
        }
        self.current_challenge
            .as_ref()
            .map(LoginChallenge::duplicate)
    }

    /// Restore a previously authorized session without issuing a new QR.
    /// Unauthorized or revoked sessions require a new explicit owner attempt.
    pub async fn resume_existing(&mut self) -> Result<AuthProgress, ProviderError> {
        if self.phase != Phase::New || self.allow_qr {
            return Err(ProviderError::InvalidTransition);
        }
        self.phase = Phase::Failed;
        if !self
            .client
            .is_authorized()
            .await
            .map_err(|error| self.provider_error(&error, ProviderError::AuthorizationFailed))?
        {
            // A persisted but never bound session is an interrupted initial
            // login, not a revoked working account. Require a fresh owner QR.
            if self.account_id.is_none() {
                self.allow_qr = true;
                self.phase = Phase::New;
            } else {
                self.phase = Phase::ReauthRequired;
            }
            return Err(ProviderError::ReauthRequired);
        }
        self.complete_identity().await
    }

    /// Observe the batch without consuming or discarding it. The caller must
    /// preserve all ordinary updates for durable catch-up.
    pub async fn on_update(
        &mut self,
        batch: &UpdatesLike,
        now: i64,
    ) -> Result<Option<AuthProgress>, ProviderError> {
        if !matches!(self.phase, Phase::Waiting { .. }) || !login_token_present(batch) {
            return Ok(None);
        }
        self.export_step(now).await.map(Some)
    }

    pub async fn on_expiry(&mut self, now: i64) -> Result<Option<AuthProgress>, ProviderError> {
        match self.phase {
            Phase::Waiting { expires_at } if now >= expires_at => {
                self.export_step(now).await.map(Some)
            }
            Phase::Waiting { .. } => Ok(None),
            _ => Err(ProviderError::InvalidTransition),
        }
    }

    async fn export_step(&mut self, now: i64) -> Result<AuthProgress, ProviderError> {
        self.current_challenge = None;
        self.phase = Phase::Failed;
        let mut request = tl::functions::auth::ExportLoginToken {
            api_id: self.api_id,
            api_hash: self.api_hash.to_string(),
            except_ids: Vec::new(),
        };
        let response = self.client.invoke(&request).await;
        request.api_hash.zeroize();
        let response = match response {
            Ok(value) => value,
            Err(error) if error.is("SESSION_PASSWORD_NEEDED") => {
                return self.password_required(now);
            }
            Err(_) => return Err(ProviderError::AuthorizationFailed),
        };
        self.resolve_token(response, now).await
    }

    async fn resolve_token(
        &mut self,
        response: tl::enums::auth::LoginToken,
        now: i64,
    ) -> Result<AuthProgress, ProviderError> {
        use tl::enums::auth::LoginToken;
        match response {
            LoginToken::Token(token) => {
                let token_bytes = Zeroizing::new(token.token);
                let challenge = make_challenge(&token_bytes, i64::from(token.expires), now)?;
                self.phase = Phase::Waiting {
                    expires_at: challenge.expires_at,
                };
                self.current_challenge = Some(challenge.duplicate());
                Ok(AuthProgress::OwnerConfirmation(challenge))
            }
            LoginToken::Success(_) => self.complete_identity().await,
            LoginToken::MigrateTo(migration) => {
                // importLoginToken is exclusively the provider's migration path.
                let mut request = tl::functions::auth::ImportLoginToken {
                    token: migration.token,
                };
                let response = self.client.invoke_in_dc(migration.dc_id, &request).await;
                request.token.zeroize();
                match response {
                    Ok(LoginToken::Success(_)) => {
                        self.persist_home_dc(migration.dc_id).await?;
                        self.complete_identity().await
                    }
                    Err(error) if error.is("SESSION_PASSWORD_NEEDED") => {
                        self.persist_home_dc(migration.dc_id).await?;
                        self.password_required(now)
                    }
                    Ok(_) => Err(ProviderError::UnexpectedLoginToken),
                    Err(_) => Err(ProviderError::AuthorizationFailed),
                }
            }
        }
    }

    async fn persist_home_dc(&self, dc_id: i32) -> Result<(), ProviderError> {
        self.session
            .set_home_dc_id(dc_id)
            .await
            .map_err(|_| ProviderError::SessionStorage)
    }

    fn password_required(&mut self, now: i64) -> Result<AuthProgress, ProviderError> {
        if !self.allow_qr || now <= 0 {
            return Err(ProviderError::InvalidTransition);
        }
        let expires_at = now
            .checked_add(120)
            .ok_or(ProviderError::InvalidTransition)?;
        self.current_challenge = None;
        self.phase = Phase::PasswordRequired { expires_at };
        Ok(AuthProgress::PasswordRequired { expires_at })
    }

    /// One owner-initiated password attempt after the QR authorization asks
    /// for 2FA. No reusable token, hint, password logging or HTTP form.
    pub(crate) async fn complete_owner_password(
        &mut self,
        now: i64,
        password: Zeroizing<Vec<u8>>,
    ) -> Result<AuthProgress, ProviderError> {
        let password_phase = self.phase;
        require_password_attempt(password_phase, now, &password)?;
        // A dropped future, rejection or uncertain result is fail-closed.
        self.phase = Phase::Failed;
        let info: tl::types::account::Password = self
            .client
            .invoke(&tl::functions::account::GetPassword {})
            .await
            .map_err(|_| ProviderError::AuthorizationFailed)?
            .into();
        if !info.has_password
            || info.current_algo.is_none()
            || info.srp_id.is_none()
            || info.srp_b.as_ref().is_none_or(|value| value.is_empty())
            || info.secure_random.is_empty()
        {
            return Err(ProviderError::UnexpectedPasswordChallenge);
        }
        // SRP and parameter verification belong to the pinned Grammers client.
        let result = self
            .client
            .check_password(PasswordToken::new(info), password.as_slice())
            .await;
        drop(password);
        match result {
            Ok(user) => {
                if self
                    .account_id
                    .is_some_and(|expected| user.id() != expected)
                    || user.is_bot()
                    || user.deleted()
                {
                    return Err(ProviderError::IdentityMismatch);
                }
                self.complete_identity().await
            }
            Err(SignInError::InvalidPassword(_)) => {
                self.phase = retry_phase_after_invalid_password(password_phase, now);
                Err(ProviderError::OwnerPasswordRejected)
            }
            Err(_) => Err(ProviderError::AuthorizationFailed),
        }
    }

    async fn complete_identity(&mut self) -> Result<AuthProgress, ProviderError> {
        let user = self
            .client
            .get_me()
            .await
            .map_err(|error| self.provider_error(&error, ProviderError::AuthorizationFailed))?;
        if self
            .account_id
            .is_some_and(|expected| user.id() != expected)
            || user.is_bot()
            || user.deleted()
        {
            return Err(ProviderError::IdentityMismatch);
        }
        let telegram_user_id = user.id().bare_id().ok_or(ProviderError::IdentityMismatch)?;
        self.session.bind_telegram_identity(telegram_user_id)?;
        self.account_id = Some(user.id());
        self.session
            .cache_peer(PeerInfo::from(&Peer::User(user)))
            .await
            .map_err(|_| ProviderError::SessionStorage)?;
        // Once the owner identity is bound, this session must resume from R2;
        // it must never be treated as an unbound QR bootstrap again.
        self.allow_qr = false;
        self.current_challenge = None;
        self.phase = Phase::Verified;
        Ok(AuthProgress::Verified { telegram_user_id })
    }

    pub(crate) fn provider_error(
        &mut self,
        error: &InvocationError,
        fallback: ProviderError,
    ) -> ProviderError {
        match ProviderHold::from_error(error) {
            Some(ProviderHold::ReauthRequired) => {
                self.current_challenge = None;
                self.phase = Phase::ReauthRequired;
                self.recovery_ready = false;
                ProviderError::ReauthRequired
            }
            Some(hold) => ProviderError::ProviderHeld(hold),
            None => fallback,
        }
    }

    pub(crate) async fn verify_current_account(&mut self) -> Result<(), ProviderError> {
        if self.phase == Phase::ReauthRequired {
            return Err(ProviderError::ReauthRequired);
        }
        // A temporary get_me failure does not invalidate a previously bound
        // session. Reverify that same identity, never export a new QR.
        if self.phase != Phase::Verified
            && !(self.phase == Phase::Failed && self.account_id.is_some() && !self.allow_qr)
        {
            return Err(ProviderError::InvalidTransition);
        }
        // A provider error or a different identity must not leave the transport
        // available for a subsequent write without re-verification.
        self.phase = Phase::Failed;
        self.complete_identity().await?;
        Ok(())
    }

    pub(crate) async fn revoke_provider(&mut self) -> Result<(), ProviderError> {
        self.verify_current_account().await?;
        self.phase = Phase::Failed;
        self.client
            .sign_out()
            .await
            .map_err(|error| revocation_error(&error))?;
        self.phase = Phase::Revoked;
        // The storage owner must durably invalidate/remove this session.
        Ok(())
    }

    pub fn disconnect(&self) {
        self.client.disconnect();
    }
}

fn revocation_error(error: &InvocationError) -> ProviderError {
    if ProviderHold::from_error(error) == Some(ProviderHold::ReauthRequired) {
        ProviderError::ReauthRequired
    } else {
        ProviderError::RevocationUnconfirmed
    }
}

fn retry_phase_after_invalid_password(phase: Phase, now: i64) -> Phase {
    match phase {
        Phase::PasswordRequired { expires_at } if now > 0 && now < expires_at => {
            Phase::PasswordRequired { expires_at }
        }
        _ => Phase::Failed,
    }
}

fn require_password_attempt(phase: Phase, now: i64, password: &[u8]) -> Result<(), ProviderError> {
    match phase {
        Phase::PasswordRequired { expires_at } if now > 0 && now < expires_at => {}
        _ => return Err(ProviderError::InvalidTransition),
    }
    if password.is_empty() || password.len() > 4096 {
        return Err(ProviderError::InvalidOwnerPassword);
    }
    Ok(())
}

fn make_challenge(
    token: &[u8],
    expires_at: i64,
    now: i64,
) -> Result<LoginChallenge, ProviderError> {
    if token.is_empty() || now <= 0 || expires_at <= now {
        return Err(ProviderError::UnexpectedLoginToken);
    }
    let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(token));
    Ok(LoginChallenge {
        uri: Arc::new(Zeroizing::new(format!(
            "tg://login?token={}",
            encoded.as_str()
        ))),
        expires_at,
    })
}

pub fn login_token_present(batch: &UpdatesLike) -> bool {
    use tl::enums::{Update, Updates};
    let UpdatesLike::Updates(updates) = batch else {
        return false;
    };
    match updates {
        Updates::UpdateShort(short) => matches!(short.update, Update::LoginToken),
        Updates::Updates(container) => container
            .updates
            .iter()
            .any(|update| matches!(update, Update::LoginToken)),
        Updates::Combined(container) => container
            .updates
            .iter()
            .any(|update| matches!(update, Update::LoginToken)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_confirmed_revocation_is_distinct_from_unknown_logout() {
        let rpc = |code, name: &str| {
            InvocationError::Rpc(grammers_mtsender::RpcError {
                code,
                name: name.into(),
                value: None,
                caused_by: None,
            })
        };
        assert_eq!(
            revocation_error(&rpc(401, "SESSION_REVOKED")),
            ProviderError::ReauthRequired
        );
        assert_eq!(
            revocation_error(&rpc(500, "INTERNAL")),
            ProviderError::RevocationUnconfirmed
        );
        assert_eq!(
            revocation_error(&rpc(420, "FLOOD_WAIT")),
            ProviderError::RevocationUnconfirmed
        );
    }

    #[test]
    fn owner_password_is_only_allowed_in_live_one_shot_challenge() {
        let phase = Phase::PasswordRequired { expires_at: 120 };
        assert!(require_password_attempt(phase, 119, b"fixture").is_ok());
        assert!(require_password_attempt(phase, 120, b"fixture").is_err());
        assert!(require_password_attempt(phase, 0, b"fixture").is_err());
        assert!(require_password_attempt(phase, 119, b"").is_err());
        assert!(require_password_attempt(Phase::New, 119, b"fixture").is_err());
        assert!(require_password_attempt(Phase::Verified, 119, b"fixture").is_err());
        assert!(require_password_attempt(Phase::Failed, 119, b"fixture").is_err());
    }

    #[test]
    fn rejected_password_keeps_the_live_two_factor_challenge_retryable() {
        let phase = Phase::PasswordRequired { expires_at: 120 };
        assert_eq!(
            retry_phase_after_invalid_password(phase, 119),
            Phase::PasswordRequired { expires_at: 120 }
        );
        assert_eq!(
            retry_phase_after_invalid_password(phase, 120),
            Phase::Failed
        );
        assert_eq!(
            retry_phase_after_invalid_password(Phase::Failed, 119),
            Phase::Failed
        );
    }

    #[test]
    fn token_uri_uses_base64url_without_padding_and_has_provider_expiry() {
        let challenge = make_challenge(&[251, 255], 150, 100).unwrap();
        assert_eq!(challenge.uri(), "tg://login?token=-_8");
        assert_eq!(challenge.expires_at(), 150);
    }

    #[test]
    fn repeated_challenge_shares_the_ephemeral_secret() {
        let challenge = make_challenge(&[1, 2, 3], 150, 100).unwrap();
        let repeated = challenge.duplicate();
        assert!(Arc::ptr_eq(&challenge.uri, &repeated.uri));
        assert_eq!(challenge.uri(), repeated.uri());
        assert_eq!(challenge.expires_at(), repeated.expires_at());
    }

    #[test]
    fn empty_or_expired_token_cannot_be_presented() {
        assert!(make_challenge(&[], 150, 100).is_err());
        assert!(make_challenge(&[1], 100, 100).is_err());
        assert!(make_challenge(&[1], 99, 100).is_err());
    }

    #[test]
    fn short_login_token_notification_is_recognized_without_consuming_batch() {
        let batch = UpdatesLike::Updates(tl::enums::Updates::UpdateShort(tl::types::UpdateShort {
            update: tl::enums::Update::LoginToken,
            date: 100,
        }));
        assert!(login_token_present(&batch));
        assert!(login_token_present(&batch));
        assert!(!login_token_present(&UpdatesLike::MalformedUpdates));
    }
}
