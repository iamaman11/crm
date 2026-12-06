//! Private v1 account-runtime wire contract. The two existing Rust hosts
//! compile this same source; the Durable Object only validates and forwards.
//! No CRM authorization, business records or reusable secrets belong here.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use zeroize::Zeroize;

pub const VERSION: u32 = 1;
pub const CONFIGURE_PATH: &str = "/v1/runtime/configure";
pub const CONTROL_PATH: &str = "/v1/runtime/control";
pub const TWO_FACTOR_PATH: &str = "/v1/runtime/control/2fa";
pub const VERSION_HEADER: &str = "x-crm-telegram-protocol-version";
pub const GENERATION_HEADER: &str = "x-crm-telegram-generation";
pub const REQUEST_ID_HEADER: &str = "x-crm-telegram-request-id";
pub const MAX_PASSWORD_BYTES: usize = 4096;
pub const MAX_REPLY_TEXT_CHARS: usize = 4096;
pub const MAX_CONTROL_BODY_BYTES: usize = 20_000;
const MAX_SAFE_GENERATION: u64 = 9_007_199_254_740_991;

// MTProto random_id uses the full signed 64-bit range. JSON crosses a
// JavaScript Durable Object: a JSON number would corrupt large identifiers.
fn parse_random_id<E: serde::de::Error>(text: &str) -> Result<i64, E> {
    let value = text.parse::<i64>().map_err(E::custom)?;
    if value == 0 || value.to_string() != text {
        return Err(E::custom("invalid canonical random_id"));
    }
    Ok(value)
}

mod decimal_random_id {
    use super::*;

    pub fn serialize<S: Serializer>(value: &i64, serializer: S) -> Result<S::Ok, S::Error> {
        if *value == 0 {
            return Err(serde::ser::Error::custom("random_id must be nonzero"));
        }
        serializer.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
        let value = String::deserialize(deserializer)?;
        parse_random_id(&value)
    }
}

mod optional_random_id {
    use super::*;

    pub fn serialize<S: Serializer>(value: &Option<i64>, serializer: S) -> Result<S::Ok, S::Error> {
        match value {
            Some(0) => Err(serde::ser::Error::custom("random_id must be nonzero")),
            Some(value) => serializer.serialize_some(&value.to_string()),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<i64>, D::Error> {
        Option::<String>::deserialize(deserializer)?
            .as_deref()
            .map(parse_random_id)
            .transpose()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeMode {
    Account,
    Smoke,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeScope {
    pub generation: u64,
    pub key_version: u32,
    pub mode: RuntimeMode,
}

impl RuntimeScope {
    pub fn is_valid(self) -> bool {
        valid_generation(self.generation) && self.key_version > 0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigureResponse {
    pub configured: bool,
    pub generation: u64,
    pub key_version: u32,
    pub mode: RuntimeMode,
}

impl ConfigureResponse {
    pub fn matches(self, scope: RuntimeScope) -> bool {
        self.configured
            && self.generation == scope.generation
            && self.key_version == scope.key_version
            && self.mode == scope.mode
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeCommand {
    StartQr,
    PollQr,
    InitializeRecovery,
    RecoverOnce,
    Revoke,
    Status,
    ListMessages,
    AcknowledgeMessages,
    ListAcceptedReplies,
    AcknowledgeReplies,
    SendReply,
    GetReplyOutcome,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlRequest {
    pub command: RuntimeCommand,
    #[serde(default)]
    pub after: Option<MessageCursor>,
    #[serde(default)]
    pub limit: Option<u16>,
    #[serde(default)]
    pub peer_user_id: Option<i64>,
    #[serde(default)]
    pub inbound_message_id: Option<i32>,
    #[serde(default, with = "optional_random_id")]
    pub random_id: Option<i64>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub accepted_replies: Vec<AcceptedReply>,
}

impl Default for ControlRequest {
    fn default() -> Self {
        Self {
            command: RuntimeCommand::Status,
            after: None,
            limit: None,
            peer_user_id: None,
            inbound_message_id: None,
            random_id: None,
            text: None,
            accepted_replies: Vec::new(),
        }
    }
}

impl Drop for ControlRequest {
    fn drop(&mut self) {
        if let Some(text) = &mut self.text {
            text.zeroize();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageCursor {
    pub revision: u64,
    pub peer_user_id: i64,
    pub message_id: i32,
}

/// Provider-observed media metadata only; no bytes or download authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeMediaKind {
    Photo,
    Document,
    Unsupported,
}

/// Provider file identity and descriptive metadata, never a download handle.
/// Decimal strings preserve exact integers across the JavaScript boundary.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeAttachment {
    pub source_id: String,
    pub media_type: Option<String>,
    pub size_bytes: Option<String>,
}

impl RuntimeAttachment {
    pub fn valid_media_type(value: &str) -> bool {
        let Some((kind, subtype)) = value.split_once('/') else {
            return false;
        };
        let token = |value: &str| {
            !value.is_empty()
                && value.len() <= 127
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"!##[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeMessage {^_.+-".contains(&byte))
        };
        token(kind) && token(subtype)
    }

    pub fn valid_for(&self, kind: Option<RuntimeMediaKind>) -> bool {
        self.valid()
            && match kind {
                Some(RuntimeMediaKind::Document) => true,
                Some(RuntimeMediaKind::Photo) => {
                    self.media_type.is_none() && self.size_bytes.is_none()
                }
                _ => false,
            }
    }

    pub fn valid(&self) -> bool {
        self.source_id
            .parse::<i64>()
            .ok()
            .is_some_and(|id| id != 0 && id.to_string() == self.source_id)
            && self.media_type.as_deref().is_none_or(Self::valid_media_type)
            && self.size_bytes.as_deref().is_none_or(|value| {
                value
                    .parse::<i64>()
                    .ok()
                    .is_some_and(|size| size >= 0 && size.to_string() == value)
            })
    }
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeMessage {
    pub peer_user_id: i64,
    pub message_id: i32,
    pub outgoing: bool,
    pub sent_at: i32,
    pub edited_at: Option<i32>,
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_kind: Option<RuntimeMediaKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<RuntimeAttachment>,
    pub deleted: bool,
}

impl Drop for RuntimeMessage {
    fn drop(&mut self) {
        if let Some(text) = &mut self.text {
            text.zeroize();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptedReply {
    #[serde(with = "decimal_random_id")]
    pub random_id: i64,
    pub message_id: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum RuntimeSendOutcome {
    Accepted {
        message_id: i32,
    },
    Unknown,
    Held {
        code: FailureCode,
        retry_after_seconds: Option<u32>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlMetadata {
    pub request_id: String,
    pub generation: u64,
}

impl ControlMetadata {
    pub fn new(request_id: &str, generation: u64) -> Option<Self> {
        if !valid_generation(generation) || !valid_request_id(request_id) {
            return None;
        }
        Some(Self {
            request_id: request_id.to_owned(),
            generation,
        })
    }

    pub fn from_headers(version: &str, generation: &str, request_id: &str) -> Option<Self> {
        if version != "1" {
            return None;
        }
        let number = generation.parse::<u64>().ok()?;
        if number.to_string() != generation {
            return None;
        }
        Self::new(request_id, number)
    }
}

fn valid_generation(generation: u64) -> bool {
    generation > 0 && generation <= MAX_SAFE_GENERATION
}

fn valid_request_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase(),
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthPhase {
    New,
    Waiting,
    PasswordRequired,
    Verified,
    Failed,
    ReauthRequired,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeStatus {
    pub telegram_user_id: Option<i64>,
    pub auth_phase: AuthPhase,
    pub runner_alive: bool,
    pub send_ready: bool,
}

/// A QR URI is an owner-only ephemeral credential. No Debug implementation.
#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
pub enum AuthProgress {
    New,
    Waiting { login_uri: String, expires_at: i64 },
    PasswordRequired { expires_at: i64 },
    Verified { telegram_user_id: i64 },
    Failed,
    ReauthRequired,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryOutcome {
    Initialized,
    CaughtUp,
    More,
    SyncGap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    InvalidConfiguration,
    InvalidTransition,
    AuthorizationFailed,
    UnexpectedLoginToken,
    IdentityMismatch,
    SessionStorage,
    ProviderRead,
    InvalidPrivatePeer,
    InvalidReply,
    JournalUnconfirmed,
    RevocationUnconfirmed,
    RecoveryCursorInvalid,
    RecoveryCheckpointAbsent,
    RecoveryGapActive,
    RecoveryCommitUnconfirmed,
    RecoveryPeerUnresolved,
    UnexpectedPasswordChallenge,
    OwnerPasswordRejected,
    InvalidOwnerPassword,
    RunnerUnavailable,
    UpdateStreamClosed,
    ClockInvalid,
    FloodWait,
    PeerFlood,
    UnresolvedSend,
    ReauthRequired,
    ControlOutcomeUnknown,
    ControlReplayRequiresStatus,
    ControlRequestConflict,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ControlResult {
    Auth {
        progress: AuthProgress,
    },
    Status {
        status: RuntimeStatus,
    },
    Recovery {
        outcome: RecoveryOutcome,
    },
    Messages {
        items: Vec<RuntimeMessage>,
        next_cursor: Option<MessageCursor>,
        has_more: bool,
        revision: u64,
    },
    MessagesAcknowledged {
        through: MessageCursor,
    },
    AcceptedReplies {
        receipts: Vec<AcceptedReply>,
    },
    RepliesAcknowledged {
        receipts: Vec<AcceptedReply>,
    },
    SendOutcome {
        #[serde(with = "decimal_random_id")]
        random_id: i64,
        outcome: RuntimeSendOutcome,
    },
    ReplyOutcome {
        #[serde(with = "decimal_random_id")]
        random_id: i64,
        outcome: Option<RuntimeSendOutcome>,
    },
    Rejected {
        code: FailureCode,
        retry_after_seconds: Option<u32>,
    },
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlResponse {
    pub protocol_version: u32,
    pub request_id: String,
    pub generation: u64,
    pub result: ControlResult,
}

impl ControlResponse {
    pub fn new(metadata: ControlMetadata, result: ControlResult) -> Self {
        Self {
            protocol_version: VERSION,
            request_id: metadata.request_id,
            generation: metadata.generation,
            result,
        }
    }

    pub fn matches(&self, metadata: &ControlMetadata) -> bool {
        self.protocol_version == VERSION
            && self.request_id == metadata.request_id
            && self.generation == metadata.generation
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "123e4567-e89b-12d3-a456-426614174000";

    #[test]
    fn metadata_is_canonical_and_generation_bounded() {
        assert!(ControlMetadata::from_headers("1", "7", ID).is_some());
        assert!(ControlMetadata::from_headers("2", "7", ID).is_none());
        assert!(ControlMetadata::from_headers("1", "07", ID).is_none());
        assert!(ControlMetadata::from_headers("1", "0", ID).is_none());
        assert!(ControlMetadata::from_headers("1", "9007199254740992", ID).is_none());
        assert!(ControlMetadata::from_headers("1", "7", "not-a-uuid").is_none());
    }

    #[test]
    fn requests_reject_unknown_commands_and_fields() {
        let request: ControlRequest = serde_json::from_str(r#"{"command":"start_qr"}"#).unwrap();
        assert_eq!(request.command, RuntimeCommand::StartQr);
        assert!(serde_json::from_str::<ControlRequest>(r#"{"command":"send_raw"}"#).is_err());
        assert!(
            serde_json::from_str::<ControlRequest>(r#"{"command":"status","password":"x"}"#)
                .is_err()
        );
    }

    #[test]
    fn full_width_random_id_survives_the_json_boundary() {
        for random_id in [i64::MIN, i64::MAX, -9_007_199_254_740_993] {
            let request = ControlRequest {
                command: RuntimeCommand::GetReplyOutcome,
                after: None,
                limit: None,
                peer_user_id: None,
                inbound_message_id: None,
                random_id: Some(random_id),
                text: None,
                accepted_replies: Vec::new(),
            };
            let encoded = serde_json::to_value(&request).unwrap();
            assert_eq!(encoded["random_id"], random_id.to_string());
            let decoded: ControlRequest = serde_json::from_value(encoded).unwrap();
            assert_eq!(decoded.random_id, Some(random_id));
            let result = ControlResult::SendOutcome {
                random_id,
                outcome: RuntimeSendOutcome::Unknown,
            };
            let encoded = serde_json::to_value(result).unwrap();
            assert_eq!(encoded["random_id"], random_id.to_string());
            let decoded: ControlResult = serde_json::from_value(encoded).unwrap();
            assert!(matches!(
                decoded,
                ControlResult::SendOutcome { random_id: id, .. } if id == random_id
            ));
        }
        for invalid in ["0", "01", "-0", "9223372036854775808"] {
            let value = serde_json::json!({"command":"get_reply_outcome","random_id":invalid});
            assert!(serde_json::from_value::<ControlRequest>(value).is_err());
        }
    }

    #[test]
    fn response_correlation_checks_request_and_generation() {
        let metadata = ControlMetadata::new(ID, 7).unwrap();
        let response = ControlResponse::new(
            metadata.clone(),
            ControlResult::Recovery {
                outcome: RecoveryOutcome::CaughtUp,
            },
        );
        assert!(response.matches(&metadata));
        assert!(!response.matches(&ControlMetadata::new(ID, 8).unwrap()));
        let mut encoded = serde_json::to_value(response).unwrap();
        encoded["protocol_version"] = 2.into();
        let decoded: ControlResponse = serde_json::from_value(encoded).unwrap();
        assert!(!decoded.matches(&metadata));
    }
}
