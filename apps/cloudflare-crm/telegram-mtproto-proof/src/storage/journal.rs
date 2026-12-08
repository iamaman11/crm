use super::{Checkpoint, CursorRecord, Snapshot, Store, StoreError};
use crate::runtime_contract::{AcceptedReply, MessageCursor};
use crate::{
    InboundIdentity, MessagePeerResolution, ProviderError, ProviderHold, RecoveryCheckpoint,
    RecoveryCursor, RecoveryEvent, RecoveryJournal, RecoveryPage, ReplyIntent, ReplyJournal,
    SendOutcome,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use zeroize::Zeroize;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct MessageRecord {
    change_revision: u64,
    peer_user_id: i64,
    message_id: i32,
    outgoing: bool,
    sent_at: i32,
    edited_at: Option<i32>,
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    archived_text_hash: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    media_kind: Option<crate::runtime_contract::RuntimeMediaKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attachment: Option<crate::runtime_contract::RuntimeAttachment>,
    deleted: bool,
}

impl Drop for MessageRecord {
    fn drop(&mut self) {
        if let Some(text) = &mut self.text {
            text.zeroize();
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum ReplyState {
    Sending,
    Unknown,
    Held(ProviderHold),
    FloodWaitUntil { seconds: u32, unix_seconds: i64 },
    Accepted { message_id: i32 },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ReplyRecord {
    peer_user_id: i64,
    inbound_message_id: i32,
    text: String,
    state: ReplyState,
}

impl Drop for ReplyRecord {
    fn drop(&mut self) {
        self.text.zeroize();
    }
}

const MAX_JOURNAL_MESSAGES: usize = 10_000;
const INDEX_PARTITIONS_PER_PASS: usize = 8;
fn partition_for(id: i32) -> Result<u32, StoreError> {
    if id <= 0 {
        return Err(StoreError::InvalidState);
    }
    Ok((id as u32) >> 12)
}

/// Only metadata whose full message state is durable in D1 is archived.
/// Partition identity is inside the authenticated envelope.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct IndexPartition {
    format: String,
    pub(super) partition: u32,
    messages: BTreeMap<String, MessageRecord>,
    excluded: BTreeSet<i32>,
}
impl IndexPartition {
    fn new(partition: u32) -> Self {
        Self {
            format: "telegram-message-index-v1".into(),
            partition,
            messages: BTreeMap::new(),
            excluded: BTreeSet::new(),
        }
    }
    pub(super) fn validate(&self, partition: u32) -> Result<(), StoreError> {
        if self.format != "telegram-message-index-v1"
            || self.partition != partition
            || partition > 0x7ffff
        {
            return Err(StoreError::Corrupt);
        }
        for (key, message) in &self.messages {
            if partition_for(message.message_id)? != partition
                || message.peer_user_id <= 0
                || *key != message_key(message.peer_user_id, message.message_id)
                || message.change_revision == 0
                || message.sent_at <= 0
                || message.edited_at.is_some_and(|date| date < message.sent_at)
                || message.text.is_some()
                || !valid_attachment(message)
                || (message.deleted
                    && (message.archived_text_hash.is_some() || message.media_kind.is_some()))
            {
                return Err(StoreError::Corrupt);
            }
        }
        for id in &self.excluded {
            if partition_for(*id)? != partition {
                return Err(StoreError::Corrupt);
            }
        }
        Ok(())
    }
    fn merge_message(&mut self, key: &str, message: &MessageRecord) -> Result<(), StoreError> {
        if let Some(old) = self.messages.get(key) {
            if old.change_revision > message.change_revision
                || (old.change_revision == message.change_revision && old != message)
                || old.outgoing != message.outgoing
                || old.sent_at != message.sent_at
                || (old.deleted && !message.deleted)
            {
                return Err(StoreError::Conflict);
            }
        }
        self.messages.insert(key.to_owned(), message.clone());
        Ok(())
    }
}

fn read_partition(
    store: &Store,
    snapshot: &Snapshot,
    id: i32,
) -> Result<Option<IndexPartition>, StoreError> {
    let partition = partition_for(id)?;
    if !snapshot.archived_partitions.contains(&partition) {
        return Ok(None);
    }
    let (page, _) = store.load_index(partition)?.ok_or(StoreError::Missing)?;
    // An index write may have survived a failed snapshot CAS. Do not use
    // metadata ahead of the authoritative committed projection cursor.
    if page.messages.values().any(|message| {
        !snapshot
            .archived_through
            .is_some_and(|floor| message_position(message) <= cursor_position(floor))
    }) {
        return Err(StoreError::Conflict);
    }
    Ok(Some(page))
}

fn hydrate_message(
    store: &Store,
    snapshot: &mut Snapshot,
    peer: i64,
    id: i32,
) -> Result<(), StoreError> {
    let key = message_key(peer, id);
    if snapshot.messages.contains_key(&key) {
        return Ok(());
    }
    if let Some(page) = read_partition(store, snapshot, id)? {
        if let Some(message) = page.messages.get(&key) {
            snapshot.messages.insert(key, message.clone());
        }
    }
    Ok(())
}

/// Copy before dropping from the snapshot; a failed write retains all
/// source metadata. Re-running the same pass is safe after lost responses.
fn compact_index(store: &Store, snapshot: &mut Snapshot) -> Result<(), StoreError> {
    if !store.has_remote_index() {
        return Ok(());
    }
    let pinned: BTreeSet<_> = snapshot
        .replies
        .values()
        .map(|reply| message_key(reply.peer_user_id, reply.inbound_message_id))
        .collect();
    let eligible = |key: &String, message: &MessageRecord| {
        !pinned.contains(key)
            && message.text.is_none()
            && snapshot
                .archived_through
                .is_some_and(|floor| message_position(message) <= cursor_position(floor))
    };
    let mut partitions = BTreeSet::new();
    for (key, message) in &snapshot.messages {
        if eligible(key, message) {
            partitions.insert(partition_for(message.message_id)?);
        }
    }
    for id in &snapshot.excluded_message_ids {
        partitions.insert(partition_for(*id)?);
    }
    let mut remove_messages = BTreeSet::new();
    let mut remove_excluded = BTreeSet::new();
    let mut committed = BTreeSet::new();
    for partition in partitions.into_iter().take(INDEX_PARTITIONS_PER_PASS) {
        let (mut page, etag) = match store.load_index(partition)? {
            Some((page, etag)) => (page, Some(etag)),
            None if snapshot.archived_partitions.contains(&partition) => {
                return Err(StoreError::Missing);
            }
            None => (IndexPartition::new(partition), None),
        };
        for (key, message) in &snapshot.messages {
            if eligible(key, message) && partition_for(message.message_id)? == partition {
                page.merge_message(key, message)?;
                remove_messages.insert(key.clone());
            }
        }
        for id in &snapshot.excluded_message_ids {
            if partition_for(*id)? == partition {
                page.excluded.insert(*id);
                remove_excluded.insert(*id);
            }
        }
        store.save_index(&page, etag)?;
        committed.insert(partition);
    }
    snapshot.archived_partitions.extend(committed);
    snapshot
        .messages
        .retain(|key, _| !remove_messages.contains(key));
    snapshot
        .excluded_message_ids
        .retain(|id| !remove_excluded.contains(id));
    Ok(())
}

const MAX_JOURNAL_REPLIES: usize = 10_000;

pub(super) fn message_key(peer_user_id: i64, message_id: i32) -> String {
    format!("{peer_user_id}:{message_id}")
}

fn cursor_position(cursor: MessageCursor) -> (u64, i64, i32) {
    (cursor.revision, cursor.peer_user_id, cursor.message_id)
}
fn message_position(message: &MessageRecord) -> (u64, i64, i32) {
    (
        message.change_revision,
        message.peer_user_id,
        message.message_id,
    )
}
fn text_hash(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

pub(super) fn validate_records(snapshot: &Snapshot) -> Result<(), StoreError> {
    if snapshot.archived_through.is_some_and(|cursor| {
        cursor.revision == 0
            || cursor.revision > snapshot.revision
            || cursor.peer_user_id <= 0
            || cursor.message_id <= 0
    }) {
        return Err(StoreError::InvalidState);
    }
    if snapshot
        .archived_partitions
        .iter()
        .any(|partition| *partition > 0x7ffff)
        || snapshot.messages.len() + snapshot.excluded_message_ids.len() > MAX_JOURNAL_MESSAGES
        || snapshot.excluded_message_ids.iter().any(|id| *id <= 0)
        || snapshot.replies.len() > MAX_JOURNAL_REPLIES
        || snapshot.messages.iter().any(|(key, message)| {
            message.change_revision == 0
                || message.change_revision > snapshot.revision
                || message.peer_user_id <= 0
                || message.message_id <= 0
                || *key != message_key(message.peer_user_id, message.message_id)
                || message.sent_at <= 0
                || message.edited_at.is_some_and(|date| date < message.sent_at)
                || (message.deleted
                    && (message.text.is_some()
                        || message.archived_text_hash.is_some()
                        || message.media_kind.is_some()))
                || !valid_attachment(message)
                || (message.text.is_some() && message.archived_text_hash.is_some())
                || (message.archived_text_hash.is_some()
                    && !snapshot
                        .archived_through
                        .is_some_and(|cursor| message_position(message) <= cursor_position(cursor)))
                || message
                    .text
                    .as_ref()
                    .is_some_and(|text| text.trim().is_empty() || text.chars().count() > 4096)
        })
    {
        return Err(StoreError::InvalidState);
    }
    let mut accepted = BTreeSet::new();
    for (random_id, reply) in &snapshot.replies {
        let inbound_key = message_key(reply.peer_user_id, reply.inbound_message_id);
        if *random_id == 0
            || reply.peer_user_id <= 0
            || reply.inbound_message_id <= 0
            || !snapshot
                .messages
                .get(&inbound_key)
                .is_some_and(|m| !m.outgoing)
            || reply.text.trim().is_empty()
            || reply.text.chars().count() > 4096
        {
            return Err(StoreError::InvalidState);
        }
        if let ReplyState::Accepted { message_id } = reply.state {
            let accepted_key = message_key(reply.peer_user_id, message_id);
            if message_id <= 0
                || !accepted.insert((reply.peer_user_id, message_id))
                || snapshot
                    .messages
                    .get(&accepted_key)
                    .is_some_and(|message| !message.outgoing)
            {
                return Err(StoreError::InvalidState);
            }
        } else if let ReplyState::FloodWaitUntil {
            seconds,
            unix_seconds,
        } = reply.state
        {
            if seconds == 0 || unix_seconds <= 0 {
                return Err(StoreError::InvalidState);
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingState {
    Unknown,
    Held(ProviderHold),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PendingReply {
    pub random_id: i64,
    pub state: PendingState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JournalStatus {
    pub revision: u64,
    pub checkpoint: RecoveryCheckpoint,
    pub accepted: usize,
    pub uncertain: usize,
    pub pending: Option<PendingReply>,
}

pub struct ProofJournal(pub(super) Arc<Store>);

fn remaining_flood_wait(unix_seconds: i64, now: i64) -> u32 {
    u32::try_from(unix_seconds.saturating_sub(now).max(0)).unwrap_or(u32::MAX)
}

impl ProofJournal {
    pub(crate) fn status(&self) -> Result<JournalStatus, ProviderError> {
        self.status_at(crate::runtime::unix_now()?)
    }

    fn status_at(&self, now: i64) -> Result<JournalStatus, ProviderError> {
        self.0
            .journal_read(|snapshot| {
                let checkpoint = match snapshot.checkpoint {
                    Checkpoint::Absent => RecoveryCheckpoint::Absent,
                    Checkpoint::Current(cursor) => RecoveryCheckpoint::Current(cursor.cursor()?),
                    Checkpoint::Gap { .. } => RecoveryCheckpoint::Gap,
                };
                let mut accepted = 0;
                let mut uncertain = 0;
                let mut pending = None;
                for (&random_id, reply) in &snapshot.replies {
                    let state = match reply.state {
                        ReplyState::Accepted { .. } => {
                            accepted += 1;
                            continue;
                        }
                        ReplyState::Sending | ReplyState::Unknown => {
                            uncertain += 1;
                            PendingState::Unknown
                        }
                        ReplyState::Held(hold) => PendingState::Held(hold),
                        ReplyState::FloodWaitUntil { unix_seconds, .. } => {
                            let remaining = remaining_flood_wait(unix_seconds, now);
                            if remaining == 0 {
                                continue;
                            }
                            PendingState::Held(ProviderHold::FloodWait {
                                seconds: Some(remaining),
                            })
                        }
                    };
                    // Report a provider hold before any uncertain intent.
                    // Multiple unknown random IDs are valid durable history.
                    if pending.is_none() || matches!(state, PendingState::Held(_)) {
                        pending = Some(PendingReply { random_id, state });
                    }
                }
                Ok(JournalStatus {
                    revision: snapshot.revision,
                    checkpoint,
                    accepted,
                    uncertain,
                    pending,
                })
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }

    /// Metadata-only observations; no body or credentials in diagnostics.
    pub(crate) fn inbound_messages(&self) -> Result<Vec<InboundIdentity>, ProviderError> {
        self.0
            .journal_read(|snapshot| {
                Ok(snapshot
                    .messages
                    .iter()
                    .filter(|(_, message)| {
                        !message.outgoing
                            && !message.deleted
                            && (message.text.is_some()
                                || message.archived_text_hash.is_some()
                                || message.media_kind.is_some())
                    })
                    .map(|(_, message)| InboundIdentity {
                        peer_user_id: message.peer_user_id,
                        message_id: message.message_id,
                    })
                    .collect())
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    /// Bounded, stable timeline page. Text is copied into a zeroizing wire
    /// DTO; the decrypted snapshot is cleared when journal_read returns.
    pub(crate) fn messages_after(
        &self,
        after: Option<crate::runtime_contract::MessageCursor>,
        limit: u16,
    ) -> Result<
        (
            Vec<crate::runtime_contract::RuntimeMessage>,
            Option<crate::runtime_contract::MessageCursor>,
            bool,
            u64,
        ),
        ProviderError,
    > {
        if !(1..=100).contains(&limit) {
            return Err(ProviderError::InvalidReply);
        }
        self.0
            .journal_read(|snapshot| {
                if snapshot.archived_through.is_some_and(|floor| {
                    after.is_none_or(|cursor| cursor_position(cursor) < cursor_position(floor))
                }) {
                    return Err(StoreError::InvalidState);
                }
                let mut records = snapshot.messages.values().collect::<Vec<_>>();
                records.sort_by_key(|message| {
                    (
                        message.change_revision,
                        message.peer_user_id,
                        message.message_id,
                    )
                });
                if let Some(after) = after {
                    records.retain(|message| {
                        (
                            message.change_revision,
                            message.peer_user_id,
                            message.message_id,
                        ) > (after.revision, after.peer_user_id, after.message_id)
                    });
                }
                let has_more = records.len() > usize::from(limit);
                records.truncate(usize::from(limit));
                let next = records
                    .last()
                    .map(|message| crate::runtime_contract::MessageCursor {
                        revision: message.change_revision,
                        peer_user_id: message.peer_user_id,
                        message_id: message.message_id,
                    });
                let items = records
                    .into_iter()
                    .map(|message| crate::runtime_contract::RuntimeMessage {
                        peer_user_id: message.peer_user_id,
                        message_id: message.message_id,
                        outgoing: message.outgoing,
                        sent_at: message.sent_at,
                        edited_at: message.edited_at,
                        text: message.text.clone(),
                        media_kind: message.media_kind,
                        attachment: message.attachment.clone(),
                        deleted: message.deleted,
                    })
                    .collect::<Vec<_>>();
                Ok((items, next, has_more, snapshot.revision))
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    /// The CRM D1 projection acknowledges its durable cursor, not a local
    /// read. Keep identity/timestamps and a content hash for late replay,
    /// edits and deletes. Never discard newer changes or send receipts.
    pub(crate) fn acknowledge_messages(&self, through: MessageCursor) -> Result<(), ProviderError> {
        self.0
            .journal_change(|snapshot| {
                if through.revision == 0
                    || through.revision > snapshot.revision
                    || through.peer_user_id <= 0
                    || through.message_id <= 0
                {
                    return Err(StoreError::InvalidState);
                }
                if snapshot
                    .archived_through
                    .is_some_and(|old| cursor_position(through) < cursor_position(old))
                {
                    return Ok(());
                }
                for message in snapshot.messages.values_mut() {
                    if message_position(message) <= cursor_position(through) {
                        if let Some(mut text) = message.text.take() {
                            message.archived_text_hash = Some(text_hash(&text));
                            text.zeroize();
                        }
                    }
                }
                snapshot.archived_through = Some(through);
                compact_index(&self.0, snapshot)
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    /// Only accepted receipts are eligible for transfer to D1.
    pub(crate) fn accepted_replies(&self, limit: u16) -> Result<Vec<AcceptedReply>, ProviderError> {
        if !(1..=100).contains(&limit) {
            return Err(ProviderError::InvalidReply);
        }
        self.0
            .journal_read(|snapshot| {
                Ok(snapshot
                    .replies
                    .iter()
                    .filter_map(|(&random_id, reply)| match reply.state {
                        ReplyState::Accepted { message_id } => Some(AcceptedReply {
                            random_id,
                            message_id,
                        }),
                        _ => None,
                    })
                    .take(usize::from(limit))
                    .collect())
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }

    /// The CRM owner acknowledges exact immutable D1 acceptance.
    /// No unresolved, held or conflicting receipt is ever removed.
    pub(crate) fn acknowledge_replies(
        &self,
        receipts: &[AcceptedReply],
    ) -> Result<(), ProviderError> {
        if receipts.is_empty() || receipts.len() > 100 {
            return Err(ProviderError::InvalidReply);
        }
        self.0
            .journal_change(|snapshot| {
                let mut seen = BTreeSet::new();
                for receipt in receipts {
                    if receipt.random_id == 0
                        || receipt.message_id <= 0
                        || !seen.insert(receipt.random_id)
                    {
                        return Err(StoreError::InvalidState);
                    }
                    if let Some(reply) = snapshot.replies.get(&receipt.random_id) {
                        if reply.state
                            != (ReplyState::Accepted {
                                message_id: receipt.message_id,
                            })
                        {
                            return Err(StoreError::InvalidState);
                        }
                    }
                }
                for receipt in receipts {
                    snapshot.replies.remove(&receipt.random_id);
                }
                Ok(())
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }

    /// A persisted SENDING without a receipt is unknown after restart.
    pub fn outcome(&self, random_id: i64) -> Result<Option<SendOutcome>, ProviderError> {
        self.outcome_at(random_id, crate::runtime::unix_now()?)
    }

    fn outcome_at(&self, random_id: i64, now: i64) -> Result<Option<SendOutcome>, ProviderError> {
        self.0
            .journal_read(|snapshot| {
                Ok(snapshot
                    .replies
                    .get(&random_id)
                    .map(|reply| match reply.state {
                        ReplyState::Accepted { message_id } => SendOutcome::Accepted { message_id },
                        ReplyState::Sending | ReplyState::Unknown => SendOutcome::Unknown,
                        ReplyState::Held(hold) => SendOutcome::Held(hold),
                        ReplyState::FloodWaitUntil { unix_seconds, .. } => {
                            SendOutcome::Held(ProviderHold::FloodWait {
                                seconds: Some(remaining_flood_wait(unix_seconds, now)),
                            })
                        }
                    }))
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }

    /// Reconcile an updateMessageID observation with a tracked CRM send.
    /// Provider messages created outside this runtime are ignored.
    pub(crate) fn observe_mapping(
        &mut self,
        random_id: i64,
        message_id: i32,
    ) -> Result<(), ProviderError> {
        if message_id <= 0 {
            return Err(ProviderError::InvalidReply);
        }
        let state = self
            .0
            .journal_read(|snapshot| Ok(snapshot.replies.get(&random_id).map(|reply| reply.state)))
            .map_err(|_| ProviderError::JournalUnconfirmed)?;
        match state {
            None => return Ok(()),
            Some(ReplyState::Accepted { message_id: known }) if known == message_id => {
                return Ok(());
            }
            Some(
                ReplyState::Accepted { .. }
                | ReplyState::Held(_)
                | ReplyState::FloodWaitUntil { .. },
            ) => {
                return Err(ProviderError::InvalidReply);
            }
            Some(ReplyState::Sending | ReplyState::Unknown) => {}
        }
        self.0
            .journal_change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::AcceptedMapping {
                        random_id,
                        message_id,
                    },
                )
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }
}

impl RecoveryJournal for ProofJournal {
    fn checkpoint(&self, account: i64) -> Result<RecoveryCheckpoint, ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_read(|snapshot| {
                Ok(match snapshot.checkpoint {
                    Checkpoint::Absent => RecoveryCheckpoint::Absent,
                    Checkpoint::Current(cursor) => RecoveryCheckpoint::Current(cursor.cursor()?),
                    Checkpoint::Gap { .. } => RecoveryCheckpoint::Gap,
                })
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    fn initialize(&mut self, account: i64, cursor: RecoveryCursor) -> Result<(), ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_change(|snapshot| {
                if snapshot.checkpoint != Checkpoint::Absent {
                    return Err(StoreError::InvalidState);
                }
                snapshot.checkpoint = Checkpoint::Current(cursor.into());
                Ok(())
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    fn resolve_message_id(
        &self,
        account: i64,
        id: i32,
    ) -> Result<MessagePeerResolution, ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_read(|snapshot| {
                let mut peer = None;
                for message in snapshot
                    .messages
                    .values()
                    .filter(|message| message.message_id == id)
                {
                    if peer.is_some_and(|known| known != message.peer_user_id) {
                        return Ok(MessagePeerResolution::Ambiguous);
                    }
                    peer = Some(message.peer_user_id);
                }
                let mut excluded = snapshot.excluded_message_ids.contains(&id);
                if let Some(page) = read_partition(&self.0, snapshot, id)? {
                    excluded |= page.excluded.contains(&id);
                    for message in page
                        .messages
                        .values()
                        .filter(|message| message.message_id == id)
                    {
                        if peer.is_some_and(|known| known != message.peer_user_id) {
                            return Ok(MessagePeerResolution::Ambiguous);
                        }
                        peer = Some(message.peer_user_id);
                    }
                }
                match (peer, excluded) {
                    (Some(_), true) => Ok(MessagePeerResolution::Ambiguous),
                    (Some(peer_user_id), false) => Ok(MessagePeerResolution::Private(peer_user_id)),
                    (None, true) => Ok(MessagePeerResolution::Excluded),
                    (None, false) => Ok(MessagePeerResolution::Unknown),
                }
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    fn tracks_random_id(&self, account: i64, id: i64) -> Result<bool, ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_read(|snapshot| Ok(snapshot.replies.contains_key(&id)))
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    fn commit_page(&mut self, account: i64, page: &RecoveryPage) -> Result<(), ProviderError> {
        self.0.require_account(account)?;
        page.before()
            .ensure_forward(page.after(), page.more() || !page.events().is_empty())?;
        self.0
            .journal_change(|snapshot| {
                if snapshot.checkpoint != Checkpoint::Current(page.before().into()) {
                    return Err(StoreError::InvalidState);
                }
                for event in page.events() {
                    match event {
                        RecoveryEvent::Text {
                            peer_user_id,
                            message_id,
                            ..
                        }
                        | RecoveryEvent::UnsupportedMessage {
                            peer_user_id,
                            message_id,
                            ..
                        }
                        | RecoveryEvent::Deleted {
                            peer_user_id,
                            message_id,
                        } => hydrate_message(&self.0, snapshot, *peer_user_id, *message_id)?,
                        _ => {}
                    }
                    apply_event(snapshot, event)?;
                }
                snapshot.checkpoint = Checkpoint::Current(page.after().into());
                Ok(())
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)?;
        // Excluded IDs have no D1 body. Archive only after their recovery
        // checkpoint has committed, independently of message projection.
        self.0
            .journal_change(|snapshot| {
                if snapshot.excluded_message_ids.len() >= 1024 {
                    compact_index(&self.0, snapshot)?;
                }
                Ok(())
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    fn mark_gap(
        &mut self,
        account: i64,
        before: RecoveryCursor,
        provider_pts: i32,
    ) -> Result<(), ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_change(|snapshot| {
                if snapshot.checkpoint != Checkpoint::Current(before.into())
                    || provider_pts < before.pts()
                {
                    return Err(StoreError::InvalidState);
                }
                snapshot.checkpoint = Checkpoint::Gap {
                    before: CursorRecord::from(before),
                    provider_pts,
                };
                Ok(())
            })
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }
}

impl ProofJournal {
    fn mark_sending_at(
        &mut self,
        account: i64,
        inbound: InboundIdentity,
        intent: &ReplyIntent,
        now: i64,
    ) -> Result<(), ProviderError> {
        self.0.require_peer(account, inbound.peer_user_id)?;
        if inbound.peer_user_id != intent.peer_user_id()
            || inbound.message_id != intent.inbound_message_id()
        {
            return Err(ProviderError::InvalidReply);
        }
        self.0
            .journal_change(|snapshot| {
                hydrate_message(&self.0,snapshot,inbound.peer_user_id,inbound.message_id)?;
                if !matches!(snapshot.checkpoint, Checkpoint::Current(_))
                    || !snapshot
                        .messages
                        .get(&message_key(inbound.peer_user_id, inbound.message_id))
                        .is_some_and(|message| {
                            !message.outgoing && (message.deleted || message.text.is_some() || message.archived_text_hash.is_some() || message.media_kind.is_some())
                        })
                    || snapshot.replies.values().any(|reply| match reply.state {
                        ReplyState::Accepted { .. } | ReplyState::Sending | ReplyState::Unknown => false,
                        ReplyState::FloodWaitUntil { unix_seconds, .. } => now < unix_seconds,
                        ReplyState::Held(_) => true,
                    })
                {
                    return Err(StoreError::InvalidState);
                }
                if let Some(previous) = snapshot.replies.get(&intent.random_id()) {
                    if !matches!(previous.state, ReplyState::FloodWaitUntil { unix_seconds, .. } if now >= unix_seconds)
                        || previous.peer_user_id != inbound.peer_user_id
                        || previous.inbound_message_id != inbound.message_id
                        || previous.text != intent.text()
                    {
                        return Err(StoreError::InvalidState);
                    }
                }
                snapshot.replies.insert(
                    intent.random_id(),
                    ReplyRecord {
                        peer_user_id: inbound.peer_user_id,
                        inbound_message_id: inbound.message_id,
                        text: intent.text().to_owned(),
                        state: ReplyState::Sending,
                    },
                );
                Ok(())
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }

    fn record_outcome_at(
        &mut self,
        account: i64,
        random_id: i64,
        outcome: SendOutcome,
        now: i64,
    ) -> Result<(), ProviderError> {
        self.0.require_account(account)?;
        self.0
            .journal_change(|snapshot| {
                let reply = snapshot
                    .replies
                    .get_mut(&random_id)
                    .ok_or(StoreError::InvalidState)?;
                if reply.state != ReplyState::Sending {
                    return Err(StoreError::InvalidState);
                }
                reply.state = match outcome {
                    SendOutcome::Accepted { message_id } if message_id > 0 => {
                        ReplyState::Accepted { message_id }
                    }
                    SendOutcome::Accepted { .. } => return Err(StoreError::InvalidState),
                    SendOutcome::Unknown => ReplyState::Unknown,
                    SendOutcome::Held(ProviderHold::FloodWait {
                        seconds: Some(seconds),
                    }) if seconds > 0 => ReplyState::FloodWaitUntil {
                        seconds,
                        unix_seconds: now
                            .checked_add(i64::from(seconds))
                            .and_then(|value| value.checked_add(1))
                            .ok_or(StoreError::InvalidState)?,
                    },
                    SendOutcome::Held(hold) => ReplyState::Held(hold),
                };
                Ok(())
            })
            .map_err(|_| ProviderError::JournalUnconfirmed)
    }
}

impl ReplyJournal for ProofJournal {
    fn mark_sending(
        &mut self,
        account: i64,
        inbound: InboundIdentity,
        intent: &ReplyIntent,
    ) -> Result<(), ProviderError> {
        self.mark_sending_at(account, inbound, intent, crate::runtime::unix_now()?)
    }

    fn record_outcome(
        &mut self,
        account: i64,
        random_id: i64,
        outcome: SendOutcome,
    ) -> Result<(), ProviderError> {
        self.record_outcome_at(account, random_id, outcome, crate::runtime::unix_now()?)
    }
}

fn apply_event(snapshot: &mut Snapshot, event: &RecoveryEvent) -> Result<(), StoreError> {
    match event {
        RecoveryEvent::Text {
            peer_user_id,
            message_id,
            outgoing,
            sent_at,
            edited_at,
            text,
        } => upsert_message(
            snapshot,
            *peer_user_id,
            *message_id,
            MessageRecord {
                change_revision: 0,
                peer_user_id: *peer_user_id,
                message_id: *message_id,
                outgoing: *outgoing,
                sent_at: *sent_at,
                edited_at: *edited_at,
                text: Some(text.to_string()),
                archived_text_hash: None,
                media_kind: None,
                attachment: None,
                deleted: false,
            },
        ),
        RecoveryEvent::UnsupportedMessage {
            peer_user_id,
            message_id,
            outgoing,
            sent_at,
            edited_at,
            media_kind,
            attachment,
            caption,
        } => upsert_message(
            snapshot,
            *peer_user_id,
            *message_id,
            MessageRecord {
                change_revision: 0,
                peer_user_id: *peer_user_id,
                message_id: *message_id,
                outgoing: *outgoing,
                sent_at: *sent_at,
                edited_at: *edited_at,
                text: caption.as_ref().map(|value| value.to_string()),
                archived_text_hash: None,
                media_kind: Some(*media_kind),
                attachment: attachment.clone(),
                deleted: false,
            },
        ),
        RecoveryEvent::Deleted {
            peer_user_id,
            message_id,
        } => {
            let message = snapshot
                .messages
                .get_mut(&message_key(*peer_user_id, *message_id))
                .ok_or(StoreError::InvalidState)?;
            if let Some(mut text) = message.text.take() {
                text.zeroize();
            }
            message.archived_text_hash = None;
            message.media_kind = None;
            message.attachment = None;
            if !message.deleted {
                message.change_revision = snapshot
                    .revision
                    .checked_add(1)
                    .ok_or(StoreError::Capacity)?;
                message.deleted = true;
            }
            Ok(())
        }
        RecoveryEvent::ExcludedMessage { message_id } => {
            if *message_id <= 0 {
                return Err(StoreError::InvalidState);
            }
            snapshot.excluded_message_ids.insert(*message_id);
            Ok(())
        }
        RecoveryEvent::AcceptedMapping {
            random_id,
            message_id,
        } => {
            if *message_id <= 0 {
                return Err(StoreError::InvalidState);
            }
            let reply = snapshot
                .replies
                .get_mut(random_id)
                .ok_or(StoreError::InvalidState)?;
            match reply.state {
                ReplyState::Held(_) | ReplyState::FloodWaitUntil { .. } => {
                    return Err(StoreError::InvalidState);
                }
                ReplyState::Accepted { message_id: known } if known != *message_id => {
                    return Err(StoreError::InvalidState);
                }
                _ => {
                    reply.state = ReplyState::Accepted {
                        message_id: *message_id,
                    }
                }
            }
            Ok(())
        }
    }
}

fn valid_attachment(message: &MessageRecord) -> bool {
    message
        .attachment
        .as_ref()
        .is_none_or(|metadata| !message.deleted && metadata.valid_for(message.media_kind))
}

fn upsert_message(
    snapshot: &mut Snapshot,
    peer_user_id: i64,
    id: i32,
    mut next: MessageRecord,
) -> Result<(), StoreError> {
    if peer_user_id <= 0
        || id <= 0
        || next.peer_user_id != peer_user_id
        || next.message_id != id
        || next.sent_at <= 0
        || next.edited_at.is_some_and(|date| date < next.sent_at)
        || !valid_attachment(&next)
    {
        return Err(StoreError::InvalidState);
    }
    let key = message_key(peer_user_id, id);
    if let Some(current) = snapshot.messages.get(&key) {
        if current.outgoing != next.outgoing || current.sent_at != next.sent_at {
            return Err(StoreError::InvalidState);
        }
        if current.deleted || current.edited_at > next.edited_at {
            return Ok(());
        }
        // Older journals recorded unsupported content without metadata.
        // Enrich only that empty, non-deleted legacy observation on replay.
        let legacy_unsupported = current.media_kind.is_none()
            && current.text.is_none()
            && current.archived_text_hash.is_none()
            && next.media_kind.is_some();
        if current.edited_at == next.edited_at && !legacy_unsupported {
            if let Some(hash) = current.archived_text_hash {
                return if current.media_kind == next.media_kind
                    && (current.attachment == next.attachment || current.attachment.is_none())
                    && next
                        .text
                        .as_deref()
                        .is_some_and(|text| text_hash(text) == hash)
                {
                    Ok(())
                } else {
                    Err(StoreError::InvalidState)
                };
            }
            if current.attachment.is_none() {
                next.attachment = None;
            }
            next.change_revision = current.change_revision;
            return if current == &next {
                Ok(())
            } else {
                Err(StoreError::InvalidState)
            };
        }
    }
    next.change_revision = snapshot
        .revision
        .checked_add(1)
        .ok_or(StoreError::Capacity)?;
    snapshot.messages.insert(key, next);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProofScope, ProofStore};
    use zeroize::Zeroizing;

    #[tokio::test]
    async fn lost_ack_at_native_send_boundary_reconciles_without_second_effect() {
        use crate::reply::{SendGate, invoke_fenced_reply};
        use std::{cell::Cell, future::pending};

        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .initialize(10, RecoveryCursor::new(10, 0, 100, 1).unwrap())
            .unwrap();
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: None,
                        text: Zeroizing::new("test inbound".into()),
                    },
                )
            })
            .unwrap();
        let inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 17,
        };
        let intent = ReplyIntent::new(20, 17, 91, Zeroizing::new("test reply".into())).unwrap();
        let effects = Cell::new(0);
        let mut gate = SendGate::Ready;
        // The injected provider effect occurs once, then the response never
        // arrives. Drop the exact production send-boundary future at this point.
        {
            let (notify, effect) = tokio::sync::oneshot::channel();
            let effects = &effects;
            let call = invoke_fenced_reply(
                &mut gate,
                &mut journal,
                10,
                inbound,
                &intent,
                || async move {
                    effects.set(effects.get() + 1);
                    notify.send(()).unwrap();
                    pending::<SendOutcome>().await
                },
            );
            tokio::pin!(call);
            tokio::select! {
                result = &mut call => panic!("unexpected send completion: {result:?}"),
                result = effect => result.unwrap(),
            }
        }
        assert_eq!(effects.get(), 1);
        assert_eq!(gate, SendGate::AwaitingReceipt(91));
        drop(session);
        drop(journal);

        let (_session, mut journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(journal.outcome(91).unwrap(), Some(SendOutcome::Unknown));
        let mut gate = SendGate::Ready;
        // Restart cannot send the uncertain intention again.
        let replay = invoke_fenced_reply(&mut gate, &mut journal, 10, inbound, &intent, || async {
            effects.set(effects.get() + 1);
            SendOutcome::Accepted { message_id: 18 }
        })
        .await;
        assert_eq!(replay, Err(ProviderError::JournalUnconfirmed));
        assert_eq!(effects.get(), 1);
        journal.observe_mapping(999, 19).unwrap();
        assert_eq!(journal.outcome(91).unwrap(), Some(SendOutcome::Unknown));
        journal.observe_mapping(91, 18).unwrap();
        journal.observe_mapping(91, 18).unwrap();
        assert!(journal.observe_mapping(91, 19).is_err());
        assert_eq!(
            journal.outcome(91).unwrap(),
            Some(SendOutcome::Accepted { message_id: 18 })
        );
        assert_eq!(journal.accepted_replies(10).unwrap().len(), 1);
        assert_eq!(effects.get(), 1);
    }

    #[tokio::test]
    async fn revoked_session_blocks_native_send_boundary_before_provider_effect() {
        use crate::reply::{SendGate, invoke_fenced_reply};
        use std::cell::Cell;

        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .initialize(10, RecoveryCursor::new(10, 0, 100, 1).unwrap())
            .unwrap();
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: None,
                        text: Zeroizing::new("test inbound".into()),
                    },
                )
            })
            .unwrap();
        let inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 17,
        };
        let effects = Cell::new(0);
        let mut gate = SendGate::Ready;
        let first = ReplyIntent::new(20, 17, 91, Zeroizing::new("first reply".into())).unwrap();
        let accepted =
            invoke_fenced_reply(&mut gate, &mut journal, 10, inbound, &first, || async {
                effects.set(effects.get() + 1);
                SendOutcome::Accepted { message_id: 18 }
            })
            .await;
        assert_eq!(accepted, Ok(SendOutcome::Accepted { message_id: 18 }));
        assert_eq!(gate, SendGate::Ready);
        let next = ReplyIntent::new(20, 17, 92, Zeroizing::new("second reply".into())).unwrap();

        // The real logout barrier commits after preparation but before the
        // native journal permits another provider write.
        session.begin_revocation().unwrap();
        let blocked = invoke_fenced_reply(&mut gate, &mut journal, 10, inbound, &next, || async {
            effects.set(effects.get() + 1);
            SendOutcome::Accepted { message_id: 19 }
        })
        .await;
        assert_eq!(blocked, Err(ProviderError::JournalUnconfirmed));
        assert_eq!(gate, SendGate::JournalUnconfirmed);
        assert_eq!(effects.get(), 1);
        drop(session);
        drop(journal);
        assert!(matches!(
            ProofStore::restore(directory.path(), scope, key()),
            Err(StoreError::RevocationPending)
        ));
    }

    #[test]
    fn committed_intention_survives_restart_and_unknown_never_resends() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        let cursor = RecoveryCursor::new(10, 0, 100, 1).unwrap();
        journal.initialize(10, cursor).unwrap();
        // Internal projection fixture, not evidence from Telegram.
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: None,
                        text: Zeroizing::new("test inbound".into()),
                    },
                )
            })
            .unwrap();
        let intent = ReplyIntent::new(20, 17, 91, Zeroizing::new("proof reply".into())).unwrap();
        let inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 17,
        };
        journal.mark_sending(10, inbound, &intent).unwrap();
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 21,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: None,
                        text: Zeroizing::new("other conversation inbound".into()),
                    },
                )
            })
            .unwrap();
        assert_eq!(journal.inbound_messages().unwrap().len(), 2);
        assert_eq!(
            journal.resolve_message_id(10, 17).unwrap(),
            MessagePeerResolution::Ambiguous
        );
        journal
            .0
            .change(|snapshot| {
                apply_event(snapshot, &RecoveryEvent::ExcludedMessage { message_id: 99 })
            })
            .unwrap();
        assert_eq!(
            journal.resolve_message_id(10, 99).unwrap(),
            MessagePeerResolution::Excluded
        );
        let wrong_peer =
            ReplyIntent::new(21, 17, 92, Zeroizing::new("wrong conversation".into())).unwrap();
        assert!(journal.mark_sending(10, inbound, &wrong_peer).is_err());
        drop(session);
        drop(journal);
        let (session, mut journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(journal.outcome(91).unwrap(), Some(SendOutcome::Unknown));
        assert!(journal.mark_sending(10, inbound, &intent).is_err());
        // A distinct intention can proceed after restart while the first
        // remains uncertain. Neither random ID can be replayed blindly.
        let independent =
            ReplyIntent::new(21, 17, 94, Zeroizing::new("independent".into())).unwrap();
        let other_inbound = InboundIdentity {
            peer_user_id: 21,
            message_id: 17,
        };
        journal
            .mark_sending(10, other_inbound, &independent)
            .unwrap();
        journal
            .record_outcome(10, 94, SendOutcome::Unknown)
            .unwrap();
        assert!(
            journal
                .mark_sending(10, other_inbound, &independent)
                .is_err()
        );
        assert_eq!(journal.outcome(91).unwrap(), Some(SendOutcome::Unknown));
        assert_eq!(journal.outcome(94).unwrap(), Some(SendOutcome::Unknown));
        assert_eq!(journal.status().unwrap().uncertain, 2);
        journal.observe_mapping(999, 19).unwrap();
        assert_eq!(journal.outcome(999).unwrap(), None);
        journal.observe_mapping(91, 18).unwrap();
        assert_eq!(
            journal.outcome(91).unwrap(),
            Some(SendOutcome::Accepted { message_id: 18 })
        );
        assert!(journal.mark_sending(10, inbound, &intent).is_err());
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 19,
                        outgoing: false,
                        sent_at: 102,
                        edited_at: None,
                        text: Zeroizing::new("next inbound".into()),
                    },
                )
            })
            .unwrap();
        let next = ReplyIntent::new(20, 19, 92, Zeroizing::new("next reply".into())).unwrap();
        let next_inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 19,
        };
        journal.mark_sending(10, next_inbound, &next).unwrap();
        journal
            .record_outcome(10, 92, SendOutcome::Accepted { message_id: 20 })
            .unwrap();
        // One established private conversation can have many independent
        // replies, even after its original inbound text was deleted.
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Deleted {
                        peer_user_id: 20,
                        message_id: 17,
                    },
                )
            })
            .unwrap();
        let followup = ReplyIntent::new(20, 17, 93, Zeroizing::new("follow-up".into())).unwrap();
        journal.mark_sending(10, inbound, &followup).unwrap();
        journal
            .record_outcome(10, 93, SendOutcome::Accepted { message_id: 21 })
            .unwrap();
        assert!(journal.mark_sending(10, inbound, &followup).is_err());
        assert_eq!(
            journal.outcome(93).unwrap(),
            Some(SendOutcome::Accepted { message_id: 21 })
        );
        journal.mark_gap(10, cursor, 30).unwrap();
        drop(session);
        drop(journal);
        let (_, journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(journal.checkpoint(10).unwrap(), RecoveryCheckpoint::Gap);
        assert_eq!(
            journal.outcome(93).unwrap(),
            Some(SendOutcome::Accepted { message_id: 21 })
        );
        assert!(journal.checkpoint(11).is_err());
        let receipts = journal.accepted_replies(100).unwrap();
        assert_eq!(receipts.len(), 3);
        assert_eq!(journal.outcome(94).unwrap(), Some(SendOutcome::Unknown));
        assert!(
            journal
                .acknowledge_replies(&[
                    AcceptedReply {
                        random_id: 92,
                        message_id: 20
                    },
                    AcceptedReply {
                        random_id: 93,
                        message_id: 99
                    }
                ])
                .is_err()
        );
        assert_eq!(journal.accepted_replies(100).unwrap(), receipts);
        journal.acknowledge_replies(&receipts).unwrap();
        journal.acknowledge_replies(&receipts).unwrap();
        assert!(journal.accepted_replies(100).unwrap().is_empty());
        drop(journal);
        let (_, journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert!(journal.accepted_replies(100).unwrap().is_empty());
        assert_eq!(journal.outcome(94).unwrap(), Some(SendOutcome::Unknown));
        assert_eq!(journal.checkpoint(10).unwrap(), RecoveryCheckpoint::Gap);
    }

    #[test]
    fn provider_hold_survives_restart_and_blocks_new_intentions() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .initialize(10, RecoveryCursor::new(10, 0, 100, 1).unwrap())
            .unwrap();
        for message_id in [17, 18] {
            journal
                .0
                .change(|snapshot| {
                    apply_event(
                        snapshot,
                        &RecoveryEvent::Text {
                            peer_user_id: 20,
                            message_id,
                            outgoing: false,
                            sent_at: 101,
                            edited_at: None,
                            text: Zeroizing::new("fixture".into()),
                        },
                    )
                })
                .unwrap();
        }
        let intent = ReplyIntent::new(20, 17, 91, Zeroizing::new("fixture".into())).unwrap();
        let inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 17,
        };
        journal.mark_sending(10, inbound, &intent).unwrap();
        let hold = ProviderHold::FloodWait { seconds: Some(31) };
        journal
            .record_outcome_at(10, 91, SendOutcome::Held(hold), 100)
            .unwrap();
        drop(session);
        drop(journal);
        let (_session, mut journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(journal.outcome_at(101, 100).unwrap(), None);
        assert_eq!(
            journal.outcome_at(91, 101).unwrap(),
            Some(SendOutcome::Held(hold))
        );
        let remaining = ProviderHold::FloodWait { seconds: Some(1) };
        assert_eq!(
            journal.outcome_at(91, 131).unwrap(),
            Some(SendOutcome::Held(remaining))
        );
        assert_eq!(
            journal.status_at(131).unwrap().pending,
            Some(PendingReply {
                random_id: 91,
                state: PendingState::Held(remaining),
            })
        );
        assert_eq!(
            journal.outcome_at(91, 132).unwrap(),
            Some(SendOutcome::Held(ProviderHold::FloodWait {
                seconds: Some(0),
            }))
        );
        assert!(journal.observe_mapping(91, 42).is_err());
        let next = ReplyIntent::new(20, 18, 92, Zeroizing::new("fixture".into())).unwrap();
        let next_inbound = InboundIdentity {
            peer_user_id: 20,
            message_id: 18,
        };
        assert!(
            journal
                .mark_sending_at(10, next_inbound, &next, 131)
                .is_err()
        );
        assert!(journal.mark_sending_at(10, inbound, &intent, 131).is_err());
        assert_eq!(journal.status_at(132).unwrap().pending, None);
        let changed = ReplyIntent::new(20, 17, 91, Zeroizing::new("changed".into())).unwrap();
        assert!(journal.mark_sending_at(10, inbound, &changed, 132).is_err());
        journal.mark_sending_at(10, inbound, &intent, 132).unwrap();
        journal
            .record_outcome_at(10, 91, SendOutcome::Accepted { message_id: 42 }, 132)
            .unwrap();
        assert!(journal.mark_sending_at(10, inbound, &intent, 133).is_err());
        journal
            .mark_sending_at(10, next_inbound, &next, 133)
            .unwrap();
    }

    #[test]
    fn unavailable_media_caption_survives_projection_and_delete() {
        use crate::runtime_contract::RuntimeMediaKind;
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (_session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .initialize(10, RecoveryCursor::new(10, 0, 100, 1).unwrap())
            .unwrap();
        let event = || RecoveryEvent::UnsupportedMessage {
            peer_user_id: 20,
            message_id: 17,
            outgoing: false,
            sent_at: 101,
            edited_at: None,
            media_kind: RuntimeMediaKind::Document,
            attachment: Some(crate::runtime_contract::RuntimeAttachment {
                source_id: "9223372036854775807".into(),
                media_type: Some("application/pdf".into()),
                size_bytes: Some("12345".into()),
            }),
            caption: Some(Zeroizing::new("caption".into())),
        };
        journal
            .0
            .change(|snapshot| apply_event(snapshot, &event()))
            .unwrap();
        let (items, cursor, _, _) = journal.messages_after(None, 10).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].media_kind, Some(RuntimeMediaKind::Document));
        assert_eq!(
            items[0].attachment.as_ref().unwrap().source_id,
            "9223372036854775807"
        );
        assert_eq!(items[0].text.as_deref(), Some("caption"));
        journal.acknowledge_messages(cursor.unwrap()).unwrap();
        journal
            .0
            .change(|snapshot| apply_event(snapshot, &event()))
            .unwrap();
        assert!(journal.messages_after(cursor, 10).unwrap().0.is_empty());
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Deleted {
                        peer_user_id: 20,
                        message_id: 17,
                    },
                )
            })
            .unwrap();
        let (items, _, _, _) = journal.messages_after(cursor, 10).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].deleted);
        assert!(items[0].media_kind.is_none());
        assert!(items[0].attachment.is_none());
        assert!(items[0].text.is_none());
    }

    #[test]
    fn projection_cursor_delivers_late_edits_and_deletes_after_restart() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([3; 32]);
        let (session, mut journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .initialize(10, RecoveryCursor::new(10, 0, 100, 1).unwrap())
            .unwrap();
        for message_id in [17, 18] {
            journal
                .0
                .change(|snapshot| {
                    apply_event(
                        snapshot,
                        &RecoveryEvent::Text {
                            peer_user_id: 20,
                            message_id,
                            outgoing: false,
                            sent_at: 101,
                            edited_at: None,
                            text: Zeroizing::new("original".into()),
                        },
                    )
                })
                .unwrap();
        }
        let (items, cursor, more, _) = journal.messages_after(None, 1).unwrap();
        assert_eq!(items[0].message_id, 17);
        assert!(more);
        let (items, cursor, more, _) = journal.messages_after(cursor, 1).unwrap();
        assert_eq!(items[0].message_id, 18);
        assert!(!more);
        journal.acknowledge_messages(cursor.unwrap()).unwrap();
        journal.acknowledge_messages(cursor.unwrap()).unwrap();
        assert!(journal.messages_after(None, 1).is_err());
        assert_eq!(journal.inbound_messages().unwrap().len(), 2);
        journal
            .0
            .journal_read(|snapshot| {
                let item = &snapshot.messages[&message_key(20, 17)];
                assert!(item.text.is_none());
                assert_eq!(item.archived_text_hash, Some(text_hash("original")));
                Ok(())
            })
            .unwrap();
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: Some(102),
                        text: Zeroizing::new("edited".into()),
                    },
                )
            })
            .unwrap();
        let (items, cursor, more, _) = journal.messages_after(cursor, 1).unwrap();
        assert_eq!(items[0].message_id, 17);
        assert_eq!(items[0].text.as_deref(), Some("edited"));
        assert!(!more);
        drop(session);
        drop(journal);
        let (_, journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        journal
            .0
            .change(|snapshot| {
                apply_event(
                    snapshot,
                    &RecoveryEvent::Deleted {
                        peer_user_id: 20,
                        message_id: 17,
                    },
                )
            })
            .unwrap();
        let (items, _, more, _) = journal.messages_after(cursor, 1).unwrap();
        assert_eq!(items[0].message_id, 17);
        assert!(items[0].deleted);
        assert!(items[0].text.is_none());
        assert!(!more);
    }

    #[cfg(feature = "container")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn r2_index_restores_old_messages_and_projects_late_changes() {
        let (endpoint, server) = super::super::r2::mock_server().await;
        let remote = super::super::R2SnapshotStore::with_test_endpoint(&endpoint).unwrap();
        let scope = ProofScope::for_crm_scope([0xA7; 32], 1, 1).unwrap();
        let key = || Zeroizing::new([7; 32]);
        let (session, mut journal) = ProofStore::create_r2(scope, key(), remote.clone())
            .await
            .unwrap()
            .into_parts();
        session.bind_telegram_identity(10).unwrap();
        journal
            .initialize(10, RecoveryCursor::new(1, 1, 1, 1).unwrap())
            .unwrap();
        journal
            .0
            .journal_change(|snapshot| {
                for message_id in [17, 4097] {
                    apply_event(
                        snapshot,
                        &RecoveryEvent::Text {
                            peer_user_id: 20,
                            message_id,
                            outgoing: false,
                            sent_at: 101,
                            edited_at: None,
                            text: Zeroizing::new("original".into()),
                        },
                    )?;
                }
                apply_event(
                    snapshot,
                    &RecoveryEvent::ExcludedMessage { message_id: 8192 },
                )
            })
            .unwrap();
        let (items, cursor, more, _) = journal.messages_after(None, 100).unwrap();
        assert_eq!(items.len(), 2);
        assert!(!more);
        let cursor = cursor.unwrap();
        journal.acknowledge_messages(cursor).unwrap();
        journal
            .0
            .journal_read(|snapshot| {
                assert!(snapshot.messages.is_empty());
                assert!(snapshot.excluded_message_ids.is_empty());
                assert_eq!(
                    snapshot
                        .archived_partitions
                        .iter()
                        .copied()
                        .collect::<Vec<_>>(),
                    vec![0, 1, 2]
                );
                Ok(())
            })
            .unwrap();
        drop(session);
        drop(journal);
        let (session, journal) = ProofStore::restore_r2(scope, key(), remote)
            .await
            .unwrap()
            .into_parts();
        assert_eq!(
            journal.resolve_message_id(10, 17).unwrap(),
            MessagePeerResolution::Private(20)
        );
        assert_eq!(
            journal.resolve_message_id(10, 8192).unwrap(),
            MessagePeerResolution::Excluded
        );
        assert!(
            journal
                .messages_after(Some(cursor), 100)
                .unwrap()
                .0
                .is_empty()
        );
        journal
            .0
            .journal_change(|snapshot| {
                hydrate_message(&journal.0, snapshot, 20, 17)?;
                apply_event(
                    snapshot,
                    &RecoveryEvent::Text {
                        peer_user_id: 20,
                        message_id: 17,
                        outgoing: false,
                        sent_at: 101,
                        edited_at: Some(102),
                        text: Zeroizing::new("edited".into()),
                    },
                )
            })
            .unwrap();
        let (items, next, _, _) = journal.messages_after(Some(cursor), 100).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text.as_deref(), Some("edited"));
        let next = next.unwrap();
        journal.acknowledge_messages(next).unwrap();
        journal
            .0
            .journal_change(|snapshot| {
                hydrate_message(&journal.0, snapshot, 20, 17)?;
                apply_event(
                    snapshot,
                    &RecoveryEvent::Deleted {
                        peer_user_id: 20,
                        message_id: 17,
                    },
                )
            })
            .unwrap();
        let (items, _, _, _) = journal.messages_after(Some(next), 100).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].deleted);
        assert!(items[0].text.is_none());
        drop(session);
        drop(journal);
        server.abort();
    }

    #[test]
    fn index_partition_refuses_conflicting_versions_and_plaintext() {
        let mut snapshot = Snapshot::fresh(ProofScope::new(10, 1, 1).unwrap());
        apply_event(
            &mut snapshot,
            &RecoveryEvent::Text {
                peer_user_id: 20,
                message_id: 4097,
                outgoing: false,
                sent_at: 101,
                edited_at: None,
                text: Zeroizing::new("original".into()),
            },
        )
        .unwrap();
        let mut message = snapshot.messages.remove(&message_key(20, 4097)).unwrap();
        let mut page = IndexPartition::new(1);
        page.merge_message(&message_key(20, 4097), &message)
            .unwrap();
        assert!(page.validate(1).is_err());
        message.archived_text_hash = Some(text_hash("original"));
        message.text = None;
        page.messages.clear();
        page.merge_message(&message_key(20, 4097), &message)
            .unwrap();
        assert!(page.validate(1).is_ok());
        assert!(page.validate(2).is_err());
        let mut conflicting = message.clone();
        conflicting.archived_text_hash = Some(text_hash("other"));
        assert!(
            page.merge_message(&message_key(20, 4097), &conflicting)
                .is_err()
        );
        page.excluded.insert(8192);
        assert!(page.validate(1).is_err());
    }

    #[test]
    fn tombstone_prevents_late_replay_and_conflicting_mapping_fails() {
        let mut snapshot = Snapshot::fresh(ProofScope::new(10, 1, 1).unwrap());
        let event = || RecoveryEvent::Text {
            peer_user_id: 20,
            message_id: 17,
            outgoing: false,
            sent_at: 101,
            edited_at: None,
            text: Zeroizing::new("test inbound".into()),
        };
        apply_event(&mut snapshot, &event()).unwrap();
        apply_event(
            &mut snapshot,
            &RecoveryEvent::Deleted {
                peer_user_id: 20,
                message_id: 17,
            },
        )
        .unwrap();
        apply_event(&mut snapshot, &event()).unwrap();
        let deleted = &snapshot.messages[&message_key(20, 17)];
        assert!(deleted.deleted);
        assert!(deleted.text.is_none());
        assert!(
            apply_event(
                &mut snapshot,
                &RecoveryEvent::AcceptedMapping {
                    random_id: 91,
                    message_id: 18,
                }
            )
            .is_err()
        );
    }
}
