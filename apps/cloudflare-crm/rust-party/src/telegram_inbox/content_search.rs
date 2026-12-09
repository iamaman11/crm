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
const CANDIDATES: &str = "WITH candidates AS (\
    SELECT 'message' AS kind,m.message_id AS record_id,c.account_id,c.conversation_id,\
      COALESCE(NULLIF(c.peer_display_name,''),NULLIF(c.peer_username,''),CAST(c.peer_user_id AS TEXT)) AS label,\
      c.party_id,m.occurred_at AS sort_at,'message:'||m.message_id AS sort_id,CAST(m.version AS TEXT) AS version \
    FROM crm_telegram_messages m JOIN crm_telegram_conversations c \
      ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
    WHERE m.tenant=?1 AND m.state<>'tombstoned' AND m.body_ciphertext IS NOT NULL \
      AND (?3 IS NULL OR c.party_id=?3) AND EXISTS(SELECT 1 FROM crm_telegram_account_readers r \
        WHERE r.tenant=c.tenant AND r.account_id=c.account_id AND r.identity=?2) \
    UNION ALL \
    SELECT 'outbox',o.outbox_id,o.account_id,o.conversation_id,\
      COALESCE(NULLIF(c.peer_display_name,''),NULLIF(c.peer_username,''),CAST(c.peer_user_id AS TEXT)),\
      c.party_id,o.created_at,'outbox:'||o.outbox_id,CAST(o.version AS TEXT) \
    FROM crm_telegram_outbox o JOIN crm_telegram_conversations c \
      ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id AND c.account_id=o.account_id \
    WHERE o.tenant=?1 AND (?3 IS NULL OR c.party_id=?3) \
      AND EXISTS(SELECT 1 FROM crm_telegram_account_readers r \
        WHERE r.tenant=c.tenant AND r.account_id=c.account_id AND r.identity=?2) \
      AND NOT EXISTS(SELECT 1 FROM crm_telegram_messages m WHERE m.tenant=o.tenant \
        AND m.conversation_id=o.conversation_id AND m.provider_message_id=o.provider_message_id \
        AND m.direction='outbound' AND o.state='accepted_by_telegram') \
    UNION ALL \
    SELECT 'email',d.draft_id,d.account_id,NULL,a.address,d.party_id,d.created_at,\
      'email:'||d.draft_id,CAST(d.version AS TEXT) \
    FROM crm_email_current_drafts d JOIN crm_email_accounts a ON a.tenant=d.tenant AND a.account_id=d.account_id \
    WHERE d.tenant=?1 AND (?3 IS NULL OR d.party_id=?3) \
      AND EXISTS(SELECT 1 FROM crm_email_account_access x \
        WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?2) \
    UNION ALL \
    SELECT 'observation',e.message_key,e.account_id,NULL,a.address,NULL,e.occurred_at,\
      'observation:'||e.message_key,'1' \
    FROM crm_email_observations e JOIN crm_email_accounts a ON a.tenant=e.tenant AND a.account_id=e.account_id \
    WHERE e.tenant=?1 AND ?3 IS NULL AND EXISTS(SELECT 1 FROM crm_email_account_access x \
      WHERE x.tenant=e.tenant AND x.account_id=e.account_id AND x.identity=?2) \
    UNION ALL \
    SELECT 'web_chat',w.entry_id,w.source_id,w.thread_id,s.label,l.party_id,w.occurred_at, \
      'web_chat:'||w.entry_id,CAST(t.version AS TEXT) \
    FROM crm_web_chat_events w JOIN crm_web_chat_sources s ON s.tenant=w.tenant AND s.source_id=w.source_id \
    JOIN crm_web_chat_source_readers a ON a.tenant=w.tenant AND a.source_id=w.source_id AND a.identity=?2 \
    JOIN crm_web_chat_threads t ON t.tenant=w.tenant AND t.thread_id=w.thread_id \
    LEFT JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    WHERE w.tenant=?1 AND (?3 IS NULL OR l.party_id=?3) AND w.body_ciphertext IS NOT NULL \
    UNION ALL \
    SELECT 'web_chat_reply',w.reply_id,w.source_id,w.thread_id,s.label,l.party_id,w.queued_at, \
      'web_chat_reply:'||w.reply_id,CAST(w.version AS TEXT)||':'||CAST(t.version AS TEXT) \
    FROM crm_web_chat_replies w JOIN crm_web_chat_sources s ON s.tenant=w.tenant AND s.source_id=w.source_id \
    JOIN crm_web_chat_source_readers a ON a.tenant=w.tenant AND a.source_id=w.source_id AND a.identity=?2 \
    JOIN crm_web_chat_threads t ON t.tenant=w.tenant AND t.thread_id=w.thread_id \
    LEFT JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    WHERE w.tenant=?1 AND (?3 IS NULL OR l.party_id=?3) \
    UNION ALL \
    SELECT 'sms',r.record_id,r.source_id,r.thread_id,s.label,l.party_id,r.occurred_at, \
      'sms:'||r.record_id,CAST(t.version AS TEXT) \
    FROM crm_phone_records r JOIN crm_phone_record_bodies b ON b.tenant=r.tenant AND b.record_id=r.record_id \
    JOIN crm_phone_threads t ON t.tenant=r.tenant AND t.thread_id=r.thread_id \
    JOIN crm_phone_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
    JOIN crm_phone_source_readers a ON a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2 \
    LEFT JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    WHERE r.tenant=?1 AND r.channel='sms' AND (?3 IS NULL OR l.party_id=?3) \
      AND NOT EXISTS(SELECT 1 FROM crm_sms_replies q WHERE q.tenant=r.tenant AND q.source_id=r.source_id \
      AND q.thread_id=r.thread_id AND q.state='confirmed' AND q.provider_message_id=r.provider_record_id AND r.direction='outbound') \
    UNION ALL \
    SELECT 'sms_reply',q.reply_id,q.source_id,q.thread_id,s.label,l.party_id,q.queued_at, \
      'sms_reply:'||q.reply_id,CAST(t.version AS TEXT) \
    FROM crm_sms_replies q JOIN crm_phone_threads t ON t.tenant=q.tenant AND t.thread_id=q.thread_id \
    JOIN crm_phone_sources s ON s.tenant=q.tenant AND s.source_id=q.source_id \
    JOIN crm_phone_source_readers a ON a.tenant=q.tenant AND a.source_id=q.source_id AND a.identity=?2 \
    LEFT JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    WHERE q.tenant=?1 AND a.identity NOT LIKE 'service:%' AND (?3 IS NULL OR l.party_id=?3))";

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
    let sql = format!(
        "{CANDIDATES}, page AS (SELECT * FROM candidates \
         WHERE (?4 IS NULL OR sort_at<CAST(?4 AS INTEGER) \
           OR (sort_at=CAST(?4 AS INTEGER) AND sort_id<?5)) \
         ORDER BY sort_at DESC,sort_id DESC LIMIT ?6) \
         SELECT p.kind,p.record_id,p.account_id,p.conversation_id,p.label,p.party_id,\
           CAST(p.sort_at AS TEXT) AS sort_at,p.sort_id,p.version,\
           COALESCE(m.body_ciphertext,o.body_ciphertext,d.ciphertext,e.ciphertext,w.body_ciphertext,wr.body_ciphertext,pb.body_ciphertext,sr.body_ciphertext) AS ciphertext,\
           COALESCE(m.body_nonce,o.body_nonce,d.nonce,e.nonce,w.nonce,wr.nonce,pb.nonce,sr.nonce) AS nonce,\
           COALESCE(m.encryption_key_version,o.encryption_key_version,d.key_version,e.key_version,w.key_version,wr.key_version,pb.key_version,sr.key_version) AS key_version,\
           e.source_key,e.direction,CAST(e.observed_at AS TEXT) AS observed_at,e.reference_keys,\
           d.thread_id,d.parent_draft_id,d.parent_observation_id,d.contact_point_id,\
           d.customer_account_id,d.actor_identity,cr.record_id AS correlated_record_id,\
           cb.body_ciphertext AS correlated_ciphertext,cb.nonce AS correlated_nonce,cb.key_version AS correlated_key_version \
         FROM page p LEFT JOIN crm_telegram_messages m ON p.kind='message' AND m.tenant=?1 AND m.message_id=p.record_id \
         LEFT JOIN crm_telegram_outbox o ON p.kind='outbox' AND o.tenant=?1 AND o.outbox_id=p.record_id \
         LEFT JOIN crm_email_current_drafts d ON p.kind='email' AND d.tenant=?1 AND d.account_id=p.account_id AND d.draft_id=p.record_id \
         LEFT JOIN crm_email_observations e ON p.kind='observation' AND e.tenant=?1 AND e.account_id=p.account_id AND e.message_key=p.record_id \
         LEFT JOIN crm_web_chat_events w ON p.kind='web_chat' AND w.tenant=?1 AND w.source_id=p.account_id AND w.entry_id=p.record_id \
         LEFT JOIN crm_web_chat_replies wr ON p.kind='web_chat_reply' AND wr.tenant=?1 AND wr.source_id=p.account_id AND wr.reply_id=p.record_id \
         LEFT JOIN crm_phone_record_bodies pb ON p.kind='sms' AND pb.tenant=?1 AND pb.record_id=p.record_id \
         LEFT JOIN crm_sms_replies sr ON p.kind='sms_reply' AND sr.tenant=?1 AND sr.source_id=p.account_id AND sr.reply_id=p.record_id \
         LEFT JOIN crm_phone_records cr ON sr.tenant=cr.tenant AND sr.source_id=cr.source_id AND sr.thread_id=cr.thread_id \
           AND sr.state='confirmed' AND sr.provider_message_id=cr.provider_record_id AND cr.direction='outbound' AND cr.channel='sms' \
         LEFT JOIN crm_phone_record_bodies cb ON cb.tenant=cr.tenant AND cb.record_id=cr.record_id \
         ORDER BY p.sort_at DESC,p.sort_id DESC"
    );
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
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<SearchRow>()
    .map_err(|_| OwnerConnectionError::Storage)?;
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
                .await?;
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
                .await?;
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
                            .await?;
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
                .await?;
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
                .map_err(|_| OwnerConnectionError::Storage)?;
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
                    },
                )
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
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
        let sql = format!(
            "{CANDIDATES} SELECT sort_id,version FROM candidates \
             WHERE sort_id IN (SELECT value FROM json_each(?4))"
        );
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
        .map_err(|_| OwnerConnectionError::Storage)?
        .all()
        .await
        .map_err(|_| OwnerConnectionError::Storage)?
        .results::<Fence>()
        .map_err(|_| OwnerConnectionError::Storage)?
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
