//! Channel identity and thread semantics in the existing Communications owner.
//! Provider addresses and message identifiers are not proof of CRM Party identity.
//! The caller must supply observations from the authorized account scope; this
//! module never performs transport or asserts delivery.

use crate::{
    ExternalChannelAccount, ExternalChannelKind, ExternalMessageIdentity,
    ExternalParticipantIdentity, TelegramAccountId, TelegramUserId, TenantId,
};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid communications identity or metadata.",
    )
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmailAccountId(String);

impl EmailAccountId {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        if value.trim() != value {
            return Err(invalid("COMMUNICATIONS_EMAIL_ACCOUNT_ID_INVALID"));
        }
        RecordId::try_new(value.clone())
            .map_err(|_| invalid("COMMUNICATIONS_EMAIL_ACCOUNT_ID_INVALID"))?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommunicationChannel {
    Telegram,
    Email,
    WebChat,
    Sms,
    Telephony,
    Social,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChannelAccountIdentity {
    Telegram(TelegramAccountId),
    Email(EmailAccountId),
    External(ExternalChannelAccount),
}

impl ChannelAccountIdentity {
    pub const fn channel(&self) -> CommunicationChannel {
        match self {
            Self::Telegram(_) => CommunicationChannel::Telegram,
            Self::Email(_) => CommunicationChannel::Email,
            Self::External(account) => match account.kind() {
                ExternalChannelKind::WebChat => CommunicationChannel::WebChat,
                ExternalChannelKind::Sms => CommunicationChannel::Sms,
                ExternalChannelKind::Telephony => CommunicationChannel::Telephony,
                ExternalChannelKind::Social => CommunicationChannel::Social,
            },
        }
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ChannelScope {
    tenant: TenantId,
    account: ChannelAccountIdentity,
}

impl ChannelScope {
    pub const fn new(tenant: TenantId, account: ChannelAccountIdentity) -> Self {
        Self { tenant, account }
    }

    pub fn tenant(&self) -> &TenantId {
        &self.tenant
    }

    pub fn account(&self) -> &ChannelAccountIdentity {
        &self.account
    }
}

/// A conservative dot-atom subset of RFC 5322. Quoted and obsolete forms
/// need an authorized adapter's parsing support rather than guessed equality.
fn dot_atom(value: &str) -> bool {
    !value.is_empty()
        && value.split('.').all(|atom| {
            !atom.is_empty()
                && atom.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || b"!#$%&'*+-/=?^_`{|}~".contains(&byte)
                })
        })
}

fn domain_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

/// Address equality preserves local-part case, plus tags and dots. Only the
/// DNS domain is folded. Never infer Party identity from address equality.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmailAddress(String);

impl EmailAddress {
    pub fn try_new(value: &str) -> Result<Self, SdkError> {
        let (local, domain) = value
            .split_once('@')
            .ok_or_else(|| invalid("COMMUNICATIONS_EMAIL_ADDRESS_INVALID"))?;
        if value.len() > 254 || local.len() > 64 || !dot_atom(local) || !domain_name(domain) {
            return Err(invalid("COMMUNICATIONS_EMAIL_ADDRESS_INVALID"));
        }
        Ok(Self(format!("{local}@{}", domain.to_ascii_lowercase())))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmailDraftId(String);

impl EmailDraftId {
    pub fn try_new(value: impl Into<String>) -> Result<Self, SdkError> {
        let value = value.into();
        if value.trim() != value || value.len() > 128 {
            return Err(invalid("COMMUNICATIONS_EMAIL_DRAFT_ID_INVALID"));
        }
        RecordId::try_new(value.clone())
            .map_err(|_| invalid("COMMUNICATIONS_EMAIL_DRAFT_ID_INVALID"))?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A reviewed reference to existing CRM owners, not automatic identity
/// resolution or proof of mailbox ownership.
#[derive(Clone, PartialEq, Eq)]
pub struct EmailDraftPartyLink {
    party: crate::PartyReference,
    contact: crate::ContactPointReference,
    account: Option<RecordId>,
}

impl EmailDraftPartyLink {
    pub fn try_new(party: &str, contact: &str, account: Option<&str>) -> Result<Self, SdkError> {
        Ok(Self {
            party: crate::PartyReference::try_new(party)?,
            contact: crate::ContactPointReference::try_new(contact)?,
            account: account
                .map(RecordId::try_new)
                .transpose()
                .map_err(|_| invalid("COMMUNICATIONS_CUSTOMER_ACCOUNT_ID_INVALID"))?,
        })
    }

    pub fn party(&self) -> &str {
        self.party.as_str()
    }

    pub fn contact(&self) -> &str {
        self.contact.as_str()
    }

    pub fn account(&self) -> Option<&str> {
        self.account.as_ref().map(RecordId::as_str)
    }
}

/// A bounded local composition; not an outbound transport command.
/// The body bound is in bytes to bound encrypted D1 rows and request memory.
#[derive(Clone, PartialEq, Eq)]
pub struct EmailDraftContent {
    recipient: EmailAddress,
    subject: String,
    body: String,
}

impl EmailDraftContent {
    pub fn try_new(
        recipient: EmailAddress,
        subject: String,
        body: String,
    ) -> Result<Self, SdkError> {
        if subject.len() > 998
            || subject.chars().any(char::is_control)
            || body.len() > 65_536
            || body
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || (subject.trim().is_empty() && body.trim().is_empty())
        {
            return Err(invalid("COMMUNICATIONS_EMAIL_DRAFT_CONTENT_INVALID"));
        }
        Ok(Self {
            recipient,
            subject,
            body,
        })
    }

    pub fn recipient(&self) -> &EmailAddress {
        &self.recipient
    }

    pub fn subject(&self) -> &str {
        &self.subject
    }

    pub fn body(&self) -> &str {
        &self.body
    }
}

/// A literal case-insensitive query over authorized decrypted observations.
/// Never use the query as an identity, provider command or persisted index.
pub struct ChannelContentQuery(String);

impl ChannelContentQuery {
    pub fn try_new(value: &str) -> Result<Self, SdkError> {
        if value.chars().count() > 120 || value.chars().any(char::is_control) {
            return Err(invalid("COMMUNICATIONS_CONTENT_SEARCH_INVALID"));
        }
        let value = value.trim();
        if value.is_empty() {
            return Err(invalid("COMMUNICATIONS_CONTENT_SEARCH_INVALID"));
        }
        Ok(Self(value.to_lowercase()))
    }

    pub fn matches(&self, value: &str) -> bool {
        value.to_lowercase().contains(&self.0)
    }
}

/// Message-ID is opaque, not an address. Preserve both sides verbatim; folding
/// or deriving an ID from Subject/From may merge unrelated conversations.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmailMessageId(String);

impl EmailMessageId {
    pub fn try_new(value: &str) -> Result<Self, SdkError> {
        let inner = value
            .strip_prefix('<')
            .and_then(|value| value.strip_suffix('>'))
            .ok_or_else(|| invalid("COMMUNICATIONS_EMAIL_MESSAGE_ID_INVALID"))?;
        let (left, right) = inner
            .split_once('@')
            .ok_or_else(|| invalid("COMMUNICATIONS_EMAIL_MESSAGE_ID_INVALID"))?;
        if value.len() > 998 || !dot_atom(left) || !dot_atom(right) {
            return Err(invalid("COMMUNICATIONS_EMAIL_MESSAGE_ID_INVALID"));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChannelParticipantIdentity {
    Telegram(TelegramUserId),
    Email(EmailAddress),
    External(ExternalParticipantIdentity),
}

/// Telegram message IDs are unique in the scoped peer conversation, not
/// across accounts or peers. This key is used by the existing D1 projection.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TelegramObservationKey {
    tenant: TenantId,
    account: TelegramAccountId,
    peer: TelegramUserId,
    provider_message_id: i64,
}

impl TelegramObservationKey {
    pub fn try_new(
        tenant: &str,
        account: &str,
        peer: i64,
        provider_message_id: i64,
    ) -> Result<Self, SdkError> {
        if provider_message_id <= 0 {
            return Err(invalid("COMMUNICATIONS_PROVIDER_MESSAGE_ID_INVALID"));
        }
        Ok(Self {
            tenant: TenantId::try_new(tenant)?,
            account: TelegramAccountId::try_new(account)?,
            peer: TelegramUserId::try_new(peer)?,
            provider_message_id,
        })
    }

    pub fn tenant(&self) -> &TenantId {
        &self.tenant
    }

    pub fn account(&self) -> &TelegramAccountId {
        &self.account
    }

    pub const fn peer(&self) -> TelegramUserId {
        self.peer
    }

    pub const fn provider_message_id(&self) -> i64 {
        self.provider_message_id
    }

    pub fn scope(&self) -> ChannelScope {
        ChannelScope::new(
            self.tenant.clone(),
            ChannelAccountIdentity::Telegram(self.account.clone()),
        )
    }
}

/// Opaque adapter source identity. It is not a Party ID or delivery proof.
#[derive(Clone, PartialEq, Eq)]
pub struct EmailSourceId(String);

impl EmailSourceId {
    pub fn try_new(value: &str) -> Result<Self, SdkError> {
        if value.is_empty() || value.chars().any(char::is_control) {
            return Err(invalid("COMMUNICATIONS_EMAIL_SOURCE_ID_INVALID"));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Email deduplication is by mailbox-scoped Message-ID, independent of
/// thread resolution and display metadata.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmailObservationKey {
    tenant: TenantId,
    account: EmailAccountId,
    message_id: EmailMessageId,
}

impl EmailObservationKey {
    pub const fn new(
        tenant: TenantId,
        account: EmailAccountId,
        message_id: EmailMessageId,
    ) -> Self {
        Self {
            tenant,
            account,
            message_id,
        }
    }

    pub fn scope(&self) -> ChannelScope {
        ChannelScope::new(
            self.tenant.clone(),
            ChannelAccountIdentity::Email(self.account.clone()),
        )
    }

    pub fn message_id(&self) -> &EmailMessageId {
        &self.message_id
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChannelMessageIdentity {
    Telegram(TelegramObservationKey),
    Email(EmailObservationKey),
    External(ExternalMessageIdentity),
}

impl ChannelMessageIdentity {
    pub fn scope(&self) -> ChannelScope {
        match self {
            Self::Telegram(value) => value.scope(),
            Self::Email(value) => value.scope(),
            Self::External(value) => value.scope().clone(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct EmailThreadKey {
    scope: ChannelScope,
    root: EmailMessageId,
}

impl EmailThreadKey {
    pub fn root_message(&self) -> &EmailMessageId {
        &self.root
    }

    pub fn scope(&self) -> &ChannelScope {
        &self.scope
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct EmailThreadHeaders {
    message: EmailObservationKey,
    in_reply_to: Vec<EmailMessageId>,
    references: Vec<EmailMessageId>,
}

/// Previously committed message-to-thread association, never a subject match.
#[derive(Clone, PartialEq, Eq)]
pub struct KnownEmailThread {
    message: EmailObservationKey,
    thread: EmailThreadKey,
}

impl KnownEmailThread {
    pub fn try_new(message: EmailObservationKey, thread: EmailThreadKey) -> Result<Self, SdkError> {
        if message.scope() != thread.scope {
            return Err(invalid("COMMUNICATIONS_EMAIL_THREAD_SCOPE_CONFLICT"));
        }
        Ok(Self { message, thread })
    }
}

/// Pending is not a verified grouping. Re-evaluate only after actual reference
/// observations become available. Conflicting known threads require review.
#[derive(Clone, PartialEq, Eq)]
pub enum EmailThreadResolution {
    Root(EmailThreadKey),
    Resolved(EmailThreadKey),
    PendingReference(EmailThreadKey),
    Ambiguous,
}

impl EmailThreadHeaders {
    pub fn try_new(
        message: EmailObservationKey,
        in_reply_to: Vec<EmailMessageId>,
        references: Vec<EmailMessageId>,
    ) -> Result<Self, SdkError> {
        if in_reply_to
            .iter()
            .chain(&references)
            .any(|id| id == message.message_id())
        {
            return Err(invalid("COMMUNICATIONS_EMAIL_SELF_REFERENCE"));
        }
        Ok(Self {
            message,
            in_reply_to,
            references,
        })
    }

    pub fn resolve(&self, known: &[KnownEmailThread]) -> EmailThreadResolution {
        let scope = self.message.scope();
        let mut matched = None;
        for observation in known {
            if observation.thread.scope != scope
                || observation.message.scope() != scope
                || (&observation.message.message_id != self.message.message_id()
                    && !self.in_reply_to.contains(&observation.message.message_id)
                    && !self.references.contains(&observation.message.message_id))
            {
                continue;
            }
            if matched
                .as_ref()
                .is_some_and(|thread| thread != &observation.thread)
            {
                return EmailThreadResolution::Ambiguous;
            }
            matched = Some(observation.thread.clone());
        }
        if let Some(thread) = matched {
            return EmailThreadResolution::Resolved(thread);
        }
        if let Some(reference) = self.references.first().or_else(|| self.in_reply_to.first()) {
            EmailThreadResolution::PendingReference(EmailThreadKey {
                scope,
                root: reference.clone(),
            })
        } else {
            EmailThreadResolution::Root(EmailThreadKey {
                scope,
                root: self.message.message_id.clone(),
            })
        }
    }
}

/// Mailbox-scoped graph of observed RFC Message-ID and reference headers.
/// Load only authorized observations from the original account. Missing nodes
/// are not invented, and a pending association cannot become a committed root
/// merely because another message references it.
pub struct EmailThreadGraph {
    scope: ChannelScope,
    observations: std::collections::BTreeMap<EmailMessageId, EmailThreadHeaders>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmailHeaderObservation {
    Inserted,
    Replay,
}

impl EmailThreadGraph {
    pub fn try_new(scope: ChannelScope) -> Result<Self, SdkError> {
        if scope.account().channel() != CommunicationChannel::Email {
            return Err(invalid("COMMUNICATIONS_EMAIL_THREAD_SCOPE_CONFLICT"));
        }
        Ok(Self {
            scope,
            observations: std::collections::BTreeMap::new(),
        })
    }

    pub fn observe(
        &mut self,
        headers: EmailThreadHeaders,
    ) -> Result<EmailHeaderObservation, SdkError> {
        if headers.message.scope() != self.scope {
            return Err(invalid("COMMUNICATIONS_EMAIL_THREAD_SCOPE_CONFLICT"));
        }
        let id = headers.message.message_id();
        if let Some(previous) = self.observations.get(id) {
            return if previous == &headers {
                Ok(EmailHeaderObservation::Replay)
            } else {
                Err(invalid("COMMUNICATIONS_EMAIL_HEADER_REPLAY_CONFLICT"))
            };
        }
        self.observations.insert(id.clone(), headers);
        Ok(EmailHeaderObservation::Inserted)
    }

    /// Traverse actual reference edges, including transitive ancestors.
    /// An explicit stack avoids recursion on arbitrarily deep reply chains.
    /// Shared ancestors are visited once; only an active-path revisit is a cycle.
    pub fn resolve(
        &self,
        message: &EmailObservationKey,
    ) -> Result<EmailThreadResolution, SdkError> {
        use std::collections::BTreeSet;

        if message.scope() != self.scope {
            return Err(invalid("COMMUNICATIONS_EMAIL_THREAD_SCOPE_CONFLICT"));
        }
        let id = message.message_id();
        let initial = self
            .observations
            .get(id)
            .ok_or_else(|| invalid("COMMUNICATIONS_EMAIL_OBSERVATION_MISSING"))?;
        let key = |root: &EmailMessageId| EmailThreadKey {
            scope: self.scope.clone(),
            root: root.clone(),
        };
        if initial.in_reply_to.is_empty() && initial.references.is_empty() {
            return Ok(EmailThreadResolution::Root(key(id)));
        }

        let mut active = BTreeSet::new();
        let mut visited = BTreeSet::new();
        let mut roots = BTreeSet::new();
        let mut missing = false;
        let mut stack = vec![(id, false)];
        while let Some((current, leaving)) = stack.pop() {
            if leaving {
                active.remove(current);
                visited.insert(current);
                continue;
            }
            if visited.contains(current) {
                continue;
            }
            if !active.insert(current) {
                return Ok(EmailThreadResolution::Ambiguous);
            }
            let Some(headers) = self.observations.get(current) else {
                missing = true;
                active.remove(current);
                visited.insert(current);
                continue;
            };
            stack.push((current, true));
            if headers.references.is_empty() && headers.in_reply_to.is_empty() {
                roots.insert(current);
                if roots.len() > 1 {
                    return Ok(EmailThreadResolution::Ambiguous);
                }
            } else {
                for parent in headers.references.iter().chain(&headers.in_reply_to) {
                    stack.push((parent, false));
                }
            }
        }

        if missing {
            let provisional = roots
                .first()
                .copied()
                .or_else(|| initial.references.first())
                .or_else(|| initial.in_reply_to.first())
                .ok_or_else(|| invalid("COMMUNICATIONS_EMAIL_OBSERVATION_MISSING"))?;
            Ok(EmailThreadResolution::PendingReference(key(provisional)))
        } else if let Some(root) = roots.first() {
            Ok(EmailThreadResolution::Resolved(key(root)))
        } else {
            Ok(EmailThreadResolution::Ambiguous)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentAvailability {
    MetadataOnly,
    Quarantined,
    Deleted,
}

/// Attachment metadata is scoped to the exact original message, not a
/// user-supplied URL. This type has no ability to authorize a download or
/// claim scanning. No existing email storage adapter has been established.
#[derive(Clone, PartialEq, Eq)]
pub struct UnavailableAttachment {
    owner: ChannelMessageIdentity,
    source_reference: String,
    media_type: String,
    size_bytes: Option<u64>,
    availability: AttachmentAvailability,
}

impl UnavailableAttachment {
    pub fn try_new(
        owner: ChannelMessageIdentity,
        source_reference: &str,
        media_type: &str,
        size_bytes: Option<u64>,
        max_size_bytes: u64,
    ) -> Result<Self, SdkError> {
        // References are identifiers, never URLs, paths or access tokens.
        RecordId::try_new(source_reference.to_owned())
            .map_err(|_| invalid("COMMUNICATIONS_ATTACHMENT_SOURCE_INVALID"))?;
        if source_reference.contains(['/', '\\', ':'])
            || source_reference.trim() != source_reference
        {
            return Err(invalid("COMMUNICATIONS_ATTACHMENT_SOURCE_INVALID"));
        }
        let (kind, subtype) = media_type
            .split_once('/')
            .ok_or_else(|| invalid("COMMUNICATIONS_ATTACHMENT_TYPE_INVALID"))?;
        let token = |value: &str| {
            !value.is_empty()
                && value.len() <= 127
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&byte))
        };
        if !token(kind) || !token(subtype) {
            return Err(invalid("COMMUNICATIONS_ATTACHMENT_TYPE_INVALID"));
        }
        let availability = if size_bytes.is_some_and(|size| size > max_size_bytes) {
            AttachmentAvailability::Quarantined
        } else {
            AttachmentAvailability::MetadataOnly
        };
        Ok(Self {
            owner,
            source_reference: source_reference.to_owned(),
            media_type: media_type.to_ascii_lowercase(),
            size_bytes,
            availability,
        })
    }

    pub fn owner(&self) -> &ChannelMessageIdentity {
        &self.owner
    }

    pub const fn availability(&self) -> AttachmentAvailability {
        self.availability
    }

    pub fn media_type(&self) -> &str {
        &self.media_type
    }

    pub const fn size_bytes(&self) -> Option<u64> {
        self.size_bytes
    }

    pub fn may_disclose_metadata(
        &self,
        message: &ChannelMessageIdentity,
        current_read: bool,
    ) -> bool {
        current_read
            && message == &self.owner
            && self.availability != AttachmentAvailability::Deleted
    }

    pub fn mark_deleted(&mut self) {
        self.availability = AttachmentAvailability::Deleted;
        self.source_reference.clear();
        self.media_type.clear();
        self.size_bytes = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn email(tenant: &str, account: &str, id: &str) -> EmailObservationKey {
        EmailObservationKey::new(
            TenantId::try_new(tenant).unwrap(),
            EmailAccountId::try_new(account).unwrap(),
            EmailMessageId::try_new(id).unwrap(),
        )
    }

    fn header(message: EmailObservationKey, references: &[&str]) -> EmailThreadHeaders {
        EmailThreadHeaders::try_new(
            message,
            Vec::new(),
            references
                .iter()
                .map(|value| EmailMessageId::try_new(value).unwrap())
                .collect(),
        )
        .unwrap()
    }

    fn root(message: EmailObservationKey) -> EmailThreadKey {
        match header(message, &[]).resolve(&[]) {
            EmailThreadResolution::Root(thread) => thread,
            _ => panic!("expected root"),
        }
    }

    #[test]
    fn exact_email_identity_never_folds_the_local_part_or_message_id() {
        let address = EmailAddress::try_new("A+sales@EXAMPLE.test").unwrap();
        assert_eq!(address.as_str(), "A+sales@example.test");
        assert!(address != EmailAddress::try_new("a+sales@example.test").unwrap());
        assert!(EmailAddress::try_new("Name <a@example.test>").is_err());
        assert!(EmailMessageId::try_new("<x@y>\r\nBcc: other").is_err());
        assert!(
            EmailMessageId::try_new("<ID@EXAMPLE.test>").unwrap()
                != EmailMessageId::try_new("<ID@example.test>").unwrap()
        );
    }

    #[test]
    fn email_source_and_search_are_literal_and_do_not_create_identity() {
        let source = EmailSourceId::try_new("Provider/Case-Sensitive").unwrap();
        assert_eq!(source.as_str(), "Provider/Case-Sensitive");
        assert!(EmailSourceId::try_new("").is_err());
        assert!(EmailSourceId::try_new("source\0other").is_err());
        let query = ChannelContentQuery::try_new("  ПРИВЕТ %_  ").unwrap();
        assert!(query.matches("Текст: привет %_"));
        assert!(!query.matches("Текст: привет abc"));
        assert!(ChannelContentQuery::try_new(" ").is_err());
        assert!(ChannelContentQuery::try_new("a\nb").is_err());
        assert!(ChannelContentQuery::try_new(&"x".repeat(121)).is_err());
    }

    #[test]
    fn long_out_of_order_chain_keeps_one_exact_root() {
        // Representative domain workload, not a limit on real threads.
        let ids: Vec<String> = (0..256)
            .map(|index| format!("<scale-{index}@example.test>"))
            .collect();
        let first = email("tenant-a", "mail-a", &ids[0]);
        let last = email("tenant-a", "mail-a", &ids[255]);
        let mut graph = EmailThreadGraph::try_new(first.scope()).unwrap();
        for index in (1..ids.len()).rev() {
            let item = email("tenant-a", "mail-a", &ids[index]);
            graph
                .observe(header(item, &[ids[index - 1].as_str()]))
                .unwrap();
        }
        assert!(matches!(
            graph.resolve(&last).unwrap(),
            EmailThreadResolution::PendingReference(_)
        ));
        graph.observe(header(first.clone(), &[])).unwrap();
        for id in ids.iter().skip(1) {
            let item = email("tenant-a", "mail-a", id);
            assert!(
                graph.resolve(&item).unwrap()
                    == EmailThreadResolution::Resolved(root(first.clone()))
            );
        }
    }

    #[test]
    fn out_of_order_email_resolves_only_against_scoped_committed_references() {
        let parent = email("tenant-a", "mail-a", "<parent@example.test>");
        let child = email("tenant-a", "mail-a", "<child@example.test>");
        let headers = header(child, &["<parent@example.test>"]);
        let parent_thread = root(parent.clone());
        assert!(
            headers.resolve(&[]) == EmailThreadResolution::PendingReference(parent_thread.clone())
        );
        let other_tenant = email("tenant-b", "mail-a", "<parent@example.test>");
        let other_account = email("tenant-a", "mail-b", "<parent@example.test>");
        let foreign = [
            KnownEmailThread::try_new(other_tenant.clone(), root(other_tenant)).unwrap(),
            KnownEmailThread::try_new(other_account.clone(), root(other_account)).unwrap(),
        ];
        assert!(
            headers.resolve(&foreign)
                == EmailThreadResolution::PendingReference(parent_thread.clone())
        );
        let committed = KnownEmailThread::try_new(parent, parent_thread.clone()).unwrap();
        assert!(headers.resolve(&[committed]) == EmailThreadResolution::Resolved(parent_thread));
    }

    #[test]
    fn conflicting_references_do_not_auto_merge_and_replay_stays_stable() {
        let a = email("tenant-a", "mail-a", "<a@example.test>");
        let b = email("tenant-a", "mail-a", "<b@example.test>");
        let child = email("tenant-a", "mail-a", "<child@example.test>");
        let known_a = KnownEmailThread::try_new(a.clone(), root(a)).unwrap();
        let known_b = KnownEmailThread::try_new(b.clone(), root(b)).unwrap();
        assert!(
            header(child.clone(), &["<a@example.test>", "<b@example.test>"])
                .resolve(&[known_a.clone(), known_b])
                == EmailThreadResolution::Ambiguous
        );
        let headers = header(child.clone(), &["<a@example.test>"]);
        assert!(headers.resolve(std::slice::from_ref(&known_a)) == headers.resolve(&[known_a]));
        assert!(
            EmailThreadHeaders::try_new(
                child.clone(),
                vec![child.message_id().clone()],
                Vec::new()
            )
            .is_err()
        );
    }

    #[test]
    fn email_graph_rechecks_transitive_missing_ancestors_without_false_grouping() {
        let a = email("tenant-a", "mail-a", "<a@example.test>");
        let b = email("tenant-a", "mail-a", "<b@example.test>");
        let c = email("tenant-a", "mail-a", "<c@example.test>");
        let mut graph = EmailThreadGraph::try_new(a.scope()).unwrap();
        let child = header(c.clone(), &["<b@example.test>"]);
        assert_eq!(
            graph.observe(child.clone()).unwrap(),
            EmailHeaderObservation::Inserted
        );
        assert_eq!(
            graph.observe(child).unwrap(),
            EmailHeaderObservation::Replay
        );
        graph
            .observe(header(b.clone(), &["<a@example.test>"]))
            .unwrap();
        assert!(matches!(
            graph.resolve(&c).unwrap(),
            EmailThreadResolution::PendingReference(_)
        ));
        assert!(graph.observe(header(b, &["<other@example.test>"])).is_err());
        graph.observe(header(a.clone(), &[])).unwrap();
        assert!(graph.resolve(&c).unwrap() == EmailThreadResolution::Resolved(root(a)));
    }

    #[test]
    fn email_graph_rejects_cycles_conflicting_roots_and_foreign_observations() {
        let a = email("tenant-a", "mail-a", "<a@example.test>");
        let b = email("tenant-a", "mail-a", "<b@example.test>");
        let c = email("tenant-a", "mail-a", "<c@example.test>");
        let mut graph = EmailThreadGraph::try_new(a.scope()).unwrap();
        graph
            .observe(header(a.clone(), &["<b@example.test>"]))
            .unwrap();
        graph
            .observe(header(b.clone(), &["<a@example.test>"]))
            .unwrap();
        graph
            .observe(header(c.clone(), &["<a@example.test>"]))
            .unwrap();
        assert!(graph.resolve(&c).unwrap() == EmailThreadResolution::Ambiguous);
        let foreign = email("tenant-b", "mail-a", "<a@example.test>");
        assert!(graph.resolve(&foreign).is_err());
        assert!(graph.observe(header(foreign, &[])).is_err());

        let mut graph = EmailThreadGraph::try_new(a.scope()).unwrap();
        graph.observe(header(a, &[])).unwrap();
        graph.observe(header(b, &[])).unwrap();
        graph
            .observe(header(c.clone(), &["<a@example.test>", "<b@example.test>"]))
            .unwrap();
        assert!(graph.resolve(&c).unwrap() == EmailThreadResolution::Ambiguous);
    }

    #[test]
    fn telegram_keys_are_scoped_and_unavailable_attachments_fail_closed() {
        let key = |tenant, account, peer| {
            ChannelMessageIdentity::Telegram(
                TelegramObservationKey::try_new(tenant, account, peer, 7).unwrap(),
            )
        };
        let owner = key("tenant-a", "account-a", 1);
        let foreign = key("tenant-b", "account-a", 1);
        assert!(owner != foreign);
        assert!(owner != key("tenant-a", "account-b", 1));
        assert!(owner != key("tenant-a", "account-a", 2));
        let mut attachment = UnavailableAttachment::try_new(
            owner.clone(),
            "file-1",
            "application/pdf",
            Some(101),
            100,
        )
        .unwrap();
        assert_eq!(
            attachment.availability(),
            AttachmentAvailability::Quarantined
        );
        assert!(!attachment.may_disclose_metadata(&foreign, true));
        assert!(!attachment.may_disclose_metadata(&owner, false));
        assert!(attachment.may_disclose_metadata(&owner, true));
        attachment.mark_deleted();
        assert!(!attachment.may_disclose_metadata(&owner, true));
        assert!(
            UnavailableAttachment::try_new(owner, "../file", "application/pdf", None, 100).is_err()
        );
    }
}

#[cfg(test)]
mod email_draft_tests {
    use super::*;

    #[test]
    fn local_draft_validation_preserves_body_and_rejects_header_injection() {
        let address = EmailAddress::try_new("A+test@EXAMPLE.TEST").unwrap();
        let draft =
            EmailDraftContent::try_new(address.clone(), "Reply".into(), "first\nsecond".into())
                .unwrap();
        assert_eq!(draft.recipient().as_str(), "A+test@example.test");
        assert_eq!(draft.body(), "first\nsecond");
        assert!(EmailDraftContent::try_new(address.clone(), "a\r\nb".into(), "x".into()).is_err());
        assert!(EmailDraftContent::try_new(address.clone(), "".into(), "".into()).is_err());
        assert!(EmailDraftContent::try_new(address, "a".into(), "x".repeat(65_537)).is_err());
    }
}
