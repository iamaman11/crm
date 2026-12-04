//! Encrypted snapshot objects over the Cloudflare Container outbound R2 binding.
//! No R2 API credentials enter the native container.
use super::{MAGIC, MAX_FILE, ProofScope, Snapshot, StoreError, seal, unseal};
use reqwest::{
    Client, StatusCode, Url,
    header::{ETAG, IF_MATCH, IF_NONE_MATCH},
};
use serde::Serialize;
use std::sync::Mutex;
use std::{
    sync::mpsc::{self, SyncSender},
    thread::{self, JoinHandle},
    time::Duration,
};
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
        Self::build(endpoint)
    }

    #[cfg(test)]
    pub(super) fn with_test_endpoint(endpoint: &str) -> Result<Self, StoreError> {
        let endpoint = Url::parse(endpoint).map_err(|_| StoreError::InvalidState)?;
        if endpoint.scheme() != "http" || endpoint.host_str() != Some("127.0.0.1") {
            return Err(StoreError::InvalidState);
        }
        Self::build(endpoint)
    }

    fn build(endpoint: Url) -> Result<Self, StoreError> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|_| StoreError::Unavailable)?;
        Ok(Self { client, endpoint })
    }

    fn index_partition(&self, partition: u32) -> Result<Self, StoreError> {
        if partition > 0x7ffff {
            return Err(StoreError::InvalidState);
        }
        let mut endpoint = self.endpoint.clone();
        endpoint.set_path(&format!("/session/index/{partition:08x}.enc"));
        Ok(Self {
            client: self.client.clone(),
            endpoint,
        })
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
        let mut scope_id = [0u8; 32];
        scope_id[..16].copy_from_slice(&nonce);
        let scope = ProofScope::for_crm_scope(scope_id, 1, 1)?;
        let key = Zeroizing::new([0x5a; 32]);
        let snapshot = Snapshot::fresh(scope);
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

enum CommitCommand {
    Persist {
        envelope: Zeroizing<Vec<u8>>,
        reply: SyncSender<Result<(), StoreError>>,
    },
    ReadIndex {
        partition: u32,
        reply: SyncSender<Result<Option<R2Snapshot>, StoreError>>,
    },
    WriteIndex {
        partition: u32,
        envelope: Zeroizing<Vec<u8>>,
        expected_etag: Option<String>,
        reply: SyncSender<Result<(), StoreError>>,
    },
    Shutdown,
}

/// Serializes durable R2 writes for one account session. The caller waits for
/// the exact encrypted snapshot to commit before a Grammers Session or journal
/// mutation returns. Network I/O runs on its own Tokio thread, not by re-entering
/// the caller's Tokio executor.
pub(super) struct R2Committer {
    sender: SyncSender<CommitCommand>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl R2Committer {
    pub(super) fn new(store: R2SnapshotStore, initial_etag: String) -> Result<Self, StoreError> {
        if initial_etag.is_empty() || initial_etag.len() > 256 {
            return Err(StoreError::Protocol);
        }
        let endpoint = store.endpoint.clone();
        let (sender, receiver) = mpsc::sync_channel::<CommitCommand>(0);
        let (ready_sender, ready_receiver) = mpsc::sync_channel(0);
        let thread = thread::Builder::new()
            .name("crm-telegram-r2-commit".to_owned())
            .spawn(move || {
                let runtime = match tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    Ok(runtime) => runtime,
                    Err(_) => {
                        let _ = ready_sender.send(false);
                        return;
                    }
                };
                let store = {
                    let _runtime_guard = runtime.enter();
                    R2SnapshotStore::build(endpoint)
                };
                let store = match store {
                    Ok(store) => store,
                    Err(_) => {
                        let _ = ready_sender.send(false);
                        return;
                    }
                };
                let _ = ready_sender.send(true);
                let mut etag = initial_etag;
                while let Ok(command) = receiver.recv() {
                    match command {
                        CommitCommand::Persist { envelope, reply } => {
                            let result = runtime
                                .block_on(store.compare_and_swap(&envelope, &etag))
                                .map(|next_etag| etag = next_etag);
                            let failed = result.is_err();
                            let _ = reply.send(result.map(|_| ()));
                            if failed {
                                break;
                            }
                        }
                        CommitCommand::ReadIndex { partition, reply } => {
                            let result = runtime
                                .block_on(async { store.index_partition(partition)?.load().await });
                            let _ = reply.send(result);
                        }
                        CommitCommand::WriteIndex {
                            partition,
                            envelope,
                            expected_etag,
                            reply,
                        } => {
                            let result = runtime.block_on(async {
                                let index = store.index_partition(partition)?;
                                match expected_etag {
                                    Some(etag) => index.compare_and_swap(&envelope, &etag).await,
                                    None => index.create(&envelope).await,
                                }
                                .map(|_| ())
                            });
                            let _ = reply.send(result);
                        }
                        CommitCommand::Shutdown => break,
                    }
                }
            })
            .map_err(|_| StoreError::Unavailable)?;
        if !ready_receiver.recv().unwrap_or(false) {
            let _ = thread.join();
            return Err(StoreError::Unavailable);
        }
        Ok(Self {
            sender,
            thread: Mutex::new(Some(thread)),
        })
    }

    pub(super) fn read_index(&self, partition: u32) -> Result<Option<R2Snapshot>, StoreError> {
        let (reply, result) = mpsc::sync_channel(0);
        self.sender
            .send(CommitCommand::ReadIndex { partition, reply })
            .map_err(|_| StoreError::Unavailable)?;
        result.recv().map_err(|_| StoreError::Unavailable)?
    }

    pub(super) fn write_index(
        &self,
        partition: u32,
        envelope: Vec<u8>,
        expected_etag: Option<String>,
    ) -> Result<(), StoreError> {
        let (reply, result) = mpsc::sync_channel(0);
        self.sender
            .send(CommitCommand::WriteIndex {
                partition,
                envelope: Zeroizing::new(envelope),
                expected_etag,
                reply,
            })
            .map_err(|_| StoreError::Unavailable)?;
        result.recv().map_err(|_| StoreError::Unavailable)?
    }

    pub(super) fn commit(&self, envelope: Vec<u8>) -> Result<(), StoreError> {
        let (reply, result) = mpsc::sync_channel(0);
        self.sender
            .send(CommitCommand::Persist {
                envelope: Zeroizing::new(envelope),
                reply,
            })
            .map_err(|_| StoreError::Unavailable)?;
        result.recv().map_err(|_| StoreError::Unavailable)?
    }
}

impl Drop for R2Committer {
    fn drop(&mut self) {
        let _ = self.sender.send(CommitCommand::Shutdown);
        if let Ok(thread) = self.thread.get_mut()
            && let Some(thread) = thread.take()
        {
            let _ = thread.join();
        }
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
pub(super) async fn mock_server() -> (String, tokio::task::JoinHandle<()>) {
    use axum::{
        Router,
        body::{Body, Bytes},
        extract::State,
        http::{
            HeaderMap, HeaderValue, StatusCode, Uri,
            header::{ETAG, IF_MATCH, IF_NONE_MATCH},
        },
        response::Response,
        routing::{get, put},
    };
    use std::sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    };

    #[derive(Clone, Default)]
    struct StateData {
        objects: Arc<Mutex<std::collections::BTreeMap<String, (Vec<u8>, String)>>>,
        next_etag: Arc<AtomicU64>,
    }

    async fn get_object(State(state): State<StateData>, uri: Uri) -> Response {
        let current = state.objects.lock().unwrap();
        match current.get(uri.path()) {
            Some((bytes, etag)) => {
                let mut response = Response::new(Body::from(bytes.clone()));
                *response.status_mut() = StatusCode::OK;
                response
                    .headers_mut()
                    .insert(ETAG, HeaderValue::from_str(etag).unwrap());
                response
            }
            None => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Body::empty())
                .unwrap(),
        }
    }

    async fn put_object(
        State(state): State<StateData>,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let mut objects = state.objects.lock().unwrap();
        let current = objects.get(uri.path());
        let create_only = headers.get(IF_NONE_MATCH).is_some_and(|v| v == "*");
        let expected = headers.get(IF_MATCH).and_then(|v| v.to_str().ok());
        if (!create_only && expected.is_none())
            || (create_only && current.is_some())
            || expected
                .is_some_and(|etag| current.as_ref().is_none_or(|(_, current)| current != etag))
        {
            return Response::builder()
                .status(StatusCode::PRECONDITION_FAILED)
                .body(Body::empty())
                .unwrap();
        }
        let next = state.next_etag.fetch_add(1, Ordering::SeqCst) + 1;
        let etag = format!("\"mock-{next}\"");
        objects.insert(uri.path().to_owned(), (body.to_vec(), etag.clone()));
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NO_CONTENT;
        response
            .headers_mut()
            .insert(ETAG, HeaderValue::from_str(&etag).unwrap());
        response
    }

    let state = StateData::default();
    let app = Router::new()
        .route("/session/state.enc", get(get_object).put(put_object))
        .route(
            "/session/index/{partition}",
            get(get_object).put(put_object),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{address}/session/state.enc"), task)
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
