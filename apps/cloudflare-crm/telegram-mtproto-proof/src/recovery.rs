//! Provider catch-up with one authoritative, caller-owned durable cursor.
//! The proof never asks Grammers to advance session update state automatically.

use crate::{NativeTransport, ProviderError};
use grammers_client::peer::{Peer, User};
use grammers_session::{Session, types::PeerInfo};
use grammers_tl_types as tl;
use std::{collections::{BTreeMap, BTreeSet}, error::Error};
use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecoveryCursor {
    pts: i32,
    qts: i32,
    date: i32,
    seq: i32,
}

impl RecoveryCursor {
    pub fn new(pts: i32, qts: i32, date: i32, seq: i32) -> Result<Self, ProviderError> {
        if pts < 0 || qts < 0 || date <= 0 || seq < 0 {
            return Err(ProviderError::RecoveryCursorInvalid);
        }
        Ok(Self {
            pts,
            qts,
            date,
            seq,
        })
    }

    pub fn pts(self) -> i32 {
        self.pts
    }

    pub fn qts(self) -> i32 {
        self.qts
    }

    pub fn date(self) -> i32 {
        self.date
    }

    pub fn seq(self) -> i32 {
        self.seq
    }

    fn from_state(state: tl::enums::updates::State) -> Result<Self, ProviderError> {
        let state: tl::types::updates::State = state.into();
        Self::new(state.pts, state.qts, state.date, state.seq)
    }

    pub(crate) fn ensure_forward(
        self,
        next: Self,
        must_advance: bool,
    ) -> Result<(), ProviderError> {
        if next.pts < self.pts
            || next.qts < self.qts
            || next.date < self.date
            || next.seq < self.seq
            || (must_advance && self == next)
        {
            return Err(ProviderError::RecoveryCursorInvalid);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryCheckpoint {
    Absent,
    Current(RecoveryCursor),
    Gap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryOutcome {
    CaughtUp,
    More,
    SyncGap,
}

/// Scoped provider observations, not CRM business DTOs. No Debug/Serialize
/// implementation: message bodies must not enter diagnostics.
pub enum RecoveryEvent {
    Text {
        peer_user_id: i64,
        message_id: i32,
        outgoing: bool,
        sent_at: i32,
        edited_at: Option<i32>,
        text: Zeroizing<String>,
    },
    UnsupportedMessage {
        peer_user_id: i64,
        message_id: i32,
        outgoing: bool,
        sent_at: i32,
        edited_at: Option<i32>,
    },
    Deleted {
        peer_user_id: i64,
        message_id: i32,
    },
    AcceptedMapping {
        random_id: i64,
        message_id: i32,
    },
}

pub struct RecoveryPage {
    before: RecoveryCursor,
    after: RecoveryCursor,
    events: Vec<RecoveryEvent>,
    skipped: usize,
    more: bool,
}

impl RecoveryPage {
    pub fn before(&self) -> RecoveryCursor {
        self.before
    }

    pub fn after(&self) -> RecoveryCursor {
        self.after
    }

    pub fn events(&self) -> &[RecoveryEvent] {
        &self.events
    }

    pub fn skipped(&self) -> usize {
        self.skipped
    }

    pub fn more(&self) -> bool {
        self.more
    }
}

/// The proof storage owner must implement all mutations durably and fence
/// them to its one account/session generation. A successful commit_page
/// means the entire observation set (including dedup and tombstones) and the
/// next cursor committed atomically against page.before(). No raw TL data is
/// passed through this boundary. A gap must survive restart.
pub trait RecoveryJournal {
    fn checkpoint(&self, account_id: i64) -> Result<RecoveryCheckpoint, ProviderError>;
    fn initialize(&mut self, account_id: i64, cursor: RecoveryCursor) -> Result<(), ProviderError>;
    fn peer_for_message_id(&self, account_id: i64, message_id: i32) -> Result<Option<i64>, ProviderError>;
    fn tracks_random_id(&self, account_id: i64, random_id: i64) -> Result<bool, ProviderError>;
    fn commit_page(&mut self, account_id: i64, page: &RecoveryPage) -> Result<(), ProviderError>;
    fn mark_gap(&mut self, account_id: i64, before: RecoveryCursor, provider_pts: i32) -> Result<(), ProviderError>;
}

impl<S: Session> NativeTransport<S>}

impl<S: Session> NativeTransport<S>
where
    S::Error: Error + Send + Sync + 'static,
{
    /// New-account activation only, before the independent test peer writes.
    /// The journal must CAS from Absent; never replace a previous cursor.
    pub async fn initialize_recovery<J: RecoveryJournal>(
        &mut self,
        journal: &mut J,
    ) -> Result<(), ProviderError> {
        self.recovery_ready = false;
        self.verify_current_account().await?;
        let account_id = self
            .account_id
            .bare_id()
            .ok_or(ProviderError::IdentityMismatch)?;
        if !self.allow_qr || journal.checkpoint(account_id)? != RecoveryCheckpoint::Absent {
            return Err(ProviderError::InvalidTransition);
        }
        let state = self
            .client
            .invoke(&tl::functions::updates::GetState {})
            .await
            .map_err(|error| self.provider_error(&error, ProviderError::ProviderRead))?;
        journal
            .initialize(account_id, RecoveryCursor::from_state(state)?)
            .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)
    }

    /// One actual difference RPC. Drive this on startup and as required by
    /// incoming update notifications. The caller decides when another page
    /// is needed; no timer, artificial delay or blind cursor reset here.
    pub async fn recover_once<J: RecoveryJournal>(
        &mut self,
        journal: &mut J,
    ) -> Result<RecoveryOutcome, ProviderError> {
        self.recovery_ready = false;
        self.verify_current_account().await?;
        let account_id = self.account_id.bare_id().ok_or(ProviderError::IdentityMismatch)?;
        let before = match journal.checkpoint(account_id)? {
            RecoveryCheckpoint::Absent => return Err(ProviderError::RecoveryCheckpointAbsent),
            RecoveryCheckpoint::Gap => return Err(ProviderError::RecoveryGapActive),
            RecoveryCheckpoint::Current(cursor) => cursor,
        };
        let response = self.client.invoke(&difference_request(before)).await
            .map_err(|error| self.provider_error(&error, ProviderError::ProviderRead))?;
        let page = match response {
            tl::enums::updates::Difference::TooLong(gap) => {
                if gap.pts < before.pts { return Err(ProviderError::RecoveryCursorInvalid); }
                journal.mark_gap(account_id, before, gap.pts)
                    .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)?;
                return Ok(RecoveryOutcome::SyncGap);
            }
            tl::enums::updates::Difference::Empty(empty) => {
                let after = RecoveryCursor::new(before.pts, before.qts, empty.date, empty.seq)?;
                before.ensure_forward(after, false)?;
                RecoveryPage { before, after, events: Vec::new(), skipped: 0, more: false }
            }
            tl::enums::updates::Difference::Difference(full) => {
                let after = RecoveryCursor::from_state(full.state)?;
                let allowed_peers = self.cache_user_peers(full.users).await?;
                project_page(journal, account_id, &allowed_peers, before, after, false,
                    full.new_messages, full.other_updates, full.new_encrypted_messages.len())?
            }
            tl::enums::updates::Difference::Slice(slice) => {
                let after = RecoveryCursor::from_state(slice.intermediate_state)?;
                let allowed_peers = self.cache_user_peers(slice.users).await?;
                project_page(journal, account_id, &allowed_peers, before, after, true,
                    slice.new_messages, slice.other_updates, slice.new_encrypted_messages.len())?
            }
        };
        let outcome = commit_recovery_page(journal, account_id, &page)?;
        self.recovery_ready = outcome == RecoveryOutcome::CaughtUp;
        Ok(outcome)
    }

    async fn cache_user_peers(&self, users: Vec<tl::enums::User>) -> Result<BTreeSet<i64>, ProviderError> {
        let account_id = self.account_id.bare_id().ok_or(ProviderError::IdentityMismatch)?;
        let mut allowed = BTreeSet::new();
        for raw in users {
            let user = User::from_raw(&self.client, raw);
            if user.is_bot() || user.deleted() { continue; }
            let peer_id = user.id().bare_id().ok_or(ProviderError::InvalidPrivatePeer)?;
            self.session.cache_peer(PeerInfo::from(&Peer::User(user))).await
                .map_err(|_| ProviderError::SessionStorage)?;
            if peer_id != account_id { allowed.insert(peer_id); }
        }
        Ok(allowed)
    }
}

fn commit_recovery_page<J: RecoveryJournal>(
    journal: &mut J,
    account_id: i64,
    page: &RecoveryPage,
) -> Result<RecoveryOutcome, ProviderError> {
    journal.commit_page(account_id, page)
        .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)?;
    if page.more { Ok(RecoveryOutcome::More) } else { Ok(RecoveryOutcome::CaughtUp) }
}

fn difference_request(cursor: RecoveryCursor) -> tl::functions::updates::GetDifference {
    tl::functions::updates::GetDifference {
        pts: cursor.pts, pts_limit: Some(1000), pts_total_limit: None,
        date: cursor.date, qts: cursor.qts, qts_limit: Some(1000),
    }
}

fn project_page<J: RecoveryJournal>(
    journal: &J,
    account_id: i64,
    allowed_peers: &BTreeSet<i64>,
    before: RecoveryCursor,
    after: RecoveryCursor,
    more: bool,
    messages: Vec<tl::enums::Message>,
    updates: Vec<tl::enums::Update>,
    excluded_encrypted: usize,
) -> Result<RecoveryPage, ProviderError> {
    before.ensure_forward(after, more || !messages.is_empty() || !updates.is_empty() || excluded_encrypted > 0)?;
    let mut page = RecoveryPage { before, after, events: Vec::new(), skipped: excluded_encrypted, more };
    let mut seen: BTreeMap<i32, BTreeSet<i64>> = BTreeMap::new();
    for message in messages {
        append_message(&mut page, &mut seen, account_id, allowed_peers, message);
    }
    for update in updates {
        use tl::enums::Update;
        match update {
            Update::NewMessage(update) => append_message(&mut page, &mut seen, account_id, allowed_peers, update.message),
            Update::EditMessage(update) => append_message(&mut page, &mut seen, account_id, allowed_peers, update.message),
            Update::DeleteMessages(update) => {
                for message_id in update.messages {
                    let page_peers = seen.get(&message_id);
                    let peer_user_id = match page_peers {
                        Some(peers) if peers.len() == 1 => peers.first().copied(),
                        Some(_) => None,
                        None => journal.peer_for_message_id(account_id, message_id)?,
                    };
                    if let Some(peer_user_id) = peer_user_id {
                        page.events.push(RecoveryEvent::Deleted { peer_user_id, message_id });
                    } else { page.skipped += 1; }
                }
            }
            Update::MessageId(update) => {
                if update.id > 0 && update.random_id != 0 && journal.tracks_random_id(account_id, update.random_id)? {
                    page.events.push(RecoveryEvent::AcceptedMapping { random_id: update.random_id, message_id: update.id });
                } else { page.skipped += 1; }
            }
            _ => page.skipped += 1,
        }
    }
    Ok(page)
}

fn user_peer(peer: &tl::enums::Peer, user_id: i64) -> bool {
    matches!(peer, tl::enums::Peer::User(user) if user.user_id == user_id)
}

fn append_message(
    page: &mut RecoveryPage,
    seen: &mut BTreeMap<i32, BTreeSet<i64>>,
    account_id: i64,
    allowed_peers: &BTreeSet<i64>,
    raw: tl::enums::Message,
) {
    let tl::enums::Message::Message(message) = raw else { page.skipped += 1; return; };
    let tl::enums::Peer::User(peer) = message.peer_id else { page.skipped += 1; return; };
    let peer_user_id = peer.user_id;
    if peer_user_id <= 0 || peer_user_id == account_id || !allowed_peers.contains(&peer_user_id)
        || message.id <= 0 || message.date <= 0 {
        page.skipped += 1; return;
    }
    let sender = if message.out { account_id } else { peer_user_id };
    if message.from_id.as_ref().is_some_and(|from| !user_peer(from, sender)) {
        page.skipped += 1; return;
    }
    seen.entry(message.id).or_default().insert(peer_user_id);
    let text = Zeroizing::new(message.message);
    if text.trim().is_empty() || message.media.is_some() {
        page.events.push(RecoveryEvent::UnsupportedMessage {
            peer_user_id, message_id: message.id, outgoing: message.out,
            sent_at: message.date, edited_at: message.edit_date,
        });
    } else {
        page.events.push(RecoveryEvent::Text {
            peer_user_id, message_id: message.id, outgoing: message.out,
            sent_at: message.date, edited_at: message.edit_date, text,
        });
    }
}

#[cfg(test)]}

fn commit_recovery_page<J: RecoveryJournal>(
    journal: &mut J,
    account_id: i64,
    peer_id: i64,
    page: &RecoveryPage,
) -> Result<RecoveryOutcome, ProviderError> {
    journal
        .commit_page(account_id, peer_id, page)
        .map_err(|_| ProviderError::RecoveryCommitUnconfirmed)?;
    if page.more {
        Ok(RecoveryOutcome::More)
    } else {
        Ok(RecoveryOutcome::CaughtUp)
    }
}

fn difference_request(cursor: RecoveryCursor) -> tl::functions::updates::GetDifference {
    tl::functions::updates::GetDifference {
        pts: cursor.pts,
        pts_limit: Some(1000),
        // Do not impose a total cap that would manufacture a TooLong gap.
        pts_total_limit: None,
        date: cursor.date,
        qts: cursor.qts,
        qts_limit: Some(1000),
    }
}

fn project_page<J: RecoveryJournal>(
    journal: &J,
    account_id: i64,
    peer_id: i64,
    before: RecoveryCursor,
    after: RecoveryCursor,
    more: bool,
    messages: Vec<tl::enums::Message>,
    updates: Vec<tl::enums::Update>,
    excluded_encrypted: usize,
) -> Result<RecoveryPage, ProviderError> {
    before.ensure_forward(
        after,
        more || !messages.is_empty() || !updates.is_empty() || excluded_encrypted > 0,
    )?;
    let mut page = RecoveryPage {
        before,
        after,
        events: Vec::new(),
        skipped: excluded_encrypted,
        more,
    };
    let mut seen = BTreeSet::new();
    for message in messages {
        append_message(&mut page, &mut seen, account_id, peer_id, message);
    }
    for update in updates {
        use tl::enums::Update;
        match update {
            Update::NewMessage(update) => {
                append_message(&mut page, &mut seen, account_id, peer_id, update.message);
            }
            Update::EditMessage(update) => {
                append_message(&mut page, &mut seen, account_id, peer_id, update.message);
            }
            Update::DeleteMessages(update) => {
                for message_id in update.messages {
                    if message_id > 0
                        && (seen.contains(&message_id)
                            || journal.tracks_message(account_id, peer_id, message_id)?)
                    {
                        page.events.push(RecoveryEvent::Deleted { message_id });
                    } else {
                        page.skipped += 1;
                    }
                }
            }
            Update::MessageId(update) => {
                if update.id > 0
                    && update.random_id != 0
                    && journal.tracks_random_id(account_id, peer_id, update.random_id)?
                {
                    page.events.push(RecoveryEvent::AcceptedMapping {
                        random_id: update.random_id,
                        message_id: update.id,
                    });
                } else {
                    page.skipped += 1;
                }
            }
            _ => page.skipped += 1,
        }
    }
    Ok(page)
}

fn user_peer(peer: &tl::enums::Peer, user_id: i64) -> bool {
    matches!(peer, tl::enums::Peer::User(user) if user.user_id == user_id)
}

fn append_message(
    page: &mut RecoveryPage,
    seen: &mut BTreeSet<i32>,
    account_id: i64,
    peer_id: i64,
    raw: tl::enums::Message,
) {
    let tl::enums::Message::Message(message) = raw else {
        page.skipped += 1;
        return;
    };
    if !user_peer(&message.peer_id, peer_id) || message.id <= 0 || message.date <= 0 {
        page.skipped += 1;
        return;
    }
    let sender = if message.out { account_id } else { peer_id };
    if message
        .from_id
        .as_ref()
        .is_some_and(|from| !user_peer(from, sender))
    {
        page.skipped += 1;
        return;
    }
    seen.insert(message.id);
    let text = Zeroizing::new(message.message);
    if text.trim().is_empty() || message.media.is_some() {
        page.events.push(RecoveryEvent::UnsupportedMessage {
            message_id: message.id,
            outgoing: message.out,
            sent_at: message.date,
            edited_at: message.edit_date,
        });
    } else {
        page.events.push(RecoveryEvent::Text {
            message_id: message.id,
            outgoing: message.out,
            sent_at: message.date,
            edited_at: message.edit_date,
            text,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Journal {
        cursor: RecoveryCursor,
        fail_commit: bool,
        gap: bool,
    }

    impl RecoveryJournal for Journal {
        fn checkpoint(&self, _: i64) -> Result<RecoveryCheckpoint, ProviderError> {
            if self.gap {
                Ok(RecoveryCheckpoint::Gap)
            } else {
                Ok(RecoveryCheckpoint::Current(self.cursor))
            }
        }

        fn initialize(&mut self, _: i64, _: RecoveryCursor) -> Result<(), ProviderError> {
            Err(ProviderError::InvalidTransition)
        }

        fn peer_for_message_id(&self, _: i64, id: i32) -> Result<Option<i64>, ProviderError> {
            Ok((id == 11).then_some(2))
        }

        fn tracks_random_id(&self, _: i64, id: i64) -> Result<bool, ProviderError> {
            Ok(id == 22)
        }

        fn commit_page(&mut self, _: i64, page: &RecoveryPage) -> Result<(), ProviderError> {
            if self.fail_commit || self.gap || self.cursor != page.before() {
                return Err(ProviderError::InvalidTransition);
            }
            self.cursor = page.after();
            Ok(())
        }

        fn mark_gap(
            &mut self,
            _: i64,
            before: RecoveryCursor,
            _: i32,
        ) -> Result<(), ProviderError> {
            if self.cursor != before {
                return Err(ProviderError::InvalidTransition);
            }
            self.gap = true;
            Ok(())
        }
    }

    #[test]
    fn catchup_and_next_slice_require_successful_atomic_ack() {
        let before = RecoveryCursor::new(1, 0, 100, 1).unwrap();
        let after = RecoveryCursor::new(2, 0, 101, 2).unwrap();
        let mut journal = Journal {
            cursor: before,
            fail_commit: true,
            gap: false,
        };
        let mut page = RecoveryPage {
            before,
            after,
            events: Vec::new(),
            skipped: 0,
            more: true,
        };
        assert_eq!(
            commit_recovery_page(&mut journal, 1, &page),
            Err(ProviderError::RecoveryCommitUnconfirmed)
        );
        assert_eq!(journal.cursor, before);
        journal.fail_commit = false;
        assert_eq!(
            commit_recovery_page(&mut journal, 1, &page),
            Ok(RecoveryOutcome::More)
        );
        assert_eq!(journal.cursor, after);
        // Replay of stale expected cursor cannot be accepted.
        assert!(commit_recovery_page(&mut journal, 1, &page).is_err());
        page.before = after;
        page.more = false;
        assert_eq!(
            commit_recovery_page(&mut journal, 1, &page),
            Ok(RecoveryOutcome::CaughtUp)
        );
    }

    #[test]
    fn only_tracked_deletions_and_send_mappings_are_projected() {
        let before = RecoveryCursor::new(1, 0, 100, 1).unwrap();
        let after = RecoveryCursor::new(4, 0, 101, 2).unwrap();
        let journal = Journal {
            cursor: before,
            fail_commit: false,
            gap: false,
        };
        let page = project_page(
            &journal,
            1,
            &BTreeSet::new(),
            before,
            after,
            false,
            Vec::new(),
            vec![
                tl::enums::Update::DeleteMessages(tl::types::UpdateDeleteMessages {
                    messages: vec![11, 12],
                    pts: 3,
                    pts_count: 2,
                }),
                tl::enums::Update::MessageId(tl::types::UpdateMessageId {
                    random_id: 22,
                    id: 33,
                }),
                tl::enums::Update::MessageId(tl::types::UpdateMessageId {
                    random_id: 23,
                    id: 34,
                }),
            ],
            0,
        )
        .unwrap();
        assert_eq!(page.events().len(), 2);
        assert!(matches!(
            page.events()[0],
            RecoveryEvent::Deleted { peer_user_id: 2, message_id: 11 }
        ));
        assert!(matches!(
            page.events()[1],
            RecoveryEvent::AcceptedMapping {
                random_id: 22,
                message_id: 33
            }
        ));
        assert_eq!(page.skipped(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn encrypted_journal_commits_events_and_cursor_together_and_fences_stale_pages() {
        use crate::{ProofScope, ProofStore};
        use std::{fs, os::unix::fs::PermissionsExt};

        let directory = tempfile::tempdir().unwrap();
        fs::set_permissions(directory.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([2; 32]);
        let store = ProofStore::create(directory.path(), scope, key()).unwrap();
        // Exercise the real persistent journal without constructing a sender.
        let (session, mut journal) = store.into_parts();
        let before = RecoveryCursor::new(10, 0, 100, 1).unwrap();
        let after = RecoveryCursor::new(11, 0, 101, 2).unwrap();
        journal.initialize(10, before).unwrap();
        let page = RecoveryPage {
            before,
            after,
            events: vec![RecoveryEvent::Text {
                peer_user_id: 20,
                message_id: 17,
                outgoing: false,
                sent_at: 101,
                edited_at: None,
                text: Zeroizing::new("durable proof event".into()),
            }],
            skipped: 0,
            more: false,
        };
        journal.commit_page(10, 20, &page).unwrap();
        assert!(journal.commit_page(10, 20, &page).is_err());
        assert!(journal.commit_page(10, 21, &page).is_err());
        drop(session);
        drop(journal);
        let store = ProofStore::restore(directory.path(), scope, key()).unwrap();
        let (_, journal) = store.into_parts();
        assert_eq!(
            journal.checkpoint(10).unwrap(),
            RecoveryCheckpoint::Current(after)
        );
        assert!(journal.tracks_message(10, 20, 17).unwrap());
    }

    #[test]
    fn cursor_validates_provider_state_and_never_regresses() {
        let before = RecoveryCursor::new(10, 4, 100, 8).unwrap();
        assert!(RecoveryCursor::new(-1, 4, 100, 8).is_err());
        assert!(RecoveryCursor::new(10, 4, 0, 8).is_err());
        assert!(before.ensure_forward(before, false).is_ok());
        assert!(before.ensure_forward(before, true).is_err());
        for after in [
            RecoveryCursor::new(9, 4, 100, 8).unwrap(),
            RecoveryCursor::new(10, 3, 100, 8).unwrap(),
            RecoveryCursor::new(10, 4, 99, 8).unwrap(),
            RecoveryCursor::new(10, 4, 100, 7).unwrap(),
        ] {
            assert!(before.ensure_forward(after, false).is_err());
        }
        assert!(
            before
                .ensure_forward(RecoveryCursor::new(11, 4, 101, 9).unwrap(), true)
                .is_ok()
        );
    }

    #[test]
    fn request_uses_durable_checkpoint_and_does_not_limit_total_recovery() {
        let cursor = RecoveryCursor::new(17, 8, 200, 3).unwrap();
        let request = difference_request(cursor);
        assert_eq!(request.pts, 17);
        assert_eq!(request.qts, 8);
        assert_eq!(request.date, 200);
        assert_eq!(request.pts_total_limit, None);
    }

    #[test]
    fn private_peer_comparison_uses_stable_id_and_kind() {
        let expected = tl::enums::Peer::User(tl::types::PeerUser { user_id: 7 });
        let group = tl::enums::Peer::Chat(tl::types::PeerChat { chat_id: 7 });
        assert!(user_peer(&expected, 7));
        assert!(!user_peer(&expected, 8));
        assert!(!user_peer(&group, 7));
    }
}
