#![forbid(unsafe_code)]

//! Typed business domain for communications.
//!
//! This owner stores account metadata, grants, conversation identity, encrypted
//! messages, scoped reply permits, outbox state and durable update cursors. It
//! contains no MTProto/Grammers types, network code, UI code or session secrets.

pub mod channel;
pub mod domain;
pub mod external_calendar;
pub mod external_channel;
pub mod preferences;

pub use channel::*;
pub use domain::*;
pub use external_calendar::*;
pub use external_channel::*;
pub use preferences::*;

pub const CONTACT_ATTEMPT_START_RECORD_TYPE: &str = "communications.contact_attempt_start";
pub const CONTACT_PREFERENCES_RECORD_TYPE: &str = "communications.contact_preferences";

pub const MODULE_ID: &str = "crm.communications";
pub const ACCOUNT_RECORD_TYPE: &str = "communications.telegram_account";
pub const EMAIL_ACCOUNT_RECORD_TYPE: &str = "communications.email_account";
pub const EMAIL_GRANT_RECORD_TYPE: &str = "communications.email_account_grant";
pub const EMAIL_OBSERVATION_RECORD_TYPE: &str = "communications.email_observation";
pub const EXTERNAL_CALENDAR_SOURCE_RECORD_TYPE: &str = "communications.external_calendar_source";
pub const EXTERNAL_CALENDAR_OBSERVATION_RECORD_TYPE: &str =
    "communications.external_calendar_observation";
pub const EXTERNAL_CALENDAR_CHANGE_RECORD_TYPE: &str = "communications.external_calendar_change";
pub const EXTERNAL_CALENDAR_ACTIVITY_LINK_RECORD_TYPE: &str =
    "communications.external_calendar_activity_link";
pub const WEB_CHAT_SOURCE_RECORD_TYPE: &str = "communications.web_chat_source";
pub const WEB_CHAT_THREAD_RECORD_TYPE: &str = "communications.web_chat_thread";
pub const WEB_CHAT_EVENT_RECORD_TYPE: &str = "communications.web_chat_event";
pub const WEB_CHAT_OPERATOR_EVENT_RECORD_TYPE: &str = "communications.web_chat_operator_event";
pub const WEB_CHAT_REPLY_GRANT_RECORD_TYPE: &str = "communications.web_chat_reply_grant";
pub const WEB_CHAT_PARTICIPANT_LINK_RECORD_TYPE: &str = "communications.web_chat_participant_link";
pub const PHONE_PARTICIPANT_LINK_RECORD_TYPE: &str = "communications.phone_participant_link";
pub const PHONE_ASSIGNMENT_EVENT_RECORD_TYPE: &str = "communications.phone_assignment_event";
pub const SMS_REPLY_GRANT_RECORD_TYPE: &str = "communications.sms_reply_grant";
pub const SMS_REPLY_RECORD_TYPE: &str = "communications.sms_reply";
pub const PHONE_CASE_LINK_RECORD_TYPE: &str = "communications.phone_case_link";
pub const PHONE_READ_EVENT_RECORD_TYPE: &str = "communications.phone_read_event";
pub const CALL_MEDIA_AUTHORIZATION_RECORD_TYPE: &str = "communications.call_media_authorization";
pub const CALL_MEDIA_OBSERVATION_RECORD_TYPE: &str = "communications.call_media_observation";
pub const MESSAGE_TEMPLATE_RECORD_TYPE: &str = "communications.message_template";
pub const EMPLOYEE_SIGNATURE_RECORD_TYPE: &str = "communications.employee_signature";
pub const PHONE_SOURCE_RECORD_TYPE: &str = "communications.phone_source";
pub const PHONE_THREAD_RECORD_TYPE: &str = "communications.phone_thread";
pub const PHONE_EVENT_RECORD_TYPE: &str = "communications.phone_event";
pub const WEB_CHAT_CASE_LINK_RECORD_TYPE: &str = "communications.web_chat_case_link";
pub const WEB_CHAT_REPLY_RECORD_TYPE: &str = "communications.web_chat_reply";
pub const EMAIL_DRAFT_RECORD_TYPE: &str = "communications.email_draft";
pub const GRANT_RECORD_TYPE: &str = "communications.telegram_account_grant";
pub const CONVERSATION_RECORD_TYPE: &str = "communications.telegram_conversation";
pub const MESSAGE_RECORD_TYPE: &str = "communications.telegram_message";
pub const OUTBOX_RECORD_TYPE: &str = "communications.telegram_outbox";
pub const REPLY_PERMIT_RECORD_TYPE: &str = "communications.telegram_reply_permit";
pub const SYNC_STATE_RECORD_TYPE: &str = "communications.telegram_sync_state";

/// Policy coordinate only; retention durations and approved destruction are
/// owned by Customer Privacy, not the Telegram transport.
pub const PRIVACY_RECORD_RETENTION_POLICY_ID: &str = "crm.communications.business_record";
