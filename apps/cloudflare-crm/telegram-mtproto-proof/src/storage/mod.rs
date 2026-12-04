//! Encrypted proof storage for the local harness and Cloudflare R2 adapter.
//! Not CRM business data or a distributed account lease.

mod journal;
#[cfg(feature = "container")]
mod r2;
mod session;

use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use grammers_session::{
    SessionData,
    types::{DcOption, PeerId, PeerInfo, UpdatesState},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};
use zeroize::{Zeroize, Zeroizing};

use crate::{NativeTransport, ProviderError, RecoveryCursor};
use grammers_mtsender::SenderPoolRunner;
use grammers_session::updates::UpdatesLike;
use journal::{MessageRecord, ReplyRecord};
use tokio::sync::mpsc::Receiver;

pub use journal::{JournalStatus, PendingReply, PendingState, ProofJournal};
#[cfg(feature = "container")]
pub use r2::{R2ProbeStatus, R2Snapshot, R2SnapshotStore};
pub use session::ProofSession;

// Account-wide journal schema; intentionally incompatible with the single-peer proof.
const MAGIC: &[u8; 8] = b"CRMTGA04";
const MAX_PLAINTEXT: usize = 16 * 1024 * 1024;
pub(super) const MAX_CACHED_PEERS: usize = 20_000;
const MAX_FILE: usize = MAX_PLAINTEXT + 8 + 12 + 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    InvalidScope,
    InvalidDirectory,
    LockUnavailable,
    AlreadyExists,
    Missing,
    Io,
    Corrupt,
    Authentication,
    InvalidState,
    Revoked,
    RevocationPending,
    Poisoned,
    Capacity,
    Conflict,
    Unavailable,
    Protocol,
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never forward paths, serialization errors, peer data or key material.
        write!(f, "telegram proof storage: {self:?}")
    }
}

impl std::error::Error for StoreError {}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct ProofScope {
    scope_id: [u8; 32],
    expected_telegram_user_id: Option<i64>,
    generation: u64,
    key_version: u32,
}

impl ProofScope {
    /// Local developer-harness scope bound to a known disposable Telegram user.
    /// Cloudflare account runtimes must use for_crm_scope before QR login.
    pub fn new(account: i64, generation: u64, key_version: u32) -> Result<Self, StoreError> {
        if PeerId::user(account).is_none() || account <= 0 || generation == 0 || key_version == 0 {
            return Err(StoreError::InvalidScope);
        }
        let mut scope_id = [0; 32];
        scope_id[..8].copy_from_slice(b"LEGACY01");
        scope_id[8..16].copy_from_slice(&account.to_be_bytes());
        Ok(Self {
            scope_id,
            expected_telegram_user_id: Some(account),
            generation,
            key_version,
        })
    }

    /// Opaque tenant/account scope supplied by the account-scoped Durable Object.
    /// Telegram identity is unknown until owner-authorized QR/2FA and get_me.
    pub fn for_crm_scope(
        scope_id: [u8; 32],
        generation: u64,
        key_version: u32,
    ) -> Result<Self, StoreError> {
        if scope_id == [0; 32] || generation == 0 || key_version == 0 {
            return Err(StoreError::InvalidScope);
        }
        Ok(Self {
            scope_id,
            expected_telegram_user_id: None,
            generation,
            key_version,
        })
    }

    pub fn scope_id(self) -> [u8; 32] {
        self.scope_id
    }

    fn expected_telegram_user_id(self) -> Option<i64> {
        self.expected_telegram_user_id
    }

    pub fn generation(self) -> u64 {
        self.generation
    }

    pub fn key_version(self) -> u32 {
        self.key_version
    }

    fn aad(self) -> Vec<u8> {
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&self.scope_id);
        bytes.extend(self.generation.to_be_bytes());
        bytes.extend(self.key_version.to_be_bytes());
        bytes
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct CursorRecord {
    pts: i32,
    qts: i32,
    date: i32,
    seq: i32,
}

impl From<RecoveryCursor> for CursorRecord {
    fn from(cursor: RecoveryCursor) -> Self {
        Self {
            pts: cursor.pts(),
            qts: cursor.qts(),
            date: cursor.date(),
            seq: cursor.seq(),
        }
    }
}

impl CursorRecord {
    fn cursor(self) -> Result<RecoveryCursor, StoreError> {
        RecoveryCursor::new(self.pts, self.qts, self.date, self.seq)
            .map_err(|_| StoreError::InvalidState)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum Checkpoint {
    Absent,
    Current(CursorRecord),
    Gap {
        before: CursorRecord,
        provider_pts: i32,
    },
}

// No Debug implementation for any record containing provider credentials.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    revision: u64,
    telegram_user_id: Option<i64>,
    revoked: bool,
    revocation_pending: bool,
    home_dc: i32,
    dc_options: BTreeMap<i32, DcOption>,
    peers: Vec<PeerInfo>,
    library_updates: UpdatesState,
    checkpoint: Checkpoint,
    messages: BTreeMap<String, MessageRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archived_through: Option<crate::runtime_contract::MessageCursor>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    archived_partitions: BTreeSet<u32>,
    excluded_message_ids: BTreeSet<i32>,
    replies: BTreeMap<i64, ReplyRecord>,
}

impl Snapshot {
    fn fresh(scope: ProofScope) -> Self {
        let data = SessionData::default();
        Self {
            revision: 1,
            telegram_user_id: scope.expected_telegram_user_id(),
            revoked: false,
            revocation_pending: false,
            home_dc: data.home_dc,
            dc_options: data.dc_options.into_iter().collect(),
            peers: Vec::new(),
            library_updates: UpdatesState::default(),
            checkpoint: Checkpoint::Absent,
            messages: BTreeMap::new(),
            archived_through: None,
            archived_partitions: BTreeSet::new(),
            excluded_message_ids: BTreeSet::new(),
            replies: BTreeMap::new(),
        }
    }

    fn clear_credentials(&mut self) {
        for dc in self.dc_options.values_mut() {
            if let Some(key) = dc.auth_key.as_mut() {
                key.zeroize();
            }
            dc.auth_key = None;
        }
        self.peers.clear();
        self.library_updates = UpdatesState::default();
    }

    fn validate(&self, scope: ProofScope) -> Result<(), StoreError> {
        if self.revision == 0
            || self
                .telegram_user_id
                .is_some_and(|id| id <= 0 || PeerId::user(id).is_none())
            || scope
                .expected_telegram_user_id()
                .is_some_and(|expected| self.telegram_user_id != Some(expected))
            || !self.dc_options.contains_key(&self.home_dc)
            || self
                .dc_options
                .iter()
                .any(|(id, dc)| *id <= 0 || *id != dc.id || !session::is_allowed_dc_option(dc))
            || self.peers.len() > MAX_CACHED_PEERS
            || self
                .peers
                .iter()
                .any(|peer| !session::is_scoped_peer(self.telegram_user_id, peer))
            || self.library_updates.pts < 0
            || self.library_updates.qts < 0
            || self.library_updates.date < 0
            || self.library_updates.seq < 0
            || !self.library_updates.channels.is_empty()
        {
            return Err(StoreError::InvalidState);
        }
        if self.revoked
            && (self.revocation_pending
                || !self.peers.is_empty()
                || self.dc_options.values().any(|dc| dc.auth_key.is_some()))
        {
            return Err(StoreError::InvalidState);
        }
        match self.checkpoint {
            Checkpoint::Absent if !self.messages.is_empty() || !self.replies.is_empty() => {
                return Err(StoreError::InvalidState);
            }
            Checkpoint::Current(cursor) => {
                cursor.cursor()?;
            }
            Checkpoint::Gap {
                before,
                provider_pts,
            } => {
                before.cursor()?;
                if provider_pts < before.pts {
                    return Err(StoreError::InvalidState);
                }
            }
            Checkpoint::Absent => {}
        }
        journal::validate_records(self)
    }
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        self.clear_credentials();
    }
}

struct State {
    snapshot: Snapshot,
    poisoned: bool,
}

struct Store {
    scope: ProofScope,
    key: Zeroizing<[u8; 32]>,
    directory: PathBuf,
    // Retained for the lifetime of both session and journal. Never unlink it.
    _lock: File,
    state: Mutex<State>,
    #[cfg(feature = "container")]
    remote: Option<r2::R2Committer>,
    #[cfg(feature = "container")]
    _temp_dir: Option<tempfile::TempDir>,
}

impl Store {
    fn has_remote_index(&self) -> bool {
        #[cfg(feature = "container")]
        {
            self.remote.is_some()
        }
        #[cfg(not(feature = "container"))]
        {
            false
        }
    }

    fn load_index(
        &self,
        partition: u32,
    ) -> Result<Option<(journal::IndexPartition, String)>, StoreError> {
        #[cfg(feature = "container")]
        if let Some(remote) = &self.remote {
            return remote
                .read_index(partition)?
                .map(|object| {
                    let clear = unseal(self.scope, &self.key, object.bytes())?;
                    let page: journal::IndexPartition =
                        serde_json::from_slice(&clear).map_err(|_| StoreError::Corrupt)?;
                    page.validate(partition)?;
                    Ok((page, object.etag().to_owned()))
                })
                .transpose();
        }
        let _ = partition;
        Err(StoreError::Unavailable)
    }

    fn save_index(
        &self,
        page: &journal::IndexPartition,
        etag: Option<String>,
    ) -> Result<(), StoreError> {
        #[cfg(feature = "container")]
        if let Some(remote) = &self.remote {
            page.validate(page.partition)?;
            let clear = Zeroizing::new(serde_json::to_vec(page).map_err(|_| StoreError::Corrupt)?);
            return remote.write_index(page.partition, seal(self.scope, &self.key, &clear)?, etag);
        }
        let _ = (page, etag);
        Err(StoreError::Unavailable)
    }

    fn state(&self) -> Result<MutexGuard<'_, State>, StoreError> {
        let state = self.state.lock().map_err(|_| StoreError::Poisoned)?;
        if state.poisoned {
            return Err(StoreError::Poisoned);
        }
        Ok(state)
    }

    fn read<T>(
        &self,
        read: impl FnOnce(&Snapshot) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let state = self.state()?;
        if state.snapshot.revoked {
            return Err(StoreError::Revoked);
        }
        read(&state.snapshot)
    }

    fn change<T>(
        &self,
        change: impl FnOnce(&mut Snapshot) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut state = self.state()?;
        if state.snapshot.revoked {
            return Err(StoreError::Revoked);
        }
        let mut next = state.snapshot.clone();
        let result = change(&mut next)?;
        if next == state.snapshot {
            return Ok(result);
        }
        next.revision = next.revision.checked_add(1).ok_or(StoreError::Capacity)?;
        next.validate(self.scope)?;
        let envelope = match persist(&self.directory, self.scope, &self.key, &next) {
            Ok(envelope) => envelope,
            Err(error) => {
                // The rename may have committed even if the directory sync failed.
                // Neither the old nor new in-memory state may be used after that.
                state.poisoned = true;
                return Err(error);
            }
        };
        #[cfg(feature = "container")]
        if let Some(remote) = &self.remote {
            if let Err(error) = remote.commit(envelope) {
                // The local file may be ahead, but this process must never
                // continue from a snapshot that R2 did not durably accept.
                state.poisoned = true;
                return Err(error);
            }
        }
        state.snapshot = next;
        Ok(result)
    }

    fn journal_read<T>(
        &self,
        read: impl FnOnce(&Snapshot) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.read(|snapshot| {
            if snapshot.revocation_pending {
                return Err(StoreError::RevocationPending);
            }
            read(snapshot)
        })
    }

    fn journal_change<T>(
        &self,
        change: impl FnOnce(&mut Snapshot) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.change(|snapshot| {
            if snapshot.revocation_pending {
                return Err(StoreError::RevocationPending);
            }
            change(snapshot)
        })
    }

    fn require_account(&self, account: i64) -> Result<(), ProviderError> {
        let state = self.state().map_err(|_| ProviderError::SessionStorage)?;
        if state.snapshot.telegram_user_id != Some(account) {
            return Err(ProviderError::IdentityMismatch);
        }
        Ok(())
    }

    fn require_peer(&self, account: i64, peer: i64) -> Result<(), ProviderError> {
        self.require_account(account)?;
        if peer <= 0 || peer == account || PeerId::user(peer).is_none() {
            return Err(ProviderError::InvalidPrivatePeer);
        }
        Ok(())
    }

    fn bind_telegram_identity(&self, telegram_user_id: i64) -> Result<(), StoreError> {
        if telegram_user_id <= 0 || PeerId::user(telegram_user_id).is_none() {
            return Err(StoreError::InvalidScope);
        }
        self.change(|snapshot| match snapshot.telegram_user_id {
            None => {
                snapshot.telegram_user_id = Some(telegram_user_id);
                Ok(())
            }
            Some(existing) if existing == telegram_user_id => Ok(()),
            Some(_) => Err(StoreError::InvalidScope),
        })
    }
}

/// Explicit create versus restore; missing state is never interpreted as an
/// empty account. One OS lock covers both handles until the last is dropped.
pub struct ProofStore {
    store: Arc<Store>,
    fresh: bool,
}

impl ProofStore {
    pub fn create(
        directory: &Path,
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(directory, scope, key, true)
    }

    pub fn restore(
        directory: &Path,
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
    ) -> Result<Self, StoreError> {
        Self::open_inner(directory, scope, key, false)
    }

    #[cfg(feature = "container")]
    pub async fn create_r2(
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
        remote: R2SnapshotStore,
    ) -> Result<Self, StoreError> {
        Self::open_r2(scope, key, remote, true).await
    }

    #[cfg(feature = "container")]
    pub async fn restore_r2(
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
        remote: R2SnapshotStore,
    ) -> Result<Self, StoreError> {
        Self::open_r2(scope, key, remote, false).await
    }

    #[cfg(feature = "container")]
    async fn open_r2(
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
        remote: R2SnapshotStore,
        create: bool,
    ) -> Result<Self, StoreError> {
        let temp_dir = tempfile::tempdir().map_err(|_| StoreError::Io)?;
        let directory = temp_dir.path();
        let lock_path = directory.join("owner.lock");
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&lock_path)
            .map_err(|_| StoreError::Io)?;
        lock.try_lock().map_err(|_| StoreError::LockUnavailable)?;

        let (snapshot, envelope, etag) = match remote.load().await? {
            Some(_) if create => return Err(StoreError::AlreadyExists),
            Some(existing) => {
                let plaintext = unseal(scope, &key, existing.bytes())?;
                let snapshot: Snapshot =
                    serde_json::from_slice(&plaintext).map_err(|_| StoreError::Corrupt)?;
                (
                    snapshot,
                    existing.bytes().to_vec(),
                    existing.etag().to_owned(),
                )
            }
            None if create => {
                let snapshot = Snapshot::fresh(scope);
                snapshot.validate(scope)?;
                let plaintext =
                    Zeroizing::new(serde_json::to_vec(&snapshot).map_err(|_| StoreError::Corrupt)?);
                let envelope = seal(scope, &key, &plaintext)?;
                let etag = remote.create(&envelope).await?;
                (snapshot, envelope, etag)
            }
            None => return Err(StoreError::Missing),
        };

        snapshot.validate(scope)?;
        if snapshot.revoked {
            return Err(StoreError::Revoked);
        }
        if snapshot.revocation_pending {
            return Err(StoreError::RevocationPending);
        }
        persist_envelope(directory, &envelope)?;
        let remote_writer = r2::R2Committer::new(remote, etag)?;

        Ok(Self {
            store: Arc::new(Store {
                scope,
                key,
                directory: directory.to_owned(),
                _lock: lock,
                state: Mutex::new(State {
                    snapshot,
                    poisoned: false,
                }),
                remote: Some(remote_writer),
                _temp_dir: Some(temp_dir),
            }),
            fresh: create,
        })
    }

    fn open_inner(
        directory: &Path,
        scope: ProofScope,
        key: Zeroizing<[u8; 32]>,
        create: bool,
    ) -> Result<Self, StoreError> {
        let metadata = fs::symlink_metadata(directory).map_err(|_| StoreError::InvalidDirectory)?;
        if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(StoreError::InvalidDirectory);
        }
        let lock_path = directory.join("owner.lock");
        if let Ok(metadata) = fs::symlink_metadata(&lock_path) {
            if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
                return Err(StoreError::InvalidDirectory);
            }
        }
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&lock_path)
            .map_err(|_| StoreError::Io)?;
        lock.try_lock().map_err(|_| StoreError::LockUnavailable)?;
        let path = directory.join("state.enc");
        let snapshot = match fs::symlink_metadata(&path) {
            Ok(_) if create => return Err(StoreError::AlreadyExists),
            Ok(metadata) => {
                if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
                    return Err(StoreError::InvalidDirectory);
                }
                load(&path, scope, &key)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && create => {
                let snapshot = Snapshot::fresh(scope);
                snapshot.validate(scope)?;
                let _ = persist(directory, scope, &key, &snapshot)?;
                snapshot
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(StoreError::Missing);
            }
            Err(_) => return Err(StoreError::Io),
        };
        snapshot.validate(scope)?;
        if snapshot.revoked {
            return Err(StoreError::Revoked);
        }
        if snapshot.revocation_pending {
            return Err(StoreError::RevocationPending);
        }
        Ok(Self {
            store: Arc::new(Store {
                scope,
                key,
                directory: directory.to_owned(),
                _lock: lock,
                state: Mutex::new(State {
                    snapshot,
                    poisoned: false,
                }),
                #[cfg(feature = "container")]
                remote: None,
                #[cfg(feature = "container")]
                _temp_dir: None,
            }),
            fresh: create,
        })
    }

    pub(crate) fn into_parts(self) -> (Arc<ProofSession>, ProofJournal) {
        (
            Arc::new(ProofSession(Arc::clone(&self.store))),
            ProofJournal(self.store),
        )
    }

    /// The session and journal cannot be bound to different account scopes.
    /// The caller drives the single returned runner and update receiver.
    pub(crate) fn into_transport(
        self,
        api_id: i32,
        api_hash: Zeroizing<String>,
    ) -> Result<
        (
            NativeTransport<ProofSession>,
            ProofJournal,
            SenderPoolRunner,
            Receiver<UpdatesLike>,
        ),
        ProviderError,
    > {
        let fresh = self.fresh;
        let (session, journal) = self.into_parts();
        let expected_account_id = session
            .telegram_user_id()
            .map_err(|_| ProviderError::SessionStorage)?;
        let (transport, runner, updates) =
            NativeTransport::new(session, api_id, api_hash, expected_account_id, fresh)?;
        Ok((transport, journal, runner, updates))
    }
}

fn seal(scope: ProofScope, key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>, StoreError> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(StoreError::Capacity);
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| StoreError::Authentication)?;
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|_| StoreError::Io)?;
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &scope.aad(),
            },
        )
        .map_err(|_| StoreError::Authentication)?;
    let mut envelope = Vec::with_capacity(MAGIC.len() + nonce.len() + ciphertext.len());
    envelope.extend(MAGIC);
    envelope.extend(nonce);
    envelope.extend(ciphertext);
    Ok(envelope)
}

fn unseal(
    scope: ProofScope,
    key: &[u8; 32],
    envelope: &[u8],
) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    if envelope.len() < 36 || envelope.len() > MAX_FILE || !envelope.starts_with(MAGIC) {
        return Err(StoreError::Corrupt);
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| StoreError::Authentication)?;
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&envelope[8..20]),
            Payload {
                msg: &envelope[20..],
                aad: &scope.aad(),
            },
        )
        .map_err(|_| StoreError::Authentication)?;
    Ok(Zeroizing::new(plaintext))
}

fn load(path: &Path, scope: ProofScope, key: &[u8; 32]) -> Result<Snapshot, StoreError> {
    let file = File::open(path).map_err(|_| StoreError::Io)?;
    let mut envelope = Vec::new();
    file.take((MAX_FILE + 1) as u64)
        .read_to_end(&mut envelope)
        .map_err(|_| StoreError::Io)?;
    let plaintext = unseal(scope, key, &envelope)?;
    serde_json::from_slice(&plaintext).map_err(|_| StoreError::Corrupt)
}

fn persist(
    directory: &Path,
    scope: ProofScope,
    key: &[u8; 32],
    snapshot: &Snapshot,
) -> Result<Vec<u8>, StoreError> {
    let plaintext = Zeroizing::new(serde_json::to_vec(snapshot).map_err(|_| StoreError::Corrupt)?);
    let envelope = seal(scope, key, &plaintext)?;
    persist_envelope(directory, &envelope)?;
    Ok(envelope)
}

fn persist_envelope(directory: &Path, envelope: &[u8]) -> Result<(), StoreError> {
    if envelope.len() < 36 || envelope.len() > MAX_FILE || !envelope.starts_with(MAGIC) {
        return Err(StoreError::Corrupt);
    }
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(|_| StoreError::Io)?;
    temporary.write_all(envelope).map_err(|_| StoreError::Io)?;
    temporary.as_file().sync_all().map_err(|_| StoreError::Io)?;
    temporary
        .persist(directory.join("state.enc"))
        .map_err(|_| StoreError::Io)?;
    File::open(directory)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| StoreError::Io)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope() -> ProofScope {
        ProofScope::new(10, 1, 1).unwrap()
    }

    fn key() -> Zeroizing<[u8; 32]> {
        Zeroizing::new([7; 32])
    }

    pub(super) fn private_directory() -> tempfile::TempDir {
        let directory = tempfile::tempdir().unwrap();
        fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o700)).unwrap();
        directory
    }

    #[cfg(feature = "container")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn r2_backed_store_restores_session_and_recovery_journal() {
        use crate::RecoveryJournal;

        let (endpoint, server) = r2::mock_server().await;
        let remote = R2SnapshotStore::with_test_endpoint(&endpoint).unwrap();
        let scope = ProofScope::for_crm_scope([0xA7; 32], 1, 1).unwrap();
        let cursor = RecoveryCursor::new(1, 1, 1, 1).unwrap();

        let store = ProofStore::create_r2(scope, key(), remote.clone())
            .await
            .unwrap();
        let (session, mut journal) = store.into_parts();
        assert_eq!(session.telegram_user_id().unwrap(), None);
        assert!(journal.checkpoint(10).is_err());
        session.bind_telegram_identity(10).unwrap();
        journal.initialize(10, cursor).unwrap();
        drop(session);
        drop(journal);

        let restored = ProofStore::restore_r2(scope, key(), remote.clone())
            .await
            .unwrap();
        let (session, journal) = restored.into_parts();
        assert_eq!(
            journal.checkpoint(10).unwrap(),
            crate::RecoveryCheckpoint::Current(cursor)
        );
        assert_eq!(session.telegram_user_id().unwrap(), Some(10));
        assert!(session.scope() == scope);
        drop(session);
        drop(journal);
        server.abort();
    }

    #[test]
    fn crm_scope_aad_is_bound_to_opaque_scope_generation_and_key_version() {
        let scope = ProofScope::for_crm_scope([0xA5; 32], 1, 1).unwrap();
        let encrypted = seal(scope, &key(), b"account scoped payload").unwrap();
        assert_eq!(
            &*unseal(scope, &key(), &encrypted).unwrap(),
            b"account scoped payload"
        );
        for other in [
            ProofScope::for_crm_scope([0xA6; 32], 1, 1).unwrap(),
            ProofScope::for_crm_scope([0xA5; 32], 2, 1).unwrap(),
            ProofScope::for_crm_scope([0xA5; 32], 1, 2).unwrap(),
        ] {
            assert!(unseal(other, &key(), &encrypted).is_err());
        }
    }

    #[test]
    fn crm_scope_binds_telegram_identity_only_after_authorization_and_persists_it() {
        use crate::RecoveryJournal;

        let scope = ProofScope::for_crm_scope([0xA5; 32], 1, 1).unwrap();
        let directory = private_directory();
        let key = || Zeroizing::new([4; 32]);
        let (session, journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(session.telegram_user_id().unwrap(), None);
        assert!(journal.checkpoint(900_001).is_err());
        session.bind_telegram_identity(900_001).unwrap();
        assert_eq!(session.telegram_user_id().unwrap(), Some(900_001));
        drop(session);
        drop(journal);

        let (session, _journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(session.telegram_user_id().unwrap(), Some(900_001));
        assert!(session.bind_telegram_identity(900_002).is_err());
    }

    #[test]
    fn encrypted_envelope_authenticates_scope_key_and_bytes() {
        let plaintext = b"secret proof payload";
        let encrypted = seal(scope(), &key(), plaintext).unwrap();
        assert_ne!(encrypted, seal(scope(), &key(), plaintext).unwrap());
        assert_eq!(&*unseal(scope(), &key(), &encrypted).unwrap(), plaintext);
        assert!(unseal(scope(), &[8; 32], &encrypted).is_err());
        for other in [
            ProofScope::new(11, 1, 1).unwrap(),
            ProofScope::new(10, 2, 1).unwrap(),
            ProofScope::new(10, 1, 2).unwrap(),
        ] {
            assert!(unseal(other, &key(), &encrypted).is_err());
        }
        let mut tampered = encrypted;
        tampered[25] ^= 1;
        assert!(unseal(scope(), &key(), &tampered).is_err());
    }

    #[test]
    fn explicit_restore_and_exclusive_lock() {
        let directory = private_directory();
        let path = directory.path();
        assert!(matches!(
            ProofStore::restore(path, scope(), key()),
            Err(StoreError::Missing)
        ));
        let store = ProofStore::create(path, scope(), key()).unwrap();
        assert!(matches!(
            ProofStore::restore(path, scope(), key()),
            Err(StoreError::LockUnavailable)
        ));
        drop(store);
        assert!(matches!(
            ProofStore::create(path, scope(), key()),
            Err(StoreError::AlreadyExists)
        ));
        assert!(ProofStore::restore(path, scope(), key()).is_ok());
    }
}
