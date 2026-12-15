//! Tenant-bound D1 Inbox reads; independent of MTProto runner availability.
use super::{
    access::Actor,
    bind,
    telegram_accounts::{OwnerConnectionError, read_grant_exists},
    telegram_messages::decrypt_message,
};
use crm_communications::{
    ConversationId, ConversationStatus, MessageDirection, MessageOrigin, MessageState, OutboxState,
    PartyLinkSource, TelegramAccountId,
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, OwnerConnectionError>;

#[derive(Deserialize)]
pub struct ConversationView {
    pub conversation_id: String,
    pub account_id: String,
    pub peer_user_id: String,
    pub peer_username: Option<String>,
    pub peer_display_name: Option<String>,
    pub party_id: Option<String>,
    pub contact_point_id: Option<String>,
    pub party_link_source: Option<PartyLinkSource>,
    pub assigned_kind: Option<String>,
    pub assigned_id: Option<String>,
    pub status: ConversationStatus,
    pub unread_count: String,
    pub last_message_at: Option<String>,
    pub version: String,
    pub created_at: String,
    pub updated_at: String,
}

pub struct ConversationFilter {
    pub account_id: Option<TelegramAccountId>,
    pub status: Option<ConversationStatus>,
    pub search: String,
    pub assigned_to_me: bool,
    pub party_id: Option<String>,
}

pub struct Page<T> {
    pub items: Vec<T>,
    pub next_page_token: Option<String>,
}

struct Cursor<'a> {
    time: Option<&'a str>,
    id: Option<&'a str>,
}

impl<'a> Cursor<'a> {
    fn new(token: &'a str, limit: u32) -> Result<Self> {
        if !(1..=100).contains(&limit) || token.len() > 256 {
            return Err(OwnerConnectionError::InvalidInput);
        }
        if token.is_empty() {
            return Ok(Self {
                time: None,
                id: None,
            });
        }
        let (time, id) = token
            .split_once(':')
            .ok_or(OwnerConnectionError::InvalidInput)?;
        if time
            .parse::<i64>()
            .ok()
            .is_none_or(|value| value < 0 || value.to_string() != time)
            || id.is_empty()
        {
            return Err(OwnerConnectionError::InvalidInput);
        }
        Ok(Self {
            time: Some(time),
            id: Some(id),
        })
    }

    fn bindings(&self) -> [JsValue; 4] {
        let time = optional(self.time);
        [time.clone(), time.clone(), time, optional(self.id)]
    }
}

fn optional(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, JsValue::from_str)
}

fn human_db(env: &Env, actor: &Actor) -> Result<D1Database> {
    if actor.identity.starts_with("service:") {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    env.d1("DB").map_err(|_| OwnerConnectionError::Storage)
}

const CONVERSATION_COLUMNS: &str = "c.conversation_id,c.account_id,CAST(c.peer_user_id AS TEXT) AS peer_user_id,\
     c.peer_username,c.peer_display_name,c.party_id,c.contact_point_id,c.party_link_source,\
     c.assigned_kind,c.assigned_id,c.status,CAST(c.unread_count AS TEXT) AS unread_count,\
     CAST(c.last_message_at AS TEXT) AS last_message_at,CAST(c.version AS TEXT) AS version,\
     CAST(c.created_at AS TEXT) AS created_at,CAST(c.updated_at AS TEXT) AS updated_at";

fn status_name(status: ConversationStatus) -> &'static str {
    match status {
        ConversationStatus::Open => "open",
        ConversationStatus::Closed => "closed",
        ConversationStatus::Suppressed => "suppressed",
    }
}

pub async fn list_conversations(
    env: &Env,
    actor: &Actor,
    filter: ConversationFilter,
    page_token: &str,
    limit: u32,
) -> Result<Page<ConversationView>> {
    let cursor = Cursor::new(page_token, limit)?;
    if filter.search.chars().count() > 120 {
        return Err(OwnerConnectionError::InvalidInput);
    }
    if let Some(id) = cursor.id {
        ConversationId::try_new(id).map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    let db = human_db(env, actor)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "SELECT {CONVERSATION_COLUMNS} FROM crm_telegram_conversations c \
         JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id \
         WHERE c.tenant=? AND {access} \
         AND (? IS NULL OR c.account_id=?) AND (? IS NULL OR c.status=?) \
         AND (? IS NULL OR c.party_id=?) \
         AND (?='' OR instr(lower(COALESCE(c.peer_display_name,'')),lower(?))>0 \
           OR instr(lower(COALESCE(c.peer_username,'')),lower(?))>0 \
           OR instr(lower(c.conversation_id),lower(?))>0) \
         AND (?=0 OR (c.assigned_kind='employee' AND c.assigned_id=?) \
           OR (c.assigned_kind='team' AND EXISTS (SELECT 1 FROM crm_access_teams tm \
             JOIN json_each(tm.state,'$.member_emails') member \
             WHERE tm.tenant=c.tenant AND tm.id=c.assigned_id \
             AND json_extract(tm.state,'$.active')=1 AND member.value=?))) \
         AND (? IS NULL OR COALESCE(c.last_message_at,0)<CAST(? AS INTEGER) \
           OR (COALESCE(c.last_message_at,0)=CAST(? AS INTEGER) AND c.conversation_id<?)) \
         ORDER BY COALESCE(c.last_message_at,0) DESC,c.conversation_id DESC LIMIT ?"
    );
    let account_id = optional(filter.account_id.as_ref().map(TelegramAccountId::as_str));
    let status = optional(filter.status.map(status_name));
    let party = optional(filter.party_id.as_deref());
    let search = JsValue::from_str(filter.search.trim());
    let identity = JsValue::from_str(&actor.identity);
    let [time_present, time_before, time_equal, cursor_id] = cursor.bindings();
    let mut items = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            identity.clone(),
            account_id.clone(),
            account_id,
            status.clone(),
            status,
            party.clone(),
            party,
            search.clone(),
            search.clone(),
            search.clone(),
            search,
            JsValue::from_f64(if filter.assigned_to_me { 1.0 } else { 0.0 }),
            identity.clone(),
            identity,
            time_present,
            time_before,
            time_equal,
            cursor_id,
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<ConversationView>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let next_page_token = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items.last().map(|item| {
            format!(
                "{}:{}",
                item.last_message_at.as_deref().unwrap_or("0"),
                item.conversation_id
            )
        })
    } else {
        None
    };
    Ok(Page {
        items,
        next_page_token,
    })
}

#[derive(Deserialize)]
pub struct ChannelInboxRow {
    pub kind: String,
    pub record_id: String,
    pub account_id: String,
    pub label: String,
    pub party_id: Option<String>,
    pub sort_at: String,
    pub telegram_entry_key: Option<String>,
    pub web_chat_entry_id: Option<String>,
    pub phone_record_id: Option<String>,
}

fn valid_web_chat_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// One D1 statement with current account ACL in all branches. Email observations
/// use the same RFC thread projection as Email Inbox; drafts remain unsent records.
pub async fn list_channel_inbox(
    env: &Env,
    actor: &Actor,
    search: &str,
    party_id: Option<&str>,
    page_token: &str,
    limit: u32,
) -> Result<Page<ChannelInboxRow>> {
    let cursor = Cursor::new(page_token, limit)?;
    if search.chars().count() > 120 {
        return Err(OwnerConnectionError::InvalidInput);
    }
    if let Some(party) = party_id {
        crm_module_sdk::RecordId::try_new(party.to_owned())
            .map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    if let Some(id) = cursor.id {
        let (kind, id) = id
            .split_once(':')
            .ok_or(OwnerConnectionError::InvalidInput)?;
        match kind {
            "telegram" => {
                ConversationId::try_new(id).map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "email" => {
                crm_communications::EmailDraftId::try_new(id)
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "sms" | "telephony" => {
                if !valid_web_chat_id(id, "phone-thread-") {
                    return Err(OwnerConnectionError::InvalidInput);
                }
            }
            "web_chat" => {
                if !valid_web_chat_id(id, "web-chat-thread-") {
                    return Err(OwnerConnectionError::InvalidInput);
                }
            }
            "observation" => {
                let (account, id) = id
                    .rsplit_once(':')
                    .ok_or(OwnerConnectionError::InvalidInput)?;
                crm_communications::EmailAccountId::try_new(account)
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
                if id.len() != 64
                    || !id
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                {
                    return Err(OwnerConnectionError::InvalidInput);
                }
            }
            _ => return Err(OwnerConnectionError::InvalidInput),
        }
    }
    let db = human_db(env, actor)?;
    let access = read_grant_exists("?2");
    let email_threads =
        super::email_inbox::thread_projection(super::email_inbox::ThreadProjectionScope::Tenant);
    let sql = format!(
        "WITH RECURSIVE {email_threads}, candidates AS (\
         SELECT 'telegram' AS kind,c.conversation_id AS record_id,c.account_id,\
           COALESCE(NULLIF(c.peer_display_name,''),NULLIF(c.peer_username,''),CAST(c.peer_user_id AS TEXT)) AS label,\
           c.party_id,COALESCE(c.last_message_at,0) AS sort_at,'telegram:'||c.conversation_id AS sort_id \
         FROM crm_telegram_conversations c JOIN crm_telegram_accounts a \
           ON a.tenant=c.tenant AND a.account_id=c.account_id \
         WHERE c.tenant=?1 AND {access} AND (?3 IS NULL OR c.party_id=?3) \
           AND (?4='' OR instr(lower(COALESCE(c.peer_display_name,'')),lower(?4))>0 \
             OR instr(lower(COALESCE(c.peer_username,'')),lower(?4))>0 \
             OR instr(lower(c.conversation_id),lower(?4))>0 OR instr(lower(c.account_id),lower(?4))>0) \
         UNION ALL \
         SELECT 'email',d.draft_id,d.account_id,a.address,d.party_id,d.created_at,'email:'||d.draft_id \
         FROM crm_email_current_drafts d JOIN crm_email_accounts a ON a.tenant=d.tenant AND a.account_id=d.account_id \
         WHERE d.tenant=?1 AND EXISTS(SELECT 1 FROM crm_email_account_access x \
           WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?2) \
           AND (?3 IS NULL OR d.party_id=?3) \
           AND (?4='' OR instr(lower(a.address),lower(?4))>0 OR instr(lower(d.account_id),lower(?4))>0 \
             OR instr(lower(d.draft_id),lower(?4))>0 OR instr(lower(d.thread_id),lower(?4))>0) \
         UNION ALL \
         SELECT 'observation',r.message_key,r.account_id,a.address,NULL,r.occurred_at,'observation:'||r.account_id||':'||r.message_key \
         FROM email_ranked r JOIN crm_email_accounts a ON a.tenant=?1 AND a.account_id=r.account_id \
         WHERE r.position=1 AND ?3 IS NULL \
           AND (?4='' OR instr(lower(a.address),lower(?4))>0 OR instr(lower(r.account_id),lower(?4))>0 \
             OR EXISTS(SELECT 1 FROM email_thread_members member \
               WHERE member.account_id=r.account_id AND member.thread_key=r.thread_key \
                 AND instr(member.message_key,lower(?4))>0)) \
         UNION ALL \
         SELECT 'web_chat',t.thread_id,t.source_id,s.label,l.party_id,t.last_activity,'web_chat:'||t.thread_id \
         FROM crm_web_chat_threads t JOIN crm_web_chat_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id \
         JOIN crm_web_chat_source_readers a ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 \
         LEFT JOIN crm_web_chat_participant_links l ON t.group_conversation=0 AND l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
         WHERE t.tenant=?1 AND (?3 IS NULL OR l.party_id=?3 OR (t.group_conversation=1 AND EXISTS(\
           SELECT 1 FROM crm_web_chat_events e JOIN crm_web_chat_participant_links participant \
           ON participant.tenant=e.tenant AND participant.source_id=e.source_id AND participant.participant_source_id=e.participant_source_id \
           WHERE e.tenant=t.tenant AND e.source_id=t.source_id AND e.thread_id=t.thread_id \
           AND e.kind='visitor' AND participant.party_id=?3))) AND (?4='' OR instr(lower(s.label),lower(?4))>0 \
           OR instr(lower(s.site_origin),lower(?4))>0 OR instr(lower(t.provider_thread_id),lower(?4))>0 \
           OR instr(lower(t.thread_id),lower(?4))>0) \
         UNION ALL \
         SELECT s.channel,t.thread_id,t.source_id,s.label,l.party_id,t.last_activity,s.channel||':'||t.thread_id \
         FROM crm_phone_threads t JOIN crm_phone_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id \
         JOIN crm_phone_source_readers a ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 \
         LEFT JOIN crm_phone_participant_links l ON t.group_conversation=0 AND l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
         WHERE t.tenant=?1 AND (?3 IS NULL OR l.party_id=?3 OR (t.group_conversation=1 AND EXISTS(\
           SELECT 1 FROM crm_phone_events e JOIN crm_phone_participant_links participant \
           ON participant.tenant=e.tenant AND participant.source_id=e.source_id AND participant.participant_source_id=e.participant_source_id \
           WHERE e.tenant=t.tenant AND e.source_id=t.source_id AND e.thread_id=t.thread_id \
           AND e.disposition='advance' AND participant.party_id=?3))) AND (?4='' OR instr(lower(s.label),lower(?4))>0 \
           OR instr(lower(t.provider_thread_id),lower(?4))>0 OR instr(lower(t.thread_id),lower(?4))>0) \
         ) SELECT kind,record_id,account_id,label,party_id,CAST(sort_at AS TEXT) AS sort_at,NULL AS telegram_entry_key,NULL AS web_chat_entry_id,NULL AS phone_record_id \
           FROM candidates WHERE (?5 IS NULL OR candidates.sort_at<CAST(?5 AS INTEGER) \
             OR (candidates.sort_at=CAST(?5 AS INTEGER) AND sort_id<?6)) \
           ORDER BY candidates.sort_at DESC,sort_id DESC LIMIT ?7"
    );
    let mut items = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&actor.identity),
            optional(party_id),
            JsValue::from_str(search.trim()),
            optional(cursor.time),
            optional(cursor.id),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<ChannelInboxRow>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let next_page_token = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items.last().map(|item| {
            if item.kind == "observation" {
                format!(
                    "{}:{}:{}:{}",
                    item.sort_at, item.kind, item.account_id, item.record_id
                )
            } else {
                format!("{}:{}:{}", item.sort_at, item.kind, item.record_id)
            }
        })
    } else {
        None
    };
    Ok(Page {
        items,
        next_page_token,
    })
}

mod content_search;
pub(crate) use content_search::search_channel_content;

pub async fn get_conversation(
    env: &Env,
    actor: &Actor,
    conversation_id: &ConversationId,
) -> Result<ConversationView> {
    let db = human_db(env, actor)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "SELECT {CONVERSATION_COLUMNS} FROM crm_telegram_conversations c \
         JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id \
         WHERE c.tenant=? AND c.conversation_id=? AND {access}"
    );
    bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<ConversationView>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Message,
    Outbox,
}

#[derive(Deserialize)]
pub struct TimelineRow {
    pub kind: EntryKind,
    pub id: String,
    sort_id: String,
    pub sort_at: String,
    pub account_id: String,
    pub conversation_id: String,
    pub provider_message_id: Option<String>,
    pub sender_user_id: Option<String>,
    pub direction: Option<MessageDirection>,
    pub origin: Option<MessageOrigin>,
    pub actor_identity: Option<String>,
    pub actor_membership_version: Option<String>,
    pub reply_permit_id: Option<String>,
    pub message_state: Option<MessageState>,
    pub media_kind: Option<String>,
    pub media_source_id: Option<String>,
    pub media_type: Option<String>,
    pub media_size_bytes: Option<String>,
    pub auto_case_id: Option<String>,
    pub outbox_state: Option<OutboxState>,
    pub recorded_at: Option<String>,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    pub error_code: Option<String>,
    pub dispatch_attempts: Option<u32>,
    pub retry_after: Option<String>,
    pub updated_at: Option<String>,
    body_ciphertext: Option<Vec<u8>>,
    body_nonce: Option<Vec<u8>>,
    encryption_key_version: Option<u32>,
    pub version: String,
}

pub struct TimelineView {
    pub row: TimelineRow,
    pub body_text: Option<Zeroizing<String>>,
}

pub async fn list_messages(
    env: &Env,
    actor: &Actor,
    conversation_id: &ConversationId,
    content_query: &str,
    page_token: &str,
    limit: u32,
    exact_entry_key: &str,
) -> Result<Page<TimelineView>> {
    let cursor = Cursor::new(page_token, limit)?;
    let query = if content_query.is_empty() {
        None
    } else {
        Some(
            crm_communications::ChannelContentQuery::try_new(content_query)
                .map_err(|_| OwnerConnectionError::InvalidInput)?,
        )
    };
    if let Some(id) = cursor.id {
        let (kind, id) = id
            .split_once(':')
            .ok_or(OwnerConnectionError::InvalidInput)?;
        match kind {
            "message" => {
                crm_communications::MessageId::try_new(id)
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "outbox" => {
                crm_communications::OutboxId::try_new(id)
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            _ => return Err(OwnerConnectionError::InvalidInput),
        }
    }
    let exact = if exact_entry_key.is_empty() {
        None
    } else {
        if query.is_some() || !page_token.is_empty() {
            return Err(OwnerConnectionError::InvalidInput);
        }
        content_search::validate_timeline_key(exact_entry_key)?;
        Some(exact_entry_key)
    };
    // Unknown and inaccessible direct URLs receive the same denial.
    get_conversation(env, actor, conversation_id).await?;
    let db = human_db(env, actor)?;
    let access = read_grant_exists("?");
    // ACL is applied inside the statement before pagination and decryption.
    // A provider message may have been observed before its exact receipt.
    // Project the late acceptance without rewriting the original observation
    // or displaying a second copy of the message.
    let sql = format!(
        "WITH accessible AS (\
           SELECT c.tenant,c.conversation_id,c.account_id \
           FROM crm_telegram_conversations c \
           JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id \
           WHERE c.tenant=? AND c.conversation_id=? AND {access}\
         ), entries AS (\
           SELECT 'message' AS kind,m.message_id AS id,'message:'||m.message_id AS sort_id,\
           CAST(m.occurred_at AS TEXT) AS sort_at,c.account_id,m.conversation_id,\
           CAST(m.provider_message_id AS TEXT) AS provider_message_id,\
           CAST(m.sender_user_id AS TEXT) AS sender_user_id,m.direction,\
           CASE WHEN receipt.outbox_id IS NOT NULL THEN 'crm_reply' ELSE m.origin END AS origin,\
           COALESCE(receipt.actor_identity,m.actor_identity) AS actor_identity,\
           CAST(COALESCE(receipt.actor_membership_version,m.actor_membership_version) AS TEXT) AS actor_membership_version,\
           COALESCE(receipt.reply_permit_id,m.reply_permit_id) AS reply_permit_id,\
           CASE WHEN receipt.outbox_id IS NOT NULL AND m.state='received' THEN 'accepted_by_telegram' ELSE m.state END AS message_state,\
           NULL AS outbox_state,CAST(m.recorded_at AS TEXT) AS recorded_at,\
           CAST(m.edited_at AS TEXT) AS edited_at,CAST(m.deleted_at AS TEXT) AS deleted_at,\
           NULL AS error_code,NULL AS retry_after,NULL AS updated_at,\
           m.body_ciphertext,m.body_nonce,m.encryption_key_version,CAST(m.version AS TEXT) AS version,m.media_kind,m.media_source_id,m.media_type,\
           CAST(m.media_size_bytes AS TEXT) AS media_size_bytes,NULL AS dispatch_attempts,receipt.outbox_id AS linked_outbox_id,ac.id AS auto_case_id \
           FROM crm_telegram_messages m JOIN accessible c \
           ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
           LEFT JOIN crm_telegram_outbox receipt ON receipt.tenant=m.tenant \
             AND receipt.account_id=c.account_id AND receipt.conversation_id=m.conversation_id \
             AND receipt.provider_message_id=m.provider_message_id \
             AND receipt.state='accepted_by_telegram' AND m.direction='outbound' \
           LEFT JOIN crm_support_cases ac ON ac.tenant=m.tenant AND ac.communication_channel='telegram' AND ac.communication_source_id=c.account_id AND ac.communication_record_id=m.message_id \
           UNION ALL \
           SELECT 'outbox',o.outbox_id,'outbox:'||o.outbox_id,CAST(o.created_at AS TEXT),\
           o.account_id,o.conversation_id,CAST(o.provider_message_id AS TEXT),NULL,NULL,NULL,\
           o.actor_identity,CAST(o.actor_membership_version AS TEXT),o.reply_permit_id,\
           NULL,o.state,NULL,NULL,NULL,o.error_code,CAST(o.retry_after AS TEXT),\
           CAST(o.updated_at AS TEXT),o.body_ciphertext,o.body_nonce,o.encryption_key_version,\
           CAST(o.version AS TEXT),NULL,NULL,NULL,NULL,\
           (SELECT count(*) FROM crm_telegram_dispatch_attempts a WHERE a.tenant=o.tenant AND a.outbox_id=o.outbox_id),NULL,NULL \
           FROM crm_telegram_outbox o JOIN accessible c \
           ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id AND c.account_id=o.account_id \
           WHERE NOT EXISTS (SELECT 1 FROM crm_telegram_messages m WHERE m.tenant=o.tenant \
             AND m.conversation_id=o.conversation_id AND m.provider_message_id=o.provider_message_id \
             AND m.direction='outbound' AND o.state='accepted_by_telegram')\
         ) SELECT * FROM entries \
         WHERE (? IS NULL OR CAST(sort_at AS INTEGER)<CAST(? AS INTEGER) \
           OR (CAST(sort_at AS INTEGER)=CAST(? AS INTEGER) AND sort_id<?)) \
           AND (? IS NULL OR sort_id=? OR 'outbox:'||linked_outbox_id=?) \
         ORDER BY CAST(sort_at AS INTEGER) DESC,sort_id DESC LIMIT ?"
    );
    let [time_present, time_before, time_equal, cursor_id] = cursor.bindings();
    let mut rows = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(&actor.identity),
            time_present,
            time_before,
            time_equal,
            cursor_id,
            optional(exact),
            optional(exact),
            optional(exact),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<TimelineRow>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("{}:{}", row.sort_at, row.sort_id))
    } else {
        None
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        let body_text = match (
            row.body_nonce.as_deref(),
            row.body_ciphertext.as_deref(),
            row.encryption_key_version,
        ) {
            (Some(nonce), Some(ciphertext), Some(version)) => Some(
                decrypt_message(
                    env,
                    &actor.tenant,
                    &row.account_id,
                    conversation_id.as_str(),
                    version,
                    nonce,
                    ciphertext,
                )
                .await?,
            ),
            (None, None, None) if row.message_state == Some(MessageState::Tombstoned) => None,
            _ => return Err(OwnerConnectionError::Storage),
        };
        // Cursor is based on inspected rows, even when a page has no hits.
        // Deleted messages have no searchable text; local outbox remains typed.
        if query.as_ref().is_none_or(|query| {
            body_text
                .as_ref()
                .is_some_and(|body| query.matches(body.as_str()))
        }) {
            items.push(TimelineView { row, body_text });
        }
    }
    // Decryption yields to the runtime; check live grants again before disclosure.
    get_conversation(env, actor, conversation_id).await?;
    Ok(Page {
        items,
        next_page_token,
    })
}

/// Read the exact outbox record even when it has already been projected into
/// the message timeline. The same account-scoped READ rule applies.
pub async fn get_outbox(
    env: &Env,
    actor: &Actor,
    conversation_id: &ConversationId,
    outbox_id: &str,
) -> Result<TimelineView> {
    crm_communications::OutboxId::try_new(outbox_id)
        .map_err(|_| OwnerConnectionError::InvalidInput)?;
    let db = human_db(env, actor)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "SELECT 'outbox' AS kind,o.outbox_id AS id,'outbox:'||o.outbox_id AS sort_id,\
         CAST(o.created_at AS TEXT) AS sort_at,o.account_id,o.conversation_id,\
         CAST(o.provider_message_id AS TEXT) AS provider_message_id,NULL AS sender_user_id,\
         NULL AS direction,NULL AS origin,o.actor_identity,\
         CAST(o.actor_membership_version AS TEXT) AS actor_membership_version,o.reply_permit_id,\
         NULL AS message_state,o.state AS outbox_state,NULL AS recorded_at,NULL AS edited_at,\
         NULL AS deleted_at,o.error_code,CAST(o.retry_after AS TEXT) AS retry_after,\
         CAST(o.updated_at AS TEXT) AS updated_at,o.body_ciphertext,o.body_nonce,\
         o.encryption_key_version,CAST(o.version AS TEXT) AS version,NULL AS media_kind,\
         NULL AS media_source_id,NULL AS media_type,NULL AS media_size_bytes,NULL AS auto_case_id,\
         (SELECT count(*) FROM crm_telegram_dispatch_attempts x WHERE x.tenant=o.tenant AND x.outbox_id=o.outbox_id) AS dispatch_attempts \
         FROM crm_telegram_outbox o JOIN crm_telegram_accounts a \
           ON a.tenant=o.tenant AND a.account_id=o.account_id \
         WHERE o.tenant=? AND o.conversation_id=? AND o.outbox_id=? AND {access}"
    );
    let row = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(outbox_id),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<TimelineRow>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)?;
    let body_text = decrypt_message(
        env,
        &actor.tenant,
        &row.account_id,
        conversation_id.as_str(),
        row.encryption_key_version
            .ok_or(OwnerConnectionError::Storage)?,
        row.body_nonce
            .as_deref()
            .ok_or(OwnerConnectionError::Storage)?,
        row.body_ciphertext
            .as_deref()
            .ok_or(OwnerConnectionError::Storage)?,
    )
    .await?;
    get_conversation(env, actor, conversation_id).await?;
    Ok(TimelineView {
        row,
        body_text: Some(body_text),
    })
}

#[derive(Deserialize)]
struct LinkReceipt {
    digest: String,
    resource_version: String,
    original_request_id: String,
}

async fn conversation_receipt(
    db: &D1Database,
    actor: &Actor,
    conversation_id: &ConversationId,
    key: &str,
    operation: Option<&str>,
) -> Result<Option<LinkReceipt>> {
    bind(
        db,
        "SELECT hex(r.payload_digest) AS digest,CAST(r.resource_version AS TEXT) AS resource_version,\
         r.original_request_id FROM crm_telegram_mutation_receipts r \
         JOIN crm_audit au ON au.tenant_id=r.tenant AND au.subject_id=r.resource_id \
           AND au.request_id=r.original_request_id AND au.action=\
             CASE r.operation WHEN 'conversation.link_party' THEN 'communications.telegram.conversation.link_party' \
             WHEN 'conversation.assign' THEN 'communications.telegram.conversation.assign' \
             WHEN 'conversation.mark_read' THEN 'communications.telegram.conversation.mark_read' END \
         WHERE r.tenant=? AND r.operation IN ('conversation.link_party','conversation.assign','conversation.mark_read') AND r.resource_id=? \
           AND r.idempotency_key=? AND au.actor=? AND (? IS NULL OR r.operation=?) \
           AND EXISTS (SELECT 1 FROM crm_telegram_conversations c \
             JOIN crm_telegram_account_readers readers ON readers.tenant=c.tenant AND readers.account_id=c.account_id \
             WHERE c.tenant=r.tenant AND c.conversation_id=r.resource_id AND readers.identity=au.actor) LIMIT 2",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(key),
            JsValue::from_str(&actor.identity),
            optional(operation),
            optional(operation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all().await.map_err(|_| OwnerConnectionError::Storage)?
    .results::<LinkReceipt>()
    .map_err(|_| OwnerConnectionError::Storage)
    .and_then(|mut rows| {
        if rows.len()>1 { Err(OwnerConnectionError::VersionConflict) } else { Ok(rows.pop()) }
    })
}

fn link_confirmation(
    row: LinkReceipt,
    request_id: &str,
) -> Result<super::telegram_accounts::Confirmation> {
    Ok(super::telegram_accounts::Confirmation {
        version: row
            .resource_version
            .parse()
            .map_err(|_| OwnerConnectionError::Storage)?,
        replayed: row.original_request_id != request_id,
        original_request_id: row.original_request_id,
    })
}

pub async fn recover_conversation_mutation(
    env: &Env,
    actor: &Actor,
    id: &ConversationId,
    key: &str,
    request_id: &str,
) -> Result<Option<super::telegram_accounts::Confirmation>> {
    get_conversation(env, actor, id).await?;
    if !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let db = human_db(env, actor)?;
    conversation_receipt(&db, actor, id, key, None)
        .await?
        .map(|row| link_confirmation(row, request_id))
        .transpose()
}

pub struct PartyLink<'a> {
    pub party_id: &'a str,
    pub contact_id: &'a str,
}

/// A recorded link is only valid while the original ContactPoint still
/// identifies this exact provider peer and is active in its validity window.
pub(super) fn matches_linked_peer(
    point: &crm_contact_points::ContactPoint,
    party_id: &str,
    peer_user_id: &str,
    now: i64,
) -> bool {
    use crm_contact_points::{ContactPointKind, ContactPointStatus};
    point.party_ref().as_str() == party_id
        && point.kind() == ContactPointKind::Messaging
        && point.status() == ContactPointStatus::Active
        && point.normalized_value() == format!("telegram:{peer_user_id}")
        && point.is_valid_at(now)
}

/// Explicit administrative manual review, plus the same resource READ grant
/// required by Inbox. A stable messaging ContactPoint must match the peer ID.
/// A username, display name or arbitrary contact is not identity evidence.
pub async fn link_party(
    env: &Env,
    actor: &Actor,
    id: &ConversationId,
    link: PartyLink<'_>,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<super::telegram_accounts::Confirmation> {
    let PartyLink {
        party_id,
        contact_id,
    } = link;
    use sha2::{Digest, Sha256};
    if actor.role != "admin" || expected_version <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let current = get_conversation(env, actor, id).await?;
    let db = human_db(env, actor)?;
    let digest = Sha256::digest(
        serde_json::to_vec(&(
            "conversation.link_party",
            &actor.identity,
            id.as_str(),
            party_id,
            contact_id,
            expected_version,
        ))
        .map_err(|_| OwnerConnectionError::Storage)?,
    );
    let digest_hex = format!("{digest:X}");
    if let Some(row) =
        conversation_receipt(&db, actor, id, key, Some("conversation.link_party")).await?
    {
        if row.digest != digest_hex {
            return Err(OwnerConnectionError::VersionConflict);
        }
        return link_confirmation(row, request_id);
    }
    let point = super::contact_points::load(&db, &actor.tenant, contact_id)
        .await
        .map_err(|_| OwnerConnectionError::Storage)?
        .ok_or(OwnerConnectionError::InvalidInput)?;
    let now = super::now_nanos();
    if !matches_linked_peer(&point, party_id, &current.peer_user_id, now) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let next = expected_version
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "UPDATE crm_telegram_conversations AS c SET party_id=?,contact_point_id=?,\
         party_link_source='manual_review',version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
         updated_by=?,updated_request_id=?,last_action='link_party' \
         WHERE c.tenant=? AND c.conversation_id=? AND c.version=CAST(? AS INTEGER) \
         AND c.party_id IS NULL AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
           WHERE a.tenant=c.tenant AND a.account_id=c.account_id AND {access}) \
         AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=c.tenant AND u.email=? AND u.active=1 AND u.role='admin') \
         AND EXISTS (SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=c.tenant AND cp.id=? AND cp.version=CAST(? AS INTEGER))"
    );
    let update = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(party_id),
            JsValue::from_str(contact_id),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(&expected_version.to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(contact_id),
            JsValue::from_str(&point.version().to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let receipt = bind(&db,
        "INSERT INTO crm_telegram_mutation_receipts (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,resource_version,original_request_id,created_at) \
         SELECT tenant,'conversation.link_party',?,?,'conversation',conversation_id,version,updated_request_id,updated_at \
         FROM crm_telegram_conversations WHERE tenant=? AND conversation_id=? AND updated_request_id=? AND version=CAST(? AS INTEGER) AND changes()=1",
        &[JsValue::from_str(key),js_sys::Uint8Array::from(digest.as_slice()).buffer().into(),JsValue::from_str(&actor.tenant),
          JsValue::from_str(id.as_str()),JsValue::from_str(request_id),JsValue::from_str(&next.to_string())]
    ).map_err(|_| OwnerConnectionError::Storage)?;
    let _write = db.batch(vec![update, receipt]).await;
    match conversation_receipt(&db, actor, id, key, Some("conversation.link_party")).await? {
        Some(row) if row.digest == digest_hex => link_confirmation(row, request_id),
        Some(_) => Err(OwnerConnectionError::VersionConflict),
        None => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}

/// Assignment is responsibility only, never an account grant. The chosen
/// subject must already have an active grant on the same working account.
pub async fn assign_conversation(
    env: &Env,
    actor: &Actor,
    id: &ConversationId,
    assignment: Option<&crm_communications::GrantSubject>,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<super::telegram_accounts::Confirmation> {
    use crm_communications::GrantSubject;
    use sha2::{Digest, Sha256};
    if actor.role != "admin" || expected_version <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    get_conversation(env, actor, id).await?;
    let db = human_db(env, actor)?;
    let (kind, subject) = match assignment {
        Some(GrantSubject::Employee(value)) => (Some("employee"), Some(value.as_str())),
        Some(GrantSubject::Team(value)) => (Some("team"), Some(value.as_str())),
        None => (None, None),
    };
    let digest = Sha256::digest(
        serde_json::to_vec(&(
            "conversation.assign",
            &actor.identity,
            id.as_str(),
            kind,
            subject,
            expected_version,
        ))
        .map_err(|_| OwnerConnectionError::Storage)?,
    );
    let digest_hex = format!("{digest:X}");
    if let Some(row) =
        conversation_receipt(&db, actor, id, key, Some("conversation.assign")).await?
    {
        if row.digest != digest_hex {
            return Err(OwnerConnectionError::VersionConflict);
        }
        return link_confirmation(row, request_id);
    }
    let next = expected_version
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "UPDATE crm_telegram_conversations AS c SET assigned_kind=?,assigned_id=?,\
         version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by=?,\
         updated_request_id=?,last_action='assign' WHERE c.tenant=? AND c.conversation_id=? \
         AND c.version=CAST(? AS INTEGER) AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
           WHERE a.tenant=c.tenant AND a.account_id=c.account_id AND {access}) \
         AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=c.tenant AND u.email=? AND u.active=1 AND u.role='admin')"
    );
    let update = bind(
        &db,
        &sql,
        &[
            optional(kind),
            optional(subject),
            JsValue::from_str(&super::now_nanos().to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(&expected_version.to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let receipt=bind(&db,
        "INSERT INTO crm_telegram_mutation_receipts (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,resource_version,original_request_id,created_at) \
         SELECT tenant,'conversation.assign',?,?,'conversation',conversation_id,version,updated_request_id,updated_at \
         FROM crm_telegram_conversations WHERE tenant=? AND conversation_id=? AND updated_request_id=? AND version=CAST(? AS INTEGER) AND changes()=1",
        &[JsValue::from_str(key),js_sys::Uint8Array::from(digest.as_slice()).buffer().into(),
          JsValue::from_str(&actor.tenant),JsValue::from_str(id.as_str()),JsValue::from_str(request_id),JsValue::from_str(&next.to_string())]
    ).map_err(|_|OwnerConnectionError::Storage)?;
    let _write = db.batch(vec![update, receipt]).await;
    match conversation_receipt(&db, actor, id, key, Some("conversation.assign")).await? {
        Some(row) if row.digest == digest_hex => link_confirmation(row, request_id),
        Some(_) => Err(OwnerConnectionError::VersionConflict),
        None => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}

/// Clear the shared CRM inbox unread count explicitly, never on a read RPC.
/// The observed version protects new messages arriving while the user reads.
/// Current resource access is checked again inside the atomic D1 write.
pub async fn mark_conversation_read(
    env: &Env,
    actor: &Actor,
    id: &ConversationId,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<super::telegram_accounts::Confirmation> {
    use sha2::{Digest, Sha256};
    if expected_version <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let current = get_conversation(env, actor, id).await?;
    let db = human_db(env, actor)?;
    let digest = Sha256::digest(
        serde_json::to_vec(&(
            "conversation.mark_read",
            &actor.identity,
            id.as_str(),
            expected_version,
        ))
        .map_err(|_| OwnerConnectionError::Storage)?,
    );
    let digest_hex = format!("{digest:X}");
    if let Some(row) =
        conversation_receipt(&db, actor, id, key, Some("conversation.mark_read")).await?
    {
        if row.digest != digest_hex {
            return Err(OwnerConnectionError::VersionConflict);
        }
        return link_confirmation(row, request_id);
    }
    if current.version.parse::<i64>().ok() != Some(expected_version) {
        return Err(OwnerConnectionError::VersionConflict);
    }
    if current.unread_count == "0" {
        return Err(OwnerConnectionError::InvalidState);
    }
    let next = expected_version
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?;
    let access = read_grant_exists("?");
    let sql = format!(
        "UPDATE crm_telegram_conversations AS c SET unread_count=0,version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by=?,\
         updated_request_id=?,last_action='mark_read' WHERE c.tenant=? AND c.conversation_id=? \
         AND c.version=CAST(? AS INTEGER) AND c.unread_count>0 \
         AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
           WHERE a.tenant=c.tenant AND a.account_id=c.account_id AND {access})"
    );
    let update = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&super::now_nanos().to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(&expected_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let receipt = bind(
        &db,
        "INSERT INTO crm_telegram_mutation_receipts \
         (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,resource_version,original_request_id,created_at) \
         SELECT tenant,'conversation.mark_read',?,?,'conversation',conversation_id,version,updated_request_id,updated_at \
         FROM crm_telegram_conversations WHERE tenant=? AND conversation_id=? AND updated_request_id=? \
         AND version=CAST(? AS INTEGER) AND changes()=1",
        &[
            JsValue::from_str(key),
            js_sys::Uint8Array::from(digest.as_slice()).buffer().into(),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(request_id),
            JsValue::from_str(&next.to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let _write = db.batch(vec![update, receipt]).await;
    // Do not return an old success after an intervening access revocation.
    let latest = get_conversation(env, actor, id).await?;
    match conversation_receipt(&db, actor, id, key, Some("conversation.mark_read")).await? {
        Some(row) if row.digest == digest_hex => link_confirmation(row, request_id),
        Some(_) => Err(OwnerConnectionError::VersionConflict),
        None if latest.version.parse::<i64>().ok() != Some(expected_version) => {
            Err(OwnerConnectionError::VersionConflict)
        }
        None => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}
