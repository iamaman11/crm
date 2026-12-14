//! Immutable human work-history events belonging to the original Activities owner.
//! This is distinct from scheduled Tasks and from Sales stage-transition audit.
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InteractionKind {
    Call,
    Meeting,
    Note,
    Telegram,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TelegramInteractionSource {
    pub conversation_id: String,
    pub message_id: String,
    pub provider_sender_id: i64,
    pub inbound: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NoteCollaboration {
    pub reply_to_id: String,
    pub mentioned_member: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InteractionDocument {
    pub document_id: String,
    pub version: i64,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentSelection {
    pub document_id: String,
    pub version: i64,
}

pub const MAX_DOCUMENTS: usize = 8;

impl DocumentSelection {
    pub fn validate_all(values: &[Self]) -> Result<(), SdkError> {
        if values.len() > MAX_DOCUMENTS {
            return Err(invalid("ACTIVITIES_INTERACTION_DOCUMENT_LIMIT"));
        }
        let mut seen = std::collections::BTreeSet::new();
        for value in values {
            validate_identifier(&value.document_id)?;
            if value.version <= 0 || !seen.insert((&value.document_id, value.version)) {
                return Err(invalid("ACTIVITIES_INTERACTION_DOCUMENT_INVALID"));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Interaction {
    pub interaction_id: String,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub kind: InteractionKind,
    pub text: String,
    pub author: String,
    pub occurred_at_nanos: i64,
    pub recorded_at_nanos: i64,
    pub version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telegram_source: Option<TelegramInteractionSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collaboration: Option<NoteCollaboration>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub documents: Vec<InteractionDocument>,
}

pub struct CreateInteraction {
    pub interaction_id: String,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub kind: InteractionKind,
    pub text: String,
    pub occurred_at_nanos: i64,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid interaction",
    )
}

pub fn validate_identifier(value: &str) -> Result<(), SdkError> {
    if value != value.trim() || value.contains('|') || value.contains('/') {
        return Err(invalid("ACTIVITIES_INTERACTION_ID_INVALID"));
    }
    RecordId::try_new(value.to_owned())
        .map(|_| ())
        .map_err(|_| invalid("ACTIVITIES_INTERACTION_ID_INVALID"))
}

impl Interaction {
    pub fn create(
        input: CreateInteraction,
        author: &str,
        recorded_at_nanos: i64,
    ) -> Result<Self, SdkError> {
        if input.kind == InteractionKind::Telegram {
            return Err(invalid("ACTIVITIES_TELEGRAM_SOURCE_REQUIRED"));
        }
        validate_identifier(&input.interaction_id)?;
        validate_identifier(&input.account_id)?;
        if let Some(deal) = &input.deal_id {
            validate_identifier(deal)?;
        }
        if input.text.trim().is_empty() || input.text.len() > 16_384 {
            return Err(invalid("ACTIVITIES_INTERACTION_TEXT_INVALID"));
        }
        if author.trim().is_empty() || author.len() > 256 {
            return Err(invalid("ACTIVITIES_INTERACTION_AUTHOR_INVALID"));
        }
        // D1 sorts a fixed-width, nonnegative nanosecond timestamp precisely
        // as a TEXT key, without floating-point loss of subsecond detail.
        if input.occurred_at_nanos < 0 || recorded_at_nanos <= 0 {
            return Err(invalid("ACTIVITIES_INTERACTION_TIME_INVALID"));
        }
        Ok(Self {
            interaction_id: input.interaction_id,
            account_id: input.account_id,
            deal_id: input.deal_id,
            kind: input.kind,
            text: input.text,
            author: author.to_owned(),
            occurred_at_nanos: input.occurred_at_nanos,
            recorded_at_nanos,
            version: 1,
            telegram_source: None,
            collaboration: None,
            documents: Vec::new(),
        })
    }

    pub fn with_collaboration(
        mut self,
        collaboration: Option<NoteCollaboration>,
    ) -> Result<Self, SdkError> {
        if let Some(value) = &collaboration {
            if self.kind != InteractionKind::Note
                || self.telegram_source.is_some()
                || (value.reply_to_id.is_empty() && value.mentioned_member.is_empty())
                || value.reply_to_id == self.interaction_id
            {
                return Err(invalid("ACTIVITIES_NOTE_COLLABORATION_INVALID"));
            }
            if !value.reply_to_id.is_empty() {
                validate_identifier(&value.reply_to_id)?;
            }
            let member = &value.mentioned_member;
            if !member.is_empty()
                && (member.len() > 254
                    || !member.contains('@')
                    || member.starts_with('@')
                    || member.ends_with('@')
                    || member.starts_with("service:")
                    || member.chars().any(char::is_whitespace)
                    || member.contains('/')
                    || member.contains('\\')
                    || member != &member.to_lowercase())
            {
                return Err(invalid("ACTIVITIES_NOTE_MENTION_INVALID"));
            }
        }
        self.collaboration = collaboration;
        Ok(self)
    }

    pub fn with_documents(
        mut self,
        documents: Vec<InteractionDocument>,
    ) -> Result<Self, SdkError> {
        let selections = documents
            .iter()
            .map(|value| DocumentSelection {
                document_id: value.document_id.clone(),
                version: value.version,
            })
            .collect::<Vec<_>>();
        DocumentSelection::validate_all(&selections)?;
        if (!documents.is_empty() && self.kind == InteractionKind::Telegram)
            || documents.iter().any(|value| {
                value.sha256.len() != 64
                    || !value
                        .sha256
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        {
            return Err(invalid("ACTIVITIES_INTERACTION_DOCUMENT_INVALID"));
        }
        self.documents = documents;
        Ok(self)
    }

    /// Only the trusted Communications projection supplies provider evidence.
    /// No message body is duplicated into Activities.
    pub fn telegram(
        interaction_id: String,
        account_id: String,
        source: TelegramInteractionSource,
        employee: Option<&str>,
        occurred_at_nanos: i64,
        recorded_at_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_identifier(&source.conversation_id)?;
        validate_identifier(&source.message_id)?;
        if source.provider_sender_id <= 0 || source.inbound != employee.is_none() {
            return Err(invalid("ACTIVITIES_TELEGRAM_AUTHOR_INVALID"));
        }
        let author = match employee {
            Some(value) if !value.starts_with("service:") && !value.starts_with("telegram:") => {
                value.to_owned()
            }
            Some(_) => return Err(invalid("ACTIVITIES_TELEGRAM_AUTHOR_INVALID")),
            None => format!("telegram:{}", source.provider_sender_id),
        };
        let mut item = Self::create(
            CreateInteraction {
                interaction_id,
                account_id,
                deal_id: None,
                kind: InteractionKind::Note,
                text: if source.inbound {
                    "Telegram: inbound message"
                } else {
                    "Telegram: accepted CRM reply"
                }
                .into(),
                occurred_at_nanos,
            },
            &author,
            recorded_at_nanos,
        )?;
        item.kind = InteractionKind::Telegram;
        item.telegram_source = Some(source);
        Ok(item)
    }

    pub fn verify_stored(&self) -> Result<(), SdkError> {
        if let Some(source) = &self.telegram_source {
            let expected = Self::telegram(
                self.interaction_id.clone(),
                self.account_id.clone(),
                source.clone(),
                if source.inbound {
                    None
                } else {
                    Some(self.author.as_str())
                },
                self.occurred_at_nanos,
                self.recorded_at_nanos,
            )?;
            return if *self == expected {
                Ok(())
            } else {
                Err(invalid("ACTIVITIES_INTERACTION_STATE_INVALID"))
            };
        }
        let input = CreateInteraction {
            interaction_id: self.interaction_id.clone(),
            account_id: self.account_id.clone(),
            deal_id: self.deal_id.clone(),
            kind: self.kind,
            text: self.text.clone(),
            occurred_at_nanos: self.occurred_at_nanos,
        };
        if *self
            != Self::create(input, &self.author, self.recorded_at_nanos)?
                .with_collaboration(self.collaboration.clone())?
                .with_documents(self.documents.clone())?
            || self.version != 1
        {
            return Err(invalid("ACTIVITIES_INTERACTION_STATE_INVALID"));
        }
        Ok(())
    }

    pub fn chronological_key(&self) -> (i64, &str) {
        (self.occurred_at_nanos, &self.interaction_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(occurred: i64) -> CreateInteraction {
        CreateInteraction {
            interaction_id: "interaction-1".into(),
            account_id: "account-1".into(),
            deal_id: None,
            kind: InteractionKind::Note,
            text: "Follow up with customer".into(),
            occurred_at_nanos: occurred,
        }
    }

    #[test]
    fn telegram_source_preserves_author_and_never_accepts_arbitrary_text() {
        let source = TelegramInteractionSource {
            conversation_id: "chat-1".into(),
            message_id: "msg-1".into(),
            provider_sender_id: 42,
            inbound: false,
        };
        let item = Interaction::telegram(
            "event-1".into(),
            "client-1".into(),
            source.clone(),
            Some("alice@example.test"),
            100,
            200,
        )
        .unwrap();
        assert_eq!(item.author, "alice@example.test");
        item.verify_stored().unwrap();
        assert!(
            Interaction::telegram(
                "event-1".into(),
                "client-1".into(),
                source.clone(),
                Some("service:telegram-runtime"),
                100,
                200
            )
            .is_err()
        );
        let mut forged = item.clone();
        forged.text = "private text".into();
        assert!(forged.verify_stored().is_err());
        let incoming = TelegramInteractionSource {
            inbound: true,
            ..source
        };
        let item = Interaction::telegram(
            "event-2".into(),
            "client-1".into(),
            incoming,
            None,
            100,
            200,
        )
        .unwrap();
        assert_eq!(item.author, "telegram:42");
        item.verify_stored().unwrap();
    }

    #[test]
    fn immutable_author_and_occurrence_are_distinct() {
        let saved = Interaction::create(event(100), "alice", 200).unwrap();
        assert_eq!(saved.author, "alice");
        assert_eq!(saved.occurred_at_nanos, 100);
        assert_eq!(saved.recorded_at_nanos, 200);
        saved.verify_stored().unwrap();
    }

    #[test]
    fn invalid_unrelated_identity_or_empty_note_is_rejected() {
        let mut input = event(100);
        input.deal_id = Some("bad/deal".into());
        assert!(Interaction::create(input, "alice", 200).is_err());
        let mut input = event(100);
        input.text = " ".into();
        assert!(Interaction::create(input, "alice", 200).is_err());
        assert!(Interaction::create(event(-1), "alice", 200).is_err());
        assert!(Interaction::create(event(100), " ", 200).is_err());
    }

    #[test]
    fn earlier_event_sorts_before_newer_recorded_event() {
        let older = Interaction::create(event(100), "alice", 500).unwrap();
        let newer = Interaction::create(event(400), "alice", 450).unwrap();
        assert!(older.chronological_key() < newer.chronological_key());
    }
}
