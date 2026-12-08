//! Private typed client. Only the authenticated CRM owner/communications
//! policy may call this boundary. It is not registered as a public route.
use crate::telegram_runtime_contract::{
    CONFIGURE_PATH, CONTROL_PATH, ConfigureResponse, ControlMetadata, ControlRequest,
    ControlResponse, ControlResult, GENERATION_HEADER, MAX_PASSWORD_BYTES, MAX_REPLY_TEXT_CHARS,
    MessageCursor, REQUEST_ID_HEADER, RuntimeCommand, RuntimeMode, RuntimeScope, TWO_FACTOR_PATH,
    VERSION_HEADER,
};
use js_sys::Uint8Array;
use serde::Serialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{Env, Headers, Method, Request, RequestInit, durable::Stub};

const ORIGIN: &str = "https://telegram-runtime";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeClientError {
    InvalidScope,
    InvalidIdentity,
    InvalidRequest,
    InvalidPassword,
    Transport,
    HttpStatus(u16),
    InvalidResponse,
    ResponseMismatch,
}

type Result<T> = std::result::Result<T, RuntimeClientError>;

pub struct RuntimeClient {
    stub: Stub,
    scope: RuntimeScope,
    name: String,
    require_existing_session: bool,
}

#[derive(Serialize)]
struct RuntimeConfigureRequest {
    generation: u64,
    key_version: u32,
    mode: RuntimeMode,
    runtime_name: String,
    require_existing_session: bool,
}

impl RuntimeClient {
    pub fn new(
        env: &Env,
        tenant_id: &str,
        account_id: &str,
        generation: u64,
        key_version: u32,
        require_existing_session: bool,
    ) -> Result<Self> {
        let scope = RuntimeScope {
            generation,
            key_version,
            mode: RuntimeMode::Account,
        };
        if !scope.is_valid() {
            return Err(RuntimeClientError::InvalidScope);
        }
        let name = runtime_name(tenant_id, account_id)?;
        let namespace = env
            .durable_object("TELEGRAM_RUNTIME")
            .map_err(|_| RuntimeClientError::Transport)?;
        let stub = namespace
            .id_from_name(&name)
            .and_then(|id| id.get_stub())
            .map_err(|_| RuntimeClientError::Transport)?;
        Ok(Self {
            stub,
            scope,
            name,
            require_existing_session,
        })
    }

    pub async fn configure(&self) -> Result<()> {
        let body = serde_json::to_string(&RuntimeConfigureRequest {
            generation: self.scope.generation,
            key_version: self.scope.key_version,
            mode: self.scope.mode,
            runtime_name: self.name.clone(),
            require_existing_session: self.require_existing_session,
        })
        .map_err(|_| RuntimeClientError::InvalidScope)?;
        let request = post(
            CONFIGURE_PATH,
            "application/json",
            Headers::new(),
            JsValue::from_str(&body),
        )?;
        let mut response = self
            .stub
            .fetch_with_request(request)
            .await
            .map_err(|_| RuntimeClientError::Transport)?;
        if response.status_code() != 200 {
            return Err(RuntimeClientError::HttpStatus(response.status_code()));
        }
        let configured: ConfigureResponse = serde_json::from_slice(
            &response
                .bytes()
                .await
                .map_err(|_| RuntimeClientError::Transport)?,
        )
        .map_err(|_| RuntimeClientError::InvalidResponse)?;
        if !configured.matches(self.scope) {
            return Err(RuntimeClientError::ResponseMismatch);
        }
        Ok(())
    }

    /// Schedule immediate account work after activation or enqueue.
    /// No message data or employee identity crosses this private boundary.
    pub async fn request_update_wake(&self) -> Result<()> {
        self.wake(false).await
    }

    /// Cron only restores a missing/due alarm, never a future provider wait.
    pub async fn request_recovery_wake(&self) -> Result<()> {
        self.wake(true).await
    }

    async fn wake(&self, recovery: bool) -> Result<()> {
        let headers = Headers::new();
        headers
            .set(GENERATION_HEADER, &self.scope.generation.to_string())
            .map_err(|_| RuntimeClientError::Transport)?;
        if recovery {
            headers
                .set("x-crm-telegram-wake", "recovery")
                .map_err(|_| RuntimeClientError::Transport)?;
        }
        let mut init = RequestInit::new();
        init.with_method(Method::Post).with_headers(headers);
        let request = Request::new_with_init(&format!("{ORIGIN}/internal/updates/wake"), &init)
            .map_err(|_| RuntimeClientError::Transport)?;
        let response = self
            .stub
            .fetch_with_request(request)
            .await
            .map_err(|_| RuntimeClientError::Transport)?;
        if response.status_code() != 204 {
            return Err(RuntimeClientError::HttpStatus(response.status_code()));
        }
        Ok(())
    }

    pub async fn execute(
        &self,
        request_id: &str,
        command: RuntimeCommand,
    ) -> Result<ControlResult> {
        self.execute_request(
            request_id,
            ControlRequest {
                command,
                after: None,
                limit: None,
                peer_user_id: None,
                inbound_message_id: None,
                random_id: None,
                text: None,
                accepted_replies: Vec::new(),
            },
        )
        .await
    }

    pub async fn list_messages(
        &self,
        request_id: &str,
        after: Option<MessageCursor>,
        limit: u16,
    ) -> Result<ControlResult> {
        if !(1..=100).contains(&limit) {
            return Err(RuntimeClientError::InvalidRequest);
        }
        self.execute_request(
            request_id,
            ControlRequest {
                command: RuntimeCommand::ListMessages,
                after,
                limit: Some(limit),
                peer_user_id: None,
                inbound_message_id: None,
                random_id: None,
                text: None,
                accepted_replies: Vec::new(),
            },
        )
        .await
    }

    pub async fn acknowledge_messages(
        &self,
        request_id: &str,
        through: MessageCursor,
    ) -> Result<ControlResult> {
        self.execute_request(
            request_id,
            ControlRequest {
                command: RuntimeCommand::AcknowledgeMessages,
                after: Some(through),
                limit: None,
                peer_user_id: None,
                inbound_message_id: None,
                random_id: None,
                text: None,
                accepted_replies: Vec::new(),
            },
        )
        .await
    }

    pub async fn list_accepted_replies(&self, request_id: &str) -> Result<ControlResult> {
        self.execute_request(
            request_id,
            ControlRequest {
                command: RuntimeCommand::ListAcceptedReplies,
                after: None,
                limit: Some(100),
                peer_user_id: None,
                inbound_message_id: None,
                random_id: None,
                text: None,
                accepted_replies: Vec::new(),
            },
        )
        .await
    }

    pub async fn acknowledge_replies(
        &self,
        request_id: &str,
        receipts: Vec<crate::telegram_runtime_contract::AcceptedReply>,
    ) -> Result<ControlResult> {
        self.execute_request(
            request_id,
            ControlRequest {
                command: RuntimeCommand::AcknowledgeReplies,
                after: None,
                limit: None,
                peer_user_id: None,
                inbound_message_id: None,
                random_id: None,
                text: None,
                accepted_replies: receipts,
            },
        )
        .await
    }

    /// Prepare all fallible local serialization and runtime configuration
    /// before the owner crosses the durable SENDING authorization fence.
    pub(crate) async fn prepare_reply(
        &self,
        request_id: &str,
        peer_user_id: i64,
        inbound_message_id: i32,
        random_id: i64,
        text: String,
    ) -> Result<PreparedReply<'_>> {
        if peer_user_id <= 0
            || inbound_message_id <= 0
            || random_id == 0
            || text.is_empty()
            || text.chars().count() > MAX_REPLY_TEXT_CHARS
        {
            return Err(RuntimeClientError::InvalidRequest);
        }
        let metadata = ControlMetadata::new(request_id, self.scope.generation)
            .ok_or(RuntimeClientError::InvalidRequest)?;
        let request = ControlRequest {
            command: RuntimeCommand::SendReply,
            after: None,
            limit: None,
            peer_user_id: Some(peer_user_id),
            inbound_message_id: Some(inbound_message_id),
            random_id: Some(random_id),
            text: Some(text),
            accepted_replies: Vec::new(),
        };
        let body = SecretBytes(
            serde_json::to_vec(&request).map_err(|_| RuntimeClientError::InvalidRequest)?,
        );
        let array = SecretArray(Uint8Array::from(body.0.as_slice()));
        self.configure().await?;
        Ok(PreparedReply {
            client: self,
            metadata,
            body: array,
        })
    }

    pub async fn reply_outcome(&self, request_id: &str, random_id: i64) -> Result<ControlResult> {
        if random_id == 0 {
            return Err(RuntimeClientError::InvalidRequest);
        }
        self.execute_request(
            request_id,
            ControlRequest {
                command: RuntimeCommand::GetReplyOutcome,
                after: None,
                limit: None,
                peer_user_id: None,
                inbound_message_id: None,
                random_id: Some(random_id),
                text: None,
                accepted_replies: Vec::new(),
            },
        )
        .await
    }

    async fn execute_request(
        &self,
        request_id: &str,
        request: ControlRequest,
    ) -> Result<ControlResult> {
        let metadata = ControlMetadata::new(request_id, self.scope.generation)
            .ok_or(RuntimeClientError::InvalidRequest)?;
        self.configure().await?;
        let body = SecretBytes(
            serde_json::to_vec(&request).map_err(|_| RuntimeClientError::InvalidRequest)?,
        );
        let array = SecretArray(Uint8Array::from(body.0.as_slice()));
        self.control(
            CONTROL_PATH,
            "application/json",
            &metadata,
            array.0.clone().into(),
        )
        .await
    }

    /// The caller transfers an owner-authorized password. This method never
    /// serializes it as JSON or logs it, and clears buffers it owns on drop.
    pub async fn complete_owner_password(
        &self,
        request_id: &str,
        password: Vec<u8>,
    ) -> Result<ControlResult> {
        let password = SecretBytes(password);
        if password.0.is_empty() || password.0.len() > MAX_PASSWORD_BYTES {
            return Err(RuntimeClientError::InvalidPassword);
        }
        let metadata = ControlMetadata::new(request_id, self.scope.generation)
            .ok_or(RuntimeClientError::InvalidRequest)?;
        self.configure().await?;
        let array = SecretArray(Uint8Array::from(password.0.as_slice()));
        self.control(
            TWO_FACTOR_PATH,
            "application/octet-stream",
            &metadata,
            array.0.clone().into(),
        )
        .await
    }

    async fn control(
        &self,
        path: &str,
        content_type: &str,
        metadata: &ControlMetadata,
        body: JsValue,
    ) -> Result<ControlResult> {
        let headers = Headers::new();
        headers
            .set(VERSION_HEADER, "1")
            .and_then(|()| headers.set(GENERATION_HEADER, &metadata.generation.to_string()))
            .and_then(|()| headers.set(REQUEST_ID_HEADER, &metadata.request_id))
            .map_err(|_| RuntimeClientError::Transport)?;
        let request = post(path, content_type, headers, body)?;
        let mut response = self
            .stub
            .fetch_with_request(request)
            .await
            .map_err(|_| RuntimeClientError::Transport)?;
        if response.status_code() != 200 {
            return Err(RuntimeClientError::HttpStatus(response.status_code()));
        }
        let decoded: ControlResponse = serde_json::from_slice(
            &response
                .bytes()
                .await
                .map_err(|_| RuntimeClientError::Transport)?,
        )
        .map_err(|_| RuntimeClientError::InvalidResponse)?;
        if !decoded.matches(metadata) {
            return Err(RuntimeClientError::ResponseMismatch);
        }
        Ok(decoded.result)
    }
}

/// Single-use private command. It cannot be cloned or sent twice; the
/// owner must first commit the D1 SENDING fence. No configure round-trip
/// occurs between that fence and forwarding the command.
pub(crate) struct PreparedReply<'a> {
    client: &'a RuntimeClient,
    metadata: ControlMetadata,
    body: SecretArray,
}

impl PreparedReply<'_> {
    pub(crate) async fn send(self) -> Result<ControlResult> {
        self.client
            .control(
                CONTROL_PATH,
                "application/json",
                &self.metadata,
                self.body.0.clone().into(),
            )
            .await
    }
}

struct SecretBytes(Vec<u8>);

impl Drop for SecretBytes {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

struct SecretArray(Uint8Array);

impl Drop for SecretArray {
    fn drop(&mut self) {
        self.0.fill(0, 0, self.0.length());
    }
}

fn post(path: &str, content_type: &str, headers: Headers, body: JsValue) -> Result<Request> {
    headers
        .set("content-type", content_type)
        .map_err(|_| RuntimeClientError::Transport)?;
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_headers(headers)
        .with_body(Some(body));
    Request::new_with_init(&format!("{ORIGIN}{path}"), &init)
        .map_err(|_| RuntimeClientError::Transport)
}

pub(crate) fn runtime_name(tenant_id: &str, account_id: &str) -> Result<String> {
    for value in [tenant_id, account_id] {
        if value.is_empty() || value.len() > 256 || value.contains('\0') {
            return Err(RuntimeClientError::InvalidIdentity);
        }
    }
    let mut hash = Sha256::new();
    hash.update(b"crm-telegram-runtime-v1\0");
    hash.update(tenant_id.as_bytes());
    hash.update([0]);
    hash.update(account_id.as_bytes());
    let digest = hash.finalize();
    let mut name = String::from("crm-telegram-v1-");
    use std::fmt::Write as _;
    for byte in digest {
        write!(name, "{byte:02x}").map_err(|_| RuntimeClientError::InvalidIdentity)?;
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_scope_matches_gateway_identity_vector() {
        let actual = runtime_name("tenant-a", "telegram-account-1").unwrap();
        assert_eq!(
            actual,
            "crm-telegram-v1-e21fca73e94599b86ddc4f3dd642d082986594bf4c2fbce9756e74aa3059905f"
        );
        assert_ne!(
            actual,
            runtime_name("tenant-b", "telegram-account-1").unwrap()
        );
        assert!(runtime_name("", "telegram-account-1").is_err());
        assert!(runtime_name("tenant-a\0x", "telegram-account-1").is_err());
    }
}
