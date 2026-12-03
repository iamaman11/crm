//! Private typed client. Only the authenticated CRM owner/communications
//! policy may call this boundary. It is not registered as a public route.
use crate::telegram_runtime_contract::{
    CONFIGURE_PATH, CONTROL_PATH, ConfigureResponse, ControlMetadata, ControlRequest,
    ControlResponse, ControlResult, GENERATION_HEADER, MAX_PASSWORD_BYTES, REQUEST_ID_HEADER,
    RuntimeCommand, RuntimeMode, RuntimeScope, TWO_FACTOR_PATH, VERSION_HEADER,
};
use js_sys::Uint8Array;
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
}

impl RuntimeClient {
    pub fn new(
        env: &Env,
        tenant_id: &str,
        account_id: &str,
        generation: u64,
        key_version: u32,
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
        Ok(Self { stub, scope })
    }

    pub async fn configure(&self) -> Result<()> {
        let body =
            serde_json::to_string(&self.scope).map_err(|_| RuntimeClientError::InvalidScope)?;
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

    pub async fn execute(
        &self,
        request_id: &str,
        command: RuntimeCommand,
    ) -> Result<ControlResult> {
        let metadata = ControlMetadata::new(request_id, self.scope.generation)
            .ok_or(RuntimeClientError::InvalidRequest)?;
        self.configure().await?;
        let body = serde_json::to_string(&ControlRequest { command })
            .map_err(|_| RuntimeClientError::InvalidRequest)?;
        self.control(
            CONTROL_PATH,
            "application/json",
            &metadata,
            JsValue::from_str(&body),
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
