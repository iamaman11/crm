use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use std::fmt;
use zeroize::Zeroize;

const MAX_ACTOR_IDENTITY_BYTES: usize = 256;
const MAX_SESSION_LEASE_OWNER_BYTES: usize = 128;
const MAX_IDEMPOTENCY_KEY_BYTES: usize = 120;
const MAX_ENCRYPTED_BODY_BYTES: usize = 65_536;
const TELEGRAM_TEXT_LIMIT_UTF16: usize = 4_096;

fn invalid(code: &'static str, field: &'static str, message: impl Into<String>) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "The Telegram Communications value is invalid.",
    )
    .with_internal_reference(format!("{field}: {}", message.into()))
}

fn conflict(code: &'static str, message: impl Into<String>) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "The Telegram Communications state changed before this operation could be applied.",
    )
    .with_internal_reference(message)
}

fn code_for_time(field: &'static str) -> &'static str {
    match field {
        "occurred_at_unix_nanos" => "COMMUNICATIONS_TIME_INVALID",
        _ => "COMMUNICATIONS_TIMESTAMP_INVALID",
    }
}

fn validate_time(field: &'static str, value: i64) -> Result<(), SdkError> {
    if value < 0 {
        return Err(invalid(
            code_for_time(field),
            field,
            "timestamp must be non-negative",
        ));
    }
    Ok(())
}

fn next_version(value: i64, code: &'static str) -> Result<i64, SdkError> {
    value
        .checked_add(1)
        .filter(|next| *next > 0)
        .ok_or_else(|| conflict(code, "version overflow"))
}

macro_rules! record_id {
    ($name:ident, $code:literal, $field:literal) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
            pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
                let value = value.into();
                if value.trim() != value {
                    return Err(invalid(
                        $code,
                        $field,
                        "identifier must not have surrounding whitespace",
                    ));
                }
                RecordId::try_new(value.clone())
                    .map_err(|error| invalid($code, $field, error.to_string()))?;
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }
    };
}

record_id!(TenantId, "COMMUNICATIONS_TENANT_ID_INVALID", "tenant_id");
record_id!(
    TelegramAccountId,
    "COMMUNICATIONS_ACCOUNT_ID_INVALID",
    "account_id"
);
record_id!(
    ConversationId,
    "COMMUNICATIONS_CONVERSATION_ID_INVALID",
    "conversation_id"
);
record_id!(MessageId, "COMMUNICATIONS_MESSAGE_ID_INVALID", "message_id");
record_id!(OutboxId, "COMMUNICATIONS_OUTBOX_ID_INVALID", "outbox_id");
record_id!(GrantId, "COMMUNICATIONS_GRANT_ID_INVALID", "grant_id");
record_id!(
    ReplyPermitId,
    "COMMUNICATIONS_REPLY_PERMIT_ID_INVALID",
    "reply_permit_id"
);
record_id!(
    TeamReference,
    "COMMUNICATIONS_TEAM_REFERENCE_INVALID",
    "team_id"
);
record_id!(
    PartyReference,
    "COMMUNICATIONS_PARTY_REFERENCE_INVALID",
    "party_id"
);
record_id!(
    ContactPointReference,
    "COMMUNICATIONS_CONTACT_POINT_REFERENCE_INVALID",
    "contact_point_id"
);
record_id!(
    SessionReference,
    "COMMUNICATIONS_SESSION_REFERENCE_INVALID",
    "session_ref"
);

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ActorIdentity(String);

impl ActorIdentity {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        if value.trim() != value
            || value.is_empty()
            || value.len() > MAX_ACTOR_IDENTITY_BYTES
            || value.chars().any(char::is_control)
            || value.starts_with("service:")
        {
            return Err(invalid(
                "COMMUNICATIONS_ACTOR_IDENTITY_INVALID",
                "actor_identity",
                "a CRM human identity is required; service principals cannot author replies",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TelegramUserId(i64);

impl TelegramUserId {
    pub fn try_new(value: i64) -> Result<Self, SdkError> {
        if value <= 0 {
            return Err(invalid(
                "COMMUNICATIONS_TELEGRAM_USER_ID_INVALID",
                "telegram_user_id",
                "Telegram user ID must be positive",
            ));
        }
        Ok(Self(value))
    }

    pub const fn get(self) -> i64 {
        self.0
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountMode {
    Shared,
    Personal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum AccountAssignment {
    Employee(ActorIdentity),
    Team(TeamReference),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    PendingQr,
    PendingIdentityReview,
    Active,
    SyncGap,
    ReauthRequired,
    RevocationPending,
    Revoked,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SessionLeaseOwner(String);

impl SessionLeaseOwner {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        if value.trim() != value
            || value.is_empty()
            || value.len() > MAX_SESSION_LEASE_OWNER_BYTES
            || value.chars().any(char::is_control)
        {
            return Err(invalid(
                "COMMUNICATIONS_SESSION_LEASE_OWNER_INVALID",
                "session_lease_owner",
                "a non-empty opaque runtime owner identity is required",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Fenced ownership proof for the long-lived MTProto session of one account.
/// The account row remains authoritative; D1 rechecks this owner and generation
/// atomically when an outbox item is claimed and immediately before sending.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelegramSessionLease {
    account_id: TelegramAccountId,
    owner: SessionLeaseOwner,
    generation: i64,
    expires_at_unix_nanos: i64,
}

impl TelegramSessionLease {
    pub fn try_new(
        account_id: TelegramAccountId,
        owner: SessionLeaseOwner,
        generation: i64,
        expires_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        if generation <= 0 {
            return Err(invalid(
                "COMMUNICATIONS_SESSION_LEASE_GENERATION_INVALID",
                "session_lease_generation",
                "session lease generation must be positive",
            ));
        }
        validate_time("session_lease_expires_at_unix_nanos", expires_at_unix_nanos)?;
        Ok(Self {
            account_id,
            owner,
            generation,
            expires_at_unix_nanos,
        })
    }

    pub fn is_active_for(&self, account_id: &TelegramAccountId, now_unix_nanos: i64) -> bool {
        &self.account_id == account_id && self.expires_at_unix_nanos > now_unix_nanos
    }

    pub fn owner(&self) -> &SessionLeaseOwner {
        &self.owner
    }

    pub const fn generation(&self) -> i64 {
        self.generation
    }

    pub const fn expires_at_unix_nanos(&self) -> i64 {
        self.expires_at_unix_nanos
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateTelegramAccount {
    pub tenant_id: TenantId,
    pub account_id: TelegramAccountId,
    pub owner_identity: ActorIdentity,
    pub expected_telegram_user_id: Option<TelegramUserId>,
    pub mode: AccountMode,
    pub assignment: Option<AccountAssignment>,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TelegramAccount {
    tenant_id: TenantId,
    account_id: TelegramAccountId,
    owner_identity: ActorIdentity,
    expected_telegram_user_id: Option<TelegramUserId>,
    telegram_user_id: Option<TelegramUserId>,
    mode: AccountMode,
    assignment: Option<AccountAssignment>,
    status: AccountStatus,
    session_ref: Option<SessionReference>,
    session_key_version: Option<u32>,
    session_generation: i64,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
}

#[derive(Clone, PartialEq, Eq)]
pub struct PersistedTelegramAccount {
    pub tenant_id: TenantId,
    pub account_id: TelegramAccountId,
    pub owner_identity: ActorIdentity,
    pub expected_telegram_user_id: Option<TelegramUserId>,
    pub telegram_user_id: Option<TelegramUserId>,
    pub mode: AccountMode,
    pub assignment: Option<AccountAssignment>,
    pub status: AccountStatus,
    pub session_ref: Option<SessionReference>,
    pub session_key_version: Option<u32>,
    pub session_generation: i64,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
    pub version: i64,
}

impl TelegramAccount {
    /// Restore a validated persistence snapshot without replaying lifecycle
    /// transitions or inventing a new session generation.
    pub fn restore(state: PersistedTelegramAccount) -> Result<Self, SdkError> {
        validate_assignment_shape(&state.mode, state.assignment.as_ref())?;
        if state.version <= 0
            || state.session_generation <= 0
            || state.created_at_unix_nanos <= 0
            || state.updated_at_unix_nanos < state.created_at_unix_nanos
            || state.session_ref.is_some() != state.session_key_version.is_some()
        {
            return Err(invalid(
                "COMMUNICATIONS_ACCOUNT_RESTORE_INVALID",
                "account",
                "persisted account lifecycle fields are inconsistent",
            ));
        }
        if state.expected_telegram_user_id.is_some()
            && state.telegram_user_id.is_some()
            && state.expected_telegram_user_id != state.telegram_user_id
        {
            return Err(invalid(
                "COMMUNICATIONS_TELEGRAM_IDENTITY_MISMATCH",
                "telegram_user_id",
                "persisted Telegram identity differs from expected owner",
            ));
        }
        let has_session = state.session_ref.is_some();
        match state.status {
            AccountStatus::PendingQr if state.telegram_user_id.is_some() || has_session => {
                return Err(invalid(
                    "COMMUNICATIONS_ACCOUNT_RESTORE_INVALID",
                    "status",
                    "pending QR account cannot contain an authorized session",
                ));
            }
            AccountStatus::PendingIdentityReview
                if state.telegram_user_id.is_none() || !has_session =>
            {
                return Err(invalid(
                    "COMMUNICATIONS_ACCOUNT_RESTORE_INVALID",
                    "status",
                    "identity review requires a verified session identity",
                ));
            }
            AccountStatus::Active | AccountStatus::SyncGap
                if state.telegram_user_id.is_none() || !has_session =>
            {
                return Err(invalid(
                    "COMMUNICATIONS_ACCOUNT_RESTORE_INVALID",
                    "status",
                    "active account requires a persistent authorized session",
                ));
            }
            AccountStatus::Revoked | AccountStatus::Disabled if has_session => {
                return Err(invalid(
                    "COMMUNICATIONS_ACCOUNT_RESTORE_INVALID",
                    "status",
                    "revoked account cannot retain a session reference",
                ));
            }
            _ => {}
        }
        Ok(Self {
            tenant_id: state.tenant_id,
            account_id: state.account_id,
            owner_identity: state.owner_identity,
            expected_telegram_user_id: state.expected_telegram_user_id,
            telegram_user_id: state.telegram_user_id,
            mode: state.mode,
            assignment: state.assignment,
            status: state.status,
            session_ref: state.session_ref,
            session_key_version: state.session_key_version,
            session_generation: state.session_generation,
            created_at_unix_nanos: state.created_at_unix_nanos,
            updated_at_unix_nanos: state.updated_at_unix_nanos,
            version: state.version,
        })
    }

    pub fn create(command: CreateTelegramAccount) -> Result<Self, SdkError> {
        validate_time("occurred_at_unix_nanos", command.occurred_at_unix_nanos)?;
        validate_assignment_shape(&command.mode, command.assignment.as_ref())?;
        Ok(Self {
            tenant_id: command.tenant_id,
            account_id: command.account_id,
            owner_identity: command.owner_identity,
            expected_telegram_user_id: command.expected_telegram_user_id,
            telegram_user_id: None,
            mode: command.mode,
            assignment: command.assignment,
            status: AccountStatus::PendingQr,
            session_ref: None,
            session_key_version: None,
            session_generation: 1,
            created_at_unix_nanos: command.occurred_at_unix_nanos,
            updated_at_unix_nanos: command.occurred_at_unix_nanos,
            version: 1,
        })
    }

    /// Completes the server-side QR exchange. Without a pre-registered Telegram
    /// user ID, the connection remains pending until identity review.
    pub fn complete_qr(
        &mut self,
        expected_version: i64,
        telegram_user_id: TelegramUserId,
        is_bot: bool,
        session_ref: SessionReference,
        session_key_version: u32,
        occurred_at_unix_nanos: i64,
    ) -> Result<AccountStatus, SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::PendingQr {
            return Err(conflict(
                "COMMUNICATIONS_QR_STATE_CONFLICT",
                "account is not awaiting QR authorization",
            ));
        }
        if is_bot {
            return Err(invalid(
                "COMMUNICATIONS_TELEGRAM_BOT_NOT_ALLOWED",
                "telegram_user_id",
                "the MTProto session must belong to a user account, not a bot",
            ));
        }
        if session_key_version == 0 {
            return Err(invalid(
                "COMMUNICATIONS_SESSION_KEY_VERSION_INVALID",
                "session_key_version",
                "key version must be positive",
            ));
        }
        if self
            .expected_telegram_user_id
            .is_some_and(|expected| expected != telegram_user_id)
            || self
                .telegram_user_id
                .is_some_and(|existing| existing != telegram_user_id)
        {
            return Err(invalid(
                "COMMUNICATIONS_TELEGRAM_IDENTITY_MISMATCH",
                "telegram_user_id",
                "authorized Telegram identity does not match the expected owner",
            ));
        }

        self.telegram_user_id = Some(telegram_user_id);
        self.session_ref = Some(session_ref);
        self.session_key_version = Some(session_key_version);
        self.status = if self.expected_telegram_user_id.is_some() {
            AccountStatus::Active
        } else {
            AccountStatus::PendingIdentityReview
        };
        self.advance_version(occurred_at_unix_nanos)?;
        Ok(self.status)
    }

    pub fn approve_identity(
        &mut self,
        expected_version: i64,
        confirmed_telegram_user_id: TelegramUserId,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::PendingIdentityReview
            || self.telegram_user_id != Some(confirmed_telegram_user_id)
        {
            return Err(conflict(
                "COMMUNICATIONS_IDENTITY_REVIEW_CONFLICT",
                "only the identity returned by get_me can be approved",
            ));
        }
        self.status = AccountStatus::Active;
        self.advance_version(occurred_at_unix_nanos)
    }

    /// Reauthentication uses the generation already advanced when the old
    /// session was fenced. A different Telegram user ID is never accepted.
    pub fn reconnect(
        &mut self,
        expected_version: i64,
        telegram_user_id: TelegramUserId,
        session_ref: SessionReference,
        session_key_version: u32,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::ReauthRequired
            || self.telegram_user_id != Some(telegram_user_id)
            || self.session_ref.is_some()
            || session_key_version == 0
        {
            return Err(conflict(
                "COMMUNICATIONS_RECONNECT_IDENTITY_CONFLICT",
                "reconnect must preserve the previously verified Telegram user ID",
            ));
        }
        self.session_ref = Some(session_ref);
        self.session_key_version = Some(session_key_version);
        self.status = AccountStatus::Active;
        self.advance_version(occurred_at_unix_nanos)
    }

    pub fn require_reauthentication(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if !matches!(self.status, AccountStatus::Active | AccountStatus::SyncGap) {
            return Err(conflict(
                "COMMUNICATIONS_REAUTH_STATE_CONFLICT",
                "account cannot enter reauth_required from its current state",
            ));
        }
        self.session_generation = next_version(
            self.session_generation,
            "COMMUNICATIONS_SESSION_GENERATION_OVERFLOW",
        )?;
        self.status = AccountStatus::ReauthRequired;
        self.advance_version(occurred_at_unix_nanos)
    }

    /// Called only after the encrypted old session object has been deleted
    /// (or securely quarantined) in the external session store.
    pub fn complete_session_cleanup(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::ReauthRequired || self.session_ref.is_none() {
            return Err(conflict(
                "COMMUNICATIONS_SESSION_CLEANUP_CONFLICT",
                "only a reauthentication-required account with a retained old session can be cleaned",
            ));
        }
        self.session_ref = None;
        self.session_key_version = None;
        self.advance_version(occurred_at_unix_nanos)
    }

    /// Fences the old process immediately. The session reference remains only
    /// until auth.logOut has succeeded or a failed revocation is reconciled.
    pub fn begin_revocation(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.session_ref.is_none()
            || !matches!(
                self.status,
                AccountStatus::Active
                    | AccountStatus::SyncGap
                    | AccountStatus::PendingIdentityReview
                    | AccountStatus::ReauthRequired
            )
        {
            return Err(conflict(
                "COMMUNICATIONS_REVOCATION_STATE_CONFLICT",
                "account has no revocable server session",
            ));
        }
        self.session_generation = next_version(
            self.session_generation,
            "COMMUNICATIONS_SESSION_GENERATION_OVERFLOW",
        )?;
        self.status = AccountStatus::RevocationPending;
        self.advance_version(occurred_at_unix_nanos)
    }

    pub fn complete_revocation(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::RevocationPending {
            return Err(conflict(
                "COMMUNICATIONS_REVOCATION_STATE_CONFLICT",
                "Telegram logout has not been requested",
            ));
        }
        self.session_ref = None;
        self.session_key_version = None;
        self.status = AccountStatus::Revoked;
        self.advance_version(occurred_at_unix_nanos)
    }

    /// Reconnect a revoked CRM account without allowing it to be rebound to
    /// another Telegram user. The generation was fenced before auth.logOut.
    pub fn begin_reconnect(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::Revoked || self.telegram_user_id.is_none() {
            return Err(conflict(
                "COMMUNICATIONS_RECONNECT_STATE_CONFLICT",
                "only a revoked, previously verified account can reconnect",
            ));
        }
        self.status = AccountStatus::PendingQr;
        self.advance_version(occurred_at_unix_nanos)
    }

    pub fn mark_sync_gap(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::Active {
            return Err(conflict(
                "COMMUNICATIONS_SYNC_GAP_STATE_CONFLICT",
                "only an active account can enter sync_gap",
            ));
        }
        self.status = AccountStatus::SyncGap;
        self.advance_version(occurred_at_unix_nanos)
    }

    pub fn resolve_sync_gap(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_time(occurred_at_unix_nanos)?;
        if self.status != AccountStatus::SyncGap {
            return Err(conflict(
                "COMMUNICATIONS_SYNC_GAP_STATE_CONFLICT",
                "account is not in sync_gap",
            ));
        }
        self.status = AccountStatus::Active;
        self.advance_version(occurred_at_unix_nanos)
    }

    pub fn can_read_for(
        &self,
        actor: &ActorIdentity,
        active_teams: &[TeamReference],
        grants: &[AccountGrant],
    ) -> bool {
        matches!(self.status, AccountStatus::Active | AccountStatus::SyncGap)
            && grants.iter().any(|grant| {
                grant.matches_account(self)
                    && grant.is_active()
                    && matches!(
                        grant.permission,
                        GrantPermission::Read | GrantPermission::Reply
                    )
                    && grant.matches_actor(actor, active_teams)
            })
    }

    pub fn can_reply_for(
        &self,
        actor: &ActorIdentity,
        active_teams: &[TeamReference],
        grants: &[AccountGrant],
    ) -> bool {
        self.status == AccountStatus::Active
            && grants.iter().any(|grant| {
                grant.matches_account(self)
                    && grant.is_active()
                    && grant.permission == GrantPermission::Reply
                    && grant.matches_actor(actor, active_teams)
            })
    }

    fn require_version(&self, expected: i64) -> Result<(), SdkError> {
        if expected != self.version {
            return Err(conflict(
                "COMMUNICATIONS_VERSION_CONFLICT",
                "expected account version does not match",
            ));
        }
        Ok(())
    }

    fn require_time(&self, occurred_at: i64) -> Result<(), SdkError> {
        validate_time("occurred_at_unix_nanos", occurred_at)?;
        if occurred_at <= self.updated_at_unix_nanos {
            return Err(conflict(
                "COMMUNICATIONS_TIME_NOT_INCREASING",
                "account update time must strictly increase",
            ));
        }
        Ok(())
    }

    fn advance_version(&mut self, occurred_at: i64) -> Result<(), SdkError> {
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        self.updated_at_unix_nanos = occurred_at;
        Ok(())
    }

    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn account_id(&self) -> &TelegramAccountId {
        &self.account_id
    }
    pub fn owner_identity(&self) -> &ActorIdentity {
        &self.owner_identity
    }
    pub fn telegram_user_id(&self) -> Option<TelegramUserId> {
        self.telegram_user_id
    }
    pub fn mode(&self) -> &AccountMode {
        &self.mode
    }
    pub fn assignment(&self) -> Option<&AccountAssignment> {
        self.assignment.as_ref()
    }
    pub const fn status(&self) -> AccountStatus {
        self.status
    }
    pub fn session_ref(&self) -> Option<&SessionReference> {
        self.session_ref.as_ref()
    }
    pub const fn session_key_version(&self) -> Option<u32> {
        self.session_key_version
    }
    pub const fn session_generation(&self) -> i64 {
        self.session_generation
    }
    pub const fn created_at_unix_nanos(&self) -> i64 {
        self.created_at_unix_nanos
    }
    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

fn validate_assignment_shape(
    mode: &AccountMode,
    assignment: Option<&AccountAssignment>,
) -> Result<(), SdkError> {
    match (mode, assignment) {
        (AccountMode::Shared, None) | (AccountMode::Personal, Some(_)) => Ok(()),
        (AccountMode::Shared, Some(_)) => Err(invalid(
            "COMMUNICATIONS_SHARED_ASSIGNMENT_INVALID",
            "assignment",
            "shared accounts use explicit grants, not a single personal assignment",
        )),
        (AccountMode::Personal, None) => Err(invalid(
            "COMMUNICATIONS_PERSONAL_ASSIGNMENT_REQUIRED",
            "assignment",
            "personal accounts must be assigned to exactly one employee or team",
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantPermission {
    Read,
    Reply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantStatus {
    Active,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub enum GrantSubject {
    Employee(ActorIdentity),
    Team(TeamReference),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountGrant {
    tenant_id: TenantId,
    grant_id: GrantId,
    account_id: TelegramAccountId,
    subject: GrantSubject,
    permission: GrantPermission,
    status: GrantStatus,
    created_by: ActorIdentity,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
}

/// Current Workforce-owned version of a team roster used when authorizing
/// a queued reply. The ID alone is insufficient: leaving and later rejoining
/// the same team must not revive an older queued send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamMembershipVersion {
    team_id: TeamReference,
    version: i64,
}

impl TeamMembershipVersion {
    pub fn try_new(team_id: TeamReference, version: i64) -> Result<Self, SdkError> {
        if version <= 0 {
            return Err(invalid(
                "COMMUNICATIONS_TEAM_VERSION_INVALID",
                "team_version",
                "team membership version must be positive",
            ));
        }
        Ok(Self { team_id, version })
    }

    pub fn team_id(&self) -> &TeamReference {
        &self.team_id
    }

    pub const fn version(&self) -> i64 {
        self.version
    }
}

impl AccountGrant {
    pub fn create(
        grant_id: GrantId,
        account: &TelegramAccount,
        subject: GrantSubject,
        permission: GrantPermission,
        created_by: ActorIdentity,
        occurred_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if account.mode == AccountMode::Personal {
            let matches_assignment = matches!(
                (&account.assignment, &subject),
                (Some(AccountAssignment::Employee(assigned)), GrantSubject::Employee(subject))
                    if assigned == subject
            ) || matches!(
                (&account.assignment, &subject),
                (Some(AccountAssignment::Team(assigned)), GrantSubject::Team(subject))
                    if assigned == subject
            );
            if !matches_assignment {
                return Err(invalid(
                    "COMMUNICATIONS_PERSONAL_GRANT_OUTSIDE_ASSIGNMENT",
                    "subject",
                    "personal account grants must match its single employee/team assignment",
                ));
            }
        }

        Ok(Self {
            tenant_id: account.tenant_id.clone(),
            grant_id,
            account_id: account.account_id.clone(),
            subject,
            permission,
            status: GrantStatus::Active,
            created_by,
            created_at_unix_nanos: occurred_at_unix_nanos,
            updated_at_unix_nanos: occurred_at_unix_nanos,
            version: 1,
        })
    }

    pub fn revoke(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        if expected_version != self.version {
            return Err(conflict(
                "COMMUNICATIONS_GRANT_VERSION_CONFLICT",
                "grant version changed",
            ));
        }
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if occurred_at_unix_nanos <= self.updated_at_unix_nanos {
            return Err(conflict(
                "COMMUNICATIONS_TIME_NOT_INCREASING",
                "grant update time must strictly increase",
            ));
        }
        if self.status != GrantStatus::Active {
            return Err(conflict(
                "COMMUNICATIONS_GRANT_ALREADY_REVOKED",
                "grant revocation is irreversible",
            ));
        }
        self.status = GrantStatus::Revoked;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        self.updated_at_unix_nanos = occurred_at_unix_nanos;
        Ok(())
    }

    fn matches_account(&self, account: &TelegramAccount) -> bool {
        self.tenant_id == account.tenant_id && self.account_id == account.account_id
    }

    fn matches_actor(&self, actor: &ActorIdentity, active_teams: &[TeamReference]) -> bool {
        match &self.subject {
            GrantSubject::Employee(subject) => subject == actor,
            GrantSubject::Team(team) => active_teams.contains(team),
        }
    }

    pub fn is_active(&self) -> bool {
        self.status == GrantStatus::Active
    }
    pub const fn permission(&self) -> GrantPermission {
        self.permission
    }
    pub fn grant_id(&self) -> &GrantId {
        &self.grant_id
    }
    pub fn subject(&self) -> &GrantSubject {
        &self.subject
    }
    pub fn account_id(&self) -> &TelegramAccountId {
        &self.account_id
    }
    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn created_by(&self) -> &ActorIdentity {
        &self.created_by
    }
    pub const fn created_at_unix_nanos(&self) -> i64 {
        self.created_at_unix_nanos
    }
    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartyLinkSource {
    VerifiedIdentity,
    ManualReview,
    Imported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationStatus {
    Open,
    Closed,
    Suppressed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    tenant_id: TenantId,
    conversation_id: ConversationId,
    account_id: TelegramAccountId,
    peer_user_id: TelegramUserId,
    party_ref: Option<PartyReference>,
    contact_point_ref: Option<ContactPointReference>,
    party_link_source: Option<PartyLinkSource>,
    assigned_to: Option<AccountAssignment>,
    status: ConversationStatus,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
}

impl Conversation {
    pub fn create(
        tenant_id: TenantId,
        conversation_id: ConversationId,
        account: &TelegramAccount,
        peer_user_id: TelegramUserId,
        occurred_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if tenant_id != account.tenant_id {
            return Err(invalid(
                "COMMUNICATIONS_TENANT_MISMATCH",
                "tenant_id",
                "conversation and account must share a tenant",
            ));
        }
        if !matches!(
            account.status,
            AccountStatus::Active | AccountStatus::SyncGap
        ) {
            return Err(conflict(
                "COMMUNICATIONS_ACCOUNT_NOT_AUTHORIZED",
                "a conversation requires a verified Telegram account",
            ));
        }
        Ok(Self {
            tenant_id,
            conversation_id,
            account_id: account.account_id.clone(),
            peer_user_id,
            party_ref: None,
            contact_point_ref: None,
            party_link_source: None,
            assigned_to: None,
            status: ConversationStatus::Open,
            created_at_unix_nanos: occurred_at_unix_nanos,
            updated_at_unix_nanos: occurred_at_unix_nanos,
            version: 1,
        })
    }

    /// Links the Telegram peer to a canonical Party and its Messaging
    /// ContactPoint. The Worker must verify both refs through their owners
    /// before invoking this mutation.
    pub fn link_customer(
        &mut self,
        expected_version: i64,
        party_ref: PartyReference,
        contact_point_ref: ContactPointReference,
        source: PartyLinkSource,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_update(expected_version, occurred_at_unix_nanos)?;
        if self.party_ref.as_ref() == Some(&party_ref)
            && self.contact_point_ref.as_ref() == Some(&contact_point_ref)
            && self.party_link_source == Some(source)
        {
            return Err(invalid(
                "COMMUNICATIONS_CUSTOMER_LINK_UNCHANGED",
                "contact_point_ref",
                "customer and messaging contact point are unchanged",
            ));
        }
        self.party_ref = Some(party_ref);
        self.contact_point_ref = Some(contact_point_ref);
        self.party_link_source = Some(source);
        self.advance(occurred_at_unix_nanos)
    }

    /// Conversation assignment is routing metadata only; it does not grant
    /// READ or REPLY access to the account.
    pub fn assign(
        &mut self,
        expected_version: i64,
        assigned_to: Option<AccountAssignment>,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_update(expected_version, occurred_at_unix_nanos)?;
        if self.assigned_to == assigned_to {
            return Err(invalid(
                "COMMUNICATIONS_ASSIGNMENT_UNCHANGED",
                "assigned_to",
                "conversation assignment is unchanged",
            ));
        }
        self.assigned_to = assigned_to;
        self.advance(occurred_at_unix_nanos)
    }

    pub fn set_status(
        &mut self,
        expected_version: i64,
        status: ConversationStatus,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_update(expected_version, occurred_at_unix_nanos)?;
        if self.status == status {
            return Err(invalid(
                "COMMUNICATIONS_CONVERSATION_STATE_UNCHANGED",
                "status",
                "conversation state is unchanged",
            ));
        }
        self.status = status;
        self.advance(occurred_at_unix_nanos)
    }

    fn require_update(&self, expected_version: i64, occurred_at: i64) -> Result<(), SdkError> {
        if expected_version != self.version {
            return Err(conflict(
                "COMMUNICATIONS_CONVERSATION_VERSION_CONFLICT",
                "conversation version changed",
            ));
        }
        validate_time("occurred_at_unix_nanos", occurred_at)?;
        if occurred_at <= self.updated_at_unix_nanos {
            return Err(conflict(
                "COMMUNICATIONS_TIME_NOT_INCREASING",
                "conversation update time must strictly increase",
            ));
        }
        Ok(())
    }

    fn advance(&mut self, occurred_at: i64) -> Result<(), SdkError> {
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        self.updated_at_unix_nanos = occurred_at;
        Ok(())
    }

    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn conversation_id(&self) -> &ConversationId {
        &self.conversation_id
    }
    pub fn account_id(&self) -> &TelegramAccountId {
        &self.account_id
    }
    pub const fn peer_user_id(&self) -> TelegramUserId {
        self.peer_user_id
    }
    pub fn party_ref(&self) -> Option<&PartyReference> {
        self.party_ref.as_ref()
    }
    pub fn contact_point_ref(&self) -> Option<&ContactPointReference> {
        self.contact_point_ref.as_ref()
    }
    pub const fn party_link_source(&self) -> Option<PartyLinkSource> {
        self.party_link_source
    }
    pub fn assigned_to(&self) -> Option<&AccountAssignment> {
        self.assigned_to.as_ref()
    }
    pub const fn status(&self) -> ConversationStatus {
        self.status
    }
    pub const fn created_at_unix_nanos(&self) -> i64 {
        self.created_at_unix_nanos
    }
    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

/// Encrypted message content only. The worker owns encryption/decryption; the
/// Communications owner never stores or logs plaintext message bodies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EncryptedBody {
    pub key_version: u32,
    pub nonce: [u8; 12],
    pub ciphertext: Vec<u8>,
}

impl EncryptedBody {
    pub fn try_new(
        key_version: u32,
        nonce: [u8; 12],
        ciphertext: Vec<u8>,
    ) -> Result<Self, SdkError> {
        if key_version == 0 || !(16..=MAX_ENCRYPTED_BODY_BYTES).contains(&ciphertext.len()) {
            return Err(invalid(
                "COMMUNICATIONS_ENCRYPTED_BODY_INVALID",
                "body_ciphertext",
                "encrypted body requires a positive key version and an authenticated ciphertext",
            ));
        }
        Ok(Self {
            key_version,
            nonce,
            ciphertext,
        })
    }
}

/// Telegram text is limited in UTF-16 code units, not UTF-8 bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct TelegramText(String);

impl Drop for TelegramText {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for TelegramText {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TelegramText")
            .field("utf16_units", &self.0.encode_utf16().count())
            .finish()
    }
}

impl TelegramText {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        let units = value.encode_utf16().count();
        if value.trim().is_empty()
            || units > TELEGRAM_TEXT_LIMIT_UTF16
            || value
                .chars()
                .any(|c| c == '\0' || (c.is_control() && c != '\n' && c != '\r' && c != '\t'))
        {
            return Err(invalid(
                "COMMUNICATIONS_TELEGRAM_TEXT_INVALID",
                "text",
                "text must be non-empty, contain no unsupported control characters and fit Telegram's 4096 UTF-16-unit limit",
            ));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageDirection {
    Inbound,
    Outbound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageOrigin {
    Telegram,
    CrmReply,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageState {
    Received,
    AcceptedByTelegram,
    Edited,
    Tombstoned,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    tenant_id: TenantId,
    message_id: MessageId,
    conversation_id: ConversationId,
    provider_message_id: i64,
    sender_user_id: TelegramUserId,
    direction: MessageDirection,
    origin: MessageOrigin,
    actor_identity: Option<ActorIdentity>,
    actor_membership_version: Option<i64>,
    reply_permit_id: Option<ReplyPermitId>,
    body: Option<EncryptedBody>,
    state: MessageState,
    occurred_at_unix_nanos: i64,
    recorded_at_unix_nanos: i64,
    edited_at_unix_nanos: Option<i64>,
    deleted_at_unix_nanos: Option<i64>,
    version: i64,
}

impl Message {
    pub fn inbound(
        message_id: MessageId,
        conversation: &Conversation,
        provider_message_id: i64,
        sender_user_id: TelegramUserId,
        body: EncryptedBody,
        occurred_at_unix_nanos: i64,
        recorded_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_message_identity(
            provider_message_id,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
        )?;
        if sender_user_id != conversation.peer_user_id {
            return Err(invalid(
                "COMMUNICATIONS_INBOUND_SENDER_MISMATCH",
                "sender_user_id",
                "inbound sender must be the conversation peer",
            ));
        }
        Ok(Self {
            tenant_id: conversation.tenant_id.clone(),
            message_id,
            conversation_id: conversation.conversation_id.clone(),
            provider_message_id,
            sender_user_id,
            direction: MessageDirection::Inbound,
            origin: MessageOrigin::Telegram,
            actor_identity: None,
            actor_membership_version: None,
            reply_permit_id: None,
            body: Some(body),
            state: MessageState::Received,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
            edited_at_unix_nanos: None,
            deleted_at_unix_nanos: None,
            version: 1,
        })
    }

    /// Consent suppression is evaluated by application composition before
    /// enqueue, claim and the MTProto write. This pure owner validates the
    /// accepted outbox record without depending on the Consent owner.
    pub fn crm_reply(
        message_id: MessageId,
        account: &TelegramAccount,
        conversation: &Conversation,
        permit: &ReplyPermit,
        outbox: &OutboxItem,
        occurred_at_unix_nanos: i64,
        recorded_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        let provider_message_id = outbox.provider_message_id.ok_or_else(|| {
            conflict(
                "COMMUNICATIONS_REPLY_NOT_ACCEPTED",
                "accepted outbox item has no Telegram message ID",
            )
        })?;
        validate_message_identity(
            provider_message_id,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
        )?;
        if outbox.state != OutboxState::AcceptedByTelegram
            || outbox.tenant_id != conversation.tenant_id
            || outbox.account_id != account.account_id
            || outbox.conversation_id != conversation.conversation_id
            || outbox.reply_permit_id != permit.permit_id
            || account.tenant_id != conversation.tenant_id
            || account.account_id != conversation.account_id
            || permit.tenant_id != conversation.tenant_id
            || permit.conversation_id != conversation.conversation_id
        {
            return Err(conflict(
                "COMMUNICATIONS_REPLY_NOT_ACCEPTED",
                "CRM reply must originate from the accepted outbox item for this account, conversation and permit",
            ));
        }
        let sender_user_id = account.telegram_user_id.ok_or_else(|| {
            conflict(
                "COMMUNICATIONS_ACCOUNT_NOT_AUTHORIZED",
                "account has no verified Telegram user ID",
            )
        })?;
        Ok(Self {
            tenant_id: conversation.tenant_id.clone(),
            message_id,
            conversation_id: conversation.conversation_id.clone(),
            provider_message_id,
            sender_user_id,
            direction: MessageDirection::Outbound,
            origin: MessageOrigin::CrmReply,
            actor_identity: Some(outbox.actor_identity.clone()),
            actor_membership_version: Some(outbox.actor_membership_version),
            reply_permit_id: Some(outbox.reply_permit_id.clone()),
            body: Some(outbox.body.clone()),
            state: MessageState::AcceptedByTelegram,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
            edited_at_unix_nanos: None,
            deleted_at_unix_nanos: None,
            version: 1,
        })
    }

    /// Outgoing messages sent directly in Telegram are imported without
    /// attributing them to a CRM employee.
    pub fn external_outbound(
        message_id: MessageId,
        account: &TelegramAccount,
        conversation: &Conversation,
        provider_message_id: i64,
        body: EncryptedBody,
        occurred_at_unix_nanos: i64,
        recorded_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_message_identity(
            provider_message_id,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
        )?;
        if account.tenant_id != conversation.tenant_id
            || account.account_id != conversation.account_id
            || !matches!(
                account.status,
                AccountStatus::Active | AccountStatus::SyncGap
            )
        {
            return Err(conflict(
                "COMMUNICATIONS_EXTERNAL_MESSAGE_CONTEXT_INVALID",
                "message account does not match the conversation",
            ));
        }
        let sender_user_id = account.telegram_user_id.ok_or_else(|| {
            conflict(
                "COMMUNICATIONS_ACCOUNT_NOT_AUTHORIZED",
                "account has no verified Telegram user ID",
            )
        })?;
        Ok(Self {
            tenant_id: conversation.tenant_id.clone(),
            message_id,
            conversation_id: conversation.conversation_id.clone(),
            provider_message_id,
            sender_user_id,
            direction: MessageDirection::Outbound,
            origin: MessageOrigin::Telegram,
            actor_identity: None,
            actor_membership_version: None,
            reply_permit_id: None,
            body: Some(body),
            state: MessageState::Received,
            occurred_at_unix_nanos,
            recorded_at_unix_nanos,
            edited_at_unix_nanos: None,
            deleted_at_unix_nanos: None,
            version: 1,
        })
    }

    pub fn apply_inbound_edit(
        &mut self,
        body: EncryptedBody,
        edited_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        validate_time("edited_at_unix_nanos", edited_at_unix_nanos)?;
        if self.direction != MessageDirection::Inbound
            || self.origin != MessageOrigin::Telegram
            || self.state == MessageState::Tombstoned
            || edited_at_unix_nanos
                <= self
                    .edited_at_unix_nanos
                    .unwrap_or(self.occurred_at_unix_nanos)
        {
            return Err(conflict(
                "COMMUNICATIONS_MESSAGE_EDIT_INVALID",
                "only a live inbound Telegram message can be edited",
            ));
        }
        self.body = Some(body);
        self.edited_at_unix_nanos = Some(edited_at_unix_nanos);
        self.state = MessageState::Edited;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        Ok(())
    }

    pub fn tombstone_inbound(&mut self, deleted_at_unix_nanos: i64) -> Result<(), SdkError> {
        validate_time("deleted_at_unix_nanos", deleted_at_unix_nanos)?;
        if self.direction != MessageDirection::Inbound
            || self.origin != MessageOrigin::Telegram
            || self.state == MessageState::Tombstoned
            || deleted_at_unix_nanos < self.occurred_at_unix_nanos
        {
            return Err(conflict(
                "COMMUNICATIONS_MESSAGE_TOMBSTONE_INVALID",
                "only a live inbound Telegram message can be tombstoned",
            ));
        }
        self.body = None;
        self.deleted_at_unix_nanos = Some(deleted_at_unix_nanos);
        self.state = MessageState::Tombstoned;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        Ok(())
    }

    pub fn message_id(&self) -> &MessageId {
        &self.message_id
    }
    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn conversation_id(&self) -> &ConversationId {
        &self.conversation_id
    }
    pub const fn provider_message_id(&self) -> i64 {
        self.provider_message_id
    }
    pub const fn sender_user_id(&self) -> TelegramUserId {
        self.sender_user_id
    }
    pub const fn direction(&self) -> MessageDirection {
        self.direction
    }
    pub const fn origin(&self) -> MessageOrigin {
        self.origin
    }
    pub fn actor_identity(&self) -> Option<&ActorIdentity> {
        self.actor_identity.as_ref()
    }
    pub const fn actor_membership_version(&self) -> Option<i64> {
        self.actor_membership_version
    }
    pub fn reply_permit_id(&self) -> Option<&ReplyPermitId> {
        self.reply_permit_id.as_ref()
    }
    pub fn body(&self) -> Option<&EncryptedBody> {
        self.body.as_ref()
    }
    pub const fn state(&self) -> MessageState {
        self.state
    }
    pub const fn occurred_at_unix_nanos(&self) -> i64 {
        self.occurred_at_unix_nanos
    }
    pub const fn recorded_at_unix_nanos(&self) -> i64 {
        self.recorded_at_unix_nanos
    }
    pub const fn edited_at_unix_nanos(&self) -> Option<i64> {
        self.edited_at_unix_nanos
    }
    pub const fn deleted_at_unix_nanos(&self) -> Option<i64> {
        self.deleted_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

fn validate_message_identity(
    provider_message_id: i64,
    occurred: i64,
    recorded: i64,
) -> Result<(), SdkError> {
    if provider_message_id <= 0 {
        return Err(invalid(
            "COMMUNICATIONS_PROVIDER_MESSAGE_ID_INVALID",
            "provider_message_id",
            "Telegram message ID must be positive",
        ));
    }
    validate_time("occurred_at_unix_nanos", occurred)?;
    validate_time("recorded_at_unix_nanos", recorded)?;
    if recorded < occurred {
        return Err(invalid(
            "COMMUNICATIONS_RECORDED_TIME_INVALID",
            "recorded_at_unix_nanos",
            "recorded time cannot precede provider occurrence time",
        ));
    }
    Ok(())
}

/// A reply permit is a time-bounded right to answer one customer-initiated
/// conversation. It is not a ConsentAuthorization and never grants marketing
/// or bulk-messaging permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplyPermitStatus {
    Active,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplyPermitIssuer {
    InboundCustomerMessage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplyPermit {
    tenant_id: TenantId,
    permit_id: ReplyPermitId,
    conversation_id: ConversationId,
    source_inbound_message_id: MessageId,
    issued_at_unix_nanos: i64,
    status: ReplyPermitStatus,
    issuer: ReplyPermitIssuer,
    updated_at_unix_nanos: i64,
    version: i64,
}

impl ReplyPermit {
    pub fn create(
        permit_id: ReplyPermitId,
        conversation: &Conversation,
        source_message: &Message,
        issued_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_time("issued_at_unix_nanos", issued_at_unix_nanos)?;
        if conversation.status != ConversationStatus::Open
            || source_message.tenant_id != conversation.tenant_id
            || source_message.conversation_id != conversation.conversation_id
            || source_message.direction != MessageDirection::Inbound
            || source_message.origin != MessageOrigin::Telegram
            || source_message.state == MessageState::Tombstoned
            || issued_at_unix_nanos < source_message.occurred_at_unix_nanos
        {
            return Err(invalid(
                "COMMUNICATIONS_REPLY_PERMIT_SOURCE_INVALID",
                "source_inbound_message_id",
                "reply permit must be scoped to an inbound Telegram message in an open conversation",
            ));
        }
        Ok(Self {
            tenant_id: conversation.tenant_id.clone(),
            permit_id,
            conversation_id: conversation.conversation_id.clone(),
            source_inbound_message_id: source_message.message_id.clone(),
            issued_at_unix_nanos,
            status: ReplyPermitStatus::Active,
            issuer: ReplyPermitIssuer::InboundCustomerMessage,
            updated_at_unix_nanos: issued_at_unix_nanos,
            version: 1,
        })
    }

    pub fn is_active_at(&self, now_unix_nanos: i64) -> bool {
        self.status == ReplyPermitStatus::Active && now_unix_nanos >= self.issued_at_unix_nanos
    }

    pub fn revoke(
        &mut self,
        expected_version: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        if expected_version != self.version {
            return Err(conflict(
                "COMMUNICATIONS_REPLY_PERMIT_VERSION_CONFLICT",
                "reply permit version changed",
            ));
        }
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if occurred_at_unix_nanos <= self.updated_at_unix_nanos
            || self.status != ReplyPermitStatus::Active
        {
            return Err(conflict(
                "COMMUNICATIONS_REPLY_PERMIT_ALREADY_REVOKED",
                "reply permit is stale or already revoked",
            ));
        }
        self.status = ReplyPermitStatus::Revoked;
        self.updated_at_unix_nanos = occurred_at_unix_nanos;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        Ok(())
    }

    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn permit_id(&self) -> &ReplyPermitId {
        &self.permit_id
    }
    pub fn conversation_id(&self) -> &ConversationId {
        &self.conversation_id
    }
    pub fn source_message_id(&self) -> &MessageId {
        &self.source_inbound_message_id
    }
    pub const fn issuer(&self) -> ReplyPermitIssuer {
        self.issuer
    }
    pub const fn issued_at_unix_nanos(&self) -> i64 {
        self.issued_at_unix_nanos
    }
    pub const fn status(&self) -> ReplyPermitStatus {
        self.status
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateOutboxItem {
    pub outbox_id: OutboxId,
    pub idempotency_key: String,
    pub request_id: String,
    pub random_id: i64,
    pub payload_digest: [u8; 32],
    pub body: EncryptedBody,
    pub actor_identity: ActorIdentity,
    pub actor_membership_version: i64,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutboxState {
    Queued,
    Claimed,
    Sending,
    RetryScheduled,
    AcceptedByTelegram,
    Unknown,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxItem {
    tenant_id: TenantId,
    outbox_id: OutboxId,
    account_id: TelegramAccountId,
    conversation_id: ConversationId,
    reply_permit_id: ReplyPermitId,
    reply_grant_id: GrantId,
    reply_grant_version: i64,
    reply_team_version: Option<i64>,
    session_generation: i64,
    idempotency_key: String,
    request_id: String,
    random_id: i64,
    payload_digest: [u8; 32],
    body: EncryptedBody,
    actor_identity: ActorIdentity,
    actor_membership_version: i64,
    state: OutboxState,
    lease_generation: i64,
    lease_expires_at_unix_nanos: Option<i64>,
    session_lease_owner: Option<SessionLeaseOwner>,
    session_lease_generation: Option<i64>,
    retry_after_unix_nanos: Option<i64>,
    provider_message_id: Option<i64>,
    error_code: Option<String>,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
}

impl OutboxItem {
    pub fn create(
        command: CreateOutboxItem,
        account: &TelegramAccount,
        conversation: &Conversation,
        permit: &ReplyPermit,
        source_message: &Message,
        active_teams: &[TeamReference],
        team_versions: &[TeamMembershipVersion],
        grants: &[AccountGrant],
    ) -> Result<Self, SdkError> {
        validate_time("occurred_at_unix_nanos", command.occurred_at_unix_nanos)?;
        validate_idempotency_key(&command.idempotency_key)?;
        RecordId::try_new(command.request_id.clone()).map_err(|error| {
            invalid(
                "COMMUNICATIONS_REQUEST_ID_INVALID",
                "request_id",
                error.to_string(),
            )
        })?;
        if command.random_id == 0 || command.actor_membership_version <= 0 {
            return Err(invalid(
                "COMMUNICATIONS_OUTBOX_IDENTITY_INVALID",
                "outbox",
                "random_id must be non-zero and membership version positive",
            ));
        }
        Self::validate_reply_source(conversation, permit, source_message)?;
        let (reply_grant, reply_team_version) = Self::select_reply_grant(
            account,
            &command.actor_identity,
            active_teams,
            team_versions,
            grants,
        )?;
        if account.status != AccountStatus::Active
            || account.tenant_id != conversation.tenant_id
            || account.account_id != conversation.account_id
            || conversation.status != ConversationStatus::Open
            || permit.tenant_id != conversation.tenant_id
            || permit.conversation_id != conversation.conversation_id
            || !permit.is_active_at(command.occurred_at_unix_nanos)
        {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_NOT_AUTHORIZED",
                "account, grant or conversation-scoped reply permit is not active",
            ));
        }
        Ok(Self {
            tenant_id: account.tenant_id.clone(),
            outbox_id: command.outbox_id,
            account_id: account.account_id.clone(),
            conversation_id: conversation.conversation_id.clone(),
            reply_permit_id: permit.permit_id.clone(),
            reply_grant_id: reply_grant.grant_id.clone(),
            reply_grant_version: reply_grant.version,
            reply_team_version,
            session_generation: account.session_generation,
            idempotency_key: command.idempotency_key,
            request_id: command.request_id,
            random_id: command.random_id,
            payload_digest: command.payload_digest,
            body: command.body,
            actor_identity: command.actor_identity,
            actor_membership_version: command.actor_membership_version,
            state: OutboxState::Queued,
            lease_generation: 0,
            lease_expires_at_unix_nanos: None,
            session_lease_owner: None,
            session_lease_generation: None,
            retry_after_unix_nanos: None,
            provider_message_id: None,
            error_code: None,
            created_at_unix_nanos: command.occurred_at_unix_nanos,
            updated_at_unix_nanos: command.occurred_at_unix_nanos,
            version: 1,
        })
    }

    pub fn claim(
        &mut self,
        expected_version: i64,
        account: &TelegramAccount,
        conversation: &Conversation,
        permit: &ReplyPermit,
        source_message: &Message,
        active_teams: &[TeamReference],
        team_versions: &[TeamMembershipVersion],
        grants: &[AccountGrant],
        current_membership_version: i64,
        session_lease: &TelegramSessionLease,
        lease_generation: i64,
        lease_expires_at_unix_nanos: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        validate_time("lease_expires_at_unix_nanos", lease_expires_at_unix_nanos)?;
        self.ensure_current_authorization(
            account,
            conversation,
            permit,
            source_message,
            active_teams,
            team_versions,
            grants,
            current_membership_version,
            now_unix_nanos,
        )?;
        let claimable = self.state == OutboxState::Queued
            || (self.state == OutboxState::RetryScheduled
                && self
                    .retry_after_unix_nanos
                    .is_some_and(|retry_after| retry_after <= now_unix_nanos))
            || (self.state == OutboxState::Claimed
                && self
                    .lease_expires_at_unix_nanos
                    .is_some_and(|expiry| expiry <= now_unix_nanos));
        let next_lease_generation = next_version(
            self.lease_generation,
            "COMMUNICATIONS_OUTBOX_LEASE_GENERATION_OVERFLOW",
        )?;
        if !claimable
            || !session_lease.is_active_for(&account.account_id, now_unix_nanos)
            || lease_generation != next_lease_generation
            || lease_expires_at_unix_nanos <= now_unix_nanos
        {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_CLAIM_CONFLICT",
                "outbox item, account session lease or access state is not claimable",
            ));
        }
        self.state = OutboxState::Claimed;
        self.lease_generation = lease_generation;
        self.lease_expires_at_unix_nanos = Some(lease_expires_at_unix_nanos);
        self.session_lease_owner = Some(session_lease.owner.clone());
        self.session_lease_generation = Some(session_lease.generation);
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    /// Re-check current account state, team membership, grant and scoped reply
    /// permit immediately before the external MTProto send is started.
    pub fn mark_sending(
        &mut self,
        expected_version: i64,
        account: &TelegramAccount,
        conversation: &Conversation,
        permit: &ReplyPermit,
        source_message: &Message,
        active_teams: &[TeamReference],
        team_versions: &[TeamMembershipVersion],
        grants: &[AccountGrant],
        current_membership_version: i64,
        session_lease: &TelegramSessionLease,
        lease_generation: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        self.ensure_current_authorization(
            account,
            conversation,
            permit,
            source_message,
            active_teams,
            team_versions,
            grants,
            current_membership_version,
            now_unix_nanos,
        )?;
        if self.state != OutboxState::Claimed
            || self.lease_generation != lease_generation
            || self
                .lease_expires_at_unix_nanos
                .is_none_or(|expiry| expiry <= now_unix_nanos)
        {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_LEASE_CONFLICT",
                "outbox claim lease is stale or no longer owns this item",
            ));
        }
        if !session_lease.is_active_for(&account.account_id, now_unix_nanos)
            || self.session_lease_owner.as_ref() != Some(session_lease.owner())
            || self.session_lease_generation != Some(session_lease.generation())
        {
            return Err(conflict(
                "COMMUNICATIONS_SESSION_LEASE_CONFLICT",
                "the MTProto session lease changed after this outbox item was claimed",
            ));
        }
        self.state = OutboxState::Sending;
        self.advance(now_unix_nanos)
    }

    pub fn mark_accepted(
        &mut self,
        expected_version: i64,
        lease_generation: i64,
        provider_message_id: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_sending_lease(lease_generation)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        if provider_message_id <= 0 {
            return Err(invalid(
                "COMMUNICATIONS_PROVIDER_MESSAGE_ID_INVALID",
                "provider_message_id",
                "Telegram message ID must be positive",
            ));
        }
        self.state = OutboxState::AcceptedByTelegram;
        self.provider_message_id = Some(provider_message_id);
        self.lease_expires_at_unix_nanos = None;
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    /// A transport timeout after a write is ambiguous. UNKNOWN is terminal
    /// until reconciliation; it must never be resent with a new random_id.
    pub fn mark_unknown(
        &mut self,
        expected_version: i64,
        lease_generation: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_sending_lease(lease_generation)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        self.state = OutboxState::Unknown;
        self.lease_expires_at_unix_nanos = None;
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    pub fn reconcile_accepted(
        &mut self,
        expected_version: i64,
        provider_message_id: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        if self.state != OutboxState::Unknown || provider_message_id <= 0 {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_RECONCILIATION_CONFLICT",
                "only UNKNOWN can be reconciled to an accepted Telegram message",
            ));
        }
        self.state = OutboxState::AcceptedByTelegram;
        self.provider_message_id = Some(provider_message_id);
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    /// Retry is permitted only after a definite Telegram rejection that
    /// proves the write was not accepted. The original random_id is retained.
    pub fn schedule_retry_after_definite_rejection(
        &mut self,
        expected_version: i64,
        lease_generation: i64,
        retry_after_unix_nanos: i64,
        error_code: impl Into<String>,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_sending_lease(lease_generation)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        validate_time("retry_after_unix_nanos", retry_after_unix_nanos)?;
        let error_code = error_code.into();
        if retry_after_unix_nanos <= now_unix_nanos
            || error_code.is_empty()
            || error_code.len() > 128
            || error_code.chars().any(char::is_control)
        {
            return Err(invalid(
                "COMMUNICATIONS_OUTBOX_RETRY_INVALID",
                "retry_after_unix_nanos",
                "retry requires a future time and a valid definite-rejection code",
            ));
        }
        self.state = OutboxState::RetryScheduled;
        self.retry_after_unix_nanos = Some(retry_after_unix_nanos);
        self.lease_expires_at_unix_nanos = None;
        self.error_code = Some(error_code);
        self.advance(now_unix_nanos)
    }

    pub fn mark_definitively_failed(
        &mut self,
        expected_version: i64,
        lease_generation: i64,
        error_code: impl Into<String>,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        self.require_sending_lease(lease_generation)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        let error_code = error_code.into();
        if error_code.is_empty()
            || error_code.len() > 128
            || error_code.chars().any(char::is_control)
        {
            return Err(invalid(
                "COMMUNICATIONS_OUTBOX_ERROR_INVALID",
                "error_code",
                "provider error code is invalid",
            ));
        }
        self.state = OutboxState::Failed;
        self.error_code = Some(error_code);
        self.lease_expires_at_unix_nanos = None;
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    pub fn cancel(&mut self, expected_version: i64, now_unix_nanos: i64) -> Result<(), SdkError> {
        self.require_version(expected_version)?;
        validate_time("now_unix_nanos", now_unix_nanos)?;
        if !matches!(
            self.state,
            OutboxState::Queued | OutboxState::RetryScheduled | OutboxState::Claimed
        ) {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_CANCEL_CONFLICT",
                "sending or ambiguous messages cannot be cancelled safely",
            ));
        }
        self.state = OutboxState::Cancelled;
        self.lease_expires_at_unix_nanos = None;
        self.retry_after_unix_nanos = None;
        self.advance(now_unix_nanos)
    }

    fn ensure_current_authorization(
        &self,
        account: &TelegramAccount,
        conversation: &Conversation,
        permit: &ReplyPermit,
        source_message: &Message,
        active_teams: &[TeamReference],
        team_versions: &[TeamMembershipVersion],
        grants: &[AccountGrant],
        current_membership_version: i64,
        now_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        Self::validate_reply_source(conversation, permit, source_message)?;
        let current_reply_grant = grants.iter().find(|grant| {
            grant.grant_id == self.reply_grant_id
                && grant.version == self.reply_grant_version
                && grant.is_active()
                && grant.permission() == GrantPermission::Reply
                && grant.matches_account(account)
                && grant.matches_actor(&self.actor_identity, active_teams)
        });
        let team_version_matches = match current_reply_grant.map(AccountGrant::subject) {
            Some(GrantSubject::Employee(_)) => self.reply_team_version.is_none(),
            Some(GrantSubject::Team(team_id)) => self.reply_team_version.is_some_and(|version| {
                active_teams.contains(team_id)
                    && team_versions.iter().any(|snapshot| {
                        snapshot.team_id() == team_id && snapshot.version() == version
                    })
            }),
            None => false,
        };
        if !team_version_matches
            || account.status != AccountStatus::Active
            || account.tenant_id != self.tenant_id
            || account.account_id != self.account_id
            || account.session_generation != self.session_generation
            || conversation.tenant_id != self.tenant_id
            || conversation.account_id != self.account_id
            || conversation.conversation_id != self.conversation_id
            || conversation.status != ConversationStatus::Open
            || permit.tenant_id != self.tenant_id
            || permit.conversation_id != self.conversation_id
            || permit.permit_id != self.reply_permit_id
            || !permit.is_active_at(now_unix_nanos)
            || current_membership_version != self.actor_membership_version
        {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_AUTHORIZATION_STALE",
                "account, team membership, grant or reply permit changed before send",
            ));
        }
        Ok(())
    }

    fn validate_reply_source(
        conversation: &Conversation,
        permit: &ReplyPermit,
        source_message: &Message,
    ) -> Result<(), SdkError> {
        if source_message.tenant_id != conversation.tenant_id
            || source_message.conversation_id != conversation.conversation_id
            || source_message.message_id != permit.source_inbound_message_id
            || source_message.tenant_id != permit.tenant_id
            || source_message.conversation_id != permit.conversation_id
            || source_message.direction != MessageDirection::Inbound
            || source_message.origin != MessageOrigin::Telegram
        {
            return Err(conflict(
                "COMMUNICATIONS_REPLY_PERMIT_SOURCE_STALE",
                "the immutable source identity no longer matches the reply permit",
            ));
        }
        Ok(())
    }

    fn select_reply_grant<'a>(
        account: &TelegramAccount,
        actor: &ActorIdentity,
        active_teams: &[TeamReference],
        team_versions: &[TeamMembershipVersion],
        grants: &'a [AccountGrant],
    ) -> Result<(&'a AccountGrant, Option<i64>), SdkError> {
        let eligible = |grant: &&AccountGrant| {
            grant.matches_account(account)
                && grant.is_active()
                && grant.permission() == GrantPermission::Reply
                && grant.matches_actor(actor, active_teams)
        };
        if let Some(grant) = grants
            .iter()
            .filter(eligible)
            .filter(|grant| matches!(grant.subject(), GrantSubject::Employee(subject) if subject == actor))
            .min_by(|left, right| left.grant_id().as_str().cmp(right.grant_id().as_str()))
        {
            return Ok((grant, None));
        }

        grants
            .iter()
            .filter(eligible)
            .filter_map(|grant| match grant.subject() {
                GrantSubject::Team(team_id) => team_versions
                    .iter()
                    .find(|snapshot| {
                        snapshot.team_id() == team_id && active_teams.contains(team_id)
                    })
                    .map(|snapshot| (grant, Some(snapshot.version()))),
                GrantSubject::Employee(_) => None,
            })
            .min_by(|(left, _), (right, _)| left.grant_id().as_str().cmp(right.grant_id().as_str()))
            .ok_or_else(|| {
                conflict(
                    "COMMUNICATIONS_OUTBOX_NOT_AUTHORIZED",
                    "no active reply grant with a current team roster version is available",
                )
            })
    }

    fn require_sending_lease(&self, lease_generation: i64) -> Result<(), SdkError> {
        if self.state != OutboxState::Sending || self.lease_generation != lease_generation {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_LEASE_CONFLICT",
                "stale process cannot complete this send",
            ));
        }
        Ok(())
    }

    fn require_version(&self, expected: i64) -> Result<(), SdkError> {
        if expected != self.version {
            return Err(conflict(
                "COMMUNICATIONS_OUTBOX_VERSION_CONFLICT",
                "outbox version changed",
            ));
        }
        Ok(())
    }

    fn advance(&mut self, occurred_at: i64) -> Result<(), SdkError> {
        if occurred_at <= self.updated_at_unix_nanos {
            return Err(conflict(
                "COMMUNICATIONS_TIME_NOT_INCREASING",
                "outbox update time must strictly increase",
            ));
        }
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        self.updated_at_unix_nanos = occurred_at;
        Ok(())
    }

    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn outbox_id(&self) -> &OutboxId {
        &self.outbox_id
    }
    pub fn account_id(&self) -> &TelegramAccountId {
        &self.account_id
    }
    pub fn conversation_id(&self) -> &ConversationId {
        &self.conversation_id
    }
    pub fn reply_permit_id(&self) -> &ReplyPermitId {
        &self.reply_permit_id
    }
    pub fn reply_grant_id(&self) -> &GrantId {
        &self.reply_grant_id
    }
    pub const fn reply_grant_version(&self) -> i64 {
        self.reply_grant_version
    }
    pub const fn reply_team_version(&self) -> Option<i64> {
        self.reply_team_version
    }
    pub const fn session_generation(&self) -> i64 {
        self.session_generation
    }
    pub fn idempotency_key(&self) -> &str {
        &self.idempotency_key
    }
    pub fn request_id(&self) -> &str {
        &self.request_id
    }
    pub const fn random_id(&self) -> i64 {
        self.random_id
    }
    pub const fn payload_digest(&self) -> &[u8; 32] {
        &self.payload_digest
    }
    pub fn body(&self) -> &EncryptedBody {
        &self.body
    }
    pub fn actor_identity(&self) -> &ActorIdentity {
        &self.actor_identity
    }
    pub const fn actor_membership_version(&self) -> i64 {
        self.actor_membership_version
    }
    pub const fn state(&self) -> OutboxState {
        self.state
    }
    pub const fn lease_generation(&self) -> i64 {
        self.lease_generation
    }
    pub fn session_lease_owner(&self) -> Option<&SessionLeaseOwner> {
        self.session_lease_owner.as_ref()
    }
    pub const fn session_lease_generation(&self) -> Option<i64> {
        self.session_lease_generation
    }
    pub const fn lease_expires_at_unix_nanos(&self) -> Option<i64> {
        self.lease_expires_at_unix_nanos
    }
    pub const fn retry_after_unix_nanos(&self) -> Option<i64> {
        self.retry_after_unix_nanos
    }
    pub const fn provider_message_id(&self) -> Option<i64> {
        self.provider_message_id
    }
    pub fn error_code(&self) -> Option<&str> {
        self.error_code.as_deref()
    }
    pub const fn created_at_unix_nanos(&self) -> i64 {
        self.created_at_unix_nanos
    }
    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

fn validate_idempotency_key(value: &str) -> Result<(), SdkError> {
    if value.len() < 8
        || value.len() > MAX_IDEMPOTENCY_KEY_BYTES
        || value.trim() != value
        || !value.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(invalid(
            "COMMUNICATIONS_IDEMPOTENCY_KEY_INVALID",
            "idempotency_key",
            "key must be 8–120 printable ASCII bytes",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncStatus {
    Current,
    Gap,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateCheckpoint {
    tenant_id: TenantId,
    account_id: TelegramAccountId,
    session_generation: i64,
    pts: i64,
    qts: i64,
    date_unix_seconds: i64,
    seq: i64,
    status: SyncStatus,
    gap_detected_at_unix_nanos: Option<i64>,
    updated_at_unix_nanos: i64,
    version: i64,
}

impl UpdateCheckpoint {
    pub fn new(
        account: &TelegramAccount,
        pts: i64,
        qts: i64,
        date_unix_seconds: i64,
        seq: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if pts < 0 || qts < 0 || date_unix_seconds < 0 || seq < 0 {
            return Err(invalid(
                "COMMUNICATIONS_UPDATE_CURSOR_INVALID",
                "update_checkpoint",
                "Telegram update cursors must be non-negative",
            ));
        }
        Ok(Self {
            tenant_id: account.tenant_id.clone(),
            account_id: account.account_id.clone(),
            session_generation: account.session_generation,
            pts,
            qts,
            date_unix_seconds,
            seq,
            status: SyncStatus::Current,
            gap_detected_at_unix_nanos: None,
            updated_at_unix_nanos: occurred_at_unix_nanos,
            version: 1,
        })
    }

    /// Call only after all events represented by the next cursor have been
    /// committed to the durable inbox/messages transaction.
    pub fn advance_after_commit(
        &mut self,
        expected_version: i64,
        session_generation: i64,
        pts_count: i64,
        pts: i64,
        qts: i64,
        date_unix_seconds: i64,
        seq: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        if self.status != SyncStatus::Current {
            return Err(conflict(
                "COMMUNICATIONS_SYNC_GAP_ACTIVE",
                "normal updates cannot advance a checkpoint while a sync gap is active",
            ));
        }
        self.advance_cursor(
            expected_version,
            session_generation,
            pts_count,
            pts,
            qts,
            date_unix_seconds,
            seq,
            occurred_at_unix_nanos,
        )
    }

    fn advance_cursor(
        &mut self,
        expected_version: i64,
        session_generation: i64,
        pts_count: i64,
        pts: i64,
        qts: i64,
        date_unix_seconds: i64,
        seq: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        if expected_version != self.version || session_generation != self.session_generation {
            return Err(conflict(
                "COMMUNICATIONS_UPDATE_CURSOR_VERSION_CONFLICT",
                "checkpoint version or session generation changed",
            ));
        }
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if pts_count < 0
            || pts < self.pts
            || pts.checked_sub(self.pts) != Some(pts_count)
            || qts < self.qts
            || date_unix_seconds < self.date_unix_seconds
            || seq < self.seq
            || occurred_at_unix_nanos <= self.updated_at_unix_nanos
            || (pts == self.pts
                && qts == self.qts
                && date_unix_seconds == self.date_unix_seconds
                && seq == self.seq)
        {
            return Err(conflict(
                "COMMUNICATIONS_UPDATE_CURSOR_REGRESSION",
                "cursor delta must match the durably committed provider update receipt",
            ));
        }
        self.pts = pts;
        self.qts = qts;
        self.date_unix_seconds = date_unix_seconds;
        self.seq = seq;
        self.updated_at_unix_nanos = occurred_at_unix_nanos;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        Ok(())
    }

    pub fn mark_gap(&mut self, occurred_at_unix_nanos: i64) -> Result<(), SdkError> {
        validate_time("occurred_at_unix_nanos", occurred_at_unix_nanos)?;
        if self.status == SyncStatus::Gap || occurred_at_unix_nanos <= self.updated_at_unix_nanos {
            return Err(conflict(
                "COMMUNICATIONS_SYNC_GAP_CONFLICT",
                "sync gap is already active or timestamp is stale",
            ));
        }
        self.status = SyncStatus::Gap;
        self.gap_detected_at_unix_nanos = Some(occurred_at_unix_nanos);
        self.updated_at_unix_nanos = occurred_at_unix_nanos;
        self.version = next_version(self.version, "COMMUNICATIONS_VERSION_OVERFLOW")?;
        Ok(())
    }

    pub fn resolve_gap(
        &mut self,
        expected_version: i64,
        pts_count: i64,
        pts: i64,
        qts: i64,
        date_unix_seconds: i64,
        seq: i64,
        occurred_at_unix_nanos: i64,
    ) -> Result<(), SdkError> {
        if expected_version != self.version || self.status != SyncStatus::Gap {
            return Err(conflict(
                "COMMUNICATIONS_SYNC_GAP_CONFLICT",
                "only the current gap checkpoint can be resolved",
            ));
        }
        self.advance_cursor(
            expected_version,
            self.session_generation,
            pts_count,
            pts,
            qts,
            date_unix_seconds,
            seq,
            occurred_at_unix_nanos,
        )?;
        self.status = SyncStatus::Current;
        self.gap_detected_at_unix_nanos = None;
        Ok(())
    }

    pub fn tenant_id(&self) -> &TenantId {
        &self.tenant_id
    }
    pub fn account_id(&self) -> &TelegramAccountId {
        &self.account_id
    }
    pub const fn session_generation(&self) -> i64 {
        self.session_generation
    }
    pub const fn pts(&self) -> i64 {
        self.pts
    }
    pub const fn qts(&self) -> i64 {
        self.qts
    }
    pub const fn seq(&self) -> i64 {
        self.seq
    }
    pub const fn date_unix_seconds(&self) -> i64 {
        self.date_unix_seconds
    }
    pub const fn status(&self) -> SyncStatus {
        self.status
    }
    pub const fn gap_detected_at_unix_nanos(&self) -> Option<i64> {
        self.gap_detected_at_unix_nanos
    }
    pub const fn updated_at_unix_nanos(&self) -> i64 {
        self.updated_at_unix_nanos
    }
    pub const fn version(&self) -> i64 {
        self.version
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(value: &str) -> ActorIdentity {
        ActorIdentity::try_new(value).unwrap()
    }
    fn tenant() -> TenantId {
        TenantId::try_new("tenant-1").unwrap()
    }
    fn account_id() -> TelegramAccountId {
        TelegramAccountId::try_new("telegram-account-1").unwrap()
    }
    fn conversation_id() -> ConversationId {
        ConversationId::try_new("conversation-1").unwrap()
    }
    fn session_ref() -> SessionReference {
        SessionReference::try_new("session-ref-1").unwrap()
    }
    fn session_lease(
        account: &TelegramAccount,
        owner: &str,
        generation: i64,
        expires_at_unix_nanos: i64,
    ) -> TelegramSessionLease {
        TelegramSessionLease::try_new(
            account.account_id.clone(),
            SessionLeaseOwner::try_new(owner).unwrap(),
            generation,
            expires_at_unix_nanos,
        )
        .unwrap()
    }
    fn body() -> EncryptedBody {
        EncryptedBody::try_new(1, [7; 12], vec![9; 32]).unwrap()
    }

    fn active_account() -> TelegramAccount {
        let mut account = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: Some(TelegramUserId::try_new(7001).unwrap()),
            mode: AccountMode::Shared,
            assignment: None,
            occurred_at_unix_nanos: 100,
        })
        .unwrap();
        account
            .complete_qr(
                1,
                TelegramUserId::try_new(7001).unwrap(),
                false,
                session_ref(),
                1,
                200,
            )
            .unwrap();
        account
    }

    fn active_conversation(account: &TelegramAccount) -> Conversation {
        Conversation::create(
            tenant(),
            conversation_id(),
            account,
            TelegramUserId::try_new(8001).unwrap(),
            300,
        )
        .unwrap()
    }

    fn inbound_message(conversation: &Conversation) -> Message {
        Message::inbound(
            MessageId::try_new("message-in-1").unwrap(),
            conversation,
            11,
            conversation.peer_user_id(),
            body(),
            400,
            500,
        )
        .unwrap()
    }

    fn reply_permit(conversation: &Conversation, source: &Message) -> ReplyPermit {
        ReplyPermit::create(
            ReplyPermitId::try_new("reply-permit-1").unwrap(),
            conversation,
            source,
            600,
        )
        .unwrap()
    }

    fn employee_reply_grant(account: &TelegramAccount, employee: ActorIdentity) -> AccountGrant {
        AccountGrant::create(
            GrantId::try_new("grant-employee-reply").unwrap(),
            account,
            GrantSubject::Employee(employee),
            GrantPermission::Reply,
            actor("admin@example.test"),
            650,
        )
        .unwrap()
    }

    #[test]
    fn personal_account_requires_one_assignment_and_shared_account_uses_grants() {
        let personal_without_assignment = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: None,
            mode: AccountMode::Personal,
            assignment: None,
            occurred_at_unix_nanos: 1,
        });
        assert_eq!(
            personal_without_assignment.unwrap_err().code,
            "COMMUNICATIONS_PERSONAL_ASSIGNMENT_REQUIRED"
        );

        let shared_with_assignment = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: None,
            mode: AccountMode::Shared,
            assignment: Some(AccountAssignment::Employee(actor("staff@example.test"))),
            occurred_at_unix_nanos: 1,
        });
        assert_eq!(
            shared_with_assignment.unwrap_err().code,
            "COMMUNICATIONS_SHARED_ASSIGNMENT_INVALID"
        );
    }

    #[test]
    fn qr_rejects_bot_identity_before_binding() {
        let mut account = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: Some(TelegramUserId::try_new(7001).unwrap()),
            mode: AccountMode::Shared,
            assignment: None,
            occurred_at_unix_nanos: 100,
        })
        .unwrap();

        let error = account
            .complete_qr(
                1,
                TelegramUserId::try_new(7001).unwrap(),
                true,
                session_ref(),
                1,
                200,
            )
            .unwrap_err();
        assert_eq!(error.code, "COMMUNICATIONS_TELEGRAM_BOT_NOT_ALLOWED");
        assert_eq!(account.status(), AccountStatus::PendingQr);
        assert_eq!(account.version(), 1);
    }

    #[test]
    fn qr_identity_mismatch_does_not_activate_the_pending_account() {
        let mut account = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: Some(TelegramUserId::try_new(7001).unwrap()),
            mode: AccountMode::Shared,
            assignment: None,
            occurred_at_unix_nanos: 100,
        })
        .unwrap();
        let error = account
            .complete_qr(
                1,
                TelegramUserId::try_new(7002).unwrap(),
                false,
                session_ref(),
                1,
                200,
            )
            .unwrap_err();
        assert_eq!(error.code, "COMMUNICATIONS_TELEGRAM_IDENTITY_MISMATCH");
        assert_eq!(account.status(), AccountStatus::PendingQr);
        assert_eq!(account.version(), 1);
    }

    #[test]
    fn reauthentication_fences_old_session_before_cleanup_and_reconnect() {
        let mut account = active_account();
        let original_generation = account.session_generation();

        account.require_reauthentication(2, 300).unwrap();
        assert_eq!(account.status(), AccountStatus::ReauthRequired);
        assert_eq!(account.session_generation(), original_generation + 1);
        assert!(account.session_ref().is_some());

        let reconnect_before_cleanup = account.reconnect(
            3,
            TelegramUserId::try_new(7001).unwrap(),
            SessionReference::try_new("session-ref-2").unwrap(),
            2,
            400,
        );
        assert_eq!(
            reconnect_before_cleanup.unwrap_err().code,
            "COMMUNICATIONS_RECONNECT_IDENTITY_CONFLICT"
        );
        assert_eq!(account.version(), 3);

        account.complete_session_cleanup(3, 500).unwrap();
        assert!(account.session_ref().is_none());

        account
            .reconnect(
                4,
                TelegramUserId::try_new(7001).unwrap(),
                SessionReference::try_new("session-ref-2").unwrap(),
                2,
                600,
            )
            .unwrap();
        assert_eq!(account.status(), AccountStatus::Active);
        assert_eq!(account.session_generation(), original_generation + 1);
        assert_eq!(account.version(), 5);
    }

    #[test]
    fn reauthentication_can_enter_revocation_before_session_cleanup() {
        let mut account = active_account();
        account.require_reauthentication(2, 300).unwrap();
        assert_eq!(account.status(), AccountStatus::ReauthRequired);
        assert!(account.session_ref().is_some());

        account.begin_revocation(3, 400).unwrap();
        assert_eq!(account.status(), AccountStatus::RevocationPending);
        assert_eq!(account.session_generation(), 3);
        assert!(account.session_ref().is_some());

        account.complete_revocation(4, 500).unwrap();
        assert_eq!(account.status(), AccountStatus::Revoked);
        assert!(account.session_ref().is_none());
        assert_eq!(account.session_generation(), 3);
    }

    #[test]
    fn unregistered_identity_waits_for_explicit_review() {
        let mut account = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: None,
            mode: AccountMode::Shared,
            assignment: None,
            occurred_at_unix_nanos: 100,
        })
        .unwrap();
        assert_eq!(
            account
                .complete_qr(
                    1,
                    TelegramUserId::try_new(7001).unwrap(),
                    false,
                    session_ref(),
                    1,
                    200
                )
                .unwrap(),
            AccountStatus::PendingIdentityReview
        );
        assert!(!account.can_reply_for(&actor("staff@example.test"), &[], &[]));
        account
            .approve_identity(2, TelegramUserId::try_new(7001).unwrap(), 300)
            .unwrap();
        assert_eq!(account.status(), AccountStatus::Active);
    }

    #[test]
    fn reply_grant_implies_read_but_admin_has_no_implicit_access() {
        let account = active_account();
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-1").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        assert!(account.can_read_for(&staff, &[], std::slice::from_ref(&grant)));
        assert!(account.can_reply_for(&staff, &[], std::slice::from_ref(&grant)));
        assert!(!account.can_read_for(&actor("admin@example.test"), &[], &[]));
    }

    #[test]
    fn personal_grants_cannot_escape_the_assigned_employee_or_team() {
        let account = TelegramAccount::create(CreateTelegramAccount {
            tenant_id: tenant(),
            account_id: account_id(),
            owner_identity: actor("owner@example.test"),
            expected_telegram_user_id: None,
            mode: AccountMode::Personal,
            assignment: Some(AccountAssignment::Employee(actor("assigned@example.test"))),
            occurred_at_unix_nanos: 100,
        })
        .unwrap();
        let result = AccountGrant::create(
            GrantId::try_new("grant-1").unwrap(),
            &account,
            GrantSubject::Employee(actor("other@example.test")),
            GrantPermission::Read,
            actor("admin@example.test"),
            200,
        );
        assert_eq!(
            result.unwrap_err().code,
            "COMMUNICATIONS_PERSONAL_GRANT_OUTSIDE_ASSIGNMENT"
        );
    }

    #[test]
    fn inbound_message_creates_a_scoped_reply_permit_not_consent() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let mut permit = reply_permit(&conversation, &inbound);
        const MONTH_LATER: i64 = 30 * 24 * 60 * 60 * 1_000_000_000;
        assert!(!permit.is_active_at(599));
        assert!(permit.is_active_at(700));
        assert!(permit.is_active_at(MONTH_LATER));
        assert_eq!(permit.source_message_id(), inbound.message_id());
        permit.revoke(1, MONTH_LATER + 1).unwrap();
        assert!(!permit.is_active_at(MONTH_LATER + 2));
    }

    #[test]
    fn inbound_edits_and_tombstones_do_not_invent_a_crm_author() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let mut message = inbound_message(&conversation);
        assert_eq!(message.actor_identity(), None);
        message.apply_inbound_edit(body(), 700).unwrap();
        assert_eq!(message.state(), MessageState::Edited);
        message.tombstone_inbound(800).unwrap();
        assert_eq!(message.state(), MessageState::Tombstoned);
        assert!(message.body().is_none());
        assert!(message.apply_inbound_edit(body(), 900).is_err());
    }

    #[test]
    fn accepted_crm_reply_preserves_authenticated_employee_attribution() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-reply").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        const MONTH_LATER: i64 = 30 * 24 * 60 * 60 * 1_000_000_000;
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-reply").unwrap(),
                idempotency_key: "reply-accepted-001".to_owned(),
                request_id: "request-accepted-001".to_owned(),
                random_id: 12344,
                payload_digest: [2; 32],
                body: body(),
                actor_identity: staff.clone(),
                actor_membership_version: 4,
                occurred_at_unix_nanos: MONTH_LATER + 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();

        outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, MONTH_LATER + 4_000),
                1,
                MONTH_LATER + 1_000,
                MONTH_LATER + 800,
            )
            .unwrap();
        outbox
            .mark_sending(
                2,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, MONTH_LATER + 4_000),
                1,
                MONTH_LATER + 900,
            )
            .unwrap();
        outbox.mark_accepted(3, 1, 55, MONTH_LATER + 1_000).unwrap();

        let message = Message::crm_reply(
            MessageId::try_new("message-out-1").unwrap(),
            &account,
            &conversation,
            &permit,
            &outbox,
            MONTH_LATER + 1_100,
            MONTH_LATER + 1_200,
        )
        .unwrap();

        assert_eq!(message.direction(), MessageDirection::Outbound);
        assert_eq!(message.origin(), MessageOrigin::CrmReply);
        assert_eq!(message.state(), MessageState::AcceptedByTelegram);
        assert_eq!(message.provider_message_id(), 55);
        assert_eq!(message.actor_identity(), Some(&staff));
        assert_eq!(message.actor_membership_version(), Some(4));
        assert_eq!(message.reply_permit_id(), Some(permit.permit_id()));
    }

    #[test]
    fn unknown_outbox_is_reconciled_without_a_second_random_id() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-1").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-1").unwrap(),
                idempotency_key: "reply-2026-001".to_owned(),
                request_id: "request-2026-001".to_owned(),
                random_id: 12345,
                payload_digest: [3; 32],
                body: body(),
                actor_identity: staff.clone(),
                actor_membership_version: 4,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();
        outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap();
        outbox
            .mark_sending(
                2,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                900,
            )
            .unwrap();
        outbox.mark_unknown(3, 1, 1_100).unwrap();
        assert_eq!(outbox.state(), OutboxState::Unknown);
        assert_eq!(outbox.random_id(), 12345);
        assert!(
            outbox
                .claim(
                    4,
                    &account,
                    &conversation,
                    &permit,
                    &inbound,
                    &[],
                    &[],
                    std::slice::from_ref(&grant),
                    4,
                    &session_lease(&account, "adapter-1", 1, 4_000),
                    2,
                    2_000,
                    1_200,
                )
                .is_err()
        );
        outbox.reconcile_accepted(4, 55, 1_300).unwrap();
        assert_eq!(outbox.state(), OutboxState::AcceptedByTelegram);
        assert_eq!(outbox.provider_message_id(), Some(55));
        assert_eq!(outbox.random_id(), 12345);
    }

    #[test]
    fn outbox_claim_and_send_are_bound_to_the_same_account_session_lease() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-session-lease").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-session-lease").unwrap(),
                idempotency_key: "reply-session-lease-001".to_owned(),
                request_id: "request-session-lease-001".to_owned(),
                random_id: 12346,
                payload_digest: [3; 32],
                body: body(),
                actor_identity: staff,
                actor_membership_version: 4,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();

        let expired_lease = session_lease(&account, "adapter-1", 1, 799);
        assert_eq!(
            outbox
                .claim(
                    1,
                    &account,
                    &conversation,
                    &permit,
                    &inbound,
                    &[],
                    &[],
                    std::slice::from_ref(&grant),
                    4,
                    &expired_lease,
                    1,
                    1_000,
                    800,
                )
                .unwrap_err()
                .code,
            "COMMUNICATIONS_OUTBOX_CLAIM_CONFLICT"
        );
        assert_eq!(outbox.state(), OutboxState::Queued);
        assert_eq!(outbox.version(), 1);

        let first_lease = session_lease(&account, "adapter-1", 1, 1_400);
        outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &first_lease,
                1,
                1_000,
                800,
            )
            .unwrap();
        assert_eq!(outbox.session_lease_generation(), Some(1));
        assert_eq!(outbox.session_lease_owner().unwrap().as_str(), "adapter-1");

        let replacement_lease = session_lease(&account, "adapter-2", 2, 3_000);
        let stale_sender = outbox
            .mark_sending(
                2,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &replacement_lease,
                1,
                900,
            )
            .unwrap_err();
        assert_eq!(stale_sender.code, "COMMUNICATIONS_SESSION_LEASE_CONFLICT");

        // The replacement process must also wait for the outbox claim lease to
        // expire, then acquire a new outbox generation before it can send.
        outbox
            .claim(
                2,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &replacement_lease,
                2,
                2_000,
                1_200,
            )
            .unwrap();
        outbox
            .mark_sending(
                3,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &replacement_lease,
                2,
                1_300,
            )
            .unwrap();
        assert_eq!(outbox.session_lease_generation(), Some(2));
        assert_eq!(outbox.session_lease_owner().unwrap().as_str(), "adapter-2");
    }

    #[test]
    fn outbox_is_fenced_by_session_generation_and_records_human_membership_version() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-1").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-1").unwrap(),
                idempotency_key: "reply-2026-002".to_owned(),
                request_id: "request-2026-002".to_owned(),
                random_id: 12346,
                payload_digest: [4; 32],
                body: body(),
                actor_identity: staff,
                actor_membership_version: 9,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();
        assert_eq!(outbox.session_generation(), account.session_generation());
        assert_eq!(outbox.actor_membership_version(), 9);
        assert_eq!(
            outbox
                .claim(
                    1,
                    &{
                        let mut stale = account.clone();
                        stale.session_generation += 1;
                        stale
                    },
                    &conversation,
                    &permit,
                    &inbound,
                    &[],
                    &[],
                    std::slice::from_ref(&grant),
                    9,
                    &session_lease(&account, "adapter-1", 1, 4_000),
                    1,
                    1_000,
                    800,
                )
                .unwrap_err()
                .code,
            "COMMUNICATIONS_OUTBOX_AUTHORIZATION_STALE"
        );
    }

    #[test]
    fn established_reply_permit_survives_source_message_deletion() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let grant = employee_reply_grant(&account, actor("staff@example.test"));
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-source-tombstoned").unwrap(),
                idempotency_key: "reply-source-tombstoned-001".to_owned(),
                request_id: "request-source-tombstoned-001".to_owned(),
                random_id: 12347,
                payload_digest: [5; 32],
                body: body(),
                actor_identity: actor("staff@example.test"),
                actor_membership_version: 4,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();
        let mut deleted_source = inbound.clone();
        deleted_source.tombstone_inbound(750).unwrap();

        assert!(deleted_source.body().is_none());
        assert!(
            ReplyPermit::create(
                ReplyPermitId::try_new("new-permit-deleted-source").unwrap(),
                &conversation,
                &deleted_source,
                760,
            )
            .is_err()
        );
        outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &deleted_source,
                &[],
                &[],
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap();
        assert_eq!(outbox.state(), OutboxState::Claimed);
    }

    #[test]
    fn outbox_is_bound_to_the_exact_employee_grant_after_regrant() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let admin = actor("admin@example.test");
        let original_grant = AccountGrant::create(
            GrantId::try_new("grant-employee-original").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            admin.clone(),
            100,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-grant-bound").unwrap(),
                idempotency_key: "reply-grant-bound-001".to_owned(),
                request_id: "request-grant-bound-001".to_owned(),
                random_id: 12348,
                payload_digest: [6; 32],
                body: body(),
                actor_identity: staff,
                actor_membership_version: 4,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&original_grant),
        )
        .unwrap();

        let mut revoked_grant = original_grant.clone();
        revoked_grant.revoke(1, 800).unwrap();
        let replacement_grant = AccountGrant::create(
            GrantId::try_new("grant-employee-replacement").unwrap(),
            &account,
            GrantSubject::Employee(actor("staff@example.test")),
            GrantPermission::Reply,
            admin,
            900,
        )
        .unwrap();

        let error = outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&replacement_grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap_err();
        assert_eq!(error.code, "COMMUNICATIONS_OUTBOX_AUTHORIZATION_STALE");
        assert_eq!(outbox.state(), OutboxState::Queued);
        assert_eq!(outbox.reply_grant_id(), original_grant.grant_id());
        assert_eq!(outbox.reply_grant_version(), original_grant.version());
    }

    #[test]
    fn outbox_is_bound_to_the_team_roster_version() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let team = TeamReference::try_new("team-support").unwrap();
        let team_version_7 = TeamMembershipVersion::try_new(team.clone(), 7).unwrap();
        let active_teams = vec![team.clone()];
        let grant = AccountGrant::create(
            GrantId::try_new("grant-team-support").unwrap(),
            &account,
            GrantSubject::Team(team.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            100,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-team-bound").unwrap(),
                idempotency_key: "reply-team-bound-001".to_owned(),
                request_id: "request-team-bound-001".to_owned(),
                random_id: 12349,
                payload_digest: [7; 32],
                body: body(),
                actor_identity: staff,
                actor_membership_version: 4,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &active_teams,
            std::slice::from_ref(&team_version_7),
            std::slice::from_ref(&grant),
        )
        .unwrap();
        assert_eq!(outbox.reply_team_version(), Some(7));

        let changed_team_version = TeamMembershipVersion::try_new(team.clone(), 8).unwrap();
        let changed_roster = outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &active_teams,
                std::slice::from_ref(&changed_team_version),
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap_err();
        assert_eq!(
            changed_roster.code,
            "COMMUNICATIONS_OUTBOX_AUTHORIZATION_STALE"
        );

        let removed_member = outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                std::slice::from_ref(&team_version_7),
                std::slice::from_ref(&grant),
                4,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap_err();
        assert_eq!(
            removed_member.code,
            "COMMUNICATIONS_OUTBOX_AUTHORIZATION_STALE"
        );
        assert_eq!(outbox.state(), OutboxState::Queued);
    }

    #[test]
    fn update_checkpoint_is_monotonic_and_requires_the_current_session_generation() {
        let account = active_account();
        let mut checkpoint = UpdateCheckpoint::new(&account, 10, 0, 100, 1, 600).unwrap();
        checkpoint
            .advance_after_commit(1, account.session_generation(), 2, 12, 0, 101, 2, 700)
            .unwrap();
        assert_eq!(checkpoint.pts(), 12);
        assert_eq!(
            checkpoint
                .advance_after_commit(2, account.session_generation(), 0, 11, 0, 102, 3, 800)
                .unwrap_err()
                .code,
            "COMMUNICATIONS_UPDATE_CURSOR_REGRESSION"
        );
        assert_eq!(
            checkpoint
                .advance_after_commit(2, account.session_generation() + 1, 1, 13, 0, 102, 3, 800)
                .unwrap_err()
                .code,
            "COMMUNICATIONS_UPDATE_CURSOR_VERSION_CONFLICT"
        );
        checkpoint.mark_gap(900).unwrap();
        assert_eq!(checkpoint.status(), SyncStatus::Gap);
        assert_eq!(
            checkpoint
                .advance_after_commit(3, account.session_generation(), 1, 13, 0, 102, 3, 950)
                .unwrap_err()
                .code,
            "COMMUNICATIONS_SYNC_GAP_ACTIVE"
        );
        checkpoint.resolve_gap(3, 5, 17, 0, 103, 4, 1_000).unwrap();
        assert_eq!(checkpoint.status(), SyncStatus::Current);
        assert_eq!(checkpoint.pts(), 17);
    }

    #[test]
    fn definite_flood_wait_retry_preserves_random_id_and_waits_until_due() {
        let account = active_account();
        let conversation = active_conversation(&account);
        let inbound = inbound_message(&conversation);
        let permit = reply_permit(&conversation, &inbound);
        let staff = actor("staff@example.test");
        let grant = AccountGrant::create(
            GrantId::try_new("grant-retry").unwrap(),
            &account,
            GrantSubject::Employee(staff.clone()),
            GrantPermission::Reply,
            actor("admin@example.test"),
            600,
        )
        .unwrap();
        let mut outbox = OutboxItem::create(
            CreateOutboxItem {
                outbox_id: OutboxId::try_new("outbox-retry").unwrap(),
                idempotency_key: "reply-retry-001".to_owned(),
                request_id: "request-retry-001".to_owned(),
                random_id: 12347,
                payload_digest: [5; 32],
                body: body(),
                actor_identity: staff,
                actor_membership_version: 6,
                occurred_at_unix_nanos: 700,
            },
            &account,
            &conversation,
            &permit,
            &inbound,
            &[],
            &[],
            std::slice::from_ref(&grant),
        )
        .unwrap();
        outbox
            .claim(
                1,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                6,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                1_000,
                800,
            )
            .unwrap();
        outbox
            .mark_sending(
                2,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                6,
                &session_lease(&account, "adapter-1", 1, 4_000),
                1,
                900,
            )
            .unwrap();
        outbox
            .schedule_retry_after_definite_rejection(3, 1, 2_000, "FLOOD_WAIT", 1_000)
            .unwrap();
        assert_eq!(outbox.state(), OutboxState::RetryScheduled);
        assert_eq!(outbox.random_id(), 12347);
        assert!(
            outbox
                .claim(
                    4,
                    &account,
                    &conversation,
                    &permit,
                    &inbound,
                    &[],
                    &[],
                    std::slice::from_ref(&grant),
                    6,
                    &session_lease(&account, "adapter-1", 1, 4_000),
                    2,
                    3_000,
                    1_500,
                )
                .is_err()
        );
        outbox
            .claim(
                4,
                &account,
                &conversation,
                &permit,
                &inbound,
                &[],
                &[],
                std::slice::from_ref(&grant),
                6,
                &session_lease(&account, "adapter-1", 1, 4_000),
                2,
                3_000,
                2_100,
            )
            .unwrap();
        assert_eq!(outbox.random_id(), 12347);
    }

    #[test]
    fn revoked_account_reconnect_keeps_the_same_telegram_identity() {
        let mut account = active_account();
        account.begin_revocation(2, 300).unwrap();
        account.complete_revocation(3, 400).unwrap();
        account.begin_reconnect(4, 500).unwrap();
        assert_eq!(account.status(), AccountStatus::PendingQr);
        assert_eq!(
            account
                .complete_qr(
                    5,
                    TelegramUserId::try_new(7002).unwrap(),
                    false,
                    session_ref(),
                    1,
                    600,
                )
                .unwrap_err()
                .code,
            "COMMUNICATIONS_TELEGRAM_IDENTITY_MISMATCH"
        );
        account
            .complete_qr(
                5,
                TelegramUserId::try_new(7001).unwrap(),
                false,
                SessionReference::try_new("session-ref-reconnect").unwrap(),
                2,
                700,
            )
            .unwrap();
        assert_eq!(account.status(), AccountStatus::Active);
        assert_eq!(account.session_generation(), 2);
    }

    #[test]
    fn conversation_assignment_does_not_grant_account_access() {
        let account = active_account();
        let mut conversation = active_conversation(&account);
        let staff = actor("assigned@example.test");
        conversation
            .assign(1, Some(AccountAssignment::Employee(staff.clone())), 400)
            .unwrap();
        assert!(conversation.assigned_to().is_some());
        assert!(!account.can_read_for(&staff, &[], &[]));
        assert_eq!(conversation.version(), 2);
    }

    #[test]
    fn telegram_text_debug_never_contains_customer_content() {
        let text = TelegramText::try_new("private customer content").unwrap();
        let debug = format!("{text:?}");
        assert!(!debug.contains("private customer content"));
        assert!(debug.contains("utf16_units"));
    }

    #[test]
    fn telegram_text_uses_utf16_limit_not_utf8_byte_limit() {
        assert!(TelegramText::try_new("😀".repeat(2_048)).is_ok());
        assert!(TelegramText::try_new("😀".repeat(2_049)).is_err());
        assert!(TelegramText::try_new("   ").is_err());
    }
}
