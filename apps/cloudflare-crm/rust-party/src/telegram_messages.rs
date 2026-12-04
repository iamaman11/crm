//! D1 projection of the durable MTProto journal and encrypted message reads.
use super::{
    access::Actor,
    bind, native_request_id, now_nanos,
    telegram_accounts::{
        AccountAccess, AccountSnapshot, OwnerConnectionError, account_access, account_snapshot,
    },
    telegram_runtime::RuntimeClient,
};
use crate::telegram_runtime_contract::{
    ControlResult, FailureCode, MessageCursor, RecoveryOutcome, RuntimeCommand, RuntimeMessage,
};
use js_sys::{Array, Function, Object, Promise, Reflect, Uint8Array};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use worker::{D1Database, Env};
use zeroize::{Zeroize, Zeroizing};

const MESSAGE_KEY_VERSION: u32 = 1;
const MESSAGE_PAGE_SIZE: u16 = 100;
const MESSAGE_AAD_DOMAIN: &str = "crm-telegram-message-v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SyncSummary {
    pub synced_messages: usize,
    pub has_more: bool,
    pub journal_revision: u64,
    pub recovery: RecoveryOutcome,
}

#[derive(Deserialize)]
struct SyncStateRow {
    message_cursor_revision: Option<String>,
    message_cursor_peer_user_id: Option<String>,
    message_cursor_message_id: Option<String>,
    status: String,
    version: String,
}

#[derive(Deserialize)]
struct ExistingMessage {
    message_id: String,
    state: String,
    edited_at: Option<String>,
    version: String,
}

#[derive(Deserialize)]
struct OutboxMessageLink {
    outbox_id: String,
    actor_identity: String,
    actor_membership_version: String,
    reply_permit_id: String,
    body_ciphertext: Vec<u8>,
    body_nonce: Vec<u8>,
    encryption_key_version: u32,
    request_id: String,
}

#[derive(Deserialize)]
struct MessageRow {
    message_id: String,
    provider_message_id: String,
    sender_user_id: Option<String>,
    direction: String,
    origin: String,
    actor_identity: Option<String>,
    state: String,
    occurred_at: String,
    edited_at: Option<String>,
    deleted_at: Option<String>,
    body_ciphertext: Option<Vec<u8>>,
    body_nonce: Option<Vec<u8>>,
    encryption_key_version: Option<u32>,
    version: String,
}

pub struct MessageView {
    pub message_id: String,
    pub provider_message_id: String,
    pub sender_user_id: Option<String>,
    pub direction: String,
    pub origin: String,
    pub actor_identity: Option<String>,
    pub state: String,
    pub occurred_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    pub body_text: Option<Zeroizing<String>>,
    pub version: String,
}

pub struct MessagePage {
    pub items: Vec<MessageView>,
    pub next_page_token: Option<String>,
}

fn storage_error<T>() -> Result<T, OwnerConnectionError> {
    Err(OwnerConnectionError::Storage)
}

fn parse_status(status: &str) -> Result<(), OwnerConnectionError> {
    if matches!(status, "active" | "sync_gap") {
        Ok(())
    } else {
        Err(OwnerConnectionError::InvalidState)
    }
}

fn require_message_read(access: AccountAccess) -> Result<(), OwnerConnectionError> {
    if access.read {
        Ok(())
    } else {
        Err(OwnerConnectionError::NotAuthorized)
    }
}

async fn accessible_account(
    env: &Env,
    actor: &Actor,
    account_id: &str,
) -> Result<(AccountSnapshot, RuntimeClient, D1Database), OwnerConnectionError> {
    let account = account_snapshot(env, actor, account_id).await?;
    require_message_read(account_access(env, actor, account_id).await?)?;
    parse_status(&account.status)?;
    if account.session_ref.is_none() {
        return Err(OwnerConnectionError::InvalidState);
    }
    let generation = account
        .generation
        .parse::<u64>()
        .map_err(|_| OwnerConnectionError::InvalidState)?;
    let key_version = account
        .key_version
        .as_deref()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or(OwnerConnectionError::InvalidState)?;
    let runtime = RuntimeClient::new(
        env,
        &actor.tenant,
        account_id,
        generation,
        key_version,
        account.session_ref.is_some(),
    )?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    Ok((account, runtime, db))
}

fn decode_hex_key(value: &str) -> Result<Zeroizing<[u8; 32]>, OwnerConnectionError> {
    if value.len() != 64 {
        return storage_error();
    }
    let mut key = [0u8; 32];
    for (index, pair) in value.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let text = std::str::from_utf8(pair).map_err(|_| OwnerConnectionError::Storage)?;
        key[index] = u8::from_str_radix(text, 16).map_err(|_| OwnerConnectionError::Storage)?;
    }
    Ok(Zeroizing::new(key))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if key.len() > key_block.len() {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner_pad = [0x36u8; 64];
    let mut outer_pad = [0x5cu8; 64];
    for index in 0..64 {
        inner_pad[index] ^= key_block[index];
        outer_pad[index] ^= key_block[index];
    }
    let mut inner = Sha256::new();
    inner.update(inner_pad);
    inner.update(data);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(outer_pad);
    outer.update(inner_digest);
    let digest = outer.finalize();
    let mut result = [0u8; 32];
    result.copy_from_slice(&digest);
    key_block.zeroize();
    inner_pad.zeroize();
    outer_pad.zeroize();
    result
}

async fn message_key(
    env: &Env,
    tenant: &str,
    account_id: &str,
    version: u32,
) -> Result<Zeroizing<[u8; 32]>, OwnerConnectionError> {
    if version != MESSAGE_KEY_VERSION {
        return storage_error();
    }
    let mut master = env
        .secret("TELEGRAM_SESSION_MASTER_KEY")
        .map_err(|_| OwnerConnectionError::Storage)?
        .to_string();
    let root = decode_hex_key(&master)?;
    master.zeroize();
    let context = format!("{MESSAGE_AAD_DOMAIN}\0{tenant}\0{account_id}\0{version}");
    Ok(Zeroizing::new(hmac_sha256(
        root.as_ref(),
        context.as_bytes(),
    )))
}

fn message_aad(tenant: &str, account_id: &str, conversation_id: &str) -> Vec<u8> {
    format!("{MESSAGE_AAD_DOMAIN}\0{tenant}\0{account_id}\0{conversation_id}").into_bytes()
}

async fn subtle_key(
    key: &[u8; 32],
    usage: &str,
) -> Result<(JsValue, JsValue), OwnerConnectionError> {
    let global = js_sys::global();
    let crypto = Reflect::get(&global, &JsValue::from_str("crypto"))
        .map_err(|_| OwnerConnectionError::Storage)?;
    let subtle = Reflect::get(&crypto, &JsValue::from_str("subtle"))
        .map_err(|_| OwnerConnectionError::Storage)?;
    let import = Reflect::get(&subtle, &JsValue::from_str("importKey"))
        .map_err(|_| OwnerConnectionError::Storage)?
        .dyn_into::<Function>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let key_data = Uint8Array::from(key.as_slice());
    let usages = Array::new();
    usages.push(&JsValue::from_str(usage));
    let promise = import.call5(
        &subtle,
        &JsValue::from_str("raw"),
        key_data.as_ref(),
        &JsValue::from_str("AES-GCM"),
        &JsValue::FALSE,
        usages.as_ref(),
    );
    key_data.fill(0, 0, key_data.length());
    let promise = promise.map_err(|_| OwnerConnectionError::Storage)?;
    let crypto_key = JsFuture::from(Promise::from(promise))
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    Ok((subtle, crypto_key))
}

fn random_nonce() -> Result<[u8; 12], OwnerConnectionError> {
    let global = js_sys::global();
    let crypto = Reflect::get(&global, &JsValue::from_str("crypto"))
        .map_err(|_| OwnerConnectionError::Storage)?;
    let random = Reflect::get(&crypto, &JsValue::from_str("getRandomValues"))
        .map_err(|_| OwnerConnectionError::Storage)?
        .dyn_into::<Function>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let bytes = Uint8Array::new_with_length(12);
    random
        .call1(&crypto, &bytes)
        .map_err(|_| OwnerConnectionError::Storage)?;
    let values = bytes.to_vec();
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&values);
    Ok(nonce)
}

async fn aes_gcm_encrypt(
    key: &[u8; 32],
    nonce: &[u8; 12],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, OwnerConnectionError> {
    let (subtle, crypto_key) = subtle_key(key, "encrypt").await?;
    let encrypt = Reflect::get(&subtle, &JsValue::from_str("encrypt"))
        .map_err(|_| OwnerConnectionError::Storage)?
        .dyn_into::<Function>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let params = Object::new();
    let iv = Uint8Array::from(nonce.as_slice());
    let additional_data = Uint8Array::from(aad);
    Reflect::set(
        &params,
        &JsValue::from_str("name"),
        &JsValue::from_str("AES-GCM"),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(&params, &JsValue::from_str("iv"), &iv.into())
        .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(
        &params,
        &JsValue::from_str("additionalData"),
        &additional_data.into(),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(
        &params,
        &JsValue::from_str("tagLength"),
        &JsValue::from_f64(128.0),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let data = Uint8Array::from(plaintext);
    let promise = encrypt.call3(&subtle, &params, &crypto_key, data.as_ref());
    data.fill(0, 0, data.length());
    let promise = promise.map_err(|_| OwnerConnectionError::Storage)?;
    let result = JsFuture::from(Promise::from(promise))
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(Uint8Array::new(&result).to_vec())
}

async fn aes_gcm_decrypt(
    key: &[u8; 32],
    nonce: &[u8],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    if nonce.len() != 12 || ciphertext.len() < 16 {
        return storage_error();
    }
    let (subtle, crypto_key) = subtle_key(key, "decrypt").await?;
    let decrypt = Reflect::get(&subtle, &JsValue::from_str("decrypt"))
        .map_err(|_| OwnerConnectionError::Storage)?
        .dyn_into::<Function>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let params = Object::new();
    let iv = Uint8Array::from(nonce);
    let additional_data = Uint8Array::from(aad);
    Reflect::set(
        &params,
        &JsValue::from_str("name"),
        &JsValue::from_str("AES-GCM"),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(&params, &JsValue::from_str("iv"), &iv.into())
        .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(
        &params,
        &JsValue::from_str("additionalData"),
        &additional_data.into(),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    Reflect::set(
        &params,
        &JsValue::from_str("tagLength"),
        &JsValue::from_f64(128.0),
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let data = Uint8Array::from(ciphertext);
    let promise = decrypt.call3(&subtle, &params, &crypto_key, data.as_ref());
    data.fill(0, 0, data.length());
    let promise = promise.map_err(|_| OwnerConnectionError::Storage)?;
    let result = JsFuture::from(Promise::from(promise))
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    let plaintext_bytes = Uint8Array::new(&result);
    let plaintext = plaintext_bytes.to_vec();
    plaintext_bytes.fill(0, 0, plaintext_bytes.length());
    let text = match String::from_utf8(plaintext) {
        Ok(text) => text,
        Err(error) => {
            let mut invalid = error.into_bytes();
            invalid.zeroize();
            return Err(OwnerConnectionError::Storage);
        }
    };
    Ok(Zeroizing::new(text))
}

async fn encrypt_message(
    env: &Env,
    tenant: &str,
    account_id: &str,
    conversation_id: &str,
    text: &str,
) -> Result<(Vec<u8>, Vec<u8>, u32), OwnerConnectionError> {
    let key = message_key(env, tenant, account_id, MESSAGE_KEY_VERSION).await?;
    let nonce = random_nonce()?;
    let aad = message_aad(tenant, account_id, conversation_id);
    let ciphertext = aes_gcm_encrypt(&key, &nonce, &aad, text.as_bytes()).await?;
    Ok((ciphertext, nonce.to_vec(), MESSAGE_KEY_VERSION))
}

async fn decrypt_message(
    env: &Env,
    tenant: &str,
    account_id: &str,
    conversation_id: &str,
    version: u32,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    let key = message_key(env, tenant, account_id, version).await?;
    let aad = message_aad(tenant, account_id, conversation_id);
    aes_gcm_decrypt(&key, nonce, &aad, ciphertext).await
}

fn stable_id(prefix: &str, parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    format!("{prefix}-{:x}", hash.finalize())
}

async fn ensure_sync_state(
    db: &D1Database,
    actor: &Actor,
    account: &AccountSnapshot,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    let now = now_nanos().to_string();
    let statement = bind(
        db,
        "INSERT OR IGNORE INTO crm_telegram_sync_state \
         (tenant,account_id,session_generation,pts,qts,date,seq,status,gap_detected_at,updated_at,version) \
         VALUES (?, ?, CAST(? AS INTEGER), 0, 0, 0, 0, 'current', NULL, CAST(? AS INTEGER), 1)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&now),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    statement
        .run()
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    let _ = request_id;
    Ok(())
}

async fn read_sync_state(
    db: &D1Database,
    actor: &Actor,
    account: &AccountSnapshot,
) -> Result<SyncStateRow, OwnerConnectionError> {
    bind(
        db,
        "SELECT CAST(message_cursor_revision AS TEXT) AS message_cursor_revision,\
         CAST(message_cursor_peer_user_id AS TEXT) AS message_cursor_peer_user_id,\
         CAST(message_cursor_message_id AS TEXT) AS message_cursor_message_id,\
         status,CAST(version AS TEXT) AS version FROM crm_telegram_sync_state \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<SyncStateRow>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::Storage)
}

fn may_initialize_recovery(state: &SyncStateRow) -> bool {
    state.status == "current"
}

fn cursor_from_state(state: &SyncStateRow) -> Result<Option<MessageCursor>, OwnerConnectionError> {
    match (
        state.message_cursor_revision.as_deref(),
        state.message_cursor_peer_user_id.as_deref(),
        state.message_cursor_message_id.as_deref(),
    ) {
        (None, None, None) => Ok(None),
        (Some(revision), Some(peer_user_id), Some(message_id)) => Ok(Some(MessageCursor {
            revision: revision.parse().map_err(|_| OwnerConnectionError::Storage)?,
            peer_user_id: peer_user_id
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
            message_id: message_id
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
        })),
        _ => Err(OwnerConnectionError::Storage),
    }
}

async fn persist_sync_cursor(
    db: &D1Database,
    actor: &Actor,
    account: &AccountSnapshot,
    state: &SyncStateRow,
    cursor: MessageCursor,
) -> Result<(), OwnerConnectionError> {
    let statement = bind(
        db,
        "UPDATE crm_telegram_sync_state SET message_cursor_revision=?,message_cursor_peer_user_id=?,\
         message_cursor_message_id=?,version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND version=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&cursor.revision.to_string()),
            JsValue::from_str(&cursor.peer_user_id.to_string()),
            JsValue::from_f64(f64::from(cursor.message_id)),
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&state.version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let result = statement
        .run()
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    let changes = result
        .meta()
        .map_err(|_| OwnerConnectionError::Storage)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default();
    if changes != 1 {
        return Err(OwnerConnectionError::VersionConflict);
    }
    Ok(())
}

async fn set_recovery_state(
    db: &D1Database,
    actor: &Actor,
    account: &AccountSnapshot,
    state: &SyncStateRow,
    recovery: RecoveryOutcome,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    let next_status = match recovery {
        RecoveryOutcome::SyncGap if state.status == "current" => Some("gap"),
        RecoveryOutcome::CaughtUp if state.status == "gap" => Some("current"),
        _ => None,
    };
    let Some(next_status) = next_status else {
        return Ok(());
    };
    let now = now_nanos().to_string();
    let gap = if next_status == "gap" {
        JsValue::from_str(&now)
    } else {
        JsValue::NULL
    };
    let current_account_status = if next_status == "gap" {
        "active"
    } else {
        "sync_gap"
    };
    let update_sync = bind(
        db,
        "UPDATE crm_telegram_sync_state SET status=?,gap_detected_at=CAST(? AS INTEGER),\
         version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND version=CAST(? AS INTEGER) AND EXISTS (\
           SELECT 1 FROM crm_telegram_accounts a WHERE a.tenant=? AND a.account_id=? \
           AND a.session_generation=CAST(? AS INTEGER) AND a.version=CAST(? AS INTEGER) \
           AND a.status=?)",
        &[
            JsValue::from_str(next_status),
            gap,
            JsValue::from_str(&now),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&state.version),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&account.version),
            JsValue::from_str(current_account_status),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let target_account_status = if next_status == "gap" {
        "sync_gap"
    } else {
        "active"
    };
    let update_account = bind(
        db,
        "UPDATE crm_telegram_accounts SET status=?,version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by='service:telegram-runtime',request_id=? \
         WHERE tenant=? AND account_id=? AND status=? AND session_generation=CAST(? AS INTEGER) \
         AND version=CAST(? AS INTEGER) AND changes()=1 AND EXISTS (\
           SELECT 1 FROM crm_telegram_sync_state s WHERE s.tenant=? AND s.account_id=? \
           AND s.session_generation=CAST(? AS INTEGER) AND s.status=? \
           AND s.version=CAST(? AS INTEGER)+1)",
        &[
            JsValue::from_str(target_account_status),
            JsValue::from_str(&now),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(current_account_status),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&account.version),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(next_status),
            JsValue::from_str(&state.version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let results = db
        .batch(vec![update_sync, update_account])
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    if results.len() != 2 {
        return storage_error();
    }
    let sync_changes = results[0]
        .meta()
        .map_err(|_| OwnerConnectionError::Storage)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default();
    let account_changes = results[1]
        .meta()
        .map_err(|_| OwnerConnectionError::Storage)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default();
    if sync_changes != 1 || account_changes != 1 {
        return Err(OwnerConnectionError::VersionConflict);
    }
    Ok(())
}

async fn upsert_runtime_message(
    env: &Env,
    db: &D1Database,
    actor: &Actor,
    account: &AccountSnapshot,
    mut message: RuntimeMessage,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    if message.peer_user_id <= 0 || message.message_id <= 0 || message.sent_at <= 0 {
        return Err(OwnerConnectionError::InvalidState);
    }
    let peer = message.peer_user_id.to_string();
    let provider_message_id = message.message_id.to_string();
    let conversation_id = stable_id(
        "telegram-conversation",
        &[&actor.tenant, &account.account_id, &peer],
    );
    let outbox = bind(
        db,
        "SELECT outbox_id,actor_identity,CAST(actor_membership_version AS TEXT) AS actor_membership_version,\
         reply_permit_id,body_ciphertext,body_nonce,encryption_key_version,request_id \
         FROM crm_telegram_outbox WHERE tenant=? AND account_id=? AND conversation_id=? \
         AND provider_message_id=? AND state='accepted_by_telegram' AND ?=1",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&conversation_id),
            JsValue::from_str(&provider_message_id),
            JsValue::from_f64(if message.outgoing { 1.0 } else { 0.0 }),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<OutboxMessageLink>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let text = message.text.take().map(Zeroizing::new);
    if text.is_none() && !message.deleted && outbox.is_none() {
        return Ok(());
    }
    let now = now_nanos();
    let occurred_at = i64::from(message.sent_at)
        .checked_mul(1_000_000_000)
        .ok_or(OwnerConnectionError::InvalidState)?;
    let edited_at = message
        .edited_at
        .map(|value| i64::from(value).saturating_mul(1_000_000_000));
    let deleted_at = message.deleted.then_some(now);
    let direction = if message.outgoing {
        "outbound"
    } else {
        "inbound"
    };
    let sender = if message.outgoing {
        account
            .telegram_user_id
            .as_deref()
            .ok_or(OwnerConnectionError::InvalidState)?
    } else {
        &peer
    };
    let (
        message_id,
        origin,
        actor_identity,
        actor_membership_version,
        reply_permit_id,
        body_ciphertext,
        body_nonce,
        key_version,
        recorded_by,
        stored_request_id,
    ) = if let Some(link) = outbox {
        (
            link.outbox_id,
            "crm_reply",
            Some(link.actor_identity),
            Some(link.actor_membership_version),
            Some(link.reply_permit_id),
            Some(link.body_ciphertext),
            Some(link.body_nonce),
            Some(link.encryption_key_version),
            "service:telegram-runtime".to_string(),
            link.request_id,
        )
    } else {
        let message_id = stable_id(
            "telegram-message",
            &[
                &actor.tenant,
                &account.account_id,
                &peer,
                &provider_message_id,
            ],
        );
        let encrypted = if message.deleted {
            None
        } else if let Some(text) = text.as_deref() {
            Some(
                encrypt_message(
                    env,
                    &actor.tenant,
                    &account.account_id,
                    &conversation_id,
                    text,
                )
                .await?,
            )
        } else {
            None
        };
        let (ciphertext, nonce, version) = match encrypted {
            Some((ciphertext, nonce, version)) => (Some(ciphertext), Some(nonce), Some(version)),
            None => (None, None, None),
        };
        (
            message_id,
            "telegram",
            None,
            None,
            None,
            ciphertext,
            nonce,
            version,
            "service:telegram-runtime".to_string(),
            request_id.to_string(),
        )
    };
    let (body_ciphertext, body_nonce, key_version) = if message.deleted {
        (None, None, None)
    } else if origin == "crm_reply" && edited_at.is_some() {
        let text = text.as_deref().ok_or(OwnerConnectionError::InvalidState)?;
        let (ciphertext, nonce, version) = encrypt_message(
            env,
            &actor.tenant,
            &account.account_id,
            &conversation_id,
            text,
        )
        .await?;
        (Some(ciphertext), Some(nonce), Some(version))
    } else {
        (body_ciphertext, body_nonce, key_version)
    };
    let existing = bind(
        db,
        "SELECT message_id,state,CAST(edited_at AS TEXT) AS edited_at,CAST(version AS TEXT) AS version \
         FROM crm_telegram_messages WHERE tenant=? AND conversation_id=? AND provider_message_id=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&conversation_id),
            JsValue::from_str(&provider_message_id),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<ExistingMessage>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let created = bind(
        db,
        "INSERT OR IGNORE INTO crm_telegram_conversations \
         (tenant,conversation_id,account_id,peer_user_id,status,unread_count,last_action,version,\
          created_at,updated_at,created_by,updated_by,created_request_id,updated_request_id) \
         VALUES (?,?,?,CAST(? AS INTEGER),'open',0,'create',1,CAST(? AS INTEGER),CAST(? AS INTEGER),\
          'service:telegram-runtime','service:telegram-runtime',?,?)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&conversation_id),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&peer),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(request_id),
            JsValue::from_str(request_id),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    match existing {
        None => {
            let optional_text = |value: Option<String>| {
                value.map_or(JsValue::NULL, |value| JsValue::from_str(&value))
            };
            let optional_blob = |value: Option<Vec<u8>>| {
                value.map_or(JsValue::NULL, |bytes| {
                    Uint8Array::from(bytes.as_slice()).buffer().into()
                })
            };
            let insert = bind(
                db,
                "INSERT INTO crm_telegram_messages \
                 (tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,\
                  actor_identity,actor_membership_version,reply_permit_id,state,occurred_at,edited_at,deleted_at,\
                  body_ciphertext,body_nonce,encryption_key_version,version,recorded_at,recorded_by,request_id) \
                 VALUES (?,?,?, ?,CAST(? AS INTEGER),?,?,?,?,?, ?,CAST(? AS INTEGER),CAST(? AS INTEGER),CAST(? AS INTEGER),\
                  ?,?,CAST(? AS INTEGER),1,CAST(? AS INTEGER),?,?) \
                 ON CONFLICT(tenant,conversation_id,provider_message_id) DO NOTHING",
                &[
                    JsValue::from_str(&actor.tenant),
                    JsValue::from_str(&message_id),
                    JsValue::from_str(&conversation_id),
                    JsValue::from_str(&provider_message_id),
                    JsValue::from_str(sender),
                    JsValue::from_str(direction),
                    JsValue::from_str(origin),
                    optional_text(actor_identity),
                    optional_text(actor_membership_version),
                    optional_text(reply_permit_id),
                    JsValue::from_str(if message.deleted { "tombstoned" } else if edited_at.is_some() { "edited" } else if origin == "crm_reply" { "accepted_by_telegram" } else { "received" }),
                    JsValue::from_str(&occurred_at.to_string()),
                    edited_at.map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string())),
                    deleted_at.map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string())),
                    optional_blob(body_ciphertext),
                    optional_blob(body_nonce),
                    key_version.map_or(JsValue::NULL, |value| JsValue::from_f64(f64::from(value))),
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(&recorded_by),
                    JsValue::from_str(&stored_request_id),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            let update_conversation = bind(
                db,
                "UPDATE crm_telegram_conversations SET \
                 last_message_at=CASE WHEN last_message_at IS NULL OR last_message_at<=CAST(? AS INTEGER) THEN CAST(? AS INTEGER) ELSE last_message_at END,\
                 last_message_id=CASE WHEN last_message_at IS NULL OR last_message_at<=CAST(? AS INTEGER) THEN ? ELSE last_message_id END,\
                 unread_count=unread_count+?,last_action='inbound_update',version=version+1,\
                 updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by='service:telegram-runtime',updated_request_id=? \
                 WHERE tenant=? AND conversation_id=? AND changes()=1",
                &[
                    JsValue::from_str(&occurred_at.to_string()),
                    JsValue::from_str(&occurred_at.to_string()),
                    JsValue::from_str(&occurred_at.to_string()),
                    JsValue::from_str(&message_id),
                    JsValue::from_f64(if message.outgoing || message.deleted { 0.0 } else { 1.0 }),
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(&stored_request_id),
                    JsValue::from_str(&actor.tenant),
                    JsValue::from_str(&conversation_id),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            db.batch(vec![created, insert, update_conversation])
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
        }
        Some(existing) if message.deleted && existing.state != "tombstoned" => {
            let update = bind(
                db,
                "UPDATE crm_telegram_messages SET state='tombstoned',body_ciphertext=NULL,body_nonce=NULL,\
                 encryption_key_version=NULL,deleted_at=CAST(? AS INTEGER),version=version+1,\
                 updated_by='service:telegram-runtime',update_request_id=? \
                 WHERE tenant=? AND message_id=? AND version=CAST(? AS INTEGER) AND state<>'tombstoned'",
                &[
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(request_id),
                    JsValue::from_str(&actor.tenant),
                    JsValue::from_str(&existing.message_id),
                    JsValue::from_str(&existing.version),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            update
                .run()
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
        }
        Some(existing)
            if existing.state != "tombstoned"
                && edited_at.is_some_and(|edited| {
                    existing
                        .edited_at
                        .as_deref()
                        .and_then(|value| value.parse::<i64>().ok())
                        .is_none_or(|old| edited > old)
                })
                && !message.deleted =>
        {
            let encrypted = if let Some(text) = text.as_deref() {
                Some(
                    encrypt_message(
                        env,
                        &actor.tenant,
                        &account.account_id,
                        &conversation_id,
                        text,
                    )
                    .await?,
                )
            } else {
                None
            };
            let (ciphertext, nonce, version) = encrypted
                .map(|(ciphertext, nonce, version)| (Some(ciphertext), Some(nonce), Some(version)))
                .unwrap_or((None, None, None));
            let update = bind(
                db,
                "UPDATE crm_telegram_messages SET state='edited',body_ciphertext=?,body_nonce=?,\
                 encryption_key_version=CAST(? AS INTEGER),edited_at=CAST(? AS INTEGER),version=version+1,\
                 updated_by='service:telegram-runtime',update_request_id=? \
                 WHERE tenant=? AND message_id=? AND version=CAST(? AS INTEGER) AND state<>'tombstoned'",
                &[
                    ciphertext.map_or(JsValue::NULL, |value| Uint8Array::from(value.as_slice()).buffer().into()),
                    nonce.map_or(JsValue::NULL, |value| Uint8Array::from(value.as_slice()).buffer().into()),
                    version.map_or(JsValue::NULL, |value| JsValue::from_f64(f64::from(value))),
                    JsValue::from_str(&edited_at.unwrap_or(now).to_string()),
                    JsValue::from_str(request_id),
                    JsValue::from_str(&actor.tenant),
                    JsValue::from_str(&existing.message_id),
                    JsValue::from_str(&existing.version),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            update
                .run()
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
        }
        _ => {}
    }
    Ok(())
}

fn sync_request_id() -> Result<String, OwnerConnectionError> {
    native_request_id().map_err(|_| OwnerConnectionError::Storage)
}

/// Recover Telegram updates, project one bounded page into D1, and persist the
/// last journal cursor. Replayed pages are safe because provider message IDs
/// are unique within each account/conversation.
pub async fn sync_account(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    request_id: &str,
) -> Result<SyncSummary, OwnerConnectionError> {
    let (account, runtime, db) = accessible_account(env, actor, account_id).await?;
    ensure_sync_state(&db, actor, &account, request_id).await?;
    let state = read_sync_state(&db, actor, &account).await?;
    let recovery_id = sync_request_id()?;
    let mut recovery = match runtime
        .execute(&recovery_id, RuntimeCommand::RecoverOnce)
        .await?
    {
        ControlResult::Recovery { outcome } => outcome,
        ControlResult::Rejected {
            code: FailureCode::RecoveryCheckpointAbsent,
            ..
        } if may_initialize_recovery(&state) => {
            let initialize_id = sync_request_id()?;
            match runtime
                .execute(&initialize_id, RuntimeCommand::InitializeRecovery)
                .await?
            {
                ControlResult::Recovery {
                    outcome: RecoveryOutcome::Initialized,
                } => {}
                ControlResult::Rejected { code, .. } => {
                    return Err(OwnerConnectionError::RuntimeRejected(code));
                }
                _ => return Err(OwnerConnectionError::InvalidState),
            }
            let retry_id = sync_request_id()?;
            match runtime
                .execute(&retry_id, RuntimeCommand::RecoverOnce)
                .await?
            {
                ControlResult::Recovery { outcome } => outcome,
                ControlResult::Rejected { code, .. } => {
                    return Err(OwnerConnectionError::RuntimeRejected(code));
                }
                _ => return Err(OwnerConnectionError::InvalidState),
            }
        }
        ControlResult::Rejected { code, .. } => {
            return Err(OwnerConnectionError::RuntimeRejected(code));
        }
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    for _ in 0..7 {
        if recovery != RecoveryOutcome::More {
            break;
        }
        let next_id = sync_request_id()?;
        recovery = match runtime
            .execute(&next_id, RuntimeCommand::RecoverOnce)
            .await?
        {
            ControlResult::Recovery { outcome } => outcome,
            ControlResult::Rejected { code, .. } => {
                return Err(OwnerConnectionError::RuntimeRejected(code));
            }
            _ => return Err(OwnerConnectionError::InvalidState),
        };
    }
    let recovery_more = recovery == RecoveryOutcome::More;
    set_recovery_state(&db, actor, &account, &state, recovery, request_id).await?;
    let state = read_sync_state(&db, actor, &account).await?;
    let cursor = cursor_from_state(&state)?;
    let list_id = sync_request_id()?;
    let page = match runtime
        .list_messages(&list_id, cursor, MESSAGE_PAGE_SIZE)
        .await?
    {
        ControlResult::Messages {
            items,
            next_cursor,
            has_more,
            revision,
        } => (items, next_cursor, has_more, revision),
        ControlResult::Rejected { code, .. } => {
            return Err(OwnerConnectionError::RuntimeRejected(code));
        }
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    let (items, next_cursor, has_more, revision) = page;
    let count = items.len();
    for item in items {
        upsert_runtime_message(env, &db, actor, &account, item, request_id).await?;
    }
    if let Some(cursor) = next_cursor {
        persist_sync_cursor(&db, actor, &account, &state, cursor).await?;
    }
    Ok(SyncSummary {
        synced_messages: count,
        has_more: has_more || recovery_more,
        journal_revision: revision,
        recovery,
    })
}

async fn load_message_rows(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    conversation_id: &str,
    page_token: Option<&str>,
    limit: u32,
) -> Result<(Vec<MessageRow>, Option<String>), OwnerConnectionError> {
    if !(1..=100).contains(&limit) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let (cursor_at, cursor_id) = if let Some(token) = page_token {
        let (at, id) = token
            .split_once(':')
            .ok_or(OwnerConnectionError::InvalidInput)?;
        (
            Some(
                at.parse::<i64>()
                    .map_err(|_| OwnerConnectionError::InvalidInput)?,
            ),
            Some(id),
        )
    } else {
        (None, None)
    };
    let rows = bind(
        db,
        "SELECT m.message_id,CAST(m.provider_message_id AS TEXT) AS provider_message_id,CAST(m.sender_user_id AS TEXT) AS sender_user_id,\
         m.direction,m.origin,m.actor_identity,m.state,CAST(m.occurred_at AS TEXT) AS occurred_at,\
         CAST(m.edited_at AS TEXT) AS edited_at,CAST(m.deleted_at AS TEXT) AS deleted_at,\
         m.body_ciphertext,m.body_nonce,m.encryption_key_version,CAST(m.version AS TEXT) AS version \
         FROM crm_telegram_messages m JOIN crm_telegram_conversations c \
         ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
         WHERE m.tenant=? AND c.account_id=? AND m.conversation_id=? \
         AND (? IS NULL OR m.occurred_at<CAST(? AS INTEGER) OR \
           (m.occurred_at=CAST(? AS INTEGER) AND m.message_id<?)) \
         ORDER BY m.occurred_at DESC,m.message_id DESC LIMIT ?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(conversation_id),
            cursor_at.map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string())),
            cursor_at.map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string())),
            cursor_at.map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string())),
            cursor_id.map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<MessageRow>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let mut items = rows;
    let next = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items
            .last()
            .map(|item| format!("{}:{}", item.occurred_at, item.message_id))
    } else {
        None
    };
    Ok((items, next))
}

pub async fn list_messages(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    conversation_id: &str,
    page_token: Option<&str>,
    limit: u32,
) -> Result<MessagePage, OwnerConnectionError> {
    let (account, _, db) = accessible_account(env, actor, account_id).await?;
    let (rows, next_page_token) = load_message_rows(
        &db,
        &actor.tenant,
        account_id,
        conversation_id,
        page_token,
        limit,
    )
    .await?;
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
                    account_id,
                    conversation_id,
                    version,
                    nonce,
                    ciphertext,
                )
                .await?,
            ),
            (None, None, None) => None,
            _ => return storage_error(),
        };
        items.push(MessageView {
            message_id: row.message_id,
            provider_message_id: row.provider_message_id,
            sender_user_id: row.sender_user_id,
            direction: row.direction,
            origin: row.origin,
            actor_identity: row.actor_identity,
            state: row.state,
            occurred_at: row.occurred_at,
            edited_at: row.edited_at,
            deleted_at: row.deleted_at,
            body_text,
            version: row.version,
        });
    }
    let _ = account;
    Ok(MessagePage {
        items,
        next_page_token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_reads_require_an_explicit_read_capability() {
        assert_eq!(
            require_message_read(AccountAccess {
                read: false,
                reply: false,
            }),
            Err(OwnerConnectionError::NotAuthorized),
        );
        assert_eq!(
            require_message_read(AccountAccess {
                read: true,
                reply: false,
            }),
            Ok(()),
        );
        assert_eq!(
            require_message_read(AccountAccess {
                read: true,
                reply: true,
            }),
            Ok(()),
        );
    }

    #[test]
    fn missing_recovery_checkpoint_never_resets_a_detected_gap() {
        let current = SyncStateRow {
            message_cursor_revision: None,
            message_cursor_peer_user_id: None,
            message_cursor_message_id: None,
            status: "current".into(),
            version: "1".into(),
        };
        let gap = SyncStateRow {
            message_cursor_revision: None,
            message_cursor_peer_user_id: None,
            message_cursor_message_id: None,
            status: "gap".into(),
            version: "2".into(),
        };
        let unknown = SyncStateRow {
            message_cursor_revision: None,
            message_cursor_peer_user_id: None,
            message_cursor_message_id: None,
            status: "unknown".into(),
            version: "3".into(),
        };
        assert!(may_initialize_recovery(&current));
        assert!(!may_initialize_recovery(&gap));
        assert!(!may_initialize_recovery(&unknown));
    }

    #[test]
    fn conversation_identity_is_scoped_to_the_private_peer() {
        let first = stable_id(
            "telegram-conversation",
            &["tenant-a", "account-a", "peer-1"],
        );
        let other_peer = stable_id(
            "telegram-conversation",
            &["tenant-a", "account-a", "peer-2"],
        );
        let other_account = stable_id(
            "telegram-conversation",
            &["tenant-a", "account-b", "peer-1"],
        );
        assert_ne!(first, other_peer);
        assert_ne!(first, other_account);
    }
}
