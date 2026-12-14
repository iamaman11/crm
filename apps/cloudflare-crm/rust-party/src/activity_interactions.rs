//! D1 adapter for immutable crm-activities Interaction facts.
//! Original Activities domain validates the record. One insert trigger creates
//! the record, original receipt and audit atomically in the existing D1.
use super::{access, bind, now_nanos};
use crate::d1_write::{self, Confirmation, Receipt, WriteResult, rejected};
use crate::diagnostics::{MutationFailure, ReceiptUncertainty};
use crm_activities::interactions::{
    CreateInteraction, DocumentSelection, Interaction, InteractionDocument, InteractionKind,
    NoteCollaboration,
};
use crm_module_sdk::ErrorCategory;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Deserialize)]
struct Row {
    state: String,
}

#[derive(Deserialize)]
struct PageRow {
    id: String,
    occurred_at_key: String,
    state: String,
    account_id: String,
    account_name: String,
}

pub(super) struct Saved {
    pub interaction: Interaction,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

const UNCONFIRMED: &str = "ACTIVITIES_INTERACTION_WRITE_UNCONFIRMED";

fn uncertain(_: worker::Error) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::StorageUnavailable,
    }
}

fn decode(state: &str) -> Result<Interaction> {
    let item: Interaction = serde_json::from_str(state)
        .map_err(|_| worker::Error::RustError("Invalid Interaction state".into()))?;
    item.verify_stored()
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(item)
}

pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    bind(db,
        "SELECT digest,state,original_request_id FROM crm_activity_interaction_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant),JsValue::from_str(key)])?
        .first::<Receipt>(None).await
}

fn replay(row: Receipt, digest: &str, id: &str) -> WriteResult<Saved> {
    if row.digest != digest {
        return Err(rejected("IDEMPOTENCY_CONFLICT", ErrorCategory::Conflict));
    }
    let item = decode(&row.state).map_err(|_| MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::DecodeFailed,
    })?;
    if item.interaction_id != id {
        return Err(rejected("IDEMPOTENCY_CONFLICT", ErrorCategory::Conflict));
    }
    Ok(Saved {
        interaction: item,
        replayed: true,
        original_request_id: row.original_request_id,
    })
}

pub(super) async fn create(
    input: CreateInteraction,
    collaboration: Option<NoteCollaboration>,
    document_selections: Vec<DocumentSelection>,
    key: &str,
    db: &D1Database,
    actor: &access::Actor,
    request_id: &str,
) -> WriteResult<Saved> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&key.len()) {
        return Err(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    DocumentSelection::validate_all(&document_selections)
        .map_err(|error| rejected(error.code, ErrorCategory::InvalidArgument))?;
    if !document_selections.is_empty()
        && (actor.role != "admin"
            || actor.identity.starts_with("service:")
            || actor.scope_grant_id.is_some())
    {
        return Err(rejected(
            "ACTIVITIES_INTERACTION_DOCUMENT_ADMIN_REQUIRED",
            ErrorCategory::Authorization,
        ));
    }
    let mut intent = json!([
        "create_interaction",
        &input.interaction_id,
        &input.account_id,
        &input.deal_id,
        input.kind,
        &input.text,
        input.occurred_at_nanos,
        &actor.identity,
    ]);
    if let Some(value) = &collaboration {
        // Preserve the exact digest of existing ordinary Interaction intents.
        intent
            .as_array_mut()
            .ok_or_else(|| {
                uncertain(worker::Error::RustError(
                    "Invalid Interaction intent".into(),
                ))
            })?
            .push(json!(value));
    }
    if !document_selections.is_empty() {
        intent
            .as_array_mut()
            .ok_or_else(|| {
                uncertain(worker::Error::RustError(
                    "Invalid Interaction intent".into(),
                ))
            })?
            .push(json!(("document_selection", &document_selections)));
    }
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&intent)
                .map_err(|e| uncertain(worker::Error::RustError(e.to_string())))?
        )
    );
    if let Some(prior) = receipt(db, tenant, key).await.map_err(uncertain)? {
        return replay(prior, &digest, &input.interaction_id);
    }

    let item = Interaction::create(input, &actor.identity, now_nanos())
        .and_then(|item| item.with_collaboration(collaboration))
        .map_err(|error| rejected(error.code, ErrorCategory::InvalidArgument))?;
    let account = bind(
        db,
        "SELECT id FROM crm_account_records WHERE tenant=? AND id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&item.account_id),
        ],
    )
    .map_err(uncertain)?
    .first::<serde_json::Value>(None)
    .await
    .map_err(uncertain)?;
    if account.is_none() {
        return Err(rejected(
            "ACTIVITIES_INTERACTION_ACCOUNT_NOT_FOUND",
            ErrorCategory::NotFound,
        ));
    }
    if let Some(deal) = item.deal_id.as_deref() {
        #[derive(Deserialize)]
        struct DealAccount {
            account_id: String,
        }
        let row = bind(
            db,
            "SELECT account_id FROM crm_sales_deal_records WHERE tenant=? AND id=?",
            &[JsValue::from_str(tenant), JsValue::from_str(deal)],
        )
        .map_err(uncertain)?
        .first::<DealAccount>(None)
        .await
        .map_err(uncertain)?;
        match row {
            None => {
                return Err(rejected(
                    "ACTIVITIES_INTERACTION_DEAL_NOT_FOUND",
                    ErrorCategory::NotFound,
                ));
            }
            Some(row) if row.account_id != item.account_id => {
                return Err(rejected(
                    "ACTIVITIES_INTERACTION_DEAL_ACCOUNT_MISMATCH",
                    ErrorCategory::InvalidArgument,
                ));
            }
            _ => {}
        }
    }

    if let Some(value) = &item.collaboration {
        if actor.role != "admin" || super::access_members::email(&actor.identity).is_err() {
            return Err(rejected(
                "ACTIVITIES_NOTE_HUMAN_ADMIN_REQUIRED",
                ErrorCategory::Authorization,
            ));
        }
        if !value.mentioned_member.is_empty()
            && !super::access_members::valid_assignee(db, tenant, &value.mentioned_member)
                .await
                .map_err(uncertain)?
        {
            return Err(rejected(
                "ACTIVITIES_NOTE_MENTION_NOT_ELIGIBLE",
                ErrorCategory::InvalidArgument,
            ));
        }
        if !value.reply_to_id.is_empty() {
            let root = get_visible(db, actor, &value.reply_to_id)
                .await
                .map_err(uncertain)?
                .ok_or_else(|| {
                    rejected("ACTIVITIES_NOTE_ROOT_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            if root.kind != InteractionKind::Note
                || root.account_id != item.account_id
                || root.deal_id != item.deal_id
                || root
                    .collaboration
                    .as_ref()
                    .is_some_and(|c| !c.reply_to_id.is_empty())
            {
                return Err(rejected(
                    "ACTIVITIES_NOTE_ROOT_SCOPE_INVALID",
                    ErrorCategory::InvalidArgument,
                ));
            }
        }
    }

    let mut documents = Vec::with_capacity(document_selections.len());
    for selection in document_selections {
        let file = super::documents::interaction_attachment(
            db,
            tenant,
            &item.account_id,
            item.deal_id.as_deref(),
            &selection.document_id,
            selection.version,
        )
        .await
        .map_err(|error| match error.code {
            connectrpc::ErrorCode::NotFound => rejected(
                "ACTIVITIES_INTERACTION_DOCUMENT_NOT_AVAILABLE",
                ErrorCategory::NotFound,
            ),
            connectrpc::ErrorCode::InvalidArgument => rejected(
                "ACTIVITIES_INTERACTION_DOCUMENT_INVALID",
                ErrorCategory::InvalidArgument,
            ),
            _ => uncertain(worker::Error::RustError(
                "Interaction document read unavailable".into(),
            )),
        })?;
        documents.push(InteractionDocument {
            document_id: selection.document_id,
            version: selection.version,
            sha256: file.digest,
        });
    }
    let item = item
        .with_documents(documents)
        .map_err(|error| rejected(error.code, ErrorCategory::InvalidArgument))?;
    let state = serde_json::to_string(&item)
        .map_err(|e| uncertain(worker::Error::RustError(e.to_string())))?;
    let stamp = format!("{:020}", item.occurred_at_nanos);
    let result = bind(db,
        concat!("INSERT INTO crm_activity_interactions(",
          "tenant,id,account_id,deal_id,state,occurred_at_key,idem_key,idem_digest,request_id,actor)",
          " VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING"),
        &[JsValue::from_str(tenant),JsValue::from_str(&item.interaction_id),
          JsValue::from_str(&item.account_id),
          item.deal_id.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
          JsValue::from_str(&state),JsValue::from_str(&stamp),
          JsValue::from_str(key),JsValue::from_str(&digest),
          JsValue::from_str(request_id),JsValue::from_str(&actor.identity)])
          .map_err(uncertain)?.run().await;
    match d1_write::confirm(
        result,
        receipt(db, tenant, key),
        "ACTIVITIES_INTERACTION_CREATE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => Ok(Saved {
            interaction: item,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(prior) => replay(prior, &digest, &item.interaction_id),
    }
}

// The same account-scoped grant is evaluated before pagination and decoding.
pub(super) fn interaction_access() -> &'static str {
    "(json_extract(i.state,'$.telegram_source') IS NULL OR EXISTS (\
       SELECT 1 FROM crm_activity_telegram_interaction_readers reader \
       WHERE reader.tenant=i.tenant AND reader.interaction_id=i.id AND reader.identity=?))"
}

pub(super) async fn get_visible(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
) -> Result<Option<Interaction>> {
    let access = interaction_access();
    let sql = format!(
        "SELECT i.state FROM crm_activity_interactions i WHERE i.tenant=? AND i.id=? AND {access}"
    );
    bind(
        db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .first::<Row>(None)
    .await?
    .map(|row| decode(&row.state))
    .transpose()
}

pub(super) struct ListScope<'a> {
    pub account_id: &'a str,
    pub deal_id: &'a str,
    pub mentioned_to_me: bool,
    pub thread_root_id: &'a str,
}

pub(super) async fn list(
    db: &D1Database,
    actor: &access::Actor,
    scope: ListScope<'_>,
    cursor: &str,
    size: usize,
) -> Result<(Vec<Interaction>, Option<String>, Vec<(String, String)>)> {
    let ListScope {
        account_id,
        deal_id,
        mentioned_to_me,
        thread_root_id,
    } = scope;
    let (after_time, after_id) = if cursor.is_empty() {
        (String::new(), String::new())
    } else {
        let (timestamp, id) = cursor
            .split_once('|')
            .ok_or_else(|| worker::Error::RustError("INVALID_INTERACTION_CURSOR".into()))?;
        if timestamp.len() != 20
            || !timestamp.bytes().all(|ch| ch.is_ascii_digit())
            || crm_activities::interactions::validate_identifier(id).is_err()
        {
            return Err(worker::Error::RustError(
                "INVALID_INTERACTION_CURSOR".into(),
            ));
        }
        (timestamp.to_owned(), id.to_owned())
    };
    let access = interaction_access();
    let sql = format!(
        concat!(
            "SELECT i.id,i.occurred_at_key,i.state,i.account_id, ",
            "(SELECT a.search_name FROM crm_account_records AS a ",
            "WHERE a.tenant=i.tenant AND a.id=i.account_id) AS account_name ",
            "FROM crm_activity_interactions AS i ",
            "WHERE i.tenant=? AND {} AND (?='' OR i.account_id=?) AND (?='' OR i.deal_id=?) ",
            "AND (?=0 OR json_extract(i.state,'$.collaboration.mentioned_member')=?) ",
            "AND (?='' OR (COALESCE(i.deal_id,'')=? AND (i.id=? OR json_extract(i.state,'$.collaboration.reply_to_id')=?))) ",
            "AND (?='' OR i.occurred_at_key<? OR (i.occurred_at_key=? AND i.id<?)) ",
            "ORDER BY i.occurred_at_key DESC,i.id DESC LIMIT ?"
        ),
        access
    );
    let rows = bind(
        db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(account_id),
            JsValue::from_str(account_id),
            JsValue::from_str(deal_id),
            JsValue::from_str(deal_id),
            JsValue::from_f64(if mentioned_to_me { 1.0 } else { 0.0 }),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(thread_root_id),
            JsValue::from_str(deal_id),
            JsValue::from_str(thread_root_id),
            JsValue::from_str(thread_root_id),
            JsValue::from_str(&after_time),
            JsValue::from_str(&after_time),
            JsValue::from_str(&after_time),
            JsValue::from_str(&after_id),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<PageRow>()?;
    let more = rows.len() > size;
    let mut interactions = Vec::with_capacity(rows.len().min(size));
    let mut account_names = Vec::with_capacity(rows.len().min(size));
    let mut next = None;
    for (index, row) in rows.into_iter().enumerate().take(size) {
        if more && index + 1 == size {
            next = Some(format!("{}|{}", row.occurred_at_key, row.id));
        }
        account_names.push((row.account_id, row.account_name));
        interactions.push(decode(&row.state)?);
    }
    Ok((interactions, next, account_names))
}

#[derive(Deserialize)]
struct TelegramFact {
    message_id: String,
    conversation_id: String,
    client_id: String,
    sender: String,
    direction: String,
    actor_identity: Option<String>,
    occurred_at: String,
    recorded_at: String,
}

/// Materialize exact immutable facts from existing Communications storage.
/// If the Party has zero or multiple CRM customer Accounts, do not guess.
/// A later link or account creation is naturally picked up by scheduled sync.
pub(super) async fn project_telegram(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    request_id: &str,
) -> Result<()> {
    use crm_activities::interactions::TelegramInteractionSource;
    let rows=bind(db,
        "SELECT m.message_id,m.conversation_id,client.id AS client_id,CAST(m.sender_user_id AS TEXT) AS sender,\
         m.direction,COALESCE(receipt.actor_identity,m.actor_identity) AS actor_identity,\
         CAST(m.occurred_at AS TEXT) AS occurred_at,CAST(m.recorded_at AS TEXT) AS recorded_at \
         FROM crm_telegram_messages m JOIN crm_telegram_conversations c ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
         LEFT JOIN crm_telegram_outbox receipt ON receipt.tenant=m.tenant AND receipt.account_id=c.account_id \
           AND receipt.conversation_id=m.conversation_id AND receipt.provider_message_id=m.provider_message_id \
           AND receipt.state='accepted_by_telegram' AND m.direction='outbound' \
         JOIN crm_account_records client ON client.tenant=c.tenant AND client.primary_party=c.party_id \
         WHERE m.tenant=? AND c.account_id=? AND m.state<>'tombstoned' \
         AND (m.direction='inbound' OR m.origin='crm_reply' OR receipt.outbox_id IS NOT NULL) \
         AND NOT EXISTS (SELECT 1 FROM crm_account_records other WHERE other.tenant=client.tenant AND other.primary_party=client.primary_party AND other.id<>client.id) \
         AND NOT EXISTS (SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=m.tenant AND json_extract(i.state,'$.telegram_source.message_id')=m.message_id) \
         ORDER BY m.recorded_at,m.message_id LIMIT 100",
        &[JsValue::from_str(tenant),JsValue::from_str(account_id)])?.all().await?.results::<TelegramFact>()?;
    let invalid = || worker::Error::RustError("ACTIVITIES_TELEGRAM_FACT_INVALID".into());
    for row in rows {
        let digest = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&("telegram-interaction-v1", tenant, &row.message_id))
                    .map_err(|_| invalid())?
            )
        );
        let id = format!("telegram-interaction-{digest}");
        let source = TelegramInteractionSource {
            conversation_id: row.conversation_id,
            message_id: row.message_id,
            provider_sender_id: row.sender.parse().map_err(|_| invalid())?,
            inbound: row.direction == "inbound",
        };
        let item = Interaction::telegram(
            id.clone(),
            row.client_id,
            source,
            row.actor_identity.as_deref(),
            row.occurred_at.parse().map_err(|_| invalid())?,
            row.recorded_at.parse().map_err(|_| invalid())?,
        )
        .map_err(|_| invalid())?;
        let state = serde_json::to_string(&item).map_err(|_| invalid())?;
        bind(db,"INSERT INTO crm_activity_interactions(tenant,id,account_id,deal_id,state,occurred_at_key,idem_key,idem_digest,request_id,actor) \
            VALUES(?,?,?,NULL,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
            &[JsValue::from_str(tenant),JsValue::from_str(&id),JsValue::from_str(&item.account_id),
              JsValue::from_str(&state),JsValue::from_str(&format!("{:020}",item.occurred_at_nanos)),
              JsValue::from_str(&id),JsValue::from_str(&digest),JsValue::from_str(request_id),JsValue::from_str(&item.author)])?
            .run().await?;
    }
    Ok(())
}
