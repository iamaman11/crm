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
    let access = read_grant_exists();
    let sql = format!(
        "SELECT {CONVERSATION_COLUMNS} FROM crm_telegram_conversations c \
         JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id \
         WHERE c.tenant=? AND {access} \
         AND (? IS NULL OR c.account_id=?) AND (? IS NULL OR c.status=?) \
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

pub async fn get_conversation(
    env: &Env,
    actor: &Actor,
    conversation_id: &ConversationId,
) -> Result<ConversationView> {
    let db = human_db(env, actor)?;
    let access = read_grant_exists();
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
    pub outbox_state: Option<OutboxState>,
    pub recorded_at: Option<String>,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    pub error_code: Option<String>,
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
    page_token: &str,
    limit: u32,
) -> Result<Page<TimelineView>> {
    let cursor = Cursor::new(page_token, limit)?;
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
    // Unknown and inaccessible direct URLs receive the same denial.
    get_conversation(env, actor, conversation_id).await?;
    let db = human_db(env, actor)?;
    let access = read_grant_exists();
    // ACL is applied inside the statement before pagination and decryption.
    // Hide an accepted outbox row only when its exact CRM message is present.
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
           CAST(m.sender_user_id AS TEXT) AS sender_user_id,m.direction,m.origin,m.actor_identity,\
           CAST(m.actor_membership_version AS TEXT) AS actor_membership_version,m.reply_permit_id,\
           m.state AS message_state,NULL AS outbox_state,CAST(m.recorded_at AS TEXT) AS recorded_at,\
           CAST(m.edited_at AS TEXT) AS edited_at,CAST(m.deleted_at AS TEXT) AS deleted_at,\
           NULL AS error_code,NULL AS retry_after,NULL AS updated_at,\
           m.body_ciphertext,m.body_nonce,m.encryption_key_version,CAST(m.version AS TEXT) AS version \
           FROM crm_telegram_messages m JOIN accessible c \
           ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
           UNION ALL \
           SELECT 'outbox',o.outbox_id,'outbox:'||o.outbox_id,CAST(o.created_at AS TEXT),\
           o.account_id,o.conversation_id,CAST(o.provider_message_id AS TEXT),NULL,NULL,NULL,\
           o.actor_identity,CAST(o.actor_membership_version AS TEXT),o.reply_permit_id,\
           NULL,o.state,NULL,NULL,NULL,o.error_code,CAST(o.retry_after AS TEXT),\
           CAST(o.updated_at AS TEXT),o.body_ciphertext,o.body_nonce,o.encryption_key_version,\
           CAST(o.version AS TEXT) FROM crm_telegram_outbox o JOIN accessible c \
           ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id AND c.account_id=o.account_id \
           WHERE NOT EXISTS (SELECT 1 FROM crm_telegram_messages m WHERE m.tenant=o.tenant \
             AND m.conversation_id=o.conversation_id AND m.provider_message_id=o.provider_message_id \
             AND m.origin='crm_reply' AND m.actor_identity=o.actor_identity AND m.message_id=o.outbox_id)\
         ) SELECT * FROM entries \
         WHERE (? IS NULL OR CAST(sort_at AS INTEGER)<CAST(? AS INTEGER) \
           OR (CAST(sort_at AS INTEGER)=CAST(? AS INTEGER) AND sort_id<?)) \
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
        items.push(TimelineView { row, body_text });
    }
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
    let access = read_grant_exists();
    let sql = format!(
        "SELECT 'outbox' AS kind,o.outbox_id AS id,'outbox:'||o.outbox_id AS sort_id,\
         CAST(o.created_at AS TEXT) AS sort_at,o.account_id,o.conversation_id,\
         CAST(o.provider_message_id AS TEXT) AS provider_message_id,NULL AS sender_user_id,\
         NULL AS direction,NULL AS origin,o.actor_identity,\
         CAST(o.actor_membership_version AS TEXT) AS actor_membership_version,o.reply_permit_id,\
         NULL AS message_state,o.state AS outbox_state,NULL AS recorded_at,NULL AS edited_at,\
         NULL AS deleted_at,o.error_code,CAST(o.retry_after AS TEXT) AS retry_after,\
         CAST(o.updated_at AS TEXT) AS updated_at,o.body_ciphertext,o.body_nonce,\
         o.encryption_key_version,CAST(o.version AS TEXT) AS version \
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
        row.encryption_key_version.ok_or(OwnerConnectionError::Storage)?,
        row.body_nonce.as_deref().ok_or(OwnerConnectionError::Storage)?,
        row.body_ciphertext.as_deref().ok_or(OwnerConnectionError::Storage)?,
    )
    .await?;
    Ok(TimelineView {
        row,
        body_text: Some(body_text),
    })
}
