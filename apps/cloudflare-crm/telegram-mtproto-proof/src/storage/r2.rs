//! Encrypted snapshot objects over the Cloudflare Container outbound R2 binding.
//! No R2 API credentials enter the native container.
use super::{MAGIC, MAX_FILE, ProofScope, Snapshot, StoreError, seal, unseal};
use reqwest::{
    Client, StatusCode, Url,
    header::{ETAG, IF_MATCH, IF_NONE_MATCH},
};
use serde::Serialize;
use std::time::Duration;
use zeroize::Zeroizing;

const SESSION_ENDPOINT: &str = "http://crm-r2/session/state.enc";
const PROBE_ENDPOINT: &str = "http://crm-r2/probe/";

#[derive(Clone)]
pub struct R2SnapshotStore {
    client: Client,
    endpoint: Url,
}

pub struct R2Snapshot {
    bytes: Zeroizing<Vec<u8>>,
    etag: String,
}

impl R2Snapshot {
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn etag(&self) -> &str {
        &self.etag
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct R2ProbeStatus {
    pub create: bool,
    pub read: bool,
    pub compare_and_swap: bool,
    pub decrypt_and_validate: bool,
    pub delete: bool,
}

impl R2SnapshotStore {
    /// Fixed virtual hostname intercepted by the owning Durable Object.
    /// No account ID, bucket name, URL or object key is accepted from callers.
    pub fn session() -> Result<Self, StoreError> {
        Self::with_endpoint(SESSION_ENDPOINT)
    }

    fn with_endpoint(endpoint: &str) -> Result<Self, StoreError> {
        let endpoint = Url::parse(endpoint).map_err(|_| StoreError::InvalidState)?;
        if endpoint.scheme() != "http" || endpoint.host_str() != Some("crm-r2") {
            return Err(StoreError::InvalidState);
        }
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| StoreError::Unavailable)?;
        Ok(Self { client, endpoint })
    }

    /// Missing is distinct from an empty session. Restore must never create
    /// a replacement when this method returns None.
    pub async fn load(&self) -> Result<Option<R2Snapshot>, StoreError> {
        let response = self
            .client
            .get(self.endpoint.clone())
            .send()
            .await
            .map_err(|_| StoreError::Unavailable)?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if response.status() != StatusCode::OK {
            return Err(StoreError::Protocol);
        }
        let etag = response_etag(&response)?;
        if response
            .content_length()
            .is_some_and(|size| size > MAX_FILE as u64)
        {
            return Err(StoreError::Capacity);
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| StoreError::Unavailable)?;
        validate_envelope(&bytes)?;
        Ok(Some(R2Snapshot {
            bytes: Zeroizing::new(bytes.to_vec()),
            etag,
        }))
    }

    /// Create-only write. The R2 gateway enforces If-None-Match atomically.
    pub async fn create(&self, envelope: &[u8]) -> Result<String, StoreError> {
        validate_envelope(envelope)?;
        let response = self
            .client
            .put(self.endpoint.clone())
            .header(IF_NONE_MATCH, "*")
            .body(envelope.to_vec())
            .send()
            .await;
        match response {
            Ok(response) if response.status() == StatusCode::PRECONDITION_FAILED => {
                Err(StoreError::AlreadyExists)
            }
            Ok(response) if response.status().is_success() => response_etag(&response),
            Ok(_) => Err(StoreError::Protocol),
            Err(_) => self.reconcile(envelope).await,
        }
    }

    /// Optimistic compare-and-swap. A stale writer cannot overwrite a newer
    /// snapshot even if a Container generation is replaced.
    pub async fn compare_and_swap(
        &self,
        envelope: &[u8],
        etag: &str,
    ) -> Result<String, StoreError> {
        validate_envelope(envelope)?;
        if etag.is_empty() || etag.len() > 256 {
            return Err(StoreError::InvalidState);
        }
        let response = self
            .client
            .put(self.endpoint.clone())
            .header(IF_MATCH, etag)
            .body(envelope.to_vec())
            .send()
            .await;
        match response {
            Ok(response) if response.status() == StatusCode::PRECONDITION_FAILED => {
                Err(StoreError::Conflict)
            }
            Ok(response) if response.status().is_success() => response_etag(&response),
            Ok(_) => Err(StoreError::Protocol),
            Err(_) => self.reconcile(envelope).await,
        }
    }

    async fn reconcile(&self, expected: &[u8]) -> Result<String, StoreError> {
        match self.load().await? {
            Some(snapshot) if snapshot.bytes() == expected => Ok(snapshot.etag().to_owned()),
            _ => Err(StoreError::Unavailable),
        }
    }

    async fn delete(&self, etag: &str) -> Result<(), StoreError> {
        let response = self
            .client
            .delete(self.endpoint.clone())
            .header(IF_MATCH, etag)
            .send()
            .await;
        match response {
            Ok(response) if response.status() == StatusCode::PRECONDITION_FAILED => {
                Err(StoreError::Conflict)
            }
            Ok(response)
                if response.status() == StatusCode::NO_CONTENT
                    || response.status() == StatusCode::NOT_FOUND =>
            {
                Ok(())
            }
            Ok(_) => Err(StoreError::Protocol),
            Err(_) => match self.load().await? {
                None => Ok(()),
                Some(snapshot) if snapshot.etag() != etag => Err(StoreError::Conflict),
                Some(_) => Err(StoreError::Unavailable),
            },
        }
    }

    /// Synthetic encrypted fixture only: create, read, CAS, decrypt/validate,
    /// then delete. No Telegram account or credential is involved.
    pub async fn probe_round_trip() -> Result<R2ProbeStatus, StoreError> {
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce).map_err(|_| StoreError::Unavailable)?;
        let endpoint = format!("{PROBE_ENDPOINT}{}", hex(&nonce));
        let store = Self::with_endpoint(&endpoint)?;
        let scope = ProofScope::new(900_001, 900_002, 1, 1)?;
        let key = Zeroizing::new([0x5a; 32]);
        let snapshot = Snapshot::fresh();
        let plaintext =
            Zeroizing::new(serde_json::to_vec(&snapshot).map_err(|_| StoreError::Corrupt)?);
        let envelope = seal(scope, &key, &plaintext)?;

        let etag = store.create(&envelope).await?;
        let loaded = store.load().await?.ok_or(StoreError::Missing)?;
        if loaded.bytes() != envelope {
            return Err(StoreError::Corrupt);
        }
        let decoded = unseal(scope, &key, loaded.bytes())?;
        let restored: Snapshot =
            serde_json::from_slice(&decoded).map_err(|_| StoreError::Corrupt)?;
        restored.validate(scope)?;

        let replacement = seal(scope, &key, &plaintext)?;
        let next_etag = store.compare_and_swap(&replacement, &etag).await?;
        let latest = store.load().await?.ok_or(StoreError::Missing)?;
        if latest.etag() != next_etag || latest.bytes() != replacement {
            return Err(StoreError::Corrupt);
        }
        store.delete(latest.etag()).await?;
        if store.load().await?.is_some() {
            return Err(StoreError::InvalidState);
        }

        Ok(R2ProbeStatus {
            create: true,
            read: true,
            compare_and_swap: true,
            decrypt_and_validate: true,
            delete: true,
        })
    }
}

fn response_etag(response: &reqwest::Response) -> Result<String, StoreError> {
    response
        .headers()
        .get(ETAG)
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or(StoreError::Protocol)
}

fn validate_envelope(bytes: &[u8]) -> Result<(), StoreError> {
    if bytes.len() < 36 || bytes.len() > MAX_FILE || !bytes.starts_with(MAGIC) {
        return Err(StoreError::Corrupt);
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(DIGITS[(byte >> 4) as usize] as char);
        output.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_envelope_validation_is_bounded_and_versioned() {
        let mut envelope = Vec::from(MAGIC.as_slice());
        envelope.extend_from_slice(&[0; 28]);
        assert!(validate_envelope(&envelope).is_ok());
        assert!(validate_envelope(b"").is_err());
        assert!(validate_envelope(b"not-a-proof-envelope").is_err());
        assert_eq!(hex(&[0, 0x0f, 0xa5, 0xff]), "000fa5ff");
    }
}
