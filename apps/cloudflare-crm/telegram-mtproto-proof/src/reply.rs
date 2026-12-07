use crate::{
    NativeTransport, ProviderError, ProviderHold,
    auth::{IdentitySession, Phase},
};
use grammers_client::{message::Message, peer::Peer};
use grammers_session::{Session, types::PeerId};
use grammers_tl_types as tl;
use std::{error::Error, future::Future, num::NonZeroI64};
use zeroize::{Zeroize, Zeroizing};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InboundIdentity {
    pub peer_user_id: i64,
    pub message_id: i32,
}

impl InboundIdentity {
    /// Only incoming messages from the exact ordinary, non-bot private peer.
    pub(crate) fn from_message(message: &Message, expected: PeerId) -> Option<Self> {
        let Some(Peer::User(user)) = message.peer() else {
            return None;
        };
        if message.outgoing()
            || message.peer_id() != expected
            || message.sender_id() != Some(expected)
            || user.id() != expected
            || user.is_bot()
            || user.deleted()
            || message.id() <= 0
            || !matches!(&message.raw, tl::enums::Message::Message(_))
            || message.text().trim().is_empty()
            || message.media().is_some()
        {
            return None;
        }
        Some(Self {
            peer_user_id: expected.bare_id()?,
            message_id: message.id(),
        })
    }
}

/// A reply intention supplied by the durable proof journal. No Debug/Serialize
/// implementation, because text is not diagnostic data.
pub struct ReplyIntent {
    peer_user_id: i64,
    inbound_message_id: i32,
    random_id: NonZeroI64,
    text: Zeroizing<String>,
}

impl ReplyIntent {
    pub fn new(
        peer_user_id: i64,
        inbound_message_id: i32,
        random_id: i64,
        text: Zeroizing<String>,
    ) -> Result<Self, ProviderError> {
        if peer_user_id <= 0
            || inbound_message_id <= 0
            || text.trim().is_empty()
            || text.chars().count() > 4096
        {
            return Err(ProviderError::InvalidReply);
        }
        Ok(Self {
            peer_user_id,
            inbound_message_id,
            random_id: NonZeroI64::new(random_id).ok_or(ProviderError::InvalidReply)?,
            text,
        })
    }

    pub fn peer_user_id(&self) -> i64 {
        self.peer_user_id
    }

    pub fn inbound_message_id(&self) -> i32 {
        self.inbound_message_id
    }

    pub fn random_id(&self) -> i64 {
        self.random_id.get()
    }

    pub fn text(&self) -> &str {
        self.text.as_str()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    Accepted { message_id: i32 },
    Unknown,
    Held(ProviderHold),
}

/// A failed prewrite remains fail-closed until a deliberate restart.
/// A durable per-intent outcome releases the process-local write gate.
/// The journal retains uncertain random IDs and enforces provider holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SendGate {
    Ready,
    JournalUnconfirmed,
    AwaitingReceipt(i64),
}

impl SendGate {
    pub(crate) fn reconcile(&mut self, receipt: Option<SendOutcome>) {
        if matches!(self, Self::AwaitingReceipt(_)) && receipt.is_some() {
            *self = Self::Ready;
        }
    }
}

/// Not a storage implementation. The physical proof must supply a durable,
/// account-scoped implementation that refuses replay of unresolved intents
/// and respects provider holds. The provider does not own those rules.
pub trait ReplyJournal {
    fn mark_sending(
        &mut self,
        account_user_id: i64,
        inbound: InboundIdentity,
        intent: &ReplyIntent,
    ) -> Result<(), ProviderError>;

    fn record_outcome(
        &mut self,
        account_user_id: i64,
        random_id: i64,
        outcome: SendOutcome,
    ) -> Result<(), ProviderError>;
}

/// The same durable send boundary is used in production and native tests.
/// The closure represents only the single provider invocation, never an
/// alternate transport or a journal bypass.
pub(crate) async fn invoke_fenced_reply<J, F, Fut>(
    gate: &mut SendGate,
    journal: &mut J,
    account_id: i64,
    inbound: InboundIdentity,
    intent: &ReplyIntent,
    invoke: F,
) -> Result<SendOutcome, ProviderError>
where
    J: ReplyJournal,
    F: FnOnce() -> Fut,
    Fut: Future<Output = SendOutcome>,
{
    if *gate != SendGate::Ready {
        return Err(ProviderError::InvalidTransition);
    }
    // A failed journal write could have committed without acknowledgement.
    *gate = SendGate::JournalUnconfirmed;
    journal
        .mark_sending(account_id, inbound, intent)
        .map_err(|_| ProviderError::JournalUnconfirmed)?;
    *gate = SendGate::AwaitingReceipt(intent.random_id());
    let outcome = invoke().await;
    journal
        .record_outcome(account_id, intent.random_id(), outcome)
        .map_err(|_| ProviderError::JournalUnconfirmed)?;
    gate.reconcile(Some(outcome));
    Ok(outcome)
}

impl<S: IdentitySession> NativeTransport<S>
where
    S::Error: Error + Send + Sync + 'static,
{
    /// Read back an existing inbound message from the verified account itself.
    /// No username guessing, cold send, bot, group, channel, or read receipt.
    pub async fn verify_inbound(
        &mut self,
        peer_user_id: i64,
        message_id: i32,
    ) -> Result<InboundIdentity, ProviderError> {
        self.verify_current_account().await?;
        let account_user_id = self
            .account_id
            .and_then(|account| account.bare_id())
            .ok_or(ProviderError::IdentityMismatch)?;
        if peer_user_id <= 0 || peer_user_id == account_user_id || message_id <= 0 {
            return Err(ProviderError::InvalidReply);
        }
        let peer_id = PeerId::user(peer_user_id).ok_or(ProviderError::InvalidPrivatePeer)?;
        let peer = self
            .session
            .peer_ref(peer_id)
            .await
            .map_err(|_| ProviderError::SessionStorage)?
            .ok_or(ProviderError::InvalidPrivatePeer)?;
        let messages = self
            .client
            .get_messages_by_id(peer, &[message_id])
            .await
            .map_err(|error| self.provider_error(&error, ProviderError::ProviderRead))?;
        let mut messages = messages.into_iter();
        let message = messages
            .next()
            .flatten()
            .ok_or(ProviderError::InvalidPrivatePeer)?;
        if messages.next().is_some() || message.id() != message_id {
            return Err(ProviderError::InvalidPrivatePeer);
        }
        InboundIdentity::from_message(&message, peer_id).ok_or(ProviderError::InvalidPrivatePeer)
    }

    /// Exactly one application-level MTProto write. The durable SENDING record
    /// must exist first; a lost acknowledgement must never trigger another send.
    pub async fn send_reply<J: ReplyJournal>(
        &mut self,
        journal: &mut J,
        intent: ReplyIntent,
    ) -> Result<SendOutcome, ProviderError> {
        if self.phase != Phase::Verified
            || self.send_gate != SendGate::Ready
            || !self.recovery_ready
        {
            return Err(ProviderError::InvalidTransition);
        }
        // The CRM owner authorizes the established conversation; the durable
        // journal validates its original inbound identity before the write.
        // Do not require the historical message to still exist on Telegram.
        self.verify_current_account().await?;
        let inbound = InboundIdentity {
            peer_user_id: intent.peer_user_id(),
            message_id: intent.inbound_message_id(),
        };
        let account_id = self
            .account_id
            .and_then(|account| account.bare_id())
            .ok_or(ProviderError::IdentityMismatch)?;
        let peer_id =
            PeerId::user(intent.peer_user_id()).ok_or(ProviderError::InvalidPrivatePeer)?;
        if inbound.peer_user_id == account_id {
            return Err(ProviderError::InvalidPrivatePeer);
        }
        let peer = self
            .session
            .peer_ref(peer_id)
            .await
            .map_err(|_| ProviderError::SessionStorage)?
            .ok_or(ProviderError::InvalidPrivatePeer)?;
        if peer.id != peer_id {
            return Err(ProviderError::InvalidPrivatePeer);
        }
        let client = &self.client;
        let phase = &mut self.phase;
        let recovery_ready = &mut self.recovery_ready;
        invoke_fenced_reply(
            &mut self.send_gate,
            journal,
            account_id,
            inbound,
            &intent,
            || async {
                let mut request = reply_request(peer.into(), &intent);
                let response = client.invoke(&request).await;
                request.message.zeroize();
                match response {
                    Ok(updates) => classify_response(&updates, intent.random_id()),
                    // Never retry an uncertain call or bypass a provider hold.
                    Err(error) => match ProviderHold::from_error(&error) {
                        Some(hold) => {
                            if hold == ProviderHold::ReauthRequired {
                                *phase = Phase::ReauthRequired;
                                *recovery_ready = false;
                            }
                            SendOutcome::Held(hold)
                        }
                        None => SendOutcome::Unknown,
                    },
                }
            },
        )
        .await
    }
}

fn reply_request(
    peer: tl::enums::InputPeer,
    intent: &ReplyIntent,
) -> tl::functions::messages::SendMessage {
    tl::functions::messages::SendMessage {
        no_webpage: true,
        silent: false,
        background: false,
        clear_draft: false,
        peer,
        reply_to: None,
        message: intent.text().to_owned(),
        random_id: intent.random_id(),
        reply_markup: None,
        entities: None,
        schedule_date: None,
        schedule_repeat_period: None,
        send_as: None,
        noforwards: false,
        update_stickersets_order: false,
        invert_media: false,
        quick_reply_shortcut: None,
        effect: None,
        allow_paid_floodskip: false,
        allow_paid_stars: None,
        suggested_post: None,
        rich_message: None,
    }
}

fn classify_response(updates: &tl::enums::Updates, random_id: i64) -> SendOutcome {
    use tl::enums::Updates;
    let message_id = match updates {
        Updates::UpdateShortSentMessage(message) if message.out => Some(message.id),
        Updates::Updates(container) => matching_id(&container.updates, random_id),
        Updates::Combined(container) => matching_id(&container.updates, random_id),
        _ => None,
    };
    match message_id.filter(|id| *id > 0) {
        Some(message_id) => SendOutcome::Accepted { message_id },
        None => SendOutcome::Unknown,
    }
}

fn matching_id(updates: &[tl::enums::Update], random_id: i64) -> Option<i32> {
    let mut matched = None;
    for update in updates {
        if let tl::enums::Update::MessageId(value) = update
            && value.random_id == random_id
        {
            if value.id <= 0 || matched.is_some_and(|id| id != value.id) {
                return None;
            }
            matched = Some(value.id);
        }
    }
    matched
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intent_validates_ids_and_text_without_generating_a_new_random_id() {
        assert!(ReplyIntent::new(20, 0, 7, Zeroizing::new("x".into())).is_err());
        assert!(ReplyIntent::new(20, 1, 0, Zeroizing::new("x".into())).is_err());
        assert!(ReplyIntent::new(20, 1, 7, Zeroizing::new(" ".into())).is_err());
        let intent = ReplyIntent::new(20, 4, -7, Zeroizing::new("proof".into())).unwrap();
        assert_eq!(intent.peer_user_id(), 20);
        assert_eq!(intent.random_id(), -7);
        let request = reply_request(tl::enums::InputPeer::Empty, &intent);
        assert_eq!(request.random_id, -7);
        assert_eq!(request.message, "proof");
    }

    #[test]
    fn response_matching_rejects_missing_invalid_and_conflicting_ids() {
        let mapping = |random_id, id| {
            tl::enums::Update::MessageId(tl::types::UpdateMessageId { random_id, id })
        };
        assert_eq!(matching_id(&[mapping(7, 42)], 7), Some(42));
        assert_eq!(matching_id(&[mapping(7, 42)], 8), None);
        assert_eq!(matching_id(&[mapping(7, 0)], 7), None);
        assert_eq!(matching_id(&[mapping(7, 42), mapping(7, 43)], 7), None);
        assert_eq!(matching_id(&[mapping(7, 42), mapping(7, 42)], 7), Some(42));
    }
}
