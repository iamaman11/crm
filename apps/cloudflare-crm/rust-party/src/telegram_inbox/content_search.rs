//! Bounded cross-channel content search in the original Communications owner.
use super::{ChannelInboxRow, Cursor, Page, Result, human_db, optional, valid_web_chat_id};
use crate::{
    access::Actor,
    bind,
    email_inbox::{DraftRow, ObservationRow, decode_draft, decode_observation},
    telegram_accounts::OwnerConnectionError,
    telegram_messages::{decrypt_message, decrypt_phone_body, decrypt_web_chat_body},
};
use crm_communications::{ChannelContentQuery, EmailAccountId, EmailDraftId, MessageDirection};
use serde::Deserialize;
use std::collections::BTreeMap;
use wasm_bindgen::JsValue;
use worker::Env;

// Only metadata participates in the common ordered page. Encrypted bodies
// are fetched by the exact candidate keys after the page is selected.
const CANDIDATES: &str = include_str!("content_candidates.sql");
const PAGE: &str = include_str!("content_page.sql");
const FENCE: &str = include_str!("content_fence.sql");

fn storage_failure(stage: &'static str) -> OwnerConnectionError {
    worker::console_error!("CRM_CHANNEL_CONTENT_SEARCH_FAILED stage={}", stage);
    OwnerConnectionError::Storage
}

#[derive(Deserialize)]
struct SearchRow {
    kind: String,
    record_id: String,
    account_id: String,
    conversation_id: Option<String>,
    label: String,
    party_id: Option<String>,
    sort_at: String,
    sort_id: String,
    version: String,
    ciphertext: Vec<u8>,
    nonce: Vec<u8>,
    key_version: u32,
    correlated_record_id: Option<String>,
    correlated_ciphertext: Option<Vec<u8>>,
    correlated_nonce: Option<Vec<u8>>,
    correlated_key_version: Option<u32>,
    source_key: Option<String>,
    direction: Option<MessageDirection>,
    observed_at: Option<String>,
    reference_keys: Option<String>,
    thread_id: Option<String>,
    parent_draft_id: Option<String>,
    parent_observation_id: Option<String>,
    contact_point_id: Option<String>,
    customer_account_id: Option<String>,
    actor_identity: Option<String>,
}

#[derive(Deserialize)]
struct Fence {
    sort_id: String,
    version: String,
}

pub(super) fn validate_timeline_key(key: &str) -> Result<()> {
    let (kind, id) = key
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
    Ok(())
}

pub(crate) async fn search_channel_content(
    env: &Env,
    actor: &Actor,
    content_query: &str,
    party_id: Option<&str>,
    page_token: &str,
    limit: u32,
) -> Result<Page<ChannelInboxRow>> {
    let query = ChannelContentQuery::try_new(content_query)
        .map_err(|_| OwnerConnectionError::InvalidInput)?;
    let token = if page_token.is_empty() {
        ""
    } else {
        page_token
            .strip_prefix("content:")
            .ok_or(OwnerConnectionError::InvalidInput)?
    };
    let cursor = Cursor::new(token, limit)?;
    if let Some(party) = party_id {
        crm_module_sdk::RecordId::try_new(party.to_owned())
            .map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    if let Some(key) = cursor.id {
        let (kind, id) = key
            .split_once(':')
            .ok_or(OwnerConnectionError::InvalidInput)?;
        match kind {
            "message" | "outbox" => validate_timeline_key(key)?,
            "email" => {
                EmailDraftId::try_new(id).map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "web_chat" if valid_web_chat_id(id, "web-chat-entry-") => {}
            "sms" if valid_web_chat_id(id, "phone-record-") => {}
            "sms_reply" => {
                if id.is_empty()
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
                {
                    return Err(OwnerConnectionError::InvalidInput);
                }
                crm_module_sdk::RecordId::try_new(id.to_owned())
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "web_chat_reply" => {
                if id.contains(':') || id.contains('/') || id.trim() != id {
                    return Err(OwnerConnectionError::InvalidInput);
                }
                crm_module_sdk::RecordId::try_new(id.to_owned())
                    .map_err(|_| OwnerConnectionError::InvalidInput)?;
            }
            "observation"
                if id.len() == 64
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => {}
            _ => return Err(OwnerConnectionError::InvalidInput),
        }
    }
    let db = human_db(env, actor)?;
    let sql = format!("{CANDIDATES}{PAGE}");
    let identity = [
        JsValue::from_str(&actor.tenant),
        JsValue::from_str(&actor.identity),
        optional(party_id),
    ];
    let mut rows = bind(
        &db,
        &sql,
        &[
            identity[0].clone(),
            identity[1].clone(),
            identity[2].clone(),
            optional(cursor.time),
            optional(cursor.id),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| storage_failure("page_bind"))?
    .all()
    .await
    .map_err(|_| storage_failure("page_read"))?
    .results::<SearchRow>()
    .map_err(|_| storage_failure("page_decode"))?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("content:{}:{}", row.sort_at, row.sort_id))
    } else {
        None
    };
    let expected: BTreeMap<_, _> = rows
        .iter()
        .map(|row| (row.sort_id.clone(), row.version.clone()))
        .collect();
    let mut items = Vec::new();
    for row in rows {
        let mut target = row.record_id.clone();
        let mut telegram_entry_key = None;
        let mut web_chat_entry_id = None;
        let mut phone_record_id = None;
        let kind = match row.kind.as_str() {
            "message" | "outbox" => {
                let conversation = row
                    .conversation_id
                    .as_deref()
                    .ok_or(OwnerConnectionError::Storage)?;
                let body = decrypt_message(
                    env,
                    &actor.tenant,
                    &row.account_id,
                    conversation,
                    row.key_version,
                    &row.nonce,
                    &row.ciphertext,
                )
                .await
                .map_err(|_| storage_failure("telegram_decrypt"))?;
                if !query.matches(body.as_str()) {
                    continue;
                }
                target = conversation.to_owned();
                telegram_entry_key = Some(row.sort_id);
                "telegram"
            }
            "sms" | "sms_reply" => {
                let key = if row.kind == "sms_reply" {
                    format!("reply:{}", row.record_id)
                } else {
                    row.record_id.clone()
                };
                let body = decrypt_phone_body(
                    env,
                    &actor.tenant,
                    &row.account_id,
                    &key,
                    row.key_version,
                    &row.nonce,
                    &row.ciphertext,
                )
                .await
                .map_err(|_| storage_failure("sms_decrypt"))?;
                if !query.matches(body.as_str()) {
                    let matches_observed = match (
                        &row.correlated_record_id,
                        &row.correlated_ciphertext,
                        &row.correlated_nonce,
                        row.correlated_key_version,
                    ) {
                        (Some(record_id), Some(ciphertext), Some(nonce), Some(version)) => {
                            let observed = decrypt_phone_body(
                                env,
                                &actor.tenant,
                                &row.account_id,
                                record_id,
                                version,
                                nonce,
                                ciphertext,
                            )
                            .await
                            .map_err(|_| storage_failure("sms_observation_decrypt"))?;
                            query.matches(observed.as_str())
                        }
                        (_, None, None, None) => false,
                        _ => return Err(OwnerConnectionError::Storage),
                    };
                    if !matches_observed {
                        continue;
                    }
                }
                target = row.conversation_id.ok_or(OwnerConnectionError::Storage)?;
                phone_record_id = Some(key);
                "sms"
            }
            "web_chat" | "web_chat_reply" => {
                let entry_id = if row.kind == "web_chat_reply" {
                    format!("reply:{}", row.record_id)
                } else {
                    row.record_id.clone()
                };
                let body = decrypt_web_chat_body(
                    env,
                    &actor.tenant,
                    &row.account_id,
                    &entry_id,
                    row.key_version,
                    &row.nonce,
                    &row.ciphertext,
                )
                .await
                .map_err(|_| storage_failure("web_chat_decrypt"))?;
                if !query.matches(body.as_str()) {
                    continue;
                }
                target = row.conversation_id.ok_or(OwnerConnectionError::Storage)?;
                web_chat_entry_id = Some(entry_id);
                "web_chat"
            }
            "email" => {
                let account = EmailAccountId::try_new(row.account_id.clone())
                    .map_err(|_| OwnerConnectionError::Storage)?;
                let draft = decode_draft(
                    env,
                    actor,
                    &account,
                    DraftRow {
                        draft_id: row.record_id,
                        thread_id: row.thread_id.ok_or(OwnerConnectionError::Storage)?,
                        parent_draft_id: row.parent_draft_id,
                        parent_observation_id: row.parent_observation_id,
                        party_id: row.party_id.clone(),
                        contact_point_id: row.contact_point_id,
                        customer_account_id: row.customer_account_id,
                        actor_identity: row.actor_identity.ok_or(OwnerConnectionError::Storage)?,
                        created_at: row.sort_at.clone(),
                        version: row.version.clone(),
                        ciphertext: row.ciphertext,
                        nonce: row.nonce,
                        key_version: row.key_version,
                    },
                )
                .await
                .map_err(|_| storage_failure("email_draft_decode"))?;
                if !query.matches(draft.content.recipient().as_str())
                    && !query.matches(draft.content.subject())
                    && !query.matches(draft.content.body())
                {
                    continue;
                }
                "email"
            }
            "observation" => {
                let account = EmailAccountId::try_new(row.account_id.clone())
                    .map_err(|_| OwnerConnectionError::Storage)?;
                let observation = decode_observation(
                    env,
                    actor,
                    &account,
                    ObservationRow {
                        message_key: row.record_id,
                        source_key: row.source_key.ok_or(OwnerConnectionError::Storage)?,
                        direction: row.direction.ok_or(OwnerConnectionError::Storage)?,
                        occurred_at: row.sort_at.clone(),
                        observed_at: row.observed_at.ok_or(OwnerConnectionError::Storage)?,
                        reference_keys: row.reference_keys.ok_or(OwnerConnectionError::Storage)?,
                        ciphertext: row.ciphertext,
                        nonce: row.nonce,
                        key_version: row.key_version,
                        auto_case_id: None,
                    },
                )
                .await
                .map_err(|_| storage_failure("email_observation_decode"))?;
                if !observation.payload.matches_content(&query) {
                    continue;
                }
                "observation"
            }
            _ => return Err(OwnerConnectionError::Storage),
        };
        items.push(ChannelInboxRow {
            kind: kind.to_owned(),
            record_id: target,
            account_id: row.account_id,
            label: row.label,
            party_id: row.party_id,
            sort_at: row.sort_at,
            telegram_entry_key,
            web_chat_entry_id,
            phone_record_id,
        });
    }
    // Recheck every inspected identity and version, even the cursor on an
    // empty hit page. No content or navigation target survives a lost grant.
    if !expected.is_empty() {
        let keys = serde_json::to_string(&expected.keys().collect::<Vec<_>>())
            .map_err(|_| OwnerConnectionError::Storage)?;
        let sql = format!("{CANDIDATES}{FENCE}");
        let current: BTreeMap<_, _> = bind(
            &db,
            &sql,
            &[
                identity[0].clone(),
                identity[1].clone(),
                identity[2].clone(),
                JsValue::from_str(&keys),
            ],
        )
        .map_err(|_| storage_failure("fence_bind"))?
        .all()
        .await
        .map_err(|_| storage_failure("fence_read"))?
        .results::<Fence>()
        .map_err(|_| storage_failure("fence_decode"))?
        .into_iter()
        .map(|row| (row.sort_id, row.version))
        .collect();
        if current != expected {
            return Err(OwnerConnectionError::VersionConflict);
        }
    }
    Ok(Page {
        items,
        next_page_token,
    })
}
