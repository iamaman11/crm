//! Local Email account registry owned by crm-communications.
//! No external transport or provider identity assertion is available.
use super::{access::Actor, bind, now_nanos, telegram_inbox::Page};
use crm_communications::{
    AccountMode, ActorIdentity, EmailAccountId, EmailAddress, EmailDraftContent, EmailDraftId,
    GrantId, GrantPermission, GrantSubject, EmailDraftPartyLink,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, d1::D1PreparedStatement};
use zeroize::Zeroizing;

#[derive(Debug)]
pub enum Error {
    Forbidden,
    Invalid,
    Conflict,
    Unconfirmed,
    Storage,
}

type Result<T> = std::result::Result<T, Error>;

fn human_db(env: &Env, actor: &Actor) -> Result<D1Database> {
    ActorIdentity::try_new(actor.identity.clone()).map_err(|_| Error::Forbidden)?;
    env.d1("DB").map_err(|_| Error::Storage)
}

fn j(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn digest(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

async fn admin(db: &D1Database, actor: &Actor) -> Result<()> {
    if actor.role != "admin" {
        return Err(Error::Forbidden);
    }
    let live = bind(
        db,
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin'",
        &[j(&actor.tenant), j(&actor.identity)],
    )
    .map_err(|_| Error::Storage)?
    .first::<String>(Some("email"))
    .await
    .map_err(|_| Error::Storage)?;
    if live.is_none() {
        return Err(Error::Forbidden);
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct StoredReceipt {
    pub resource_id: String,
    resource_version: String,
    operation: String,
    payload_digest: String,
    pub original_request_id: String,
}

impl StoredReceipt {
    pub fn version(&self) -> Result<i64> {
        self.resource_version.parse().map_err(|_| Error::Storage)
    }
}

pub struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}

async fn lookup(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<StoredReceipt>> {
    bind(
        db,
        "SELECT resource_id,CAST(resource_version AS TEXT) AS resource_version,operation,\
         payload_digest,original_request_id FROM crm_email_mutation_receipts r \
         WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idempotency_key=?3 \
         AND ((r.operation='draft.create' AND EXISTS(SELECT 1 FROM crm_email_account_access x \
           WHERE x.tenant=r.tenant AND x.account_id=r.account_id AND x.identity=?2)) \
         OR (r.operation<>'draft.create' AND EXISTS (SELECT 1 FROM crm_users \
           WHERE tenant_id=?1 AND email=?2 AND active=1 AND role='admin')))",
        &[j(&actor.tenant), j(&actor.identity), j(key)],
    )
    .map_err(|_| Error::Storage)?
    .first::<StoredReceipt>(None)
    .await
    .map_err(|_| Error::Storage)
}

pub async fn recover(env: &Env, actor: &Actor, key: &str) -> Result<Option<StoredReceipt>> {
    if !(8..=120).contains(&key.len()) {
        return Err(Error::Invalid);
    }
    let db = human_db(env, actor)?;
    lookup(&db, actor, key).await
}

async fn commit(
    db: &D1Database,
    op: &Mutation<'_>,
    operation: &str,
    payload_digest: &str,
    stmt: D1PreparedStatement,
) -> Result<StoredReceipt> {
    admin(db, op.actor).await?;
    let validate = |saved: StoredReceipt| {
        if saved.operation != operation || saved.payload_digest != payload_digest {
            Err(Error::Conflict)
        } else {
            Ok(saved)
        }
    };
    if let Some(saved) = lookup(db, op.actor, op.key).await? {
        return validate(saved);
    }
    let result = stmt.run().await;
    if let Some(saved) = lookup(db, op.actor, op.key).await? {
        return validate(saved);
    }
    admin(db, op.actor).await?;
    match result {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

pub struct CreateAccount {
    pub id: EmailAccountId,
    pub owner: ActorIdentity,
    pub address: EmailAddress,
    pub mode: AccountMode,
}

pub async fn create_account(
    env: &Env,
    op: &Mutation<'_>,
    input: CreateAccount,
) -> Result<StoredReceipt> {
    let db = human_db(env, op.actor)?;
    let mode = match input.mode {
        AccountMode::Personal => "personal",
        AccountMode::Shared => "shared",
    };
    let id = input.id.as_str();
    let owner = input.owner.as_str();
    let address = input.address.as_str();
    let hash = digest(&["account.create", id, owner, address, mode]);
    let stmt = bind(
        &db,
        "INSERT INTO crm_email_accounts(tenant,account_id,owner_identity,address,mode,created_at,\
         actor_identity,request_id,idempotency_key,payload_digest) \
         SELECT ?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),?7,?8,?9,?10 \
         WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?3 AND active=1 AND email NOT LIKE 'service:%') \
         AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?7 AND active=1 AND role='admin') \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(id),
            j(owner),
            j(address),
            j(mode),
            j(&now_nanos().to_string()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )
    .map_err(|_| Error::Storage)?;
    commit(&db, op, "account.create", &hash, stmt).await
}

pub struct CreateGrant {
    pub id: GrantId,
    pub account: EmailAccountId,
    pub subject: GrantSubject,
    pub permission: GrantPermission,
}

pub async fn create_grant(
    env: &Env,
    op: &Mutation<'_>,
    input: CreateGrant,
) -> Result<StoredReceipt> {
    let db = human_db(env, op.actor)?;
    let (kind, subject) = match &input.subject {
        GrantSubject::Employee(id) => ("employee", id.as_str()),
        GrantSubject::Team(id) => ("team", id.as_str()),
    };
    let permission = match input.permission {
        GrantPermission::Read => "read",
        GrantPermission::Reply => "reply",
    };
    let id = input.id.as_str();
    let account = input.account.as_str();
    let hash = digest(&["grant.create", id, account, kind, subject, permission]);
    let stmt = bind(
        &db,
        "INSERT INTO crm_email_account_grants(tenant,grant_id,account_id,subject_kind,subject_id,permission,\
         status,version,created_at,updated_at,created_by,actor_identity,request_id,idempotency_key,payload_digest) \
         SELECT ?1,?2,?3,?4,?5,?6,'active',1,CAST(?7 AS INTEGER),CAST(?7 AS INTEGER),?8,?8,?9,?10,?11 \
         WHERE EXISTS (SELECT 1 FROM crm_email_accounts WHERE tenant=?1 AND account_id=?3 AND mode='shared') \
         AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?8 AND active=1 AND role='admin') \
         AND ((?4='employee' AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?5 AND active=1 AND email NOT LIKE 'service:%')) \
           OR (?4='team' AND EXISTS (SELECT 1 FROM crm_access_teams WHERE tenant=?1 AND id=?5 AND json_extract(state,'$.active')=1))) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(id),
            j(account),
            j(kind),
            j(subject),
            j(permission),
            j(&now_nanos().to_string()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )
    .map_err(|_| Error::Storage)?;
    commit(&db, op, "grant.create", &hash, stmt).await
}

pub async fn revoke_grant(
    env: &Env,
    op: &Mutation<'_>,
    account: &EmailAccountId,
    id: &GrantId,
    expected: i64,
) -> Result<StoredReceipt> {
    let db = human_db(env, op.actor)?;
    let version = expected.to_string();
    let hash = digest(&["grant.revoke", account.as_str(), id.as_str(), &version]);
    let stmt = bind(
        &db,
        "UPDATE crm_email_account_grants SET status='revoked',version=version+1,\
         updated_at=MAX(updated_at+1,CAST(?4 AS INTEGER)),actor_identity=?5,request_id=?6,\
         idempotency_key=?7,payload_digest=?8 \
         WHERE tenant=?1 AND account_id=?2 AND grant_id=?3 AND status='active' AND version=CAST(?9 AS INTEGER) \
         AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?5 AND active=1 AND role='admin')",
        &[
            j(&op.actor.tenant),
            j(account.as_str()),
            j(id.as_str()),
            j(&now_nanos().to_string()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            j(&version),
        ],
    )
    .map_err(|_| Error::Storage)?;
    commit(&db, op, "grant.revoke", &hash, stmt).await
}

#[derive(Deserialize)]
pub struct AccountView {
    pub account_id: String,
    pub owner_identity: String,
    pub address: String,
    pub mode: String,
    pub can_read: u32,
    pub can_reply: u32,
}

#[derive(Deserialize)]
pub struct GrantView {
    pub grant_id: String,
    pub account_id: String,
    pub subject_kind: String,
    pub subject_id: String,
    pub permission: String,
    pub status: String,
    pub version: u32,
}

fn page<T>(mut items: Vec<T>, limit: u32, key: impl Fn(&T) -> &str) -> Page<T> {
    let next_page_token = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items.last().map(|item| key(item).to_owned())
    } else {
        None
    };
    Page {
        items,
        next_page_token,
    }
}

fn validate_page(token: &str, limit: u32) -> Result<()> {
    if !(1..=100).contains(&limit) || token.len() > 128 {
        return Err(Error::Invalid);
    }
    Ok(())
}

pub async fn list_accounts(
    env: &Env,
    actor: &Actor,
    manage: bool,
    search: &str,
    token: &str,
    limit: u32,
    account: Option<&EmailAccountId>,
) -> Result<Page<AccountView>> {
    validate_page(token, limit)?;
    if search.chars().count() > 120 {
        return Err(Error::Invalid);
    }
    let db = human_db(env, actor)?;
    if manage {
        admin(&db, actor).await?;
    }
    let items = bind(
        &db,
        "SELECT a.account_id,a.owner_identity,a.address,a.mode,\
         EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=a.tenant AND x.account_id=a.account_id AND x.identity=?2) AS can_read,\
         EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=a.tenant AND x.account_id=a.account_id AND x.identity=?2 AND x.can_reply=1) AS can_reply \
         FROM crm_email_accounts a WHERE a.tenant=?1 AND a.account_id>?3 \
         AND (?7 IS NULL OR a.account_id=?7) \
         AND (instr(lower(a.address),lower(?4))>0 OR instr(lower(a.account_id),lower(?4))>0) \
         AND ((?5=1 AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?2 AND active=1 AND role='admin')) \
         OR EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=a.tenant AND x.account_id=a.account_id AND x.identity=?2)) \
         ORDER BY a.account_id LIMIT ?6",
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(token),
            j(search.trim()),
            JsValue::from_f64(if manage { 1.0 } else { 0.0 }),
            JsValue::from_f64(f64::from(limit + 1)),
            account.map_or(JsValue::NULL, |value| j(value.as_str())),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<AccountView>()
    .map_err(|_| Error::Storage)?;
    Ok(page(items, limit, |item| &item.account_id))
}

pub async fn list_grants(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    token: &str,
    limit: u32,
) -> Result<Page<GrantView>> {
    validate_page(token, limit)?;
    let db = human_db(env, actor)?;
    admin(&db, actor).await?;
    let items = bind(
        &db,
        "SELECT grant_id,account_id,subject_kind,subject_id,permission,status,version \
         FROM crm_email_account_grants WHERE tenant=?1 AND account_id=?2 AND grant_id>?3 \
         AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?4 AND active=1 AND role='admin') \
         ORDER BY grant_id LIMIT ?5",
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(token),
            j(&actor.identity),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<GrantView>()
    .map_err(|_| Error::Storage)?;
    Ok(page(items, limit, |item| &item.grant_id))
}

async fn draft_access(
    db: &D1Database,
    actor: &Actor,
    account: &EmailAccountId,
    write: bool,
) -> Result<()> {
    let found = bind(
        db,
        "SELECT account_id FROM crm_email_account_access WHERE tenant=?1 AND account_id=?2 \
         AND identity=?3 AND (?4=0 OR can_reply=1) LIMIT 1",
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&actor.identity),
            JsValue::from_f64(if write { 1.0 } else { 0.0 }),
        ],
    )
    .map_err(|_| Error::Storage)?
    .first::<serde_json::Value>(None)
    .await
    .map_err(|_| Error::Storage)?;
    if found.is_none() {
        return Err(Error::Forbidden);
    }
    Ok(())
}

pub struct CreateDraft {
    pub account: EmailAccountId,
    pub id: EmailDraftId,
    pub parent: Option<EmailDraftId>,
    pub content: EmailDraftContent,
    pub party_link: Option<EmailDraftPartyLink>,
}

// Resolve the explicit review against the original ContactPoint and Account
// owners. Version predicates in the write guard fence concurrent changes.
async fn validate_draft_link(
    db: &D1Database,
    actor: &Actor,
    link: &EmailDraftPartyLink,
    recipient: &EmailAddress,
) -> Result<(i64, Option<i64>)> {
    use crm_contact_points::{ContactPointKind, ContactPointStatus};
    use crm_customer_accounts::{AccountPartyRole, AccountStatus};

    admin(db, actor).await?;
    let point = super::contact_points::load(db, &actor.tenant, link.contact())
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::Invalid)?;
    let now = now_nanos();
    if point.party_ref().as_str() != link.party()
        || point.kind() != ContactPointKind::Email
        || point.status() != ContactPointStatus::Active
        || point.normalized_value() != recipient.as_str()
        || point.valid_from_unix_nanos().is_some_and(|time| time > now)
        || point.valid_until_unix_nanos().is_some_and(|time| time <= now)
    {
        return Err(Error::Invalid);
    }
    let account_version = if let Some(id) = link.account() {
        let account = super::accounts::load(db, &actor.tenant, id)
            .await
            .map_err(|_| Error::Storage)?
            .ok_or(Error::Invalid)?;
        if account.status() != AccountStatus::Active
            || !account.party_associations().iter().any(|association| {
                association.role() == AccountPartyRole::Primary
                    && association.party().as_str() == link.party()
            })
        {
            return Err(Error::Invalid);
        }
        Some(account.version())
    } else {
        None
    };
    Ok((point.version(), account_version))
}

pub async fn create_draft(
    env: &Env,
    op: &Mutation<'_>,
    input: CreateDraft,
) -> Result<StoredReceipt> {
    use super::telegram_messages::{email_draft_digest, encrypt_email_draft};
    let db = human_db(env, op.actor)?;
    draft_access(&db, op.actor, &input.account, true).await?;
    if input.parent.as_ref() == Some(&input.id) {
        return Err(Error::Invalid);
    }
    let account = input.account.as_str();
    let id = input.id.as_str();
    let parent = input.parent.as_ref().map(EmailDraftId::as_str);
    let content = (
        input.content.recipient().as_str(),
        input.content.subject(),
        input.content.body(),
    );
    let payload = Zeroizing::new(serde_json::to_string(&content).map_err(|_| Error::Storage)?);
    let link = input.party_link.as_ref();
    let link_intent = link.map(|link| (link.party(), link.contact(), link.account()));
    let intent = Zeroizing::new(
        serde_json::to_string(&(id, parent, &content, link_intent)).map_err(|_| Error::Storage)?,
    );
    let hash = email_draft_digest(env, &op.actor.tenant, account, &intent)
        .await
        .map_err(|_| Error::Storage)?;
    let validate = |saved: StoredReceipt| {
        if saved.operation != "draft.create" || saved.payload_digest != hash {
            Err(Error::Conflict)
        } else {
            Ok(saved)
        }
    };
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    let (point_version, account_version) = if let Some(link) = link {
        let (point, account) =
            validate_draft_link(&db, op.actor, link, input.content.recipient()).await?;
        (Some(point.to_string()), account.map(|version| version.to_string()))
    } else {
        (None, None)
    };
    let (ciphertext, nonce, version) =
        encrypt_email_draft(env, &op.actor.tenant, account, id, &payload)
            .await
            .map_err(|_| Error::Storage)?;
    let result = bind(
        &db,
        "INSERT INTO crm_email_drafts(tenant,account_id,draft_id,thread_id,parent_draft_id,\
         ciphertext,nonce,key_version,created_at,actor_identity,request_id,idempotency_key,payload_digest,party_id,contact_point_id,contact_point_version,customer_account_id,customer_account_version) \
         SELECT ?1,?2,?3,COALESCE((SELECT thread_id FROM crm_email_drafts WHERE tenant=?1 AND account_id=?2 AND draft_id=?4),?3),?4, \
         ?5,?6,?7,CAST(?8 AS INTEGER),?9,?10,?11,?12,?13,?14,CAST(?15 AS INTEGER),?16,CAST(?17 AS INTEGER) \
         WHERE EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=?1 AND x.account_id=?2 AND x.identity=?9 AND x.can_reply=1) \
         AND (?4 IS NULL OR EXISTS(SELECT 1 FROM crm_email_drafts WHERE tenant=?1 AND account_id=?2 AND draft_id=?4)) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(account),
            j(id),
            parent.map_or(JsValue::NULL, j),
            js_sys::Uint8Array::from(ciphertext.as_slice()).buffer().into(),
            js_sys::Uint8Array::from(nonce.as_slice()).buffer().into(),
            JsValue::from_f64(f64::from(version)),
            j(&now_nanos().to_string()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            link.map_or(JsValue::NULL, |link| j(link.party())),
            link.map_or(JsValue::NULL, |link| j(link.contact())),
            point_version.as_deref().map_or(JsValue::NULL, j),
            link.and_then(EmailDraftPartyLink::account).map_or(JsValue::NULL, j),
            account_version.as_deref().map_or(JsValue::NULL, j),
        ],
    )
    .map_err(|_| Error::Storage)?
    .run()
    .await;
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    draft_access(&db, op.actor, &input.account, true).await?;
    match result {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

#[derive(Deserialize)]
struct DraftRow {
    draft_id: String,
    thread_id: String,
    parent_draft_id: Option<String>,
    party_id: Option<String>,
    contact_point_id: Option<String>,
    customer_account_id: Option<String>,
    actor_identity: String,
    created_at: String,
    ciphertext: Vec<u8>,
    nonce: Vec<u8>,
    key_version: u32,
}

pub struct DraftView {
    pub account_id: String,
    pub draft_id: String,
    pub thread_id: String,
    pub parent_draft_id: Option<String>,
    pub party_link: Option<EmailDraftPartyLink>,
    pub actor_identity: String,
    pub created_at: String,
    pub content: EmailDraftContent,
}

const DRAFT_COLUMNS: &str = "d.draft_id,d.thread_id,d.parent_draft_id,d.party_id,d.contact_point_id,d.customer_account_id,d.actor_identity,\
    CAST(d.created_at AS TEXT) AS created_at,d.ciphertext,d.nonce,d.key_version";

async fn decode_draft(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    row: DraftRow,
) -> Result<DraftView> {
    let payload = super::telegram_messages::decrypt_email_draft(
        env,
        &actor.tenant,
        account.as_str(),
        &row.draft_id,
        row.key_version,
        &row.nonce,
        &row.ciphertext,
    )
    .await
    .map_err(|_| Error::Storage)?;
    let (recipient, subject, body): (String, String, String) =
        serde_json::from_str(&payload).map_err(|_| Error::Storage)?;
    let content = EmailDraftContent::try_new(
        EmailAddress::try_new(&recipient).map_err(|_| Error::Storage)?,
        subject,
        body,
    )
    .map_err(|_| Error::Storage)?;
    let party_link = match (row.party_id.as_deref(), row.contact_point_id.as_deref()) {
        (Some(party), Some(contact)) => Some(
            EmailDraftPartyLink::try_new(party, contact, row.customer_account_id.as_deref())
                .map_err(|_| Error::Storage)?,
        ),
        (None, None) if row.customer_account_id.is_none() => None,
        _ => return Err(Error::Storage),
    };
    Ok(DraftView {
        account_id: account.as_str().to_owned(),
        draft_id: row.draft_id,
        thread_id: row.thread_id,
        parent_draft_id: row.parent_draft_id,
        party_link,
        actor_identity: row.actor_identity,
        created_at: row.created_at,
        content,
    })
}

pub async fn get_draft(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    id: &EmailDraftId,
) -> Result<DraftView> {
    let db = human_db(env, actor)?;
    let sql = format!(
        "SELECT {DRAFT_COLUMNS} FROM crm_email_drafts d \
         WHERE d.tenant=?1 AND d.account_id=?2 AND d.draft_id=?3 \
         AND EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?4)"
    );
    let row = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(id.as_str()),
            j(&actor.identity),
        ],
    )
    .map_err(|_| Error::Storage)?
    .first::<DraftRow>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::Forbidden)?;
    let view = decode_draft(env, actor, account, row).await?;
    draft_access(&db, actor, account, false).await?;
    Ok(view)
}

pub async fn list_drafts(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    thread: Option<&EmailDraftId>,
    token: &str,
    limit: u32,
) -> Result<Page<DraftView>> {
    if !(1..=100).contains(&limit) || token.len() > 160 {
        return Err(Error::Invalid);
    }
    let (time, id) = if token.is_empty() {
        (JsValue::NULL, JsValue::NULL)
    } else {
        let (time, id) = token.split_once(':').ok_or(Error::Invalid)?;
        if time
            .parse::<i64>()
            .ok()
            .is_none_or(|value| value < 0 || value.to_string() != time)
        {
            return Err(Error::Invalid);
        }
        EmailDraftId::try_new(id).map_err(|_| Error::Invalid)?;
        (j(time), j(id))
    };
    let db = human_db(env, actor)?;
    draft_access(&db, actor, account, false).await?;
    let sql = format!(
        "SELECT {DRAFT_COLUMNS} FROM crm_email_drafts d WHERE d.tenant=?1 AND d.account_id=?2 \
         AND (?3 IS NULL OR d.thread_id=?3) \
         AND (?4 IS NULL OR d.created_at<CAST(?4 AS INTEGER) OR (d.created_at=CAST(?4 AS INTEGER) AND d.draft_id<?5)) \
         AND EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?6) \
         ORDER BY d.created_at DESC,d.draft_id DESC LIMIT ?7"
    );
    let mut rows = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            thread.map_or(JsValue::NULL, |value| j(value.as_str())),
            time,
            id,
            j(&actor.identity),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<DraftRow>()
    .map_err(|_| Error::Storage)?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("{}:{}", row.created_at, row.draft_id))
    } else {
        None
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(decode_draft(env, actor, account, row).await?);
    }
    draft_access(&db, actor, account, false).await?;
    Ok(Page {
        items,
        next_page_token,
    })
}
