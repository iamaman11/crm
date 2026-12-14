//! D1 projection of the durable MTProto journal and encrypted message reads.
use super::{
    access::Actor,
    bind, native_request_id, now_nanos,
    telegram_accounts::{
        AccountAccess, AccountSnapshot, OwnerConnectionError, account_access,
        account_snapshot_for_tenant,
    },
    telegram_runtime::RuntimeClient,
};
use crate::telegram_runtime_contract::{
    AcceptedReply, AuthPhase, ControlResult, FailureCode, MessageCursor, RecoveryOutcome,
    RuntimeCommand, RuntimeMessage, RuntimeSendOutcome,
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
const MAX_MESSAGE_PAGES_PER_SYNC: usize = 4;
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
    recovery_retry_at: Option<String>,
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

async fn load_runtime(
    env: &Env,
    tenant: &str,
    account_id: &str,
) -> Result<(AccountSnapshot, RuntimeClient, D1Database), OwnerConnectionError> {
    let account = account_snapshot_for_tenant(env, tenant, account_id).await?;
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
        tenant,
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
    message_key_for(env, tenant, account_id, version, MESSAGE_AAD_DOMAIN).await
}

async fn message_key_for(
    env: &Env,
    tenant: &str,
    account_id: &str,
    version: u32,
    domain: &str,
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
    let context = format!("{domain}\0{tenant}\0{account_id}\0{version}");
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

pub(crate) async fn decrypt_message(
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

// Email local storage uses the existing protected root with disjoint key
// derivation and record-bound associated data. No external provider is used.
const EMAIL_DRAFT_DOMAIN: &str = "crm-email-draft-v1";

pub(crate) async fn encrypt_email_draft(
    env: &Env,
    tenant: &str,
    account: &str,
    draft: &str,
    payload: &str,
) -> Result<(Vec<u8>, Vec<u8>, u32), OwnerConnectionError> {
    let key = message_key_for(
        env,
        tenant,
        account,
        MESSAGE_KEY_VERSION,
        EMAIL_DRAFT_DOMAIN,
    )
    .await?;
    let nonce = random_nonce()?;
    let aad = format!("{EMAIL_DRAFT_DOMAIN}\0{tenant}\0{account}\0{draft}");
    let ciphertext = aes_gcm_encrypt(&key, &nonce, aad.as_bytes(), payload.as_bytes()).await?;
    Ok((ciphertext, nonce.to_vec(), MESSAGE_KEY_VERSION))
}

pub(crate) async fn decrypt_email_draft(
    env: &Env,
    tenant: &str,
    account: &str,
    draft: &str,
    version: u32,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    let key = message_key_for(env, tenant, account, version, EMAIL_DRAFT_DOMAIN).await?;
    let aad = format!("{EMAIL_DRAFT_DOMAIN}\0{tenant}\0{account}\0{draft}");
    aes_gcm_decrypt(&key, nonce, aad.as_bytes(), ciphertext).await
}

pub(crate) async fn email_draft_digest(
    env: &Env,
    tenant: &str,
    account: &str,
    intent: &str,
) -> Result<String, OwnerConnectionError> {
    use std::fmt::Write as _;
    let key = message_key_for(
        env,
        tenant,
        account,
        MESSAGE_KEY_VERSION,
        "crm-email-draft-intent-v1",
    )
    .await?;
    let hash = hmac_sha256(key.as_ref(), intent.as_bytes());
    let mut result = String::with_capacity(64);
    for byte in hash {
        write!(&mut result, "{byte:02x}").map_err(|_| OwnerConnectionError::Storage)?;
    }
    Ok(result)
}

const EMAIL_OBSERVATION_DOMAIN: &str = "crm-email-observation-v1";

pub(crate) async fn encrypt_email_observation(
    env: &Env,
    tenant: &str,
    account: &str,
    message_key: &str,
    payload: &str,
) -> Result<(Vec<u8>, Vec<u8>, u32), OwnerConnectionError> {
    let key = message_key_for(
        env,
        tenant,
        account,
        MESSAGE_KEY_VERSION,
        EMAIL_OBSERVATION_DOMAIN,
    )
    .await?;
    let nonce = random_nonce()?;
    let aad = format!("{EMAIL_OBSERVATION_DOMAIN}\0{tenant}\0{account}\0{message_key}");
    let ciphertext = aes_gcm_encrypt(&key, &nonce, aad.as_bytes(), payload.as_bytes()).await?;
    Ok((ciphertext, nonce.to_vec(), MESSAGE_KEY_VERSION))
}

pub(crate) async fn decrypt_email_observation(
    env: &Env,
    tenant: &str,
    account: &str,
    message_key: &str,
    version: u32,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    let key = message_key_for(env, tenant, account, version, EMAIL_OBSERVATION_DOMAIN).await?;
    let aad = format!("{EMAIL_OBSERVATION_DOMAIN}\0{tenant}\0{account}\0{message_key}");
    aes_gcm_decrypt(&key, nonce, aad.as_bytes(), ciphertext).await
}

pub(crate) async fn email_observation_fingerprint(
    env: &Env,
    tenant: &str,
    account: &str,
    kind: &str,
    value: &str,
) -> Result<String, OwnerConnectionError> {
    use std::fmt::Write as _;
    let key = message_key_for(
        env,
        tenant,
        account,
        MESSAGE_KEY_VERSION,
        "crm-email-observation-index-v1",
    )
    .await?;
    let payload = Zeroizing::new(format!("{kind}\0{value}"));
    let hash = hmac_sha256(key.as_ref(), payload.as_bytes());
    let mut result = String::with_capacity(64);
    for byte in hash {
        write!(&mut result, "{byte:02x}").map_err(|_| OwnerConnectionError::Storage)?;
    }
    Ok(result)
}

// Web Chat reuses the established protected root with distinct derivation
// and entry-bound AAD. Neither transcript bodies nor unkeyed text hashes
// are written to D1, diagnostic output or audit.
const WEB_CHAT_BODY_DOMAIN: &str = "crm-web-chat-body-v1";

pub(crate) async fn encrypt_web_chat_body(
    env: &Env,
    tenant: &str,
    source: &str,
    entry: &str,
    text: &str,
) -> Result<(Vec<u8>, Vec<u8>, u32), OwnerConnectionError> {
    let key = message_key_for(
        env,
        tenant,
        source,
        MESSAGE_KEY_VERSION,
        WEB_CHAT_BODY_DOMAIN,
    )
    .await?;
    let nonce = random_nonce()?;
    let aad = format!("{WEB_CHAT_BODY_DOMAIN}\0{tenant}\0{source}\0{entry}");
    let ciphertext = aes_gcm_encrypt(&key, &nonce, aad.as_bytes(), text.as_bytes()).await?;
    Ok((ciphertext, nonce.to_vec(), MESSAGE_KEY_VERSION))
}

pub(crate) async fn decrypt_web_chat_body(
    env: &Env,
    tenant: &str,
    source: &str,
    entry: &str,
    version: u32,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    let key = message_key_for(env, tenant, source, version, WEB_CHAT_BODY_DOMAIN).await?;
    let aad = format!("{WEB_CHAT_BODY_DOMAIN}\0{tenant}\0{source}\0{entry}");
    aes_gcm_decrypt(&key, nonce, aad.as_bytes(), ciphertext).await
}

pub(crate) async fn web_chat_digest(
    env: &Env,
    tenant: &str,
    source: &str,
    fields: &[&str],
) -> Result<String, OwnerConnectionError> {
    use std::fmt::Write as _;
    let key = message_key_for(
        env,
        tenant,
        source,
        MESSAGE_KEY_VERSION,
        "crm-web-chat-event-v1",
    )
    .await?;
    let mut data = Zeroizing::new(Vec::new());
    for field in fields {
        data.extend_from_slice(&(field.len() as u64).to_be_bytes());
        data.extend_from_slice(field.as_bytes());
    }
    let mut output = String::with_capacity(64);
    for byte in hmac_sha256(key.as_ref(), &data) {
        write!(&mut output, "{byte:02x}").map_err(|_| OwnerConnectionError::Storage)?;
    }
    Ok(output)
}

const PHONE_BODY_DOMAIN: &str = "crm-phone-channel-body-v1";

pub(crate) async fn encrypt_phone_body(
    env: &Env,
    tenant: &str,
    source: &str,
    entry: &str,
    text: &str,
) -> Result<(Vec<u8>, Vec<u8>, u32), OwnerConnectionError> {
    let key = message_key_for(env, tenant, source, MESSAGE_KEY_VERSION, PHONE_BODY_DOMAIN).await?;
    let nonce = random_nonce()?;
    let aad = format!("{PHONE_BODY_DOMAIN}\0{tenant}\0{source}\0{entry}");
    let ciphertext = aes_gcm_encrypt(&key, &nonce, aad.as_bytes(), text.as_bytes()).await?;
    Ok((ciphertext, nonce.to_vec(), MESSAGE_KEY_VERSION))
}

pub(crate) async fn decrypt_phone_body(
    env: &Env,
    tenant: &str,
    source: &str,
    entry: &str,
    version: u32,
    nonce: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<String>, OwnerConnectionError> {
    let key = message_key_for(env, tenant, source, version, PHONE_BODY_DOMAIN).await?;
    let aad = format!("{PHONE_BODY_DOMAIN}\0{tenant}\0{source}\0{entry}");
    aes_gcm_decrypt(&key, nonce, aad.as_bytes(), ciphertext).await
}

pub(crate) async fn phone_digest(
    env: &Env,
    tenant: &str,
    source: &str,
    fields: &[&str],
) -> Result<String, OwnerConnectionError> {
    use std::fmt::Write as _;
    let key = message_key_for(
        env,
        tenant,
        source,
        MESSAGE_KEY_VERSION,
        "crm-phone-channel-event-v1",
    )
    .await?;
    let mut data = Zeroizing::new(Vec::new());
    for field in fields {
        data.extend_from_slice(&(field.len() as u64).to_be_bytes());
        data.extend_from_slice(field.as_bytes());
    }
    let mut output = String::with_capacity(64);
    for byte in hmac_sha256(key.as_ref(), &data) {
        write!(&mut output, "{byte:02x}").map_err(|_| OwnerConnectionError::Storage)?;
    }
    Ok(output)
}

pub(crate) fn stable_id(prefix: &str, parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    format!("{prefix}-{:x}", hash.finalize())
}

/// The exact committed enqueue receipt, independent of subsequent delivery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedReply {
    pub outbox_id: String,
    pub receipt: super::telegram_accounts::Confirmation,
}

#[derive(Deserialize)]
struct QueueReceiptRow {
    outbox_id: String,
    digest: String,
    actor_identity: String,
    conversation_id: String,
    original_request_id: String,
    version: String,
}

fn validate_reply_input(key: &str, text: &str) -> Result<(), OwnerConnectionError> {
    if !(8..=120).contains(&key.len())
        || !key.bytes().all(|byte| byte.is_ascii_graphic())
        || text.trim().is_empty()
        || text.chars().count() > 4096
    {
        return Err(OwnerConnectionError::InvalidInput);
    }
    Ok(())
}

fn reply_fingerprint(key: &[u8], fields: &[&str]) -> [u8; 32] {
    let mut payload = Zeroizing::new(b"crm-telegram-queue-reply-v1".to_vec());
    for field in fields {
        payload.extend_from_slice(&(field.len() as u64).to_be_bytes());
        payload.extend_from_slice(field.as_bytes());
    }
    hmac_sha256(key, &payload)
}

async fn queue_receipt(
    db: &D1Database,
    actor: &Actor,
    conversation_id: &str,
    key: &str,
    digest: &str,
    request_id: &str,
) -> Result<Option<QueuedReply>, OwnerConnectionError> {
    let row = bind(
        db,
        "SELECT o.outbox_id,hex(r.payload_digest) AS digest,o.actor_identity,o.conversation_id,\
         r.original_request_id,CAST(r.resource_version AS TEXT) AS version \
         FROM crm_telegram_mutation_receipts r JOIN crm_telegram_outbox o \
         ON o.tenant=r.tenant AND o.outbox_id=r.resource_id \
         WHERE r.tenant=? AND r.operation='outbox.queue_reply' AND r.idempotency_key=?",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(key)],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<QueueReceiptRow>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    row.map(|row| {
        if row.actor_identity != actor.identity
            || row.conversation_id != conversation_id
            || row.digest != digest
        {
            return Err(OwnerConnectionError::VersionConflict);
        }
        Ok(QueuedReply {
            outbox_id: row.outbox_id,
            receipt: super::telegram_accounts::Confirmation {
                version: row
                    .version
                    .parse()
                    .map_err(|_| OwnerConnectionError::Storage)?,
                replayed: row.original_request_id != request_id,
                original_request_id: row.original_request_id,
            },
        })
    })
    .transpose()
}

#[derive(Deserialize)]
struct SupportScope {
    party_id: String,
    contact_point_id: Option<String>,
}

// Fence only Consent records of Parties linked to this provider peer and
// the peer's conversation versions. Unrelated customers must not invalidate
// an ordinary reply. The canonical Consent evaluator remains the authority.
const SUPPORT_POLICY_REVISION: &str = "SELECT json_array(\
    (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM (\
      SELECT id,version FROM crm_consent_records WHERE tenant=c.tenant \
      AND party_id IN (SELECT party_id FROM crm_telegram_conversations \
        WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) \
      ORDER BY id)),\
    (SELECT json_group_array(json_array(conversation_id,CAST(version AS TEXT))) FROM (\
      SELECT conversation_id,version FROM crm_telegram_conversations \
      WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id ORDER BY conversation_id)),\
    (SELECT json_group_array(json(revision)) FROM (SELECT revision FROM crm_contact_support_revision p \
      WHERE p.tenant=c.tenant AND p.channel='telegram' AND p.party_id IN \
      (SELECT party_id FROM crm_telegram_conversations WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) \
      ORDER BY p.party_id)))";

#[derive(Deserialize)]
struct SupportRevision {
    revision: String,
}

async fn support_policy_revision(
    db: &D1Database,
    tenant: &str,
    conversation_id: &str,
) -> Result<String, OwnerConnectionError> {
    let sql = format!(
        "SELECT ({SUPPORT_POLICY_REVISION}) AS revision FROM crm_telegram_conversations c \
         WHERE c.tenant=? AND c.conversation_id=?"
    );
    let row = bind(
        db,
        &sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(conversation_id),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<SupportRevision>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)?;
    Ok(row.revision)
}

/// One provider identity is stable across working accounts within a tenant.
/// Read all known links, including links on other accounts, and ask the
/// existing Consent owner for each applicable scope. Never infer identity
/// from a username or treat support permission as marketing consent.
async fn require_support_policy(
    db: &D1Database,
    tenant: &str,
    peer_user_id: &str,
    conversation_id: &str,
) -> Result<String, OwnerConnectionError> {
    let before = support_policy_revision(db, tenant, conversation_id).await?;
    let identity = [JsValue::from_str(tenant), JsValue::from_str(peer_user_id)];
    let suppressed = bind(
        db,
        "SELECT conversation_id FROM crm_telegram_conversations \
         WHERE tenant=? AND peer_user_id=CAST(? AS INTEGER) AND status='suppressed' LIMIT 1",
        &identity,
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<serde_json::Value>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if suppressed.is_some() {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let scopes = bind(
        db,
        "SELECT DISTINCT party_id,contact_point_id FROM crm_telegram_conversations \
         WHERE tenant=? AND peer_user_id=CAST(? AS INTEGER) AND party_id IS NOT NULL",
        &identity,
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<SupportScope>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    for scope in scopes {
        let decision = super::consents::evaluate_typed(
            super::consents::ScopeInput {
                party_id: scope.party_id.clone(),
                contact_point_id: scope.contact_point_id,
                purpose: "customer_support".to_owned(),
                channel: super::consents::ChannelInput::Messaging,
            },
            db,
            tenant,
        )
        .await
        .map_err(|_| OwnerConnectionError::Storage)?
        .map_err(|_| OwnerConnectionError::NotAuthorized)?;
        if !matches!(
            decision.reason,
            crm_consents::CommunicationAuthorizationReason::ActiveGrant
                | crm_consents::CommunicationAuthorizationReason::NoApplicableGrant
        ) {
            return Err(OwnerConnectionError::NotAuthorized);
        }
        super::communication_preferences::check_support(
            db,
            tenant,
            &scope.party_id,
            super::communication_preferences::Channel::Telegram,
        )
        .await
        .map_err(|e| match e {
            super::communication_preferences::SupportError::Blocked(code) => {
                OwnerConnectionError::PreferenceRestricted(code)
            }
            super::communication_preferences::SupportError::Storage => {
                OwnerConnectionError::Storage
            }
        })?;
    }
    if before != support_policy_revision(db, tenant, conversation_id).await? {
        return Err(OwnerConnectionError::VersionConflict);
    }
    Ok(before)
}

#[derive(Deserialize)]
struct ReplyRecoveryReceipt {
    original_request_id: String,
    version: String,
}

/// Read-only recovery: no message body or tenant identity is supplied by the
/// browser. The original actor and current READ grant must both match.
pub(crate) async fn recover_reply_receipt(
    env: &Env,
    actor: &Actor,
    conversation_id: &crm_communications::ConversationId,
    key: &str,
) -> Result<Option<super::telegram_accounts::Confirmation>, OwnerConnectionError> {
    validate_reply_input(key, "receipt")?;
    super::telegram_inbox::get_conversation(env, actor, conversation_id).await?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let access = super::telegram_accounts::read_grant_exists("?");
    let sql = format!(
        "SELECT r.original_request_id,CAST(r.resource_version AS TEXT) AS version \
         FROM crm_telegram_mutation_receipts r JOIN crm_telegram_outbox o \
           ON o.tenant=r.tenant AND o.outbox_id=r.resource_id \
         JOIN crm_telegram_accounts a ON a.tenant=o.tenant AND a.account_id=o.account_id \
         WHERE r.tenant=? AND r.operation='outbox.queue_reply' AND r.idempotency_key=? \
         AND o.conversation_id=? AND o.actor_identity=? AND {access}"
    );
    let row = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(key),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<ReplyRecoveryReceipt>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    row.map(|row| {
        Ok(super::telegram_accounts::Confirmation {
            version: row
                .version
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
            original_request_id: row.original_request_id,
            replayed: true,
        })
    })
    .transpose()
}

pub(crate) async fn can_reply(
    env: &Env,
    actor: &Actor,
    item: &super::telegram_inbox::ConversationView,
) -> Result<bool, OwnerConnectionError> {
    if item.status != crm_communications::ConversationStatus::Open
        || !account_access(env, actor, &item.account_id).await?.reply
    {
        return Ok(false);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let permit = bind(
        &db,
        "SELECT permit_id FROM crm_telegram_reply_permits WHERE tenant=? AND conversation_id=? \
         AND status='active' AND purpose='customer_support' AND issued_at<=CAST(? AS INTEGER) LIMIT 1",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&item.conversation_id),
            JsValue::from_str(&now_nanos().to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<serde_json::Value>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if permit.is_none() {
        return Ok(false);
    }
    match require_support_policy(
        &db,
        &actor.tenant,
        &item.peer_user_id,
        &item.conversation_id,
    )
    .await
    {
        Ok(_) => Ok(true),
        Err(
            OwnerConnectionError::NotAuthorized | OwnerConnectionError::PreferenceRestricted(_),
        ) => Ok(false),
        Err(error) => Err(error),
    }
}

/// The enqueue owner is shared by the generated Connect boundary.
/// The existing D1 receipt trigger commits intent, receipt and audit together.
pub async fn queue_reply(
    env: &Env,
    actor: &Actor,
    conversation_id: &crm_communications::ConversationId,
    idempotency_key: &str,
    text: &str,
    request_id: &str,
) -> Result<QueuedReply, OwnerConnectionError> {
    validate_reply_input(idempotency_key, text)?;
    if request_id.trim().is_empty() {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let conversation = super::telegram_inbox::get_conversation(env, actor, conversation_id).await?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let secret = message_key(
        env,
        &actor.tenant,
        &conversation.account_id,
        MESSAGE_KEY_VERSION,
    )
    .await?;
    let fingerprint = reply_fingerprint(
        secret.as_ref(),
        &[
            &actor.tenant,
            &actor.identity,
            &conversation.account_id,
            conversation_id.as_str(),
            idempotency_key,
            text,
        ],
    );
    let digest: String = fingerprint
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect();
    if let Some(receipt) = queue_receipt(
        &db,
        actor,
        conversation_id.as_str(),
        idempotency_key,
        &digest,
        request_id,
    )
    .await?
    {
        return Ok(receipt);
    }
    let policy_revision = require_support_policy(
        &db,
        &actor.tenant,
        &conversation.peer_user_id,
        conversation_id.as_str(),
    )
    .await?;
    let (ciphertext, nonce, key_version) = encrypt_message(
        env,
        &actor.tenant,
        &conversation.account_id,
        conversation_id.as_str(),
        text,
    )
    .await?;
    let random_bytes = random_nonce()?;
    let mut random_id = i64::from_be_bytes(
        random_bytes[..8]
            .try_into()
            .map_err(|_| OwnerConnectionError::Storage)?,
    );
    if random_id == 0 {
        random_id = 1;
    }
    let outbox_id = stable_id("telegram-outbox", &[&actor.tenant, idempotency_key]);
    let now = now_nanos().to_string();
    let grant = super::telegram_accounts::LIVE_GRANT_PREDICATE;
    let sql = format!(
        "INSERT INTO crm_telegram_outbox (tenant,outbox_id,account_id,conversation_id,\
         reply_permit_id,reply_grant_id,reply_grant_version,reply_team_version,\
         session_generation,idempotency_key,random_id,payload_digest,body_ciphertext,\
         body_nonce,encryption_key_version,actor_identity,actor_membership_version,\
         state,created_at,updated_at,request_id) \
         SELECT c.tenant,?,c.account_id,c.conversation_id,p.permit_id,g.grant_id,g.version,\
         CASE WHEN g.subject_kind='team' THEN tm.version ELSE NULL END,\
         a.session_generation,?,CAST(? AS INTEGER),?,?,?,?,u.email,u.version,\
         'queued',CAST(? AS INTEGER),CAST(? AS INTEGER),? \
         FROM crm_telegram_conversations c \
         JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id \
         JOIN crm_telegram_reply_permits p ON p.tenant=c.tenant AND p.conversation_id=c.conversation_id \
         JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id \
         JOIN crm_users u ON u.tenant_id=c.tenant AND u.email=? AND u.active=1 \
         LEFT JOIN crm_access_teams tm ON tm.tenant=c.tenant AND tm.id=g.subject_id \
         AND g.subject_kind='team' \
         WHERE c.tenant=? AND c.conversation_id=? AND c.version=CAST(? AS INTEGER) \
         AND c.status='open' AND a.status='active' AND g.permission='reply' \
         AND p.status='active' AND p.issued_at<=CAST(? AS INTEGER) AND {grant} \
         AND u.email NOT LIKE 'service:%' \
         AND ({SUPPORT_POLICY_REVISION})=? \
         ORDER BY CASE g.subject_kind WHEN 'employee' THEN 0 ELSE 1 END,g.grant_id,p.permit_id LIMIT 1"
    );
    let result = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&outbox_id),
            JsValue::from_str(idempotency_key),
            JsValue::from_str(&random_id.to_string()),
            Uint8Array::from(fingerprint.as_slice()).buffer().into(),
            Uint8Array::from(ciphertext.as_slice()).buffer().into(),
            Uint8Array::from(nonce.as_slice()).buffer().into(),
            JsValue::from_f64(f64::from(key_version)),
            JsValue::from_str(&now),
            JsValue::from_str(&now),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(&conversation.version),
            JsValue::from_str(&now),
            JsValue::from_str(&policy_revision),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await;
    let inserted = result
        .as_ref()
        .is_ok_and(|value| value.meta().ok().flatten().and_then(|meta| meta.changes) == Some(1));
    // The response can be lost after the D1 commit, and concurrent duplicate
    // requests may race. Only the exact immutable receipt proves success.
    // Its original request ID, not D1 change-count metadata, identifies the
    // initial commit even if the write acknowledgement was lost.
    if let Some(receipt) = queue_receipt(
        &db,
        actor,
        conversation_id.as_str(),
        idempotency_key,
        &digest,
        request_id,
    )
    .await?
    {
        return Ok(receipt);
    }
    if result.is_err() || inserted {
        return Err(OwnerConnectionError::CommitUnconfirmed);
    }
    Err(OwnerConnectionError::NotAuthorized)
}

async fn ensure_sync_state(
    db: &D1Database,
    tenant: &str,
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
            JsValue::from_str(tenant),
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
    tenant: &str,
    account: &AccountSnapshot,
) -> Result<SyncStateRow, OwnerConnectionError> {
    bind(
        db,
        "SELECT CAST(message_cursor_revision AS TEXT) AS message_cursor_revision,\
         CAST(message_cursor_peer_user_id AS TEXT) AS message_cursor_peer_user_id,\
         CAST(message_cursor_message_id AS TEXT) AS message_cursor_message_id,\
         CAST(recovery_retry_at AS TEXT) AS recovery_retry_at,\
         status,CAST(version AS TEXT) AS version FROM crm_telegram_sync_state \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(tenant),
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

fn cursor_from_state(state: &SyncStateRow) -> Result<Option<MessageCursor>, OwnerConnectionError> {
    match (
        state.message_cursor_revision.as_deref(),
        state.message_cursor_peer_user_id.as_deref(),
        state.message_cursor_message_id.as_deref(),
    ) {
        (None, None, None) => Ok(None),
        (Some(revision), Some(peer_user_id), Some(message_id)) => Ok(Some(MessageCursor {
            revision: revision
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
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

fn validate_page_cursor(
    previous: Option<MessageCursor>,
    items: &[RuntimeMessage],
    next: Option<MessageCursor>,
    has_more: bool,
    revision: u64,
) -> Result<(), OwnerConnectionError> {
    let invalid = || Err(OwnerConnectionError::InvalidState);
    if items.len() > usize::from(MESSAGE_PAGE_SIZE)
        || previous.is_some_and(|cursor| cursor.revision > revision)
    {
        return invalid();
    }
    match (items.last(), next) {
        (None, None) if !has_more => Ok(()),
        (Some(last), Some(next)) => {
            let key =
                |cursor: MessageCursor| (cursor.revision, cursor.peer_user_id, cursor.message_id);
            if next.revision == 0
                || next.revision > revision
                || next.peer_user_id != last.peer_user_id
                || next.message_id != last.message_id
                || previous.is_some_and(|cursor| key(next) <= key(cursor))
            {
                return invalid();
            }
            Ok(())
        }
        _ => invalid(),
    }
}

async fn persist_sync_cursor(
    db: &D1Database,
    tenant: &str,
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
            JsValue::from_str(tenant),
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
    tenant: &str,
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
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&state.version),
            JsValue::from_str(tenant),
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
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(current_account_status),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&account.version),
            JsValue::from_str(tenant),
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
    tenant: &str,
    account: &AccountSnapshot,
    mut message: RuntimeMessage,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    if message.sent_at <= 0 {
        return Err(OwnerConnectionError::InvalidState);
    }
    let observation = crm_communications::TelegramObservationKey::try_new(
        tenant,
        &account.account_id,
        message.peer_user_id,
        i64::from(message.message_id),
    )
    .map_err(|_| OwnerConnectionError::InvalidState)?;
    let peer = observation.peer().get().to_string();
    let provider_message_id = observation.provider_message_id().to_string();
    let conversation_id = stable_id(
        "telegram-conversation",
        &[
            observation.tenant().as_str(),
            observation.account().as_str(),
            &peer,
        ],
    );
    let outbox = bind(
        db,
        "SELECT outbox_id,actor_identity,CAST(actor_membership_version AS TEXT) AS actor_membership_version,\
         reply_permit_id,body_ciphertext,body_nonce,encryption_key_version,request_id \
         FROM crm_telegram_outbox WHERE tenant=? AND account_id=? AND conversation_id=? \
         AND provider_message_id=? AND state='accepted_by_telegram' AND ?=1",
        &[
            JsValue::from_str(tenant),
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
    use crate::telegram_runtime_contract::RuntimeMediaKind;
    let media_kind = if message.deleted {
        None
    } else {
        message.media_kind.map(|kind| match kind {
            RuntimeMediaKind::Photo => "photo",
            RuntimeMediaKind::Document => "document",
            RuntimeMediaKind::Unsupported => "unsupported",
        })
    };
    let attachment = message.attachment.take();
    if attachment
        .as_ref()
        .is_some_and(|metadata| message.deleted || !metadata.valid_for(message.media_kind))
    {
        return Err(OwnerConnectionError::InvalidState);
    }
    let attachment = attachment.as_ref();
    let media_source_id = attachment.map(|value| value.source_id.as_str());
    let media_type = attachment.and_then(|value| value.media_type.as_deref());
    let media_size = attachment.and_then(|value| value.size_bytes.as_deref());
    let text = message
        .text
        .take()
        .or_else(|| media_kind.map(|_| String::new()))
        .map(Zeroizing::new);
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
            &[tenant, &account.account_id, &peer, &provider_message_id],
        );
        let encrypted = if message.deleted {
            None
        } else if let Some(text) = text.as_deref() {
            Some(encrypt_message(env, tenant, &account.account_id, &conversation_id, text).await?)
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
        let (ciphertext, nonce, version) =
            encrypt_message(env, tenant, &account.account_id, &conversation_id, text).await?;
        (Some(ciphertext), Some(nonce), Some(version))
    } else {
        (body_ciphertext, body_nonce, key_version)
    };
    let existing = bind(
        db,
        "SELECT message_id,state,CAST(edited_at AS TEXT) AS edited_at,CAST(version AS TEXT) AS version \
         FROM crm_telegram_messages WHERE tenant=? AND conversation_id=? AND provider_message_id=?",
        &[
            JsValue::from_str(tenant),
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
        "INSERT INTO crm_telegram_conversations \
         (tenant,conversation_id,account_id,peer_user_id,status,unread_count,last_action,version,\
          created_at,updated_at,created_by,updated_by,created_request_id,updated_request_id) \
         SELECT ?,?,?,CAST(? AS INTEGER),'open',0,'create',1,CAST(? AS INTEGER),CAST(? AS INTEGER),\
          'service:telegram-runtime','service:telegram-runtime',?,? \
         WHERE EXISTS (SELECT 1 FROM crm_telegram_accounts a \
          WHERE a.tenant=? AND a.account_id=? AND a.session_generation=CAST(? AS INTEGER) \
          AND a.status IN ('active','sync_gap')) \
         ON CONFLICT(tenant,conversation_id) DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&conversation_id),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&peer),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(request_id),
            JsValue::from_str(request_id),
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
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
                  body_ciphertext,body_nonce,encryption_key_version,version,recorded_at,recorded_by,request_id,media_kind,media_source_id,media_type,media_size_bytes,intake_contact_version,intake_session_generation,intake_grant_pin) \
                 SELECT ?,?,?, ?,CAST(? AS INTEGER),?,?,?,?,?, ?,CAST(? AS INTEGER),CAST(? AS INTEGER),CAST(? AS INTEGER),\
                  ?,?,CAST(? AS INTEGER),1,CAST(? AS INTEGER),?,?,?,?,?,CAST(? AS INTEGER),(SELECT contact_version FROM crm_telegram_intake_grant_authority WHERE tenant=? AND account_id=? AND conversation_id=? AND peer_user_id=CAST(? AS INTEGER) AND ?=1 ORDER BY grant_pin LIMIT 1), (SELECT session_generation FROM crm_telegram_intake_grant_authority WHERE tenant=? AND account_id=? AND conversation_id=? AND peer_user_id=CAST(? AS INTEGER) AND ?=1 ORDER BY grant_pin LIMIT 1), (SELECT grant_pin FROM crm_telegram_intake_grant_authority WHERE tenant=? AND account_id=? AND conversation_id=? AND peer_user_id=CAST(? AS INTEGER) AND ?=1 ORDER BY grant_pin LIMIT 1) \
                 WHERE EXISTS (SELECT 1 FROM crm_telegram_accounts a \
                   WHERE a.tenant=? AND a.account_id=? AND a.session_generation=CAST(? AS INTEGER) \
                   AND a.status IN ('active','sync_gap'))",
                &[
                    JsValue::from_str(tenant),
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
                    media_kind.map_or(JsValue::NULL, JsValue::from_str),
                    media_source_id.map_or(JsValue::NULL, JsValue::from_str),
                    media_type.map_or(JsValue::NULL, JsValue::from_str),
                    media_size.map_or(JsValue::NULL, JsValue::from_str),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&conversation_id),
                    JsValue::from_str(sender),
                    JsValue::from_f64(if !message.outgoing && !message.deleted { 1.0 } else { 0.0 }),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&conversation_id),
                    JsValue::from_str(sender),
                    JsValue::from_f64(if !message.outgoing && !message.deleted { 1.0 } else { 0.0 }),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&conversation_id),
                    JsValue::from_str(sender),
                    JsValue::from_f64(if !message.outgoing && !message.deleted { 1.0 } else { 0.0 }),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&account.generation),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            let update_conversation = bind(
                db,
                "UPDATE crm_telegram_conversations SET \
                 last_message_at=CASE WHEN last_message_at IS NULL OR last_message_at<CAST(?1 AS INTEGER) THEN CAST(?1 AS INTEGER) ELSE last_message_at END,\
                 last_message_id=CASE WHEN last_message_at IS NULL OR last_message_at<CAST(?1 AS INTEGER) OR (last_message_at=CAST(?1 AS INTEGER) AND (last_message_id IS NULL OR last_message_id<?2)) THEN ?2 ELSE last_message_id END,\
                 unread_count=unread_count+?,last_action='inbound_update',version=version+1,\
                 updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by='service:telegram-runtime',updated_request_id=? \
                 WHERE tenant=? AND conversation_id=? AND changes()=1",
                &[
                    JsValue::from_str(&occurred_at.to_string()),
                    JsValue::from_str(&message_id),
                    JsValue::from_f64(if message.outgoing || message.deleted { 0.0 } else { 1.0 }),
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(&stored_request_id),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&conversation_id),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            let results = db
                .batch(vec![created, insert, update_conversation])
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
            if results.len() != 3 {
                return storage_error();
            }
            require_one_change(&results[1])?;
            require_one_change(&results[2])?;
        }
        Some(existing) if message.deleted && existing.state != "tombstoned" => {
            let update = bind(
                db,
                "UPDATE crm_telegram_messages SET state='tombstoned',body_ciphertext=NULL,body_nonce=NULL,media_kind=NULL,\
                 media_source_id=NULL,media_type=NULL,media_size_bytes=NULL,encryption_key_version=NULL,deleted_at=CAST(? AS INTEGER),version=version+1,\
                 updated_by='service:telegram-runtime',update_request_id=? \
                 WHERE tenant=? AND message_id=? AND version=CAST(? AS INTEGER) AND state<>'tombstoned' \
                 AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
                   WHERE a.tenant=? AND a.account_id=? AND a.session_generation=CAST(? AS INTEGER) \
                   AND a.status IN ('active','sync_gap'))",
                &[
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(request_id),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&existing.message_id),
                    JsValue::from_str(&existing.version),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&account.generation),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            let result = update
                .run()
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
            require_one_change(&result)?;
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
                    encrypt_message(env, tenant, &account.account_id, &conversation_id, text)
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
                "UPDATE crm_telegram_messages SET state='edited',body_ciphertext=?,body_nonce=?,media_kind=?,\
                 media_source_id=?,media_type=?,media_size_bytes=CAST(? AS INTEGER),encryption_key_version=CAST(? AS INTEGER),edited_at=CAST(? AS INTEGER),version=version+1,\
                 updated_by='service:telegram-runtime',update_request_id=? \
                 WHERE tenant=? AND message_id=? AND version=CAST(? AS INTEGER) AND state<>'tombstoned' \
                 AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
                   WHERE a.tenant=? AND a.account_id=? AND a.session_generation=CAST(? AS INTEGER) \
                   AND a.status IN ('active','sync_gap'))",
                &[
                    ciphertext.map_or(JsValue::NULL, |value| Uint8Array::from(value.as_slice()).buffer().into()),
                    nonce.map_or(JsValue::NULL, |value| Uint8Array::from(value.as_slice()).buffer().into()),
                    media_kind.map_or(JsValue::NULL, JsValue::from_str),
                    media_source_id.map_or(JsValue::NULL, JsValue::from_str),
                    media_type.map_or(JsValue::NULL, JsValue::from_str),
                    media_size.map_or(JsValue::NULL, JsValue::from_str),
                    version.map_or(JsValue::NULL, |value| JsValue::from_f64(f64::from(value))),
                    JsValue::from_str(&edited_at.unwrap_or(now).to_string()),
                    JsValue::from_str(request_id),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&existing.message_id),
                    JsValue::from_str(&existing.version),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&account.generation),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?;
            let result = update
                .run()
                .await
                .map_err(|_| OwnerConnectionError::Storage)?;
            require_one_change(&result)?;
        }
        _ => {}
    }
    Ok(())
}

fn require_one_change(result: &worker::D1Result) -> Result<(), OwnerConnectionError> {
    if result
        .meta()
        .map_err(|_| OwnerConnectionError::Storage)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default()
        != 1
    {
        return Err(OwnerConnectionError::VersionConflict);
    }
    Ok(())
}

async fn claim_sync(
    db: &D1Database,
    tenant: &str,
    account: &AccountSnapshot,
    state: &SyncStateRow,
    scheduled_at: i64,
) -> Result<bool, OwnerConnectionError> {
    let result = bind(
        db,
        "UPDATE crm_telegram_sync_state SET last_attempted_at=MAX(last_attempted_at,CAST(? AS INTEGER)),\
         recovery_retry_at=CASE WHEN recovery_retry_at<=CAST(? AS INTEGER) THEN NULL ELSE recovery_retry_at END,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),version=version+1 \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND version=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&scheduled_at.to_string()),
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&state.version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(result
        .meta()
        .map_err(|_| OwnerConnectionError::Storage)?
        .and_then(|meta| meta.changes)
        .unwrap_or_default()
        == 1)
}

const OUTBOX_LEASE_NANOS: i64 = 120_000_000_000;

#[derive(Deserialize)]
struct DispatchIntent {
    outbox_id: String,
    conversation_id: String,
    peer_user_id: String,
    inbound_message_id: String,
    random_id: String,
    version: String,
    body_ciphertext: Vec<u8>,
    body_nonce: Vec<u8>,
    encryption_key_version: u32,
}

#[derive(Deserialize)]
struct UncertainIntent {
    outbox_id: String,
    random_id: String,
    version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DispatchResult {
    Accepted(i32),
    Unknown,
    Held(FailureCode),
    FloodWait(u32),
}

fn classify_dispatch_result(result: &ControlResult, expected: i64) -> DispatchResult {
    match result {
        ControlResult::SendOutcome { random_id, outcome }
        | ControlResult::ReplyOutcome {
            random_id,
            outcome: Some(outcome),
        } if *random_id == expected => match outcome {
            RuntimeSendOutcome::Accepted { message_id } if *message_id > 0 => {
                DispatchResult::Accepted(*message_id)
            }
            RuntimeSendOutcome::Held {
                code: FailureCode::FloodWait,
                retry_after_seconds: Some(seconds),
            } => DispatchResult::FloodWait(*seconds),
            RuntimeSendOutcome::Held { code, .. } => DispatchResult::Held(*code),
            _ => DispatchResult::Unknown,
        },
        _ => DispatchResult::Unknown,
    }
}

async fn finish_dispatch(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    generation: &str,
    outbox_id: &str,
    outcome: DispatchResult,
    expected_version: Option<&str>,
) -> Result<(), OwnerConnectionError> {
    let now = now_nanos();
    let (state, provider_id, error, retry_after) = match outcome {
        DispatchResult::Accepted(id) => (
            "accepted_by_telegram",
            JsValue::from_str(&id.to_string()),
            JsValue::NULL,
            JsValue::NULL,
        ),
        DispatchResult::Unknown => (
            "unknown",
            JsValue::NULL,
            JsValue::from_str("provider_outcome_unknown"),
            JsValue::NULL,
        ),
        DispatchResult::FloodWait(seconds) => (
            "retry_scheduled",
            JsValue::NULL,
            JsValue::from_str("flood_wait"),
            JsValue::from_str(
                &now.checked_add(i64::from(seconds) * 1_000_000_000)
                    .and_then(|value| {
                        // A zero remaining hold is already elapsed. D1 requires
                        // retry_after to be strictly later than updated_at.
                        value.checked_add(if seconds == 0 { 1 } else { 1_000_000_000 })
                    })
                    .ok_or(OwnerConnectionError::Storage)?
                    .to_string(),
            ),
        ),
        DispatchResult::Held(code) => (
            "failed",
            JsValue::NULL,
            JsValue::from_str(match code {
                FailureCode::FloodWait => "flood_wait",
                FailureCode::PeerFlood => "peer_flood",
                FailureCode::ReauthRequired => "reauth_required",
                _ => "provider_held",
            }),
            JsValue::NULL,
        ),
    };
    // Only exact, confirmed FloodWait may exhaust the retry budget. An
    // unknown remains unknown even at the last fence; reconciliation is
    // still allowed. Read the durable budget in the transition itself.
    bind(
        db,
        "WITH exhausted(value) AS (SELECT count(*)>=5 FROM crm_telegram_dispatch_attempts \
           WHERE tenant=?6 AND outbox_id=?9) \
         UPDATE crm_telegram_outbox SET \
         state=CASE WHEN ?1='retry_scheduled' AND (SELECT value FROM exhausted) THEN 'failed' ELSE ?1 END,\
         provider_message_id=CAST(?2 AS INTEGER),\
         error_code=CASE WHEN ?1='retry_scheduled' AND (SELECT value FROM exhausted) THEN 'retry_exhausted' ELSE ?3 END,\
         lease_expires_at=NULL,\
         retry_after=CASE WHEN ?4 IS NULL OR (SELECT value FROM exhausted) THEN NULL ELSE MAX(CAST(?4 AS INTEGER),updated_at+2) END,\
         version=version+1,updated_at=MAX(updated_at+1,CAST(?5 AS INTEGER)) \
         WHERE tenant=?6 AND account_id=?7 AND session_generation=CAST(?8 AS INTEGER) \
         AND outbox_id=?9 AND (state='sending' OR (state='unknown' AND ?1 IN ('accepted_by_telegram','retry_scheduled','failed'))) \
         AND (?10 IS NULL OR version=CAST(?10 AS INTEGER))",
        &[
            JsValue::from_str(state),
            provider_id,
            error,
            retry_after,
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(generation),
            JsValue::from_str(outbox_id),
            expected_version.map_or(JsValue::NULL, JsValue::from_str),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(())
}

const ACCEPTED_REPLY_PAGE_LIMIT: usize = 100;

/// Require every offered receipt to have an exact D1 counterpart before
/// releasing it from the native journal or projecting message authorship.
fn validate_accepted_reply_page(
    offered: &[AcceptedReply],
    confirmed: &[AcceptedReply],
) -> Result<bool, OwnerConnectionError> {
    if offered.len() > ACCEPTED_REPLY_PAGE_LIMIT
        || offered.len() != confirmed.len()
        || !offered.iter().enumerate().all(|(index, receipt)| {
            receipt.random_id != 0
                && receipt.message_id > 0
                && !offered[..index]
                    .iter()
                    .any(|previous| previous.random_id == receipt.random_id)
                && confirmed.contains(receipt)
        })
    {
        return Err(OwnerConnectionError::InvalidState);
    }
    Ok(offered.len() == ACCEPTED_REPLY_PAGE_LIMIT)
}

/// Transfer only exact accepted outcomes already durably owned by D1.
/// A full page requires another bounded wake before message projection.
async fn reclaim_accepted_replies(
    db: &D1Database,
    runtime: &RuntimeClient,
    tenant: &str,
    account: &AccountSnapshot,
) -> Result<bool, OwnerConnectionError> {
    let offered = match runtime.list_accepted_replies(&sync_request_id()?).await? {
        ControlResult::AcceptedReplies { receipts } => receipts,
        ControlResult::Rejected { code, .. } => {
            return Err(OwnerConnectionError::RuntimeRejected(code));
        }
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    if offered.is_empty() {
        return Ok(false);
    }
    validate_accepted_reply_page(&offered, &offered)?;
    let encoded = serde_json::to_string(&offered).map_err(|_| OwnerConnectionError::Storage)?;
    // Commit exact provider receipts before projecting outgoing message bodies.
    // Never infer acceptance from the text, timestamp or peer alone.
    bind(
        db,
        "UPDATE crm_telegram_outbox AS o SET state='accepted_by_telegram',\
         provider_message_id=json_extract(j.value,'$.message_id'),\
         error_code=NULL,lease_expires_at=NULL,retry_after=NULL,version=o.version+1,\
         updated_at=MAX(o.updated_at+1,CAST(? AS INTEGER)) \
         FROM json_each(?) j \
         WHERE o.tenant=? AND o.account_id=? AND o.session_generation=CAST(? AS INTEGER) \
         AND o.random_id=CAST(json_extract(j.value,'$.random_id') AS INTEGER) \
         AND o.state IN ('sending','unknown')",
        &[
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&encoded),
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let confirmed = bind(
        db,
        "SELECT CAST(o.random_id AS TEXT) AS random_id,o.provider_message_id AS message_id \
         FROM crm_telegram_outbox o JOIN json_each(?) j \
           ON o.random_id=CAST(json_extract(j.value,'$.random_id') AS INTEGER) \
           AND o.provider_message_id=json_extract(j.value,'$.message_id') \
         WHERE o.tenant=? AND o.account_id=? AND o.session_generation=CAST(? AS INTEGER) \
           AND o.state='accepted_by_telegram'",
        &[
            JsValue::from_str(&encoded),
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<AcceptedReply>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let more = validate_accepted_reply_page(&offered, &confirmed)?;
    match runtime
        .acknowledge_replies(&sync_request_id()?, confirmed.clone())
        .await?
    {
        ControlResult::RepliesAcknowledged { receipts } if receipts == confirmed => Ok(more),
        ControlResult::Rejected { code, .. } => Err(OwnerConnectionError::RuntimeRejected(code)),
        _ => Err(OwnerConnectionError::InvalidState),
    }
}

async fn reconcile_dispatch(
    db: &D1Database,
    runtime: &RuntimeClient,
    tenant: &str,
    account: &AccountSnapshot,
) -> Result<Option<DispatchResult>, OwnerConnectionError> {
    // A process that disappeared after SENDING may already have written to
    // Telegram. Expiry never makes it eligible for another provider write.
    bind(
        db,
        "UPDATE crm_telegram_outbox SET state='unknown',lease_expires_at=NULL,\
         error_code='provider_outcome_unknown',version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND account_id=? AND state='sending' \
         AND lease_expires_at<=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&now_nanos().to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let pending = bind(
        db,
        "SELECT outbox_id,CAST(random_id AS TEXT) AS random_id,CAST(version AS TEXT) AS version FROM crm_telegram_outbox \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND state='unknown' ORDER BY created_at DESC,outbox_id DESC LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&account.account_id),
            JsValue::from_str(&account.generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<UncertainIntent>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(pending) = pending {
        let random_id = pending
            .random_id
            .parse::<i64>()
            .map_err(|_| OwnerConnectionError::Storage)?;
        let result = runtime
            .reply_outcome(&sync_request_id()?, random_id)
            .await?;
        let outcome = classify_dispatch_result(&result, random_id);
        if outcome != DispatchResult::Unknown {
            finish_dispatch(
                db,
                tenant,
                &account.account_id,
                &account.generation,
                &pending.outbox_id,
                outcome,
                Some(&pending.version),
            )
            .await?;
        }
        // Exact acceptances are transferred in bulk by the native journal.
        // Inspect the newest uncertain call for an account-wide provider hold;
        // an older unknown must not prevent a new independent intention.
        return Ok((outcome != DispatchResult::Unknown).then_some(outcome));
    }
    Ok(None)
}

#[derive(Deserialize)]
struct RecheckReceipt {
    outbox_id: String,
    actor_identity: String,
    version: String,
    request_id: String,
}

async fn recheck_receipt(
    db: &D1Database,
    actor: &Actor,
    outbox_id: &str,
    version: &str,
    key: &str,
    replayed: bool,
) -> Result<Option<super::telegram_accounts::Confirmation>, OwnerConnectionError> {
    let row = bind(
        db,
        "SELECT outbox_id,actor_identity,CAST(expected_version AS TEXT) AS version,request_id \
         FROM crm_telegram_recheck_requests WHERE tenant=? AND idempotency_key=?",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(key)],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<RecheckReceipt>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    row.map(|row| {
        if row.outbox_id != outbox_id
            || row.actor_identity != actor.identity
            || row.version != version
        {
            return Err(OwnerConnectionError::VersionConflict);
        }
        Ok(super::telegram_accounts::Confirmation {
            version: row
                .version
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
            original_request_id: row.request_id,
            replayed,
        })
    })
    .transpose()
}

/// Reconcile exactly one already-committed unknown intent through the
/// native journal. This path never invokes send_reply or creates an intent.
pub async fn recheck_reply_outcome(
    env: &Env,
    actor: &Actor,
    conversation_id: &crm_communications::ConversationId,
    outbox_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<super::telegram_accounts::Confirmation, OwnerConnectionError> {
    use crm_communications::OutboxState;
    if expected_version <= 0
        || !(8..=120).contains(&key.len())
        || !key.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let view = super::telegram_inbox::get_outbox(env, actor, conversation_id, outbox_id).await?;
    let account_id = &view.row.account_id;
    if !account_access(env, actor, account_id).await?.reply {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let version = expected_version.to_string();
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let saved = if let Some(saved) =
        recheck_receipt(&db, actor, outbox_id, &version, key, true).await?
    {
        saved
    } else {
        if view.row.version != version {
            return Err(OwnerConnectionError::VersionConflict);
        }
        let result = bind(
            &db,
            "INSERT INTO crm_telegram_recheck_requests(tenant,idempotency_key,outbox_id,expected_version,actor_identity,request_id) \
             VALUES(?,?,?,CAST(? AS INTEGER),?,?) ON CONFLICT DO NOTHING",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(key),
                JsValue::from_str(outbox_id),
                JsValue::from_str(&version),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(request_id),
            ],
        )
        .map_err(|_| OwnerConnectionError::Storage)?
        .run()
        .await;
        let saved = recheck_receipt(&db, actor, outbox_id, &version, key, false).await?;
        if let Some(mut saved) = saved {
            saved.replayed = saved.original_request_id != request_id;
            saved
        } else {
            if !account_access(env, actor, account_id).await?.reply {
                return Err(OwnerConnectionError::NotAuthorized);
            }
            return Err(if result.is_ok() {
                OwnerConnectionError::VersionConflict
            } else {
                OwnerConnectionError::CommitUnconfirmed
            });
        }
    };
    // A replay may re-read the journal but cannot append another request.
    // The receipt describes the committed request, not the provider result.
    if view.row.outbox_state != Some(OutboxState::Unknown) || view.row.version != version {
        return Ok(saved);
    }
    let (account, runtime, db) = load_runtime(env, &actor.tenant, account_id).await?;
    if account.status != "active" {
        return Err(OwnerConnectionError::InvalidState);
    }
    let pending = bind(
        &db,
        "SELECT outbox_id,CAST(random_id AS TEXT) AS random_id,CAST(version AS TEXT) AS version \
         FROM crm_telegram_outbox WHERE tenant=?1 AND account_id=?2 AND conversation_id=?3 \
         AND outbox_id=?4 AND session_generation=CAST(?5 AS INTEGER) \
         AND state='unknown' AND version=CAST(?6 AS INTEGER)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(conversation_id.as_str()),
            JsValue::from_str(outbox_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<UncertainIntent>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let Some(pending) = pending else {
        return Ok(saved);
    };
    let random_id = pending
        .random_id
        .parse::<i64>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let result = runtime.reply_outcome(request_id, random_id).await?;
    if !account_access(env, actor, account_id).await?.reply {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let outcome = classify_dispatch_result(&result, random_id);
    if outcome != DispatchResult::Unknown {
        finish_dispatch(
            &db,
            &actor.tenant,
            account_id,
            &account.generation,
            outbox_id,
            outcome,
            Some(&version),
        )
        .await?;
    }
    Ok(saved)
}

async fn cancel_unsent_intent(
    db: &D1Database,
    tenant: &str,
    outbox_id: &str,
    version: &str,
    code: &str,
) -> Result<(), OwnerConnectionError> {
    bind(
        db,
        "UPDATE crm_telegram_outbox SET state='cancelled',lease_expires_at=NULL,\
         retry_after=NULL,error_code=?,version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND outbox_id=? AND version=CAST(? AS INTEGER) \
         AND state IN ('queued','claimed','retry_scheduled')",
        &[
            JsValue::from_str(code),
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(outbox_id),
            JsValue::from_str(version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(())
}

/// Retire the next permanently stale local authorization, even while the
/// provider is offline. The candidate selection and current authority check
/// are part of the same D1 write, so no stale snapshot can cancel a newly
/// authorized item. Never touch SENDING or UNKNOWN.
async fn cancel_stale_pending(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
) -> Result<bool, OwnerConnectionError> {
    let result = bind(
        db,
        "UPDATE crm_telegram_outbox SET state='cancelled',lease_expires_at=NULL,\
         retry_after=NULL,error_code='reply_not_authorized',version=version+1,\
         updated_at=MAX(updated_at+1,CAST(?3 AS INTEGER)) \
         WHERE tenant=?1 AND account_id=?2 AND state IN ('queued','claimed','retry_scheduled') \
         AND outbox_id=(SELECT o.outbox_id FROM crm_telegram_outbox o \
           JOIN crm_telegram_accounts a ON a.tenant=o.tenant AND a.account_id=o.account_id \
           AND a.session_generation=o.session_generation AND a.status='active' \
           WHERE o.tenant=?1 AND o.account_id=?2 AND o.state IN ('queued','claimed','retry_scheduled') \
           AND NOT EXISTS(SELECT 1 FROM crm_telegram_outbox_reply_authority v \
             WHERE v.tenant=o.tenant AND v.outbox_id=o.outbox_id) \
           ORDER BY o.created_at,o.outbox_id LIMIT 1)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(&now_nanos().to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    match result.meta().ok().flatten().and_then(|meta| meta.changes) {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(OwnerConnectionError::Storage),
    }
}

#[derive(Deserialize)]
struct UnsentPolicyCandidate {
    outbox_id: String,
    conversation_id: String,
    peer_user_id: String,
    version: String,
}

/// A denied queued intention must be cancellable even when the provider
/// is offline or waiting. Inspect only the next unsent item for this
/// account; never touch SENDING or UNKNOWN outcomes.
async fn cancel_denied_pending(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
) -> Result<(), OwnerConnectionError> {
    let candidate = bind(
        db,
        "SELECT o.outbox_id,o.conversation_id,CAST(c.peer_user_id AS TEXT) AS peer_user_id,\
         CAST(o.version AS TEXT) AS version FROM crm_telegram_outbox o \
         JOIN crm_telegram_conversations c ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id \
         JOIN crm_telegram_accounts a ON a.tenant=o.tenant AND a.account_id=o.account_id \
         AND a.session_generation=o.session_generation AND a.status='active' \
         WHERE o.tenant=? AND o.account_id=? AND o.state IN ('queued','claimed','retry_scheduled') \
         ORDER BY o.created_at,o.outbox_id LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(account_id)],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<UnsentPolicyCandidate>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(intent) = candidate {
        match require_support_policy(db, tenant, &intent.peer_user_id, &intent.conversation_id)
            .await
        {
            Ok(_) => {}
            Err(
                error @ (OwnerConnectionError::NotAuthorized
                | OwnerConnectionError::PreferenceRestricted(_)),
            ) => {
                let code = match error {
                    OwnerConnectionError::PreferenceRestricted(code) => code,
                    _ => "reply_not_authorized",
                };
                cancel_unsent_intent(db, tenant, &intent.outbox_id, &intent.version, code).await?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

struct DispatchLease<'a> {
    owner: &'a str,
    expires_at: i64,
}

async fn dispatch_claimed_intent(
    env: &Env,
    db: &D1Database,
    runtime: &RuntimeClient,
    tenant: &str,
    account: &AccountSnapshot,
    intent: &DispatchIntent,
    lease: DispatchLease<'_>,
) -> Result<bool, OwnerConnectionError> {
    let DispatchLease {
        owner: lease_owner,
        expires_at: lease_expiry,
    } = lease;
    let policy =
        match require_support_policy(db, tenant, &intent.peer_user_id, &intent.conversation_id)
            .await
        {
            Ok(policy) => policy,
            Err(
                error @ (OwnerConnectionError::NotAuthorized
                | OwnerConnectionError::PreferenceRestricted(_)),
            ) => {
                let code = match error {
                    OwnerConnectionError::PreferenceRestricted(code) => code,
                    _ => "reply_not_authorized",
                };
                cancel_unsent_intent(db, tenant, &intent.outbox_id, &intent.version, code).await?;
                return Ok(true);
            }
            Err(error) => return Err(error),
        };
    let now = now_nanos().to_string();
    let claim_sql = format!(
        "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=lease_generation+1,\
         lease_expires_at=CAST(? AS INTEGER),session_lease_owner=?,\
         session_lease_generation=(SELECT lease_generation FROM crm_telegram_accounts a \
           WHERE a.tenant=crm_telegram_outbox.tenant AND a.account_id=crm_telegram_outbox.account_id),\
         retry_after=NULL,version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND outbox_id=? AND version=CAST(? AS INTEGER) \
         AND (state='queued' OR (state='claimed' AND lease_expires_at<=CAST(? AS INTEGER)) \
           OR (state='retry_scheduled' AND retry_after<=CAST(? AS INTEGER))) \
         AND EXISTS (SELECT 1 FROM crm_telegram_conversations c \
           WHERE c.tenant=crm_telegram_outbox.tenant AND c.conversation_id=crm_telegram_outbox.conversation_id \
           AND ({SUPPORT_POLICY_REVISION})=?)"
    );
    let claim = bind(
        db,
        &claim_sql,
        &[
            JsValue::from_str(&lease_expiry.to_string()),
            JsValue::from_str(lease_owner),
            JsValue::from_str(&now),
            JsValue::from_str(tenant),
            JsValue::from_str(&intent.outbox_id),
            JsValue::from_str(&intent.version),
            JsValue::from_str(&now),
            JsValue::from_str(&now),
            JsValue::from_str(&policy),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    require_one_change(&claim)?;
    let claimed_version = intent
        .version
        .parse::<i64>()
        .ok()
        .and_then(|version| version.checked_add(1))
        .ok_or(OwnerConnectionError::Storage)?
        .to_string();
    let text = decrypt_message(
        env,
        tenant,
        &account.account_id,
        &intent.conversation_id,
        intent.encryption_key_version,
        &intent.body_nonce,
        &intent.body_ciphertext,
    )
    .await?;
    let peer = intent
        .peer_user_id
        .parse::<i64>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let inbound = intent
        .inbound_message_id
        .parse::<i32>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let random_id = intent
        .random_id
        .parse::<i64>()
        .map_err(|_| OwnerConnectionError::Storage)?;
    let prepared = runtime
        .prepare_reply(lease_owner, peer, inbound, random_id, text.to_string())
        .await?;
    let policy =
        match require_support_policy(db, tenant, &intent.peer_user_id, &intent.conversation_id)
            .await
        {
            Ok(policy) => policy,
            Err(
                error @ (OwnerConnectionError::NotAuthorized
                | OwnerConnectionError::PreferenceRestricted(_)),
            ) => {
                let code = match error {
                    OwnerConnectionError::PreferenceRestricted(code) => code,
                    _ => "reply_not_authorized",
                };
                cancel_unsent_intent(db, tenant, &intent.outbox_id, &claimed_version, code).await?;
                return Ok(true);
            }
            Err(error) => return Err(error),
        };
    let send_sql = format!(
        "UPDATE crm_telegram_outbox SET state='sending',version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND outbox_id=? AND version=CAST(? AS INTEGER) AND state='claimed' \
         AND session_lease_owner=? AND EXISTS (SELECT 1 FROM crm_telegram_conversations c \
         WHERE c.tenant=crm_telegram_outbox.tenant AND c.conversation_id=crm_telegram_outbox.conversation_id \
         AND ({SUPPORT_POLICY_REVISION})=?)"
    );
    let sending = bind(
        db,
        &send_sql,
        &[
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(&intent.outbox_id),
            JsValue::from_str(&claimed_version),
            JsValue::from_str(lease_owner),
            JsValue::from_str(&policy),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    require_one_change(&sending)?;
    // Exactly one transport invocation after the D1 SENDING fence. A lost
    // response is reconciled by random_id; no second write is inferred.
    let started_at = now_nanos();
    let response = prepared.send().await;
    let outcome = match response.as_ref() {
        // A typed rejection from send_reply occurs before the provider write.
        // The runtime reports actual write outcomes in SendOutcome instead.
        Ok(ControlResult::Rejected {
            code: FailureCode::FloodWait,
            retry_after_seconds: Some(seconds),
        }) if *seconds > 0 => DispatchResult::FloodWait(*seconds),
        Ok(result) => classify_dispatch_result(result, random_id),
        Err(_) => DispatchResult::Unknown,
    };
    finish_dispatch(
        db,
        tenant,
        &account.account_id,
        &account.generation,
        &intent.outbox_id,
        outcome,
        None,
    )
    .await?;
    worker::console_log!(
        "CRM_TELEGRAM_OUTBOX_RESULT request={} outcome={} elapsed_ms={}",
        lease_owner,
        match outcome {
            DispatchResult::Accepted(_) => "accepted",
            DispatchResult::Unknown => "unknown",
            DispatchResult::FloodWait(_) => "flood_wait",
            DispatchResult::Held(_) => "held",
        },
        now_nanos().saturating_sub(started_at) / 1_000_000
    );
    if outcome == DispatchResult::Held(FailureCode::ReauthRequired)
        || matches!(
            response,
            Ok(ControlResult::Rejected {
                code: FailureCode::ReauthRequired,
                ..
            })
        )
    {
        return Err(OwnerConnectionError::RuntimeRejected(
            FailureCode::ReauthRequired,
        ));
    }
    Ok(dispatch_should_continue(outcome))
}

// A new uncertain outcome is durable and never retried blindly. Continue
// with independent queued work; a provider hold remains account-wide.
fn dispatch_should_continue(outcome: DispatchResult) -> bool {
    matches!(
        outcome,
        DispatchResult::Accepted(_) | DispatchResult::Unknown | DispatchResult::FloodWait(0)
    )
}

/// One bounded account-scoped outbox step, called only by the DO alarm.
/// No human identity is fabricated: the immutable outbox actor is checked
/// by D1 at claim and immediately before the provider write.
async fn dispatch_outbox_account(
    env: &Env,
    tenant: &str,
    account_id: &str,
    expected_generation: &str,
) -> Result<bool, OwnerConnectionError> {
    let (account, runtime, db) = load_runtime(env, tenant, account_id).await?;
    if account.status != "active" || account.generation != expected_generation {
        return Ok(false);
    }
    if cancel_stale_pending(&db, tenant, account_id).await? {
        return Ok(true);
    }
    if reclaim_accepted_replies(&db, &runtime, tenant, &account).await? {
        return Ok(true);
    }
    if let Some(outcome) = reconcile_dispatch(&db, &runtime, tenant, &account).await? {
        if outcome == DispatchResult::Held(FailureCode::ReauthRequired) {
            return Err(OwnerConnectionError::RuntimeRejected(
                FailureCode::ReauthRequired,
            ));
        }
        return Ok(dispatch_should_continue(outcome));
    }
    let now = now_nanos();
    let now_text = now.to_string();
    let candidate = bind(
        &db,
        "SELECT o.outbox_id,o.conversation_id,CAST(c.peer_user_id AS TEXT) AS peer_user_id,\
         CAST(m.provider_message_id AS TEXT) AS inbound_message_id,CAST(o.random_id AS TEXT) AS random_id,\
         CAST(o.version AS TEXT) AS version,o.body_ciphertext,o.body_nonce,o.encryption_key_version \
         FROM crm_telegram_outbox o JOIN crm_telegram_conversations c \
           ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id \
         JOIN crm_telegram_reply_permits p ON p.tenant=o.tenant AND p.permit_id=o.reply_permit_id \
         JOIN crm_telegram_messages m ON m.tenant=p.tenant AND m.message_id=p.source_inbound_message_id \
         WHERE o.tenant=? AND o.account_id=? AND o.session_generation=CAST(? AS INTEGER) \
         AND (o.state='queued' OR (o.state='claimed' AND o.lease_expires_at<=CAST(? AS INTEGER)) \
           OR (o.state='retry_scheduled' AND o.retry_after<=CAST(? AS INTEGER))) \
         AND NOT EXISTS (SELECT 1 FROM crm_telegram_outbox pending WHERE pending.tenant=o.tenant \
           AND pending.account_id=o.account_id AND pending.session_generation=o.session_generation \
           AND (pending.state='sending' \
             OR (pending.state='retry_scheduled' AND pending.retry_after>CAST(? AS INTEGER)))) \
         ORDER BY o.created_at,o.outbox_id LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&now_text),
            JsValue::from_str(&now_text),
            JsValue::from_str(&now_text),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<DispatchIntent>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    let Some(intent) = candidate else {
        return Ok(false);
    };
    // Do not turn a provider hold or an unavailable journal into a series
    // of new uncertain outbox items.
    match runtime
        .execute(&sync_request_id()?, RuntimeCommand::Status)
        .await?
    {
        ControlResult::Status { status } if status.send_ready => {}
        ControlResult::Status { status } if status.auth_phase == AuthPhase::ReauthRequired => {
            return Err(OwnerConnectionError::RuntimeRejected(
                FailureCode::ReauthRequired,
            ));
        }
        ControlResult::Status { .. } => return Ok(false),
        ControlResult::Rejected { code, .. } => {
            return Err(OwnerConnectionError::RuntimeRejected(code));
        }
        _ => return Err(OwnerConnectionError::InvalidState),
    }
    // Runtime status can include a cold start. Allocate the lease only
    // after that work, not from the earlier candidate-selection timestamp.
    let now = now_nanos();
    let now_text = now.to_string();
    let lease_owner = sync_request_id()?;
    let expiry = now
        .checked_add(OUTBOX_LEASE_NANOS)
        .ok_or(OwnerConnectionError::Storage)?;
    let lease = bind(
        &db,
        "UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=lease_generation+1,\
         lease_expires_at=CAST(? AS INTEGER),version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by='service:telegram-runtime',request_id=? \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) AND status='active' \
         AND (lease_owner IS NULL OR lease_expires_at<=CAST(? AS INTEGER))",
        &[
            JsValue::from_str(&lease_owner),
            JsValue::from_str(&expiry.to_string()),
            JsValue::from_str(&now_text),
            JsValue::from_str(&lease_owner),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&now_text),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if require_one_change(&lease).is_err() {
        return Ok(false);
    }
    let outcome = dispatch_claimed_intent(
        env,
        &db,
        &runtime,
        tenant,
        &account,
        &intent,
        DispatchLease {
            owner: &lease_owner,
            expires_at: expiry,
        },
    )
    .await;
    let release = bind(
        &db,
        "UPDATE crm_telegram_accounts SET lease_owner=NULL,lease_expires_at=NULL,\
         version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
         updated_by='service:telegram-runtime',request_id=? \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) AND lease_owner=?",
        &[
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&lease_owner),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(&account.generation),
            JsValue::from_str(&lease_owner),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .run()
    .await
    .map_err(|_| OwnerConnectionError::Storage);
    let more = outcome?;
    release?;
    Ok(more)
}

#[derive(Deserialize)]
struct CommittedEnqueueAccount {
    account_id: String,
}

/// Wake only for an exact, durable enqueue committed by this verified
/// human and this fetch event. The request identifier is generated by CRM,
/// not received from the caller. Missing receipts are ordinary no-ops.
pub(crate) async fn wake_after_enqueue(
    env: &Env,
    tenant: &str,
    identity: &str,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let account = bind(
        &db,
        "SELECT o.account_id FROM crm_telegram_outbox o \
         JOIN crm_telegram_mutation_receipts r ON r.tenant=o.tenant AND r.resource_id=o.outbox_id \
         AND r.operation='outbox.queue_reply' AND r.original_request_id=o.request_id \
         WHERE o.tenant=? AND o.actor_identity=? AND o.request_id=? \
         AND o.state IN ('queued','claimed','retry_scheduled') LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(identity),
            JsValue::from_str(request_id),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<CommittedEnqueueAccount>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(account) = account {
        let (snapshot, runtime, _) = load_runtime(env, tenant, &account.account_id).await?;
        if snapshot.status == "active" {
            runtime.request_update_wake().await?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct ScheduledAccount {
    tenant: String,
    account_id: String,
}

/// Cron recovers missed notifications and locally cancels denied unsent work.
/// All provider recovery and sends run via the same account alarm.
pub(crate) async fn dispatch_scheduled(
    env: &Env,
    scheduled_at: i64,
) -> Result<(), OwnerConnectionError> {
    if scheduled_at <= 0 {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let accounts = bind(
        &db,
        "SELECT a.tenant,a.account_id FROM crm_telegram_accounts a \
         LEFT JOIN crm_telegram_sync_state s ON s.tenant=a.tenant \
         AND s.account_id=a.account_id AND s.session_generation=a.session_generation \
         WHERE a.status='active' AND a.session_ref IS NOT NULL \
         AND (s.last_attempted_at IS NULL OR s.last_attempted_at=0 OR s.last_attempted_at<=CAST(? AS INTEGER)) \
         AND COALESCE(s.recovery_retry_at,0)<=CAST(? AS INTEGER) \
         ORDER BY COALESCE(s.last_attempted_at,0),a.tenant,a.account_id LIMIT 10",
        &[
            JsValue::from_str(
                &scheduled_at
                    .saturating_sub(ACCOUNT_POLL_INTERVAL_NANOS)
                    .to_string(),
            ),
            JsValue::from_str(&scheduled_at.to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<ScheduledAccount>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    for account in accounts {
        // Apply the original Consent policy before any provider dependency.
        // This is a local cancellation only; the same DO alarm still owns
        // all provider work and rechecks authorization at the SENDING fence.
        let result = async {
            cancel_stale_pending(&db, &account.tenant, &account.account_id).await?;
            cancel_denied_pending(&db, &account.tenant, &account.account_id).await?;
            let (snapshot, runtime, db) =
                load_runtime(env, &account.tenant, &account.account_id).await?;
            if snapshot.status != "active" {
                return Ok::<(), OwnerConnectionError>(());
            }
            if let Err(error) = runtime.request_recovery_wake().await {
                // A failed wake must not monopolize the bounded Cron scan.
                let request_id = sync_request_id()?;
                ensure_sync_state(&db, &account.tenant, &snapshot, &request_id).await?;
                let state = read_sync_state(&db, &account.tenant, &snapshot).await?;
                claim_sync(&db, &account.tenant, &snapshot, &state, scheduled_at).await?;
                return Err(error.into());
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            worker::console_error!("CRM_TELEGRAM_RECOVERY_WAKE_FAILED code={:?}", error);
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct RetryDeadline {
    retry_at: Option<String>,
}

/// The outbox holds exact provider deadlines and live leases.
/// A nanosecond D1 deadline is rounded up to the next whole millisecond.
async fn next_outbox_deadline(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    generation: &str,
) -> Result<Option<i64>, OwnerConnectionError> {
    let now = now_nanos();
    let row = bind(
        db,
        "WITH deadlines(value) AS (\
         SELECT CASE WHEN state='retry_scheduled' THEN retry_after ELSE lease_expires_at END \
           FROM crm_telegram_outbox WHERE tenant=? AND account_id=? \
           AND session_generation=CAST(? AS INTEGER) AND state IN ('retry_scheduled','claimed','sending') \
         UNION ALL SELECT lease_expires_at FROM crm_telegram_accounts \
           WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER)) \
         SELECT CAST(MAX(value) AS TEXT) AS retry_at FROM deadlines WHERE value>CAST(? AS INTEGER)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(generation),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(generation),
            JsValue::from_str(&now.to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<RetryDeadline>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    row.and_then(|row| row.retry_at)
        .map(|value| {
            value
                .parse::<i64>()
                .map_err(|_| OwnerConnectionError::Storage)
        })
        .transpose()
}

// One fixed account-wide receive cadence. Live updates and queued sends
// still wake immediately; the idle account does not poll more frequently.
const ACCOUNT_POLL_INTERVAL_NANOS: i64 = 600_000_000_000;

fn next_account_poll(now: i64) -> i64 {
    now.saturating_add(ACCOUNT_POLL_INTERVAL_NANOS)
}

fn alarm_millis(nanos: i64) -> f64 {
    (nanos.div_euclid(1_000_000) + i64::from(nanos.rem_euclid(1_000_000) != 0)) as f64
}

/// Fence the old generation before an owner can start another QR login.
async fn mark_reauth_required(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    generation: &str,
    request_id: &str,
) -> Result<(), OwnerConnectionError> {
    let now = now_nanos().to_string();
    let account = bind(
        db,
        "UPDATE crm_telegram_accounts SET status='reauth_required',\
         session_generation=session_generation+1,version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
         updated_by='service:telegram-runtime',request_id=? \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND status IN ('active','sync_gap')",
        &[
            JsValue::from_str(&now),
            JsValue::from_str(request_id),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    // Unstarted work may be cancelled; a possibly-issued write remains
    // UNKNOWN. No old command is silently moved to the new generation.
    let intents = bind(
        db,
        "UPDATE crm_telegram_outbox SET \
         state=CASE WHEN state='sending' THEN 'unknown' ELSE 'cancelled' END,\
         error_code=CASE WHEN state='sending' THEN 'provider_outcome_unknown' ELSE 'reauth_required' END,\
         lease_expires_at=NULL,retry_after=NULL,version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
         WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER) \
         AND state IN ('queued','claimed','retry_scheduled','sending') \
         AND EXISTS (SELECT 1 FROM crm_telegram_accounts a \
           WHERE a.tenant=crm_telegram_outbox.tenant AND a.account_id=crm_telegram_outbox.account_id \
           AND a.status='reauth_required' AND a.session_generation=crm_telegram_outbox.session_generation+1)",
        &[
            JsValue::from_str(&now),
            JsValue::from_str(tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(generation),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    db.batch(vec![account, intents])
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(())
}

/// Internal DO wakeup: return the next absolute alarm time in milliseconds,
/// or zero when no work is due. No tenant comes from the Container.
pub(crate) async fn dispatch_runtime_wake(
    env: &Env,
    name: &str,
    generation: &str,
) -> Result<f64, OwnerConnectionError> {
    let hash = name
        .strip_prefix("crm-telegram-v1-")
        .ok_or(OwnerConnectionError::InvalidInput)?;
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || generation
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0)
            .is_none()
    {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let reference = format!("{name}:{generation}");
    let accounts = bind(
        &db,
        "SELECT tenant,account_id FROM crm_telegram_accounts \
         WHERE session_ref=? AND session_generation=CAST(? AS INTEGER) AND status='active' LIMIT 2",
        &[JsValue::from_str(&reference), JsValue::from_str(generation)],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<ScheduledAccount>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let account = match accounts.as_slice() {
        [] => return Ok(0.0),
        [account] => account,
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    if super::telegram_runtime::runtime_name(&account.tenant, &account.account_id)? != name {
        return Err(OwnerConnectionError::InvalidState);
    }
    let request_id = sync_request_id()?;
    let started_at = now_nanos();
    let summary = match sync_account_inner(
        env,
        &account.tenant,
        &account.account_id,
        &request_id,
        Some(now_nanos()),
        Some(generation),
    )
    .await
    {
        Err(OwnerConnectionError::RuntimeRejected(FailureCode::ReauthRequired)) => {
            mark_reauth_required(
                &db,
                &account.tenant,
                &account.account_id,
                generation,
                &request_id,
            )
            .await?;
            return Ok(0.0);
        }
        Err(OwnerConnectionError::ProviderWaitUntil(deadline)) => {
            return Ok(alarm_millis(deadline));
        }
        result => result?.ok_or(OwnerConnectionError::VersionConflict)?,
    };
    worker::console_log!(
        "CRM_TELEGRAM_UPDATE_WAKE request={} count={} more={} revision={} recovery={:?} elapsed_ms={}",
        request_id,
        summary.synced_messages,
        summary.has_more,
        summary.journal_revision,
        summary.recovery,
        now_nanos().saturating_sub(started_at) / 1_000_000
    );
    if summary.recovery == RecoveryOutcome::CaughtUp && !summary.has_more {
        // Continue through the existing durable alarm after each committed
        // send/cancellation, even if no new Telegram update arrives.
        match dispatch_outbox_account(env, &account.tenant, &account.account_id, generation).await {
            Ok(true) => return Ok(alarm_millis(now_nanos())),
            Ok(false) => {}
            Err(OwnerConnectionError::RuntimeRejected(FailureCode::ReauthRequired)) => {
                mark_reauth_required(
                    &db,
                    &account.tenant,
                    &account.account_id,
                    generation,
                    &request_id,
                )
                .await?;
                return Ok(0.0);
            }
            Err(OwnerConnectionError::ProviderWaitUntil(deadline)) => {
                return Ok(alarm_millis(deadline));
            }
            Err(error) => return Err(error),
        }
        let deadline =
            next_outbox_deadline(&db, &account.tenant, &account.account_id, generation).await?;
        let poll_at = next_account_poll(now_nanos());
        return Ok(alarm_millis(deadline.map_or(poll_at, |at| at.min(poll_at))));
    }
    Ok(if summary.has_more {
        alarm_millis(now_nanos())
    } else {
        0.0
    })
}

fn sync_request_id() -> Result<String, OwnerConnectionError> {
    native_request_id().map_err(|_| OwnerConnectionError::Storage)
}

/// Recover one native page. Persist an exact Telegram read hold before
/// releasing the alarm; a new enqueue/update cannot bypass that deadline.
async fn recover_page(
    db: &D1Database,
    runtime: &RuntimeClient,
    tenant: &str,
    account: &AccountSnapshot,
) -> Result<RecoveryOutcome, OwnerConnectionError> {
    match runtime
        .execute(&sync_request_id()?, RuntimeCommand::RecoverOnce)
        .await?
    {
        ControlResult::Recovery { outcome } => Ok(outcome),
        ControlResult::Rejected {
            code: FailureCode::RecoveryCheckpointAbsent | FailureCode::RecoveryGapActive,
            ..
        } => Ok(RecoveryOutcome::SyncGap),
        ControlResult::Rejected {
            code: FailureCode::FloodWait,
            retry_after_seconds: Some(seconds),
        } if seconds > 0 => {
            let now = now_nanos();
            let deadline = now
                .checked_add(i64::from(seconds) * 1_000_000_000)
                .ok_or(OwnerConnectionError::Storage)?;
            let result = bind(
                db,
                "UPDATE crm_telegram_sync_state SET recovery_retry_at=CAST(? AS INTEGER),\
                 version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)) \
                 WHERE tenant=? AND account_id=? AND session_generation=CAST(? AS INTEGER)",
                &[
                    JsValue::from_str(&deadline.to_string()),
                    JsValue::from_str(&now.to_string()),
                    JsValue::from_str(tenant),
                    JsValue::from_str(&account.account_id),
                    JsValue::from_str(&account.generation),
                ],
            )
            .map_err(|_| OwnerConnectionError::Storage)?
            .run()
            .await
            .map_err(|_| OwnerConnectionError::Storage)?;
            require_one_change(&result)?;
            Err(OwnerConnectionError::ProviderWaitUntil(deadline))
        }
        ControlResult::Rejected { code, .. } => Err(OwnerConnectionError::RuntimeRejected(code)),
        _ => Err(OwnerConnectionError::InvalidState),
    }
}

/// Recover Telegram updates, project bounded pages into D1, and persist the
/// last journal cursor. Replayed pages are safe because provider message IDs
/// are unique within each account/conversation.
async fn sync_account_inner(
    env: &Env,
    tenant: &str,
    account_id: &str,
    request_id: &str,
    scheduled_at: Option<i64>,
    expected_generation: Option<&str>,
) -> Result<Option<SyncSummary>, OwnerConnectionError> {
    let (account, runtime, db) = load_runtime(env, tenant, account_id).await?;
    if expected_generation.is_some_and(|generation| generation != account.generation) {
        return Err(OwnerConnectionError::VersionConflict);
    }
    ensure_sync_state(&db, tenant, &account, request_id).await?;
    let state = read_sync_state(&db, tenant, &account).await?;
    if let Some(deadline) = state.recovery_retry_at.as_deref() {
        let deadline = deadline
            .parse::<i64>()
            .map_err(|_| OwnerConnectionError::Storage)?;
        if deadline > now_nanos() {
            return Err(OwnerConnectionError::ProviderWaitUntil(deadline));
        }
    }
    if let Some(scheduled_at) = scheduled_at
        && !claim_sync(&db, tenant, &account, &state, scheduled_at).await?
    {
        return Ok(None);
    }
    let state = read_sync_state(&db, tenant, &account).await?;
    // Recover first. A transient get_me failure can be reverified here,
    // before commands that require a verified native runtime.
    let mut recovery = recover_page(&db, &runtime, tenant, &account).await?;
    for _ in 0..7 {
        if recovery != RecoveryOutcome::More {
            break;
        }
        recovery = recover_page(&db, &runtime, tenant, &account).await?;
    }
    // Recovery may have just observed exact updateMessageID receipts.
    // Transfer them before the corresponding message page reaches D1.
    let accepted_more = reclaim_accepted_replies(&db, &runtime, tenant, &account).await?;
    let recovery_more = recovery == RecoveryOutcome::More;
    set_recovery_state(&db, tenant, &account, &state, recovery, request_id).await?;
    if recovery == RecoveryOutcome::SyncGap {
        return Ok(Some(SyncSummary {
            synced_messages: 0,
            has_more: false,
            journal_revision: 0,
            recovery,
        }));
    }
    if accepted_more {
        // Do not advance the message cursor while accepted mappings may
        // still be absent in D1. The existing alarm drains the next page.
        return Ok(Some(SyncSummary {
            synced_messages: 0,
            has_more: true,
            journal_revision: 0,
            recovery,
        }));
    }
    let mut count = 0;
    let mut has_more = false;
    let mut revision = 0;
    for _ in 0..MAX_MESSAGE_PAGES_PER_SYNC {
        let state = read_sync_state(&db, tenant, &account).await?;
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
        let (items, next_cursor, page_more, page_revision) = page;
        validate_page_cursor(cursor, &items, next_cursor, page_more, page_revision)?;
        count += items.len();
        for item in items {
            upsert_runtime_message(env, &db, tenant, &account, item, request_id).await?;
        }
        // Commit each completed page before asking for the next. A failed
        // projection or CAS must never advance past its uncommitted records.
        if let Some(cursor) = next_cursor {
            persist_sync_cursor(&db, tenant, &account, &state, cursor).await?;
        }
        has_more = page_more;
        revision = page_revision;
        if !has_more {
            break;
        }
    }
    let committed = read_sync_state(&db, tenant, &account).await?;
    if let Some(through) = cursor_from_state(&committed)? {
        match runtime
            .acknowledge_messages(&sync_request_id()?, through)
            .await?
        {
            ControlResult::MessagesAcknowledged { through: confirmed } if confirmed == through => {}
            ControlResult::Rejected { code, .. } => {
                return Err(OwnerConnectionError::RuntimeRejected(code));
            }
            _ => return Err(OwnerConnectionError::InvalidState),
        }
    }
    super::activity_interactions::project_telegram(&db, tenant, account_id, request_id)
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(Some(SyncSummary {
        synced_messages: count,
        has_more: has_more || recovery_more,
        journal_revision: revision,
        recovery,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_acceptance_requires_exact_positive_provider_mapping() {
        let accepted = ControlResult::SendOutcome {
            random_id: -91,
            outcome: RuntimeSendOutcome::Accepted { message_id: 7 },
        };
        assert_eq!(
            classify_dispatch_result(&accepted, -91),
            DispatchResult::Accepted(7)
        );
        assert_eq!(
            classify_dispatch_result(&accepted, 91),
            DispatchResult::Unknown
        );
        let invalid = ControlResult::ReplyOutcome {
            random_id: -91,
            outcome: Some(RuntimeSendOutcome::Accepted { message_id: 0 }),
        };
        assert_eq!(
            classify_dispatch_result(&invalid, -91),
            DispatchResult::Unknown
        );
        let absent = ControlResult::ReplyOutcome {
            random_id: -91,
            outcome: None,
        };
        assert_eq!(
            classify_dispatch_result(&absent, -91),
            DispatchResult::Unknown
        );
        let held = ControlResult::ReplyOutcome {
            random_id: -91,
            outcome: Some(RuntimeSendOutcome::Held {
                code: FailureCode::FloodWait,
                retry_after_seconds: Some(31),
            }),
        };
        assert_eq!(
            classify_dispatch_result(&held, -91),
            DispatchResult::FloodWait(31)
        );
        assert_eq!(classify_dispatch_result(&held, 91), DispatchResult::Unknown);
        let expired = ControlResult::ReplyOutcome {
            random_id: -91,
            outcome: Some(RuntimeSendOutcome::Held {
                code: FailureCode::FloodWait,
                retry_after_seconds: Some(0),
            }),
        };
        assert_eq!(
            classify_dispatch_result(&expired, -91),
            DispatchResult::FloodWait(0)
        );
    }

    #[test]
    fn accepted_reply_projection_requires_the_entire_exact_page() {
        let offered: Vec<_> = (1..=100)
            .map(|id| AcceptedReply {
                random_id: -i64::from(id),
                message_id: id,
            })
            .collect();
        let mut confirmed = offered.clone();
        confirmed.reverse();
        assert_eq!(validate_accepted_reply_page(&offered, &confirmed), Ok(true));
        confirmed.pop();
        assert!(validate_accepted_reply_page(&offered, &confirmed).is_err());
        assert_eq!(
            validate_accepted_reply_page(&offered[..1], &offered[..1]),
            Ok(false)
        );
        let wrong = [AcceptedReply {
            random_id: offered[0].random_id,
            message_id: 999,
        }];
        assert!(validate_accepted_reply_page(&offered[..1], &wrong).is_err());
        let duplicate = [offered[0].clone(), offered[0].clone()];
        assert!(validate_accepted_reply_page(&duplicate, &duplicate).is_err());
        assert_eq!(validate_accepted_reply_page(&[], &[]), Ok(false));
    }

    #[test]
    fn outbox_alarm_continues_after_durable_independent_intent() {
        assert!(dispatch_should_continue(DispatchResult::Accepted(7)));
        assert!(dispatch_should_continue(DispatchResult::Unknown));
        assert!(dispatch_should_continue(DispatchResult::FloodWait(0)));
        assert!(!dispatch_should_continue(DispatchResult::FloodWait(30)));
        assert!(!dispatch_should_continue(DispatchResult::Held(
            FailureCode::PeerFlood
        )));
    }

    #[test]
    fn account_poll_interval_is_fixed_at_ten_minutes() {
        assert_eq!(next_account_poll(100), 600_000_000_100);
        assert_eq!(next_account_poll(i64::MAX), i64::MAX);
    }

    #[test]
    fn alarm_never_rounds_a_provider_deadline_down() {
        assert_eq!(alarm_millis(100_000_000), 100.0);
        assert_eq!(alarm_millis(100_000_001), 101.0);
    }

    #[test]
    fn queue_reply_validation_and_fingerprint_are_exact() {
        assert!(validate_reply_input("valid-key", "hello").is_ok());
        assert!(validate_reply_input("bad key", "hello").is_err());
        assert!(validate_reply_input("valid-key", "  ").is_err());
        assert!(validate_reply_input("valid-key", &"a".repeat(4097)).is_err());
        let key = [7; 32];
        assert_eq!(
            reply_fingerprint(&key, &["actor", "chat", "text"]),
            reply_fingerprint(&key, &["actor", "chat", "text"])
        );
        assert_ne!(
            reply_fingerprint(&key, &["actor", "chat", "text"]),
            reply_fingerprint(&key, &["actor", "chat", "text "])
        );
        assert_ne!(
            reply_fingerprint(&key, &["ab", "c"]),
            reply_fingerprint(&key, &["a", "bc"])
        );
    }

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
    fn projection_rejects_nonadvancing_or_unbound_page_cursors() {
        let previous = MessageCursor {
            revision: 1,
            peer_user_id: 10,
            message_id: 1,
        };
        let next = MessageCursor {
            revision: 2,
            peer_user_id: 10,
            message_id: 2,
        };
        let items = [RuntimeMessage {
            peer_user_id: 10,
            message_id: 2,
            outgoing: false,
            sent_at: 100,
            edited_at: None,
            text: None,
            media_kind: None,
            attachment: None,
            deleted: true,
        }];
        assert!(validate_page_cursor(Some(previous), &items, Some(next), true, 2).is_ok());
        assert!(validate_page_cursor(Some(next), &items, Some(next), true, 2).is_err());
        assert!(validate_page_cursor(Some(previous), &items, None, false, 2).is_err());
        assert!(validate_page_cursor(Some(previous), &items, Some(next), false, 1).is_err());
        assert!(validate_page_cursor(Some(previous), &[], None, true, 2).is_err());
        assert!(validate_page_cursor(Some(previous), &[], None, false, 2).is_ok());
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
