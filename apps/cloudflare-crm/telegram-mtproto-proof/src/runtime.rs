//! Single-owner in-process proof driver. No HTTP, CLI credential collection,
//! background polling, arbitrary peer selection or raw journal injection.

use crate::{
    AuthProgress, InboundIdentity, JournalStatus, NativeTransport, PendingState, ProofJournal,
    ProofSession, ProofStore, ProviderError, ProviderHold, RecoveryCheckpoint, RecoveryJournal,
    RecoveryOutcome, ReplyIntent, SendOutcome, auth::Phase, reply::SendGate,
};
use grammers_session::updates::UpdatesLike;
use grammers_tl_types as tl;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::{
    runtime::Handle,
    sync::mpsc::{Receiver, error::TryRecvError},
    task::JoinHandle,
    time::timeout,
};
use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateWake {
    Idle,
    Recovery(RecoveryOutcome),
}

/// Local, metadata-only projection; no provider payload, body or credentials.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendReadiness {
    RunnerUnavailable,
    IdentityUnverified,
    JournalUnavailable,
    JournalUnconfirmed,
    ProviderHeld(ProviderHold),
    AwaitingReceipt { random_id: i64 },
    RecoveryRequired,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProofDiagnostics {
    pub telegram_user_id: Option<i64>,
    pub generation: u64,
    pub key_version: u32,
    pub auth: Phase,
    pub runner_alive: bool,
    pub journal: Result<JournalStatus, ProviderError>,
    pub send: SendReadiness,
}

fn send_readiness(
    runner_alive: bool,
    phase: Phase,
    journal: Result<JournalStatus, ProviderError>,
    gate: SendGate,
    recovery_ready: bool,
) -> SendReadiness {
    if !runner_alive {
        return SendReadiness::RunnerUnavailable;
    }
    let Ok(journal) = journal else {
        return SendReadiness::JournalUnavailable;
    };
    if let Some(pending) = journal.pending {
        return match pending.state {
            PendingState::Held(hold) => SendReadiness::ProviderHeld(hold),
            PendingState::Unknown => SendReadiness::AwaitingReceipt {
                random_id: pending.random_id,
            },
        };
    }
    if phase != Phase::Verified {
        return SendReadiness::IdentityUnverified;
    }
    match gate {
        SendGate::JournalUnconfirmed => return SendReadiness::JournalUnconfirmed,
        SendGate::AwaitingReceipt(random_id) => {
            return SendReadiness::AwaitingReceipt { random_id };
        }
        SendGate::Ready => {}
    }
    if !recovery_ready || !matches!(journal.checkpoint, RecoveryCheckpoint::Current(_)) {
        return SendReadiness::RecoveryRequired;
    }
    SendReadiness::Ready
}

pub struct ProofRuntime {
    transport: NativeTransport<ProofSession>,
    journal: ProofJournal,
    updates: Receiver<UpdatesLike>,
    runner: Option<JoinHandle<()>>,
}

impl ProofRuntime {
    /// Only a local, explicitly authorized proof owner may create this driver.
    /// The caller provides a Tokio runtime with I/O and time enabled.
    pub fn start(
        store: ProofStore,
        api_id: i32,
        api_hash: Zeroizing<String>,
    ) -> Result<Self, ProviderError> {
        let handle = Handle::try_current().map_err(|_| ProviderError::RunnerUnavailable)?;
        let (transport, journal, runner, updates) = store.into_transport(api_id, api_hash)?;
        let runner = handle.spawn(runner.run());
        Ok(Self {
            transport,
            journal,
            updates,
            runner: Some(runner),
        })
    }

    fn ensure_runner(&self) -> Result<(), ProviderError> {
        if self.runner.as_ref().is_none_or(|task| task.is_finished()) {
            return Err(ProviderError::RunnerUnavailable);
        }
        Ok(())
    }

    pub async fn begin_qr(&mut self) -> Result<AuthProgress, ProviderError> {
        self.ensure_runner()?;
        self.transport.begin_qr(unix_now()?).await
    }

    /// Observe at most a bounded batch of queued login notifications.
    /// No sleep or duplicate export on an empty queue.
    pub async fn poll_login_progress(&mut self) -> Result<Option<AuthProgress>, ProviderError> {
        self.ensure_runner()?;
        let Phase::Waiting { expires_at } = self.transport.phase else {
            return Ok(None);
        };
        for _ in 0..64 {
            match self.updates.try_recv() {
                Ok(batch) => {
                    if let Some(progress) = self.transport.on_update(&batch, unix_now()?).await? {
                        return Ok(Some(progress));
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return Err(ProviderError::UpdateStreamClosed),
            }
        }
        let now = unix_now()?;
        if now >= expires_at {
            return self.transport.on_expiry(now).await;
        }
        Ok(self
            .transport
            .current_login_challenge(now)
            .map(AuthProgress::OwnerConfirmation))
    }

    pub async fn resume_existing(&mut self) -> Result<AuthProgress, ProviderError> {
        self.ensure_runner()?;
        self.transport.resume_existing().await
    }

    /// Wait for a real login-token update or the actual provider expiry.
    /// Return a new challenge to the owner rather than logging it.
    pub async fn next_login_progress(&mut self) -> Result<AuthProgress, ProviderError> {
        self.ensure_runner()?;
        loop {
            let Phase::Waiting { expires_at } = self.transport.phase else {
                return Err(ProviderError::InvalidTransition);
            };
            let now = unix_now()?;
            if now >= expires_at {
                return self
                    .transport
                    .on_expiry(now)
                    .await?
                    .ok_or(ProviderError::InvalidTransition);
            }
            let wait = Duration::from_secs((expires_at - now) as u64);
            match timeout(wait, self.updates.recv()).await {
                Ok(Some(batch)) => {
                    // Before initial authorization there is no proof cursor.
                    // Ordinary updates are recovered from the initialized
                    // baseline after identity verification, not committed here.
                    if let Some(progress) = self.transport.on_update(&batch, unix_now()?).await? {
                        return Ok(progress);
                    }
                }
                Ok(None) => return Err(ProviderError::UpdateStreamClosed),
                Err(_) => continue,
            }
        }
    }

    /// Trusted owner-only local caller supplies a short-lived zeroizing secret.
    /// This API does not collect, persist, display or serialize a password.
    pub async fn complete_owner_password(
        &mut self,
        password: Zeroizing<Vec<u8>>,
    ) -> Result<AuthProgress, ProviderError> {
        self.ensure_runner()?;
        self.transport
            .complete_owner_password(unix_now()?, password)
            .await
    }

    /// Explicit new-account baseline, before the independent recipient writes.
    pub async fn initialize_recovery(&mut self) -> Result<(), ProviderError> {
        self.ensure_runner()?;
        self.transport.initialize_recovery(&mut self.journal).await
    }

    /// One actual difference RPC; callers handle More and SyncGap explicitly.
    pub async fn recover_once(&mut self) -> Result<RecoveryOutcome, ProviderError> {
        self.ensure_runner()?;
        let outcome = self.transport.recover_once(&mut self.journal).await?;
        // Container recovery uses this method directly, without the optional
        // operator's wait_for_updates. Drain live receipt mappings as well.
        drain_live_mappings(&mut self.updates, |random_id, message_id| {
            self.journal.observe_mapping(random_id, message_id)
        })?;
        if outcome == RecoveryOutcome::CaughtUp
            && let SendGate::AwaitingReceipt(random_id) = self.transport.send_gate
        {
            let receipt = self.journal.outcome(random_id)?;
            self.transport.send_gate.reconcile(receipt);
        }
        Ok(outcome)
    }

    /// Wait on the native receiver, not an artificial sleep. A malformed or
    /// ordinary notification wakes durable difference recovery. The bounded
    /// operator wait does not mutate the checkpoint on timeout.
    pub async fn wait_for_updates(&mut self, wait: Duration) -> Result<UpdateWake, ProviderError> {
        self.ensure_runner()?;
        if self.transport.phase != Phase::Verified {
            return Err(ProviderError::InvalidTransition);
        }
        self.transport.recovery_ready = false;
        match timeout(wait, self.updates.recv()).await {
            Ok(Some(batch)) => {
                for (random_id, message_id) in live_mappings(&batch) {
                    self.journal.observe_mapping(random_id, message_id)?;
                }
                self.recover_once().await.map(UpdateWake::Recovery)
            }
            Ok(None) => Err(ProviderError::UpdateStreamClosed),
            Err(_) => Ok(UpdateWake::Idle),
        }
    }

    pub fn diagnostics(&self) -> ProofDiagnostics {
        let scope = self.transport.session.scope();
        let runner_alive = self.ensure_runner().is_ok();
        let journal = self.journal.status();
        ProofDiagnostics {
            telegram_user_id: self.transport.account_id.and_then(|id| id.bare_id()),
            generation: scope.generation(),
            key_version: scope.key_version(),
            auth: self.transport.phase,
            runner_alive,
            journal,
            send: send_readiness(
                runner_alive,
                self.transport.phase,
                journal,
                self.transport.send_gate,
                self.transport.recovery_ready,
            ),
        }
    }

    pub fn checkpoint(&self) -> Result<RecoveryCheckpoint, ProviderError> {
        let account = self
            .transport
            .account_id
            .and_then(|id| id.bare_id())
            .ok_or(ProviderError::IdentityMismatch)?;
        self.journal.checkpoint(account)
    }

    pub fn inbound_messages(&self) -> Result<Vec<InboundIdentity>, ProviderError> {
        if self.transport.phase != Phase::Verified {
            return Err(ProviderError::InvalidTransition);
        }
        self.journal.inbound_messages()
    }

    pub fn messages_after(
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
        self.ensure_runner()?;
        if self.transport.phase != Phase::Verified {
            return Err(ProviderError::InvalidTransition);
        }
        self.journal.messages_after(after, limit)
    }

    pub fn acknowledge_messages(&self,through:crate::runtime_contract::MessageCursor)->Result<(),ProviderError> {
        self.ensure_runner()?;
        if self.transport.phase!=Phase::Verified {
            return Err(ProviderError::InvalidTransition);
        }
        self.journal.acknowledge_messages(through)
    }

    pub fn accepted_replies(&self,limit:u16)->Result<Vec<crate::runtime_contract::AcceptedReply>,ProviderError> {
        self.ensure_runner()?;
        if self.transport.phase!=Phase::Verified {return Err(ProviderError::InvalidTransition);}
        self.journal.accepted_replies(limit)
    }

    pub fn acknowledge_replies(&mut self,receipts:&[crate::runtime_contract::AcceptedReply])->Result<(),ProviderError> {
        self.ensure_runner()?;
        if self.transport.phase!=Phase::Verified {return Err(ProviderError::InvalidTransition);}
        self.journal.acknowledge_replies(receipts)?;
        if let SendGate::AwaitingReceipt(random_id)=self.transport.send_gate
            && let Some(receipt)=receipts.iter().find(|receipt|receipt.random_id==random_id) {
            self.transport.send_gate.reconcile(Some(SendOutcome::Accepted {message_id:receipt.message_id}));
        }
        Ok(())
    }

    pub fn outcome(&self, random_id: i64) -> Result<Option<SendOutcome>, ProviderError> {
        self.journal.outcome(random_id)
    }

    /// One explicitly supplied reply. Catch up before every send, then
    /// independently read back the inbound from the configured account.
    /// An unresolved page, sync gap, lost receipt or stale account fails closed.
    pub async fn send_reply(&mut self, intent: ReplyIntent) -> Result<SendOutcome, ProviderError> {
        match self.recover_once().await? {
            RecoveryOutcome::CaughtUp => {}
            RecoveryOutcome::More => return Err(ProviderError::InvalidTransition),
            RecoveryOutcome::SyncGap => return Err(ProviderError::RecoveryGapActive),
        }
        if let Some(pending) = self.journal.status()?.pending {
            return Err(match pending.state {
                PendingState::Unknown => ProviderError::UnresolvedSend,
                PendingState::Held(hold) => ProviderError::ProviderHeld(hold),
            });
        }
        self.transport.send_reply(&mut self.journal, intent).await
    }

    pub async fn revoke(mut self) -> Result<(), ProviderError> {
        self.revoke_in_place().await
    }

    /// Retire the runtime under its existing Container mutex.
    pub async fn revoke_in_place(&mut self) -> Result<(), ProviderError> {
        self.ensure_runner()?;
        let provider = self.transport.revoke().await;
        let shutdown = self.shutdown_inner().await;
        provider.and(shutdown)
    }

    /// End the process-owned transport without revoking the Telegram session.
    pub async fn shutdown(mut self) -> Result<(), ProviderError> {
        self.shutdown_inner().await
    }

    async fn shutdown_inner(&mut self) -> Result<(), ProviderError> {
        self.transport.disconnect();
        // Keep ownership across the await. Dropping this future must not detach
        // the runner: Drop still aborts the task if shutdown was cancelled.
        if let Some(runner) = self.runner.as_mut() {
            runner.await.map_err(|_| ProviderError::RunnerUnavailable)?;
        }
        self.runner.take();
        Ok(())
    }
}

impl Drop for ProofRuntime {
    fn drop(&mut self) {
        self.transport.disconnect();
        if let Some(runner) = self.runner.take() {
            runner.abort();
        }
    }
}

pub(crate) fn unix_now() -> Result<i64, ProviderError> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ProviderError::ClockInvalid)?
        .as_secs();
    i64::try_from(seconds).map_err(|_| ProviderError::ClockInvalid)
}

/// Consume a bounded batch of real notifications without advancing pts.
/// Ordinary messages remain authoritative through difference recovery.
fn drain_live_mappings(
    updates: &mut Receiver<UpdatesLike>,
    mut observe: impl FnMut(i64, i32) -> Result<(), ProviderError>,
) -> Result<(), ProviderError> {
    for _ in 0..64 {
        match updates.try_recv() {
            Ok(batch) => {
                for (random_id, message_id) in live_mappings(&batch) {
                    observe(random_id, message_id)?;
                }
            }
            Err(TryRecvError::Empty) => return Ok(()),
            Err(TryRecvError::Disconnected) => return Err(ProviderError::UpdateStreamClosed),
        }
    }
    Ok(())
}

/// UpdateMessageId may arrive outside a durable pts difference. Only an exact
/// random-id already recorded in the bound account journal may reconcile it.
fn live_mappings(batch: &UpdatesLike) -> Vec<(i64, i32)> {
    use tl::enums::{Update, Updates};
    let UpdatesLike::Updates(updates) = batch else {
        return Vec::new();
    };
    let updates: &[Update] = match updates {
        Updates::UpdateShort(short) => std::slice::from_ref(&short.update),
        Updates::Updates(container) => &container.updates,
        Updates::Combined(container) => &container.updates,
        _ => return Vec::new(),
    };
    updates
        .iter()
        .filter_map(|update| match update {
            Update::MessageId(value) if value.random_id != 0 && value.id > 0 => {
                Some((value.random_id, value.id))
            }
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_durable_acceptance_releases_uncertain_send() {
        let mut gate = SendGate::AwaitingReceipt(44);
        gate.reconcile(None);
        gate.reconcile(Some(SendOutcome::Unknown));
        assert_eq!(gate, SendGate::AwaitingReceipt(44));
        gate.reconcile(Some(SendOutcome::Accepted { message_id: 9 }));
        assert_eq!(gate, SendGate::Ready);
        let mut timed = SendGate::AwaitingReceipt(44);
        timed.reconcile(Some(SendOutcome::Held(ProviderHold::FloodWait { seconds: None })));
        assert_eq!(timed, SendGate::AwaitingReceipt(44));
        timed.reconcile(Some(SendOutcome::Held(ProviderHold::FloodWait { seconds: Some(31) })));
        assert_eq!(timed, SendGate::Ready);
        let mut prewrite = SendGate::JournalUnconfirmed;
        prewrite.reconcile(Some(SendOutcome::Accepted { message_id: 9 }));
        assert_eq!(prewrite, SendGate::JournalUnconfirmed);
    }

    #[test]
    fn diagnostics_never_claim_ready_without_durable_catchup() {
        let current = JournalStatus {
            revision: 1,
            checkpoint: RecoveryCheckpoint::Current(
                crate::RecoveryCursor::new(10, 0, 100, 1).unwrap(),
            ),
            accepted: 0,
            pending: None,
        };
        let status =
            |journal, ready| send_readiness(true, Phase::Verified, journal, SendGate::Ready, ready);
        assert_eq!(status(Ok(current), false), SendReadiness::RecoveryRequired);
        assert_eq!(status(Ok(current), true), SendReadiness::Ready);
        let hold = ProviderHold::PeerFlood;
        let held = JournalStatus {
            pending: Some(crate::PendingReply {
                random_id: 9,
                state: PendingState::Held(hold),
            }),
            ..current
        };
        assert_eq!(status(Ok(held), true), SendReadiness::ProviderHeld(hold));
        assert_eq!(
            status(Err(ProviderError::JournalUnconfirmed), true),
            SendReadiness::JournalUnavailable
        );
    }

    #[test]
    fn recovery_drains_live_mappings_without_waiting_or_inventing_receipts() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
        sender.try_send(UpdatesLike::MalformedUpdates).unwrap();
        sender
            .try_send(UpdatesLike::Updates(tl::enums::Updates::UpdateShort(
                tl::types::UpdateShort {
                    update: tl::enums::Update::MessageId(tl::types::UpdateMessageId {
                        random_id: -44,
                        id: 9,
                    }),
                    date: 100,
                },
            )))
            .unwrap();
        let mut observed = Vec::new();
        drain_live_mappings(&mut receiver, |random_id, message_id| {
            observed.push((random_id, message_id));
            Ok(())
        })
        .unwrap();
        assert_eq!(observed, vec![(-44, 9)]);
        drain_live_mappings(&mut receiver, |_, _| panic!("no queued mapping")).unwrap();
        drop(sender);
        assert!(matches!(
            drain_live_mappings(&mut receiver, |_, _| Ok(())),
            Err(ProviderError::UpdateStreamClosed)
        ));
    }

    #[test]
    fn mapping_projection_uses_only_exact_valid_provider_mapping() {
        let batch = |random_id, id| {
            UpdatesLike::Updates(tl::enums::Updates::UpdateShort(tl::types::UpdateShort {
                update: tl::enums::Update::MessageId(tl::types::UpdateMessageId { random_id, id }),
                date: 100,
            }))
        };
        assert_eq!(live_mappings(&batch(44, 9)), vec![(44, 9)]);
        assert!(live_mappings(&batch(0, 9)).is_empty());
        assert!(live_mappings(&batch(44, -1)).is_empty());
        assert!(live_mappings(&UpdatesLike::MalformedUpdates).is_empty());
    }
}
