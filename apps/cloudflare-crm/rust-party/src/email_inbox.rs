//! Local Email account registry owned by crm-communications.
//! No external transport or provider identity assertion is available.
use super::{access::Actor, bind, now_nanos, telegram_inbox::Page};
use crm_communications::{
    AccountMode, ActorIdentity, EmailAccountId, EmailAddress, GrantId, GrantPermission, GrantSubject,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement, Env};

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

async fn lookup(
    db: &D1Database,
    actor: &Actor,
    key: &str,
) -> Result<Option<StoredReceipt>> {
    bind(
        db,
        "SELECT resource_id,CAST(resource_version AS TEXT) AS resource_version,operation,\
         payload_digest,original_request_id FROM crm_email_mutation_receipts \
         WHERE tenant=? AND actor_identity=? AND idempotency_key=? \
         AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin')",
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(key),
            j(&actor.tenant),
            j(&actor.identity),
        ],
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
    admin(&db, actor).await?;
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
