#![forbid(unsafe_code)]

//! Native MTProto provider boundary for the isolated #550 proof.
//! Not a CRM runtime, service endpoint, or owner of business state.
//! The caller owns the session store, runner, durable receipts and update
//! commit/recovery. No credentials or raw provider payloads enter diagnostics.

mod auth;
mod provider;
mod recovery;
mod reply;
#[cfg(unix)]
mod runtime;
#[path = "../../telegram-runtime/contract.rs"]
pub mod runtime_contract;
#[cfg(unix)]
mod storage;
#[cfg(unix)]
mod telegram_dc;

pub use auth::{
    AuthProgress, LoginChallenge, NativeTransport, Phase as AuthState, login_token_present,
};
pub use provider::ProviderHold;
pub use recovery::{
    MessagePeerResolution, RecoveryCheckpoint, RecoveryCursor, RecoveryEvent, RecoveryJournal,
    RecoveryOutcome, RecoveryPage,
};
pub use reply::{InboundIdentity, ReplyIntent, ReplyJournal, SendOutcome};
#[cfg(unix)]
pub use runtime::{ProofDiagnostics, ProofRuntime, SendReadiness, UpdateSignal, UpdateWake};
#[cfg(unix)]
pub use storage::{
    JournalStatus, PendingReply, PendingState, ProofJournal, ProofScope, ProofSession, ProofStore,
    StoreError,
};
#[cfg(all(unix, feature = "container"))]
pub use storage::{R2ProbeStatus, R2Snapshot, R2SnapshotStore};
#[cfg(unix)]
pub use telegram_dc::is_allowed_telegram_dc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderError {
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
    ProviderHeld(ProviderHold),
    UnresolvedSend,
    ReauthRequired,
}
