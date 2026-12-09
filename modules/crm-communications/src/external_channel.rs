//! Provider-specific identity and observations for the original Communications owner.
//! Constructing an identity does not authorize an adapter or verify a Party.
//! Source enrollment, actor/tenant grants, immutable event deduplication and
//! receipt/audit persistence belong to the signed runtime boundary.
use crate::{ChannelAccountIdentity, ChannelScope, TenantId};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid external communications value.",
    )
}

macro_rules! opaque_id {
    ($name:ident) => {
        #[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);

        impl $name {
            pub fn try_new(value: &str) -> Result<Self, SdkError> {
                if value.is_empty()
                    || value.len() > 512
                    || value.trim() != value
                    || value.chars().any(char::is_control)
                {
                    return Err(invalid("COMMUNICATIONS_EXTERNAL_ID_INVALID"));
                }
                Ok(Self(value.to_owned()))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }
    };
}

opaque_id!(ProviderThreadId);
opaque_id!(ProviderParticipantId);
opaque_id!(ProviderMessageId);
opaque_id!(ProviderEventId);
opaque_id!(ProviderCallId);
opaque_id!(ProviderReceiptId);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ExternalChannelKind {
    WebChat,
    Sms,
    Telephony,
    Social,
}

/// The CRM account ID is the configured source mapping, not a supplied
/// provider identity or proof of access to an external system.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalChannelAccount {
    kind: ExternalChannelKind,
    id: String,
}

impl ExternalChannelAccount {
    pub fn try_new(kind: ExternalChannelKind, id: &str) -> Result<Self, SdkError> {
        if id.trim() != id {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_ACCOUNT_INVALID"));
        }
        RecordId::try_new(id.to_owned())
            .map_err(|_| invalid("COMMUNICATIONS_EXTERNAL_ACCOUNT_INVALID"))?;
        Ok(Self {
            kind,
            id: id.to_owned(),
        })
    }

    pub const fn kind(&self) -> ExternalChannelKind {
        self.kind
    }

    pub fn as_str(&self) -> &str {
        &self.id
    }

    pub fn scope(&self, tenant: TenantId) -> ChannelScope {
        ChannelScope::new(tenant, ChannelAccountIdentity::External(self.clone()))
    }
}

fn external_kind(scope: &ChannelScope) -> Result<ExternalChannelKind, SdkError> {
    match scope.account() {
        ChannelAccountIdentity::External(account) => Ok(account.kind()),
        _ => Err(invalid("COMMUNICATIONS_EXTERNAL_SCOPE_INVALID")),
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalThreadIdentity {
    scope: ChannelScope,
    thread: ProviderThreadId,
}

impl ExternalThreadIdentity {
    pub fn try_new(scope: ChannelScope, thread: ProviderThreadId) -> Result<Self, SdkError> {
        external_kind(&scope)?;
        Ok(Self { scope, thread })
    }

    pub fn scope(&self) -> &ChannelScope {
        &self.scope
    }

    pub fn thread(&self) -> &ProviderThreadId {
        &self.thread
    }
}

/// Display names are deliberately absent. A participant identifier is still
/// not verification of a Party/contact link; that remains the original owner.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalParticipantIdentity {
    scope: ChannelScope,
    participant: ProviderParticipantId,
}

impl ExternalParticipantIdentity {
    pub fn try_new(
        scope: ChannelScope,
        participant: ProviderParticipantId,
    ) -> Result<Self, SdkError> {
        external_kind(&scope)?;
        Ok(Self { scope, participant })
    }

    pub fn scope(&self) -> &ChannelScope {
        &self.scope
    }

    pub fn participant(&self) -> &ProviderParticipantId {
        &self.participant
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalMessageIdentity {
    thread: ExternalThreadIdentity,
    message: ProviderMessageId,
}

impl ExternalMessageIdentity {
    pub fn try_new(
        thread: ExternalThreadIdentity,
        message: ProviderMessageId,
    ) -> Result<Self, SdkError> {
        if external_kind(thread.scope())? == ExternalChannelKind::Telephony {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_MESSAGE_CHANNEL_INVALID"));
        }
        Ok(Self { thread, message })
    }

    pub fn scope(&self) -> &ChannelScope {
        self.thread.scope()
    }

    pub fn thread(&self) -> &ExternalThreadIdentity {
        &self.thread
    }

    pub fn message(&self) -> &ProviderMessageId {
        &self.message
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalCallIdentity {
    thread: ExternalThreadIdentity,
    call: ProviderCallId,
}

impl ExternalCallIdentity {
    pub fn try_new(thread: ExternalThreadIdentity, call: ProviderCallId) -> Result<Self, SdkError> {
        if external_kind(thread.scope())? != ExternalChannelKind::Telephony {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_CALL_CHANNEL_INVALID"));
        }
        Ok(Self { thread, call })
    }

    pub fn thread(&self) -> &ExternalThreadIdentity {
        &self.thread
    }

    pub fn call(&self) -> &ProviderCallId {
        &self.call
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderMessageState {
    Accepted,
    Delivered,
    Read,
    Bounced,
    Failed,
}

impl ProviderMessageState {
    fn permits(self, next: Self) -> bool {
        self == next
            || matches!(
                (self, next),
                (
                    Self::Accepted,
                    Self::Delivered | Self::Read | Self::Bounced | Self::Failed
                ) | (Self::Delivered, Self::Read)
            )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderCallState {
    Ringing,
    Answered,
    Ended,
    NoAnswer,
}

impl ProviderCallState {
    fn permits(self, next: Self) -> bool {
        self == next
            || matches!(
                (self, next),
                (Self::Ringing, Self::Answered | Self::Ended | Self::NoAnswer)
                    | (Self::Answered, Self::Ended)
            )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservationDisposition {
    Advance,
    Replay,
    Older,
    Conflict,
}

/// Sequence comparison is per source record, never arrival time. Older events
/// can remain in the immutable event history without replacing the projection.
/// A same-revision conflict or unexpected transition requires reconciliation.
fn classify<T: Copy + Eq>(
    current_revision: i64,
    current: T,
    revision: i64,
    next: T,
    permits: impl FnOnce(T, T) -> bool,
) -> Result<ObservationDisposition, SdkError> {
    if current_revision <= 0 || revision <= 0 {
        return Err(invalid("COMMUNICATIONS_EXTERNAL_REVISION_INVALID"));
    }
    Ok(if revision < current_revision {
        ObservationDisposition::Older
    } else if revision == current_revision {
        if current == next {
            ObservationDisposition::Replay
        } else {
            ObservationDisposition::Conflict
        }
    } else if permits(current, next) {
        ObservationDisposition::Advance
    } else {
        ObservationDisposition::Conflict
    })
}

pub fn classify_message_observation(
    current_revision: i64,
    current: ProviderMessageState,
    revision: i64,
    next: ProviderMessageState,
) -> Result<ObservationDisposition, SdkError> {
    classify(
        current_revision,
        current,
        revision,
        next,
        ProviderMessageState::permits,
    )
}

pub fn classify_call_observation(
    current_revision: i64,
    current: ProviderCallState,
    revision: i64,
    next: ProviderCallState,
) -> Result<ObservationDisposition, SdkError> {
    classify(
        current_revision,
        current,
        revision,
        next,
        ProviderCallState::permits,
    )
}

/// Local intent is never a provider message or call observation. Only a
/// confirmed provider receipt can establish a confirmed external effect.
#[derive(Clone, PartialEq, Eq)]
pub enum ExternalEffectState {
    Queued,
    Started,
    Unknown,
    Confirmed(ProviderReceiptId),
    DefinitivelyRejected,
    Cancelled,
}

impl ExternalEffectState {
    /// This transition is called only after the runtime revalidates the
    /// original Consent/Party/actor/source authority in the effect CAS.
    pub fn begin_after_authorization(&mut self) -> Result<(), SdkError> {
        if !matches!(self, Self::Queued) {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_EFFECT_NOT_QUEUED"));
        }
        *self = Self::Started;
        Ok(())
    }

    pub fn mark_unknown(&mut self) -> Result<(), SdkError> {
        if !matches!(self, Self::Started | Self::Unknown) {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_EFFECT_NOT_STARTED"));
        }
        *self = Self::Unknown;
        Ok(())
    }

    pub fn reconcile_confirmed(&mut self, receipt: ProviderReceiptId) -> Result<(), SdkError> {
        if let Self::Confirmed(existing) = self {
            if *existing == receipt {
                return Ok(());
            }
            return Err(invalid("COMMUNICATIONS_EXTERNAL_RECEIPT_CONFLICT"));
        }
        if !matches!(self, Self::Started | Self::Unknown) {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_EFFECT_NOT_STARTED"));
        }
        *self = Self::Confirmed(receipt);
        Ok(())
    }

    /// The caller must have definitive provider rejection evidence. Unknown
    /// (including absence of an acknowledgement) is not rejection evidence.
    pub fn reconcile_rejected(&mut self) -> Result<(), SdkError> {
        if !matches!(
            self,
            Self::Started | Self::Unknown | Self::DefinitivelyRejected
        ) {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_EFFECT_NOT_STARTED"));
        }
        *self = Self::DefinitivelyRejected;
        Ok(())
    }

    /// Revocation can prevent an unstarted effect; it cannot erase a possibly
    /// started one. Preserve that intent for reconciliation.
    pub fn cancel_unstarted(&mut self) -> Result<(), SdkError> {
        if !matches!(self, Self::Queued | Self::Cancelled) {
            return Err(invalid("COMMUNICATIONS_EXTERNAL_EFFECT_ALREADY_STARTED"));
        }
        *self = Self::Cancelled;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ChannelMessageIdentity, CommunicationChannel};

    fn scope(tenant: &str, account: &str, kind: ExternalChannelKind) -> ChannelScope {
        ExternalChannelAccount::try_new(kind, account)
            .unwrap()
            .scope(TenantId::try_new(tenant).unwrap())
    }

    #[test]
    fn exact_identity_is_tenant_account_channel_thread_and_message_scoped() {
        let a = scope("tenant-a", "site-a", ExternalChannelKind::WebChat);
        let b = scope("tenant-a", "site-b", ExternalChannelKind::WebChat);
        let c = scope("tenant-b", "site-a", ExternalChannelKind::WebChat);
        let d = scope("tenant-a", "site-a", ExternalChannelKind::Sms);
        let message = |scope, thread, id| {
            ExternalMessageIdentity::try_new(
                ExternalThreadIdentity::try_new(scope, ProviderThreadId::try_new(thread).unwrap())
                    .unwrap(),
                ProviderMessageId::try_new(id).unwrap(),
            )
            .unwrap()
        };
        let first = message(a.clone(), "Thread", "Msg");
        assert!(first != message(b, "Thread", "Msg"));
        assert!(first != message(c, "Thread", "Msg"));
        assert!(first != message(d, "Thread", "Msg"));
        assert!(first != message(a.clone(), "thread", "Msg"));
        assert!(first != message(a.clone(), "Thread", "msg"));
        assert_eq!(a.account().channel(), CommunicationChannel::WebChat);
        assert!(ChannelMessageIdentity::External(first).scope() == a);
        assert!(ProviderParticipantId::try_new(" x").is_err());
        assert!(ProviderThreadId::try_new("x\ny").is_err());
    }

    #[test]
    fn call_and_message_identity_do_not_mix() {
        let call_thread = ExternalThreadIdentity::try_new(
            scope("tenant-a", "phone", ExternalChannelKind::Telephony),
            ProviderThreadId::try_new("thread").unwrap(),
        )
        .unwrap();
        assert!(
            ExternalMessageIdentity::try_new(
                call_thread.clone(),
                ProviderMessageId::try_new("msg").unwrap()
            )
            .is_err()
        );
        assert!(
            ExternalCallIdentity::try_new(call_thread, ProviderCallId::try_new("call").unwrap())
                .is_ok()
        );
    }

    #[test]
    fn status_replay_and_late_events_never_regress_projection() {
        use ObservationDisposition as D;
        use ProviderMessageState as M;
        assert_eq!(
            classify_message_observation(4, M::Read, 3, M::Delivered).unwrap(),
            D::Older
        );
        assert_eq!(
            classify_message_observation(4, M::Read, 4, M::Read).unwrap(),
            D::Replay
        );
        assert_eq!(
            classify_message_observation(4, M::Read, 4, M::Bounced).unwrap(),
            D::Conflict
        );
        assert_eq!(
            classify_message_observation(4, M::Read, 5, M::Accepted).unwrap(),
            D::Conflict
        );
        assert_eq!(
            classify_message_observation(1, M::Accepted, 2, M::Delivered).unwrap(),
            D::Advance
        );
        use ProviderCallState as C;
        assert_eq!(
            classify_call_observation(2, C::Answered, 3, C::Ended).unwrap(),
            D::Advance
        );
        assert_eq!(
            classify_call_observation(3, C::Ended, 2, C::Answered).unwrap(),
            D::Older
        );
        assert_eq!(
            classify_call_observation(2, C::Answered, 3, C::NoAnswer).unwrap(),
            D::Conflict
        );
    }

    #[test]
    fn unknown_cannot_be_cancelled_or_started_again() {
        let mut state = ExternalEffectState::Queued;
        state.begin_after_authorization().unwrap();
        state.mark_unknown().unwrap();
        assert!(state.begin_after_authorization().is_err());
        assert!(state.cancel_unstarted().is_err());
        let receipt = ProviderReceiptId::try_new("original-receipt").unwrap();
        state.reconcile_confirmed(receipt.clone()).unwrap();
        state.reconcile_confirmed(receipt).unwrap();
        assert!(
            state
                .reconcile_confirmed(ProviderReceiptId::try_new("different").unwrap())
                .is_err()
        );
        let mut revoked = ExternalEffectState::Queued;
        revoked.cancel_unstarted().unwrap();
        assert!(revoked.begin_after_authorization().is_err());
    }
}
