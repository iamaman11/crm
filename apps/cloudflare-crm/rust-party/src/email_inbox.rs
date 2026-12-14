//! Local Email account registry owned by crm-communications.
//! No external transport or provider identity assertion is available.
use super::{access::Actor, bind, now_nanos, telegram_inbox::Page};
use crm_communications::{
    AccountMode, ActorIdentity, EmailAccountId, EmailAddress, EmailDraftContent, EmailDraftId,
    EmailDraftPartyLink, EmailSourceId, GrantId, GrantPermission, GrantSubject, MessageDirection,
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
         payload_digest,original_request_id FROM crm_email_all_mutation_receipts r \
         WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idempotency_key=?3 \
         AND ((r.operation IN ('draft.create','draft.update','draft.discard','observation.read') AND EXISTS(SELECT 1 FROM crm_email_account_access x \
           WHERE x.tenant=r.tenant AND x.account_id=r.account_id AND x.identity=?2)) \
         OR (r.operation NOT IN ('draft.create','draft.update','draft.discard','observation.read') AND EXISTS (SELECT 1 FROM crm_users \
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
    pub ingress_adapter: Option<ActorIdentity>,
    pub auto_case_queue_id: Option<String>,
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
    let adapter = input.ingress_adapter.as_ref().map(ActorIdentity::as_str);
    let queue = input.auto_case_queue_id.as_deref();
    if queue.is_some() && adapter.is_none() {
        return Err(Error::Invalid);
    }
    let hash = if let Some(queue) = queue {
        digest(&[
            "account.create",
            id,
            owner,
            address,
            mode,
            adapter.unwrap_or(""),
            queue,
        ])
    } else if let Some(adapter) = adapter {
        digest(&["account.create", id, owner, address, mode, adapter])
    } else {
        digest(&["account.create", id, owner, address, mode])
    };
    admin(&db, op.actor).await?;
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return if saved.operation == "account.create" && saved.payload_digest == hash {
            Ok(saved)
        } else {
            Err(Error::Conflict)
        };
    }
    if let Some(queue) = queue {
        let ctx = crate::support_cases::Context {
            db: &db,
            tenant: &op.actor.tenant,
            actor: &op.actor.identity,
            request_id: op.request_id,
            key: op.key,
        };
        crate::support_cases::assignment(&ctx, queue, None)
            .await
            .map_err(|_| Error::Storage)?
            .map_err(|_| Error::Invalid)?;
    }
    let stmt = bind(
        &db,
        "INSERT INTO crm_email_accounts(tenant,account_id,owner_identity,address,mode,created_at,\
         actor_identity,request_id,idempotency_key,payload_digest,ingress_adapter_identity,auto_case_queue_id) \
         SELECT ?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),?7,?8,?9,?10,?11,?12 \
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
            adapter.map_or(JsValue::NULL, j),
            queue.map_or(JsValue::NULL, j),
        ],
    )
    .map_err(|_| Error::Storage)?;
    commit(&db, op, "account.create", &hash, stmt).await
}

pub struct ConfigureIntake {
    pub account: EmailAccountId,
    pub adapter: Option<ActorIdentity>,
    pub queue: Option<String>,
    pub expected: i64,
}

pub async fn configure_intake(
    env: &Env,
    op: &Mutation<'_>,
    input: ConfigureIntake,
) -> Result<StoredReceipt> {
    let db = human_db(env, op.actor)?;
    admin(&db, op.actor).await?;
    if input.expected <= 0 || !(8..=120).contains(&op.key.len()) {
        return Err(Error::Invalid);
    }
    let adapter = input.adapter.as_ref().map(ActorIdentity::as_str);
    let queue = input.queue.as_deref();
    if queue.is_some() && adapter.is_none() {
        return Err(Error::Invalid);
    }
    let account = input.account.as_str();
    let hash = digest(&[
        "account.configure_intake",
        account,
        &input.expected.to_string(),
        adapter.unwrap_or(""),
        queue.unwrap_or(""),
    ]);
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return if saved.operation == "account.configure_intake" && saved.payload_digest == hash {
            Ok(saved)
        } else {
            Err(Error::Conflict)
        };
    }
    if let Some(adapter) = adapter {
        let active = bind(
            &db,
            "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin'",
            &[j(&op.actor.tenant), j(adapter)],
        )
        .map_err(|_| Error::Storage)?
        .first::<String>(Some("email"))
        .await
        .map_err(|_| Error::Storage)?;
        if active.is_none() {
            return Err(Error::Invalid);
        }
    }
    if let Some(queue) = queue {
        let ctx = crate::support_cases::Context {
            db: &db,
            tenant: &op.actor.tenant,
            actor: &op.actor.identity,
            request_id: op.request_id,
            key: op.key,
        };
        crate::support_cases::assignment(&ctx, queue, None)
            .await
            .map_err(|_| Error::Storage)?
            .map_err(|_| Error::Invalid)?;
    }
    let stmt = bind(
        &db,
        "UPDATE crm_email_accounts SET ingress_adapter_identity=?1,auto_case_queue_id=?2,\
         intake_config_version=intake_config_version+1,intake_actor_identity=?3,\
         intake_request_id=?4,intake_idempotency_key=?5,intake_payload_digest=?6 \
         WHERE tenant=?7 AND account_id=?8 AND intake_config_version=CAST(?9 AS INTEGER) \
         AND (ingress_adapter_identity IS NOT ?1 OR auto_case_queue_id IS NOT ?2) \
         AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?7 AND u.email=?3 \
         AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')",
        &[
            adapter.map_or(JsValue::NULL, j),
            queue.map_or(JsValue::NULL, j),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            j(&op.actor.tenant),
            j(account),
            j(&input.expected.to_string()),
        ],
    )
    .map_err(|_| Error::Storage)?;
    commit(&db, op, "account.configure_intake", &hash, stmt).await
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
    pub ingress_adapter_identity: Option<String>,
    pub auto_case_queue_id: Option<String>,
    pub version: String,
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
        "SELECT a.account_id,a.owner_identity,a.address,a.mode,CAST(a.intake_config_version AS TEXT) version,CASE WHEN ?5=1 THEN a.ingress_adapter_identity ELSE NULL END ingress_adapter_identity,CASE WHEN ?5=1 THEN a.auto_case_queue_id ELSE NULL END auto_case_queue_id,\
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
    pub observation: Option<String>,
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
        || !point.is_valid_at(now)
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
    if input.parent.as_ref() == Some(&input.id)
        || (input.parent.is_some() && input.observation.is_some())
        || input
            .observation
            .as_deref()
            .is_some_and(|value| !valid_observation_key(value))
    {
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
        serde_json::to_string(&(id, parent, &input.observation, &content, link_intent))
            .map_err(|_| Error::Storage)?,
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
    let observation = if let Some(parent) = input.parent.as_ref() {
        get_draft(env, op.actor, &input.account, parent)
            .await?
            .parent_observation_id
    } else {
        input.observation
    };
    if let Some(observation) = observation.as_deref() {
        let (source, _) = get_observation(env, op.actor, &input.account, observation).await?;
        let sender = EmailAddress::try_new(&source.payload.sender).map_err(|_| Error::Storage)?;
        if source.direction != MessageDirection::Inbound
            || sender.as_str() != input.content.recipient().as_str()
        {
            return Err(Error::Invalid);
        }
    }
    let (point_version, account_version) = if let Some(link) = link {
        let (point, account) =
            validate_draft_link(&db, op.actor, link, input.content.recipient()).await?;
        (
            Some(point.to_string()),
            account.map(|version| version.to_string()),
        )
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
         ciphertext,nonce,key_version,created_at,actor_identity,request_id,idempotency_key,payload_digest,party_id,contact_point_id,contact_point_version,customer_account_id,customer_account_version,parent_observation_id) \
         SELECT ?1,?2,?3,COALESCE((SELECT thread_id FROM crm_email_drafts WHERE tenant=?1 AND account_id=?2 AND draft_id=?4),?3),?4, \
         ?5,?6,?7,CAST(?8 AS INTEGER),?9,?10,?11,?12,?13,?14,CAST(?15 AS INTEGER),?16,CAST(?17 AS INTEGER),?18 \
         WHERE EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=?1 AND x.account_id=?2 AND x.identity=?9 AND x.can_reply=1) \
         AND (?4 IS NULL OR EXISTS(SELECT 1 FROM crm_email_current_drafts WHERE tenant=?1 AND account_id=?2 AND draft_id=?4)) \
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
            observation.as_deref().map_or(JsValue::NULL, j),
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
pub(super) struct DraftRow {
    pub(super) draft_id: String,
    pub(super) thread_id: String,
    pub(super) parent_draft_id: Option<String>,
    pub(super) parent_observation_id: Option<String>,
    pub(super) party_id: Option<String>,
    pub(super) contact_point_id: Option<String>,
    pub(super) customer_account_id: Option<String>,
    pub(super) actor_identity: String,
    pub(super) created_at: String,
    pub(super) version: String,
    pub(super) ciphertext: Vec<u8>,
    pub(super) nonce: Vec<u8>,
    pub(super) key_version: u32,
}

pub struct DraftView {
    pub account_id: String,
    pub draft_id: String,
    pub thread_id: String,
    pub parent_draft_id: Option<String>,
    pub parent_observation_id: Option<String>,
    pub party_link: Option<EmailDraftPartyLink>,
    pub actor_identity: String,
    pub created_at: String,
    pub version: i64,
    pub content: EmailDraftContent,
}

const DRAFT_COLUMNS: &str = "d.draft_id,d.thread_id,d.parent_draft_id,d.parent_observation_id,d.party_id,d.contact_point_id,d.customer_account_id,d.actor_identity,\
    CAST(d.created_at AS TEXT) AS created_at,CAST(d.version AS TEXT) AS version,d.ciphertext,d.nonce,d.key_version";

pub(super) async fn decode_draft(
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
        parent_observation_id: row.parent_observation_id,
        party_link,
        actor_identity: row.actor_identity,
        created_at: row.created_at,
        version: row.version.parse().map_err(|_| Error::Storage)?,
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
        "SELECT {DRAFT_COLUMNS} FROM crm_email_current_drafts d \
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
    require_current_drafts(&db, actor, account, std::slice::from_ref(&view)).await?;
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
        "SELECT {DRAFT_COLUMNS} FROM crm_email_current_drafts d WHERE d.tenant=?1 AND d.account_id=?2 \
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
    require_current_drafts(&db, actor, account, &items).await?;
    Ok(Page {
        items,
        next_page_token,
    })
}

async fn require_current_drafts(
    db: &D1Database,
    actor: &Actor,
    account: &EmailAccountId,
    items: &[DraftView],
) -> Result<()> {
    if items.is_empty() {
        return Ok(());
    }
    // A read already decoded encrypted content. Recheck every inspected
    // version and visibility after decryption, including a concurrent discard.
    let versions = serde_json::to_string(
        &items
            .iter()
            .map(|d| (&d.draft_id, d.version.to_string()))
            .collect::<Vec<_>>(),
    )
    .map_err(|_| Error::Storage)?;
    let count=bind(db,"SELECT CAST(COUNT(*) AS TEXT) AS n FROM json_each(?4) v JOIN crm_email_current_drafts d \
        ON d.tenant=?1 AND d.account_id=?2 AND d.draft_id=json_extract(v.value,'$[0]') \
        AND CAST(d.version AS TEXT)=json_extract(v.value,'$[1]') WHERE EXISTS(SELECT 1 FROM crm_email_account_access x \
        WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?3)",
        &[j(&actor.tenant),j(account.as_str()),j(&actor.identity),j(&versions)]).map_err(|_|Error::Storage)?
        .first::<String>(Some("n")).await.map_err(|_|Error::Storage)?.ok_or(Error::Storage)?;
    if count.parse::<usize>().map_err(|_| Error::Storage)? != items.len() {
        return Err(Error::Conflict);
    }
    Ok(())
}

pub enum DraftChange {
    Update(EmailDraftContent),
    Discard,
}

/// Only the original author with a current REPLY grant may change a local
/// draft. Preserve identity, thread, author and reviewed Party association.
/// No transport intent is created, including when a draft is discarded.
pub async fn change_draft(
    env: &Env,
    op: &Mutation<'_>,
    account: &EmailAccountId,
    id: &EmailDraftId,
    expected: i64,
    change: DraftChange,
) -> Result<StoredReceipt> {
    use super::telegram_messages::{email_draft_digest, encrypt_email_draft};
    if expected <= 0 || expected == i64::MAX {
        return Err(Error::Invalid);
    }
    let db = human_db(env, op.actor)?;
    draft_access(&db, op.actor, account, true).await?;
    let (operation, content) = match &change {
        DraftChange::Update(content) => (
            "draft.update",
            Some((
                content.recipient().as_str(),
                content.subject(),
                content.body(),
            )),
        ),
        DraftChange::Discard => ("draft.discard", None),
    };
    let intent = Zeroizing::new(
        serde_json::to_string(&(operation, id.as_str(), expected, content))
            .map_err(|_| Error::Storage)?,
    );
    let hash = email_draft_digest(env, &op.actor.tenant, account.as_str(), &intent)
        .await
        .map_err(|_| Error::Storage)?;
    let validate = |saved: StoredReceipt| {
        if saved.operation == operation && saved.payload_digest == hash {
            Ok(saved)
        } else {
            Err(Error::Conflict)
        }
    };
    // Recover exact committed evidence even after the visible row disappears.
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    let current = get_draft(env, op.actor, account, id).await?;
    if current.actor_identity != op.actor.identity {
        return Err(Error::Forbidden);
    }
    if current.version != expected {
        return Err(Error::Conflict);
    }
    let (ciphertext, nonce, key_version) = match &change {
        DraftChange::Update(content) => {
            if (current.party_link.is_some() || current.parent_observation_id.is_some())
                && current.content.recipient() != content.recipient()
            {
                return Err(Error::Invalid);
            }
            let payload = Zeroizing::new(
                serde_json::to_string(&(
                    content.recipient().as_str(),
                    content.subject(),
                    content.body(),
                ))
                .map_err(|_| Error::Storage)?,
            );
            let (ciphertext, nonce, version) = encrypt_email_draft(
                env,
                &op.actor.tenant,
                account.as_str(),
                id.as_str(),
                &payload,
            )
            .await
            .map_err(|_| Error::Storage)?;
            (
                js_sys::Uint8Array::from(ciphertext.as_slice())
                    .buffer()
                    .into(),
                js_sys::Uint8Array::from(nonce.as_slice()).buffer().into(),
                JsValue::from_f64(f64::from(version)),
            )
        }
        DraftChange::Discard => (JsValue::NULL, JsValue::NULL, JsValue::NULL),
    };
    let write=bind(&db,"INSERT INTO crm_email_draft_revisions(tenant,account_id,draft_id,version,operation,ciphertext,nonce,key_version,changed_at,actor_identity,request_id,idempotency_key,payload_digest) \
        SELECT ?1,?2,?3,d.version+1,?5,?6,?7,?8,max(d.updated_at,CAST(?9 AS INTEGER)),?10,?11,?12,?13 \
        FROM crm_email_current_drafts d WHERE d.tenant=?1 AND d.account_id=?2 AND d.draft_id=?3 \
        AND d.version=CAST(?4 AS INTEGER) AND d.actor_identity=?10 AND EXISTS(SELECT 1 FROM crm_email_account_access x \
        WHERE x.tenant=d.tenant AND x.account_id=d.account_id AND x.identity=?10 AND x.can_reply=1) ON CONFLICT DO NOTHING",
        &[j(&op.actor.tenant),j(account.as_str()),j(id.as_str()),j(&expected.to_string()),j(operation),
          ciphertext,nonce,key_version,j(&now_nanos().to_string()),j(&op.actor.identity),j(op.request_id),j(op.key),j(&hash)])
        .map_err(|_|Error::Storage)?;
    let outcome = write.run().await;
    if let Some(saved) = lookup(&db, op.actor, op.key)
        .await
        .map_err(|_| Error::Unconfirmed)?
    {
        return validate(saved);
    }
    draft_access(&db, op.actor, account, true).await?;
    match outcome {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

#[derive(Deserialize)]
pub(super) struct ObservationRow {
    pub(super) message_key: String,
    pub(super) source_key: String,
    pub(super) direction: MessageDirection,
    pub(super) occurred_at: String,
    pub(super) observed_at: String,
    pub(super) reference_keys: String,
    pub(super) ciphertext: Vec<u8>,
    pub(super) nonce: Vec<u8>,
    pub(super) key_version: u32,
    pub(super) auto_case_id: Option<String>,
}

#[derive(Deserialize)]
struct EmailThreadRow {
    thread_key: String,
    thread_state: String,
    message_count: String,
    message_key: String,
    source_key: String,
    direction: MessageDirection,
    occurred_at: String,
    observed_at: String,
    reference_keys: String,
    ciphertext: Vec<u8>,
    nonce: Vec<u8>,
    key_version: u32,
    auto_case_id: Option<String>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub struct ObservationPayload {
    pub message_id: String,
    pub source_id: String,
    pub sender: String,
    pub recipients: Vec<String>,
    pub subject: String,
    pub body: String,
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
    // Absent means the adapter did not observe attachment metadata.
    pub attachments: Option<Vec<ObservationAttachmentPayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_evidence: Option<SenderEvidence>,
}

// This assertion is supplied by the explicitly authorized adapter, not derived
// from the From header. Its evidence is encrypted with the original message.
#[derive(Clone, Deserialize, serde::Serialize)]
pub struct SenderEvidence {
    pub authenticated_address: String,
    pub contact_point_id: String,
    pub contact_version: i64,
    pub evidence_ref: String,
}

impl ObservationPayload {
    pub(super) fn matches_content(&self, query: &crm_communications::ChannelContentQuery) -> bool {
        query.matches(&self.subject)
            || query.matches(&self.body)
            || query.matches(&self.sender)
            || self.recipients.iter().any(|value| query.matches(value))
    }
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub struct ObservationAttachmentPayload {
    pub source_reference: String,
    pub media_type: String,
    pub size_bytes: Option<String>,
}

#[derive(Clone)]
pub struct ObservationAttachmentView {
    pub attachment_id: String,
    pub metadata: crm_communications::UnavailableAttachment,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ObservationThreadState {
    Root,
    Resolved,
    PendingReference,
    Ambiguous,
}

#[derive(Clone)]
pub struct ObservationView {
    pub message_key: String,
    pub direction: MessageDirection,
    pub occurred_at: String,
    pub observed_at: String,
    pub payload: ObservationPayload,
    pub attachments: Option<Vec<ObservationAttachmentView>>,
    pub thread_state: Option<ObservationThreadState>,
    pub root_message_id: Option<String>,
    pub read_by_me: bool,
    pub auto_case_id: Option<String>,
}

pub struct EmailThreadSummaryView {
    pub thread_id: String,
    pub state: ObservationThreadState,
    pub message_count: u64,
    pub latest: ObservationView,
}

const OBSERVATION_COLUMNS: &str = "o.message_key,o.source_key,o.direction,CAST(o.occurred_at AS TEXT) AS occurred_at,CAST(o.observed_at AS TEXT) AS observed_at,o.reference_keys,o.ciphertext,o.nonce,o.key_version,(SELECT c.id FROM crm_support_cases c WHERE c.tenant=o.tenant AND c.communication_channel='email' AND c.communication_source_id=o.account_id AND c.communication_record_id=o.message_key) auto_case_id";

fn valid_observation_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn observation_headers(
    actor: &Actor,
    account: &EmailAccountId,
    payload: &ObservationPayload,
) -> Result<(
    crm_communications::EmailObservationKey,
    crm_communications::EmailThreadHeaders,
)> {
    use crm_communications::{EmailMessageId, EmailObservationKey, EmailThreadHeaders, TenantId};
    let parse = |value: &String| EmailMessageId::try_new(value).map_err(|_| Error::Storage);
    let key = EmailObservationKey::new(
        TenantId::try_new(&actor.tenant).map_err(|_| Error::Storage)?,
        account.clone(),
        parse(&payload.message_id)?,
    );
    let headers = EmailThreadHeaders::try_new(
        key.clone(),
        payload
            .in_reply_to
            .iter()
            .map(parse)
            .collect::<Result<Vec<_>>>()?,
        payload
            .references
            .iter()
            .map(parse)
            .collect::<Result<Vec<_>>>()?,
    )
    .map_err(|_| Error::Storage)?;
    Ok((key, headers))
}

pub(super) async fn decode_observation(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    row: ObservationRow,
) -> Result<ObservationView> {
    use super::telegram_messages::{decrypt_email_observation, email_observation_fingerprint};
    let plaintext = decrypt_email_observation(
        env,
        &actor.tenant,
        account.as_str(),
        &row.message_key,
        row.key_version,
        &row.nonce,
        &row.ciphertext,
    )
    .await
    .map_err(|_| Error::Storage)?;
    let payload: ObservationPayload =
        serde_json::from_str(&plaintext).map_err(|_| Error::Storage)?;
    let (identity, _) = observation_headers(actor, account, &payload)?;
    let owner = crm_communications::ChannelMessageIdentity::Email(identity);
    let attachments = if let Some(items) = &payload.attachments {
        let mut seen = std::collections::BTreeSet::new();
        let mut result = Vec::new();
        for item in items {
            if !seen.insert(item.source_reference.as_str()) {
                return Err(Error::Storage);
            }
            let size = item
                .size_bytes
                .as_deref()
                .map(|value| {
                    let parsed = value.parse::<u64>().map_err(|_| Error::Storage)?;
                    if parsed.to_string() != value {
                        return Err(Error::Storage);
                    }
                    Ok(parsed)
                })
                .transpose()?;
            // D1 uses signed 64-bit sizes. Out-of-range metadata is
            // quarantined, not a claim that the bytes were inspected.
            let metadata = crm_communications::UnavailableAttachment::try_new(
                owner.clone(),
                &item.source_reference,
                &item.media_type,
                size,
                i64::MAX as u64,
            )
            .map_err(|_| Error::Storage)?;
            let attachment_id = email_observation_fingerprint(
                env,
                &actor.tenant,
                account.as_str(),
                &format!("attachment:{}", row.message_key),
                &item.source_reference,
            )
            .await
            .map_err(|_| Error::Storage)?;
            result.push(ObservationAttachmentView {
                attachment_id,
                metadata,
            });
        }
        Some(result)
    } else {
        None
    };
    let source = EmailSourceId::try_new(&payload.source_id).map_err(|_| Error::Storage)?;
    EmailAddress::try_new(&payload.sender).map_err(|_| Error::Storage)?;
    for recipient in &payload.recipients {
        EmailAddress::try_new(recipient).map_err(|_| Error::Storage)?;
    }
    if email_observation_fingerprint(
        env,
        &actor.tenant,
        account.as_str(),
        "message",
        &payload.message_id,
    )
    .await
    .map_err(|_| Error::Storage)?
        != row.message_key
        || email_observation_fingerprint(
            env,
            &actor.tenant,
            account.as_str(),
            "source",
            source.as_str(),
        )
        .await
        .map_err(|_| Error::Storage)?
            != row.source_key
    {
        return Err(Error::Storage);
    }
    let persisted: Vec<String> =
        serde_json::from_str(&row.reference_keys).map_err(|_| Error::Storage)?;
    let mut expected = Vec::new();
    for reference in payload.references.iter().chain(&payload.in_reply_to) {
        expected.push(
            email_observation_fingerprint(
                env,
                &actor.tenant,
                account.as_str(),
                "message",
                reference,
            )
            .await
            .map_err(|_| Error::Storage)?,
        );
    }
    if persisted != expected {
        return Err(Error::Storage);
    }
    Ok(ObservationView {
        message_key: row.message_key,
        direction: row.direction,
        occurred_at: row.occurred_at,
        observed_at: row.observed_at,
        payload,
        attachments,
        thread_state: None,
        root_message_id: None,
        read_by_me: false,
        auto_case_id: row.auto_case_id,
    })
}

/// Only the explicitly configured, currently active signed adapter can submit
/// an inbound observation. An RFC From header is not a verified CRM contact.
#[derive(Deserialize)]
struct IngressAuthority {
    address: String,
    config_version: String,
    adapter_version: String,
}

async fn ingress_authority(
    db: &D1Database,
    actor: &Actor,
    account: &EmailAccountId,
) -> Result<IngressAuthority> {
    admin(db, actor).await?;
    bind(
        db,
        "SELECT a.address,CAST(a.intake_config_version AS TEXT) config_version,CAST(u.version AS TEXT) adapter_version FROM crm_email_accounts a JOIN crm_users u ON u.tenant_id=a.tenant \
         AND u.email=a.ingress_adapter_identity AND u.active=1 AND u.role='admin' \
         WHERE a.tenant=? AND a.account_id=? AND u.email=?",
        &[j(&actor.tenant), j(account.as_str()), j(&actor.identity)],
    )
    .map_err(|_| Error::Storage)?
    .first::<IngressAuthority>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::Forbidden)
}

pub async fn ingest_observation(
    env: &Env,
    op: &Mutation<'_>,
    account: &EmailAccountId,
    mut payload: ObservationPayload,
    occurred_at: i64,
) -> Result<StoredReceipt> {
    use super::telegram_messages::{email_observation_fingerprint, encrypt_email_observation};
    let db = human_db(env, op.actor)?;
    let authority = ingress_authority(&db, op.actor, account).await?;
    let now = now_nanos();
    if !(8..=120).contains(&op.key.len())
        || occurred_at < 0
        || occurred_at > now
        || payload.subject.len() > 4096
        || payload.body.len() > 262_144
        || payload.recipients.is_empty()
        || payload.recipients.len() > 100
        || payload.references.len() + payload.in_reply_to.len() > 100
        || payload
            .attachments
            .as_ref()
            .is_some_and(|items| items.len() > 100)
    {
        return Err(Error::Invalid);
    }
    let normalize = |value: &str| {
        EmailAddress::try_new(value)
            .map(|address| address.as_str().to_owned())
            .map_err(|_| Error::Invalid)
    };
    payload.sender = normalize(&payload.sender)?;
    payload.recipients = payload
        .recipients
        .iter()
        .map(|value| normalize(value))
        .collect::<Result<Vec<_>>>()?;
    if !payload.recipients.contains(&authority.address) {
        return Err(Error::Invalid);
    }
    if let Some(evidence) = &mut payload.sender_evidence {
        evidence.authenticated_address = normalize(&evidence.authenticated_address)?;
        if evidence.authenticated_address != payload.sender
            || evidence.contact_version <= 0
            || evidence.contact_point_id.trim().is_empty()
            || evidence.contact_point_id.len() > 128
            || evidence.evidence_ref.trim().is_empty()
            || evidence.evidence_ref.len() > 512
            || evidence.evidence_ref.chars().any(char::is_control)
        {
            return Err(Error::Invalid);
        }
    }
    let (identity, _) =
        observation_headers(op.actor, account, &payload).map_err(|_| Error::Invalid)?;
    let source = EmailSourceId::try_new(&payload.source_id).map_err(|_| Error::Invalid)?;
    let message_identity = crm_communications::ChannelMessageIdentity::Email(identity);
    if let Some(items) = &payload.attachments {
        let mut seen = std::collections::BTreeSet::new();
        for item in items {
            if !seen.insert(item.source_reference.as_str()) {
                return Err(Error::Invalid);
            }
            let size = item
                .size_bytes
                .as_deref()
                .map(str::parse::<u64>)
                .transpose()
                .map_err(|_| Error::Invalid)?;
            crm_communications::UnavailableAttachment::try_new(
                message_identity.clone(),
                &item.source_reference,
                &item.media_type,
                size,
                i64::MAX as u64,
            )
            .map_err(|_| Error::Invalid)?;
        }
    }
    let tenant = &op.actor.tenant;
    let account = account.as_str();
    let message_key =
        email_observation_fingerprint(env, tenant, account, "message", &payload.message_id)
            .await
            .map_err(|_| Error::Storage)?;
    let source_key = email_observation_fingerprint(env, tenant, account, "source", source.as_str())
        .await
        .map_err(|_| Error::Storage)?;
    let mut references = Vec::new();
    for reference in payload.references.iter().chain(&payload.in_reply_to) {
        let key = email_observation_fingerprint(env, tenant, account, "message", reference)
            .await
            .map_err(|_| Error::Storage)?;
        if key == message_key {
            return Err(Error::Invalid);
        }
        references.push(key);
    }
    let reference_keys = serde_json::to_string(&references).map_err(|_| Error::Storage)?;
    let plaintext = Zeroizing::new(serde_json::to_string(&payload).map_err(|_| Error::Storage)?);
    let intent = Zeroizing::new(
        serde_json::to_string(&(occurred_at, plaintext.as_str())).map_err(|_| Error::Storage)?,
    );
    let hash = email_observation_fingerprint(env, tenant, account, "ingress-intent", &intent)
        .await
        .map_err(|_| Error::Storage)?;
    let validate = |saved: StoredReceipt| {
        if saved.operation == "observation.ingest"
            && saved.resource_id == message_key
            && saved.payload_digest == hash
        {
            Ok(saved)
        } else {
            Err(Error::Conflict)
        }
    };
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    let (ciphertext, nonce, key_version) =
        encrypt_email_observation(env, tenant, account, &message_key, &plaintext)
            .await
            .map_err(|_| Error::Storage)?;
    let sender_evidence = payload.sender_evidence.as_ref();
    let result = bind(
        &db,
        "INSERT INTO crm_email_observations(tenant,account_id,message_key,source_key,direction,occurred_at,observed_at,\
         reference_keys,ciphertext,nonce,key_version,ingress_actor_identity,ingress_key,ingress_digest,ingress_request_id,\
         intake_contact_id,intake_contact_version,intake_adapter_version,intake_config_version) \
         SELECT ?1,?2,?3,?4,'inbound',CAST(?5 AS INTEGER),CAST(?6 AS INTEGER),?7,?8,?9,?10,?11,?12,?13,?14,\
         CASE WHEN a.auto_case_queue_id IS NOT NULL THEN cp.id END,\
         CASE WHEN a.auto_case_queue_id IS NOT NULL THEN cp.version END,\
         CASE WHEN a.auto_case_queue_id IS NOT NULL AND cp.id IS NOT NULL THEN u.version END,\
         CASE WHEN a.auto_case_queue_id IS NOT NULL AND cp.id IS NOT NULL THEN a.intake_config_version END \
         FROM crm_email_accounts a JOIN crm_users u ON u.tenant_id=a.tenant \
         AND u.email=a.ingress_adapter_identity AND u.active=1 AND u.role='admin' \
         LEFT JOIN crm_contact_point_records cp ON cp.tenant=a.tenant AND cp.id=?15 AND cp.version=CAST(?16 AS INTEGER) \
         AND json_extract(cp.state,'$.kind')='email' AND json_extract(cp.state,'$.status')='active' \
         AND json_extract(cp.state,'$.verification.state')='verified' AND json_extract(cp.state,'$.normalized_value')=?17 \
         AND (json_extract(cp.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_from_unix_nanos') AS INTEGER)<=CAST(?6 AS INTEGER)) \
         AND (json_extract(cp.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_until_unix_nanos') AS INTEGER)>CAST(?6 AS INTEGER)) \
         WHERE a.tenant=?1 AND a.account_id=?2 AND u.email=?11 AND (?15 IS NULL OR cp.id IS NOT NULL) \
         AND a.intake_config_version=CAST(?18 AS INTEGER) AND u.version=CAST(?19 AS INTEGER) \
         ON CONFLICT DO NOTHING",
        &[
            j(tenant),
            j(account),
            j(&message_key),
            j(&source_key),
            j(&occurred_at.to_string()),
            j(&now.to_string()),
            j(&reference_keys),
            js_sys::Uint8Array::from(ciphertext.as_slice()).buffer().into(),
            js_sys::Uint8Array::from(nonce.as_slice()).buffer().into(),
            JsValue::from_f64(f64::from(key_version)),
            j(&op.actor.identity),
            j(op.key),
            j(&hash),
            j(op.request_id),
            sender_evidence.map_or(JsValue::NULL, |e| j(&e.contact_point_id)),
            sender_evidence.map_or(JsValue::NULL, |e| j(&e.contact_version.to_string())),
            j(&payload.sender),
            j(&authority.config_version),
            j(&authority.adapter_version),
        ],
    )
    .map_err(|_| Error::Storage)?
    .run()
    .await;
    let _current = ingress_authority(
        &db,
        op.actor,
        &EmailAccountId::try_new(account).map_err(|_| Error::Invalid)?,
    )
    .await?;
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    // A provider replay with another command key still returns the exact
    // immutable original receipt; a changed payload or reused source conflicts.
    let saved = bind(
        &db,
        "SELECT message_key resource_id,'1' resource_version,'observation.ingest' operation,\
         ingress_digest payload_digest,ingress_request_id original_request_id FROM crm_email_observations \
         WHERE tenant=? AND account_id=? AND message_key=? AND source_key=? AND ingress_actor_identity=?",
        &[j(tenant), j(account), j(&message_key), j(&source_key), j(&op.actor.identity)],
    )
    .map_err(|_| Error::Storage)?
    .first::<StoredReceipt>(None)
    .await
    .map_err(|_| Error::Storage)?;
    if let Some(saved) = saved {
        return validate(saved);
    }
    match result {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

/// Read-only batch lookup of local reader marks. The live account access
/// predicate also protects the metadata; callers recheck before returning.
async fn read_marks(
    db: &D1Database,
    actor: &Actor,
    account: &EmailAccountId,
    keys: Vec<&str>,
) -> Result<std::collections::BTreeSet<String>> {
    #[derive(Deserialize)]
    struct Mark {
        message_key: String,
    }
    let keys = serde_json::to_string(&keys).map_err(|_| Error::Storage)?;
    let rows = bind(
        db,
        "SELECT m.message_key FROM json_each(?4) k JOIN crm_email_read_marks m \
         ON m.tenant=?1 AND m.account_id=?2 AND m.actor_identity=?3 AND m.message_key=k.value \
         WHERE EXISTS(SELECT 1 FROM crm_email_account_access x \
           WHERE x.tenant=m.tenant AND x.account_id=m.account_id AND x.identity=?3)",
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&actor.identity),
            j(&keys),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<Mark>()
    .map_err(|_| Error::Storage)?;
    Ok(rows.into_iter().map(|row| row.message_key).collect())
}

/// Mark an observation explicitly; first insert is the sole version-1
/// transition. Existing receipts recover lost responses without another write.
pub async fn mark_observation_read(
    env: &Env,
    op: &Mutation<'_>,
    account: &EmailAccountId,
    message_key: &str,
) -> Result<StoredReceipt> {
    if !valid_observation_key(message_key) {
        return Err(Error::Invalid);
    }
    let db = human_db(env, op.actor)?;
    draft_access(&db, op.actor, account, false).await?;
    let hash = digest(&["observation.read", account.as_str(), message_key]);
    let validate = |saved: StoredReceipt| {
        if saved.operation != "observation.read" || saved.payload_digest != hash {
            Err(Error::Conflict)
        } else {
            Ok(saved)
        }
    };
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    let result = bind(
        &db,
        "INSERT INTO crm_email_read_marks(tenant,account_id,message_key,actor_identity,idempotency_key,payload_digest,request_id) \
         SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM crm_email_observations o \
           WHERE o.tenant=?1 AND o.account_id=?2 AND o.message_key=?3) \
         AND EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=?1 AND x.account_id=?2 AND x.identity=?4) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(account.as_str()),
            j(message_key),
            j(&op.actor.identity),
            j(op.key),
            j(&hash),
            j(op.request_id),
        ],
    )
    .map_err(|_| Error::Storage)?
    .run()
    .await;
    if let Some(saved) = lookup(&db, op.actor, op.key).await? {
        return validate(saved);
    }
    draft_access(&db, op.actor, account, false).await?;
    match result {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

fn set_thread_resolution(
    item: &mut ObservationView,
    resolution: &crm_communications::EmailThreadResolution,
) {
    use crm_communications::EmailThreadResolution as R;
    match resolution {
        R::Root(key) => {
            item.thread_state = Some(ObservationThreadState::Root);
            item.root_message_id = Some(key.root_message().as_str().to_owned());
        }
        R::Resolved(key) => {
            item.thread_state = Some(ObservationThreadState::Resolved);
            item.root_message_id = Some(key.root_message().as_str().to_owned());
        }
        R::PendingReference(_) => {
            item.thread_state = Some(ObservationThreadState::PendingReference);
            item.root_message_id = None;
        }
        R::Ambiguous => {
            item.thread_state = Some(ObservationThreadState::Ambiguous);
            item.root_message_id = None;
        }
    }
}

/// Resolve only actual RFC reference ancestors for the current page. The
/// reference projection is keyed and mailbox-scoped; no subject or body match
/// can create a thread. One graph is shared by the page instead of N+1 reads.
async fn resolve_page_threads(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    db: &D1Database,
    items: &mut [ObservationView],
) -> Result<()> {
    use crm_communications::EmailThreadGraph;
    if items.is_empty() {
        return Ok(());
    }
    let keys = serde_json::to_string(
        &items
            .iter()
            .map(|item| item.message_key.clone())
            .collect::<Vec<_>>(),
    )
    .map_err(|_| Error::Storage)?;
    let sql = format!(
        "WITH RECURSIVE ancestors(key) AS (\
         SELECT CAST(value AS TEXT) FROM json_each(?3) UNION \
         SELECT r.referenced_message_key FROM ancestors a \
         JOIN crm_email_observation_references r ON r.tenant=?1 AND r.account_id=?2 AND r.message_key=a.key) \
         SELECT {OBSERVATION_COLUMNS} FROM ancestors a \
         JOIN crm_email_observations o ON o.tenant=?1 AND o.account_id=?2 AND o.message_key=a.key \
         WHERE EXISTS(SELECT 1 FROM crm_email_account_access x \
           WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity=?4) \
         AND NOT EXISTS(SELECT 1 FROM json_each(?3) seed WHERE seed.value=o.message_key)"
    );
    let rows = bind(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&keys),
            j(&actor.identity),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ObservationRow>()
    .map_err(|_| Error::Storage)?;
    // Page rows were already authenticated and decrypted by the caller.
    // Reuse them and fetch only additional ancestors.
    let (first, _) = observation_headers(actor, account, &items[0].payload)?;
    let mut graph = EmailThreadGraph::try_new(first.scope()).map_err(|_| Error::Storage)?;
    for item in items.iter() {
        let (_, headers) = observation_headers(actor, account, &item.payload)?;
        graph.observe(headers).map_err(|_| Error::Storage)?;
    }
    for row in rows {
        let view = decode_observation(env, actor, account, row).await?;
        let (_, headers) = observation_headers(actor, account, &view.payload)?;
        graph.observe(headers).map_err(|_| Error::Storage)?;
    }
    let marks = read_marks(
        db,
        actor,
        account,
        items.iter().map(|item| item.message_key.as_str()).collect(),
    )
    .await?;
    for item in items {
        item.read_by_me = marks.contains(&item.message_key);
        let (key, _) = observation_headers(actor, account, &item.payload)?;
        let resolution = graph.resolve(&key).map_err(|_| Error::Storage)?;
        set_thread_resolution(item, &resolution);
    }
    Ok(())
}

/// Shared, mailbox-scoped RFC thread projection for both Inbox surfaces.
/// SQL fragments select only trusted, fixed parameter layouts; never user SQL.
pub(super) enum ThreadProjectionScope {
    Account,
    Tenant,
    RootComponent,
}

pub(super) fn thread_projection(scope: ThreadProjectionScope) -> String {
    // Detail reads can restrict the same classification to the indexed
    // connected component of the known root, without changing its meaning.
    // Include both directions: a descendant may refer to a second root,
    // a missing parent or a cycle and must still be classified as ambiguous
    // or pending, not silently joined to the selected root.
    let (prefix, source, account_filter, identity) = match scope {
        ThreadProjectionScope::Account => {
            ("", "crm_email_observations o", "AND o.account_id=?2", "?3")
        }
        ThreadProjectionScope::Tenant => ("", "crm_email_observations o", "AND ?3 IS NULL", "?2"),
        ThreadProjectionScope::RootComponent => (
            r#"email_component(key) AS (
               SELECT ?4 UNION
               SELECT r.message_key FROM email_component c
                 JOIN crm_email_observation_references r
                   ON r.tenant=?1 AND r.account_id=?2 AND r.referenced_message_key=c.key
               UNION
               SELECT r.referenced_message_key FROM email_component c
                 JOIN crm_email_observation_references r
                   ON r.tenant=?1 AND r.account_id=?2 AND r.message_key=c.key
             ),"#,
            "email_component c JOIN crm_email_observations o ON o.tenant=?1 AND o.account_id=?2 AND o.message_key=c.key",
            "AND o.account_id=?2",
            "?3",
        ),
    };
    format!(
        r#"{prefix}email_visible AS (
           SELECT o.account_id,o.message_key,o.occurred_at
           FROM {source}
           WHERE o.tenant=?1 {account_filter}
             AND EXISTS(SELECT 1 FROM crm_email_account_access x
               WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity={identity})
         ),
         email_ancestors(account_id,start_key,key) AS (
           SELECT account_id,message_key,message_key FROM email_visible UNION
           SELECT a.account_id,a.start_key,r.referenced_message_key FROM email_ancestors a
             JOIN crm_email_observation_references r
               ON r.tenant=?1 AND r.account_id=a.account_id AND r.message_key=a.key
         ),
         email_classified AS (
           SELECT a.account_id,a.start_key,
             SUM(CASE WHEN o.message_key IS NULL THEN 1 ELSE 0 END) AS missing_count,
             MAX(CASE WHEN EXISTS(
               SELECT 1 FROM crm_email_observation_references edge
               JOIN email_ancestors path ON path.account_id=edge.account_id
                 AND path.start_key=edge.referenced_message_key AND path.key=edge.message_key
               WHERE edge.tenant=?1 AND edge.account_id=a.account_id AND edge.message_key=a.key
             ) THEN 1 ELSE 0 END) AS has_cycle,
             COUNT(DISTINCT CASE WHEN o.message_key IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM crm_email_observation_references parent
               WHERE parent.tenant=?1 AND parent.account_id=a.account_id AND parent.message_key=a.key
             ) THEN a.key END) AS root_count,
             MIN(CASE WHEN o.message_key IS NOT NULL AND NOT EXISTS(
               SELECT 1 FROM crm_email_observation_references parent
               WHERE parent.tenant=?1 AND parent.account_id=a.account_id AND parent.message_key=a.key
             ) THEN a.key END) AS root_key
           FROM email_ancestors a LEFT JOIN email_visible o
             ON o.account_id=a.account_id AND o.message_key=a.key
           GROUP BY a.account_id,a.start_key
         ),
         email_thread_members AS (
           SELECT account_id,start_key AS message_key,
             CASE WHEN has_cycle=0 AND root_count=1 AND missing_count=0 THEN root_key ELSE start_key END AS thread_key,
             CASE WHEN has_cycle=1 OR root_count>1 THEN 'ambiguous'
               WHEN missing_count>0 THEN 'pending_reference'
               WHEN root_count=1 THEN CASE WHEN root_key=start_key THEN 'root' ELSE 'resolved' END
               ELSE 'ambiguous' END AS thread_state
           FROM email_classified
         ),
         email_ranked AS (
           SELECT m.account_id,m.thread_key,m.thread_state,o.message_key,o.occurred_at,
             ROW_NUMBER() OVER(PARTITION BY m.account_id,m.thread_key ORDER BY o.occurred_at DESC,o.message_key DESC) AS position,
             COUNT(*) OVER(PARTITION BY m.account_id,m.thread_key) AS message_count
           FROM email_thread_members m JOIN email_visible o
             ON o.account_id=m.account_id AND o.message_key=m.message_key
         )"#
    )
}

/// List one row per exact RFC thread, not one row per message page. The query
/// resolves roots from indexed mailbox-scoped reference edges and keeps
/// pending/ambiguous messages isolated under their own opaque thread IDs.
pub async fn list_threads(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    token: &str,
    limit: u32,
) -> Result<Page<EmailThreadSummaryView>> {
    if !(1..=100).contains(&limit) || token.len() > 160 {
        return Err(Error::Invalid);
    }
    let (time, key) = if token.is_empty() {
        (JsValue::NULL, JsValue::NULL)
    } else {
        let (time, key) = token.split_once(':').ok_or(Error::Invalid)?;
        if !valid_observation_key(key)
            || time
                .parse::<i64>()
                .ok()
                .is_none_or(|value| value < 0 || value.to_string() != time)
        {
            return Err(Error::Invalid);
        }
        (j(time), j(key))
    };
    let db = human_db(env, actor)?;
    draft_access(&db, actor, account, false).await?;
    let projection = thread_projection(ThreadProjectionScope::Account);
    let sql = format!(
        r#"WITH RECURSIVE {projection}
         SELECT {OBSERVATION_COLUMNS},r.thread_key AS thread_key,r.thread_state AS thread_state,
           CAST(r.message_count AS TEXT) AS message_count
         FROM email_ranked r JOIN crm_email_observations o
           ON o.tenant=?1 AND o.account_id=r.account_id AND o.message_key=r.message_key
         WHERE r.position=1 AND (?4 IS NULL OR r.occurred_at<CAST(?4 AS INTEGER)
           OR (r.occurred_at=CAST(?4 AS INTEGER) AND r.thread_key<?5))
         ORDER BY r.occurred_at DESC,r.thread_key DESC LIMIT ?6"#
    );
    let mut rows = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&actor.identity),
            time,
            key,
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| {
        worker::console_log!("COMMUNICATIONS_EMAIL_THREAD_LIST_FAILURE phase=bind");
        Error::Storage
    })?
    .all()
    .await
    .map_err(|_| {
        worker::console_log!("COMMUNICATIONS_EMAIL_THREAD_LIST_FAILURE phase=query");
        Error::Storage
    })?
    .results::<EmailThreadRow>()
    .map_err(|_| {
        worker::console_log!("COMMUNICATIONS_EMAIL_THREAD_LIST_FAILURE phase=decode_row");
        Error::Storage
    })?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("{}:{}", row.occurred_at, row.thread_key))
    } else {
        None
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        if !valid_observation_key(&row.thread_key) {
            return Err(Error::Storage);
        }
        let state = match row.thread_state.as_str() {
            "root" => ObservationThreadState::Root,
            "resolved" => ObservationThreadState::Resolved,
            "pending_reference" => ObservationThreadState::PendingReference,
            "ambiguous" => ObservationThreadState::Ambiguous,
            _ => return Err(Error::Storage),
        };
        let message_count = row
            .message_count
            .parse::<u64>()
            .map_err(|_| Error::Storage)?;
        if message_count == 0 {
            return Err(Error::Storage);
        }
        let observation = ObservationRow {
            message_key: row.message_key,
            source_key: row.source_key,
            direction: row.direction,
            occurred_at: row.occurred_at,
            observed_at: row.observed_at,
            reference_keys: row.reference_keys,
            ciphertext: row.ciphertext,
            nonce: row.nonce,
            key_version: row.key_version,
            auto_case_id: row.auto_case_id,
        };
        let mut latest = decode_observation(env, actor, account, observation).await?;
        latest.thread_state = Some(state);
        items.push(EmailThreadSummaryView {
            thread_id: row.thread_key,
            state,
            message_count,
            latest,
        });
    }
    // Root identity is part of the same wire contract as observation reads.
    // Authenticate only the roots needed for this page in one indexed read,
    // not every ancestor and not one D1 request per thread.
    let root_keys: Vec<&str> = items
        .iter()
        .filter(|item| item.state == ObservationThreadState::Resolved)
        .map(|item| item.thread_id.as_str())
        .collect();
    let mut roots = std::collections::BTreeMap::new();
    if !root_keys.is_empty() {
        let keys = serde_json::to_string(&root_keys).map_err(|_| Error::Storage)?;
        let sql = format!(
            "SELECT {OBSERVATION_COLUMNS} FROM json_each(?3) seed \
             JOIN crm_email_observations o ON o.tenant=?1 AND o.account_id=?2 AND o.message_key=seed.value \
             WHERE EXISTS(SELECT 1 FROM crm_email_account_access x \
               WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity=?4)"
        );
        let rows = bind(
            &db,
            &sql,
            &[
                j(&actor.tenant),
                j(account.as_str()),
                j(&keys),
                j(&actor.identity),
            ],
        )
        .map_err(|_| Error::Storage)?
        .all()
        .await
        .map_err(|_| Error::Storage)?
        .results::<ObservationRow>()
        .map_err(|_| Error::Storage)?;
        for row in rows {
            let root = decode_observation(env, actor, account, row).await?;
            if !root.payload.references.is_empty() || !root.payload.in_reply_to.is_empty() {
                return Err(Error::Storage);
            }
            roots.insert(root.message_key, root.payload.message_id);
        }
    }
    let marks = read_marks(
        &db,
        actor,
        account,
        items
            .iter()
            .map(|item| item.latest.message_key.as_str())
            .collect(),
    )
    .await?;
    draft_access(&db, actor, account, false).await?;
    for item in &mut items {
        item.latest.read_by_me = marks.contains(&item.latest.message_key);
        item.latest.root_message_id = match item.state {
            ObservationThreadState::Root => Some(item.latest.payload.message_id.clone()),
            ObservationThreadState::Resolved => {
                Some(roots.remove(&item.thread_id).ok_or(Error::Storage)?)
            }
            ObservationThreadState::PendingReference | ObservationThreadState::Ambiguous => None,
        };
    }
    Ok(Page {
        items,
        next_page_token,
    })
}

pub async fn list_observations(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    message_id: &str,
    content_query: &str,
    token: &str,
    limit: u32,
) -> Result<Page<ObservationView>> {
    if !(1..=100).contains(&limit) || token.len() > 160 {
        return Err(Error::Invalid);
    }
    let query = if content_query.is_empty() {
        None
    } else {
        Some(
            crm_communications::ChannelContentQuery::try_new(content_query)
                .map_err(|_| Error::Invalid)?,
        )
    };
    if !message_id.is_empty() {
        if !token.is_empty() || query.is_some() {
            return Err(Error::Invalid);
        }
        let message =
            crm_communications::EmailMessageId::try_new(message_id).map_err(|_| Error::Invalid)?;
        let db = human_db(env, actor)?;
        draft_access(&db, actor, account, false).await?;
        let key = super::telegram_messages::email_observation_fingerprint(
            env,
            &actor.tenant,
            account.as_str(),
            "message",
            message.as_str(),
        )
        .await
        .map_err(|_| Error::Storage)?;
        // Exact keyed lookup uses the existing primary key, not a plaintext
        // index, body scan or a cross-account search.
        let sql = format!(
            "SELECT {OBSERVATION_COLUMNS} FROM crm_email_observations o \
             WHERE o.tenant=?1 AND o.account_id=?2 AND o.message_key=?3 \
             AND EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity=?4)"
        );
        let row = bind(
            &db,
            &sql,
            &[
                j(&actor.tenant),
                j(account.as_str()),
                j(&key),
                j(&actor.identity),
            ],
        )
        .map_err(|_| Error::Storage)?
        .first::<ObservationRow>(None)
        .await
        .map_err(|_| Error::Storage)?;
        let mut items = Vec::new();
        if let Some(row) = row {
            items.push(decode_observation(env, actor, account, row).await?);
        }
        resolve_page_threads(env, actor, account, &db, &mut items).await?;
        draft_access(&db, actor, account, false).await?;
        return Ok(Page {
            items,
            next_page_token: None,
        });
    }
    let (time, key) = if token.is_empty() {
        (JsValue::NULL, JsValue::NULL)
    } else {
        let (time, key) = token.split_once(':').ok_or(Error::Invalid)?;
        if !valid_observation_key(key)
            || time
                .parse::<i64>()
                .ok()
                .is_none_or(|value| value < 0 || value.to_string() != time)
        {
            return Err(Error::Invalid);
        }
        (j(time), j(key))
    };
    let db = human_db(env, actor)?;
    draft_access(&db, actor, account, false).await?;
    let sql = format!(
        "SELECT {OBSERVATION_COLUMNS} FROM crm_email_observations o \
         WHERE o.tenant=?1 AND o.account_id=?2 \
         AND EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity=?3) \
         AND (?4 IS NULL OR o.occurred_at<CAST(?4 AS INTEGER) OR (o.occurred_at=CAST(?4 AS INTEGER) AND o.message_key<?5)) \
         ORDER BY o.occurred_at DESC,o.message_key DESC LIMIT ?6"
    );
    let mut rows = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&actor.identity),
            time,
            key,
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ObservationRow>()
    .map_err(|_| Error::Storage)?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("{}:{}", row.occurred_at, row.message_key))
    } else {
        None
    };
    let mut items = Vec::with_capacity(rows.len());
    // The cursor advances over the inspected candidate page, not just hits.
    // Even an empty result page can have a continuation. No plaintext index.
    for row in rows {
        let item = decode_observation(env, actor, account, row).await?;
        if query
            .as_ref()
            .is_none_or(|query| item.payload.matches_content(query))
        {
            items.push(item);
        }
    }
    resolve_page_threads(env, actor, account, &db, &mut items).await?;
    draft_access(&db, actor, account, false).await?;
    Ok(Page {
        items,
        next_page_token,
    })
}

pub async fn get_observation(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    message_key: &str,
) -> Result<(ObservationView, crm_communications::EmailThreadResolution)> {
    use crm_communications::EmailThreadGraph;
    if !valid_observation_key(message_key) {
        return Err(Error::Invalid);
    }
    let db = human_db(env, actor)?;
    draft_access(&db, actor, account, false).await?;
    // UNION, not UNION ALL: cycles terminate without arbitrary depth limits.
    // The Rust owner detects cycles and ambiguity from authenticated headers.
    let sql = format!(
        "WITH RECURSIVE ancestors(key) AS (SELECT ?3 UNION \
         SELECT r.referenced_message_key FROM ancestors a \
         JOIN crm_email_observation_references r ON r.tenant=?1 AND r.account_id=?2 AND r.message_key=a.key) \
         SELECT {OBSERVATION_COLUMNS} FROM ancestors a JOIN crm_email_observations o \
           ON o.tenant=?1 AND o.account_id=?2 AND o.message_key=a.key \
         WHERE EXISTS(SELECT 1 FROM crm_email_account_access x WHERE x.tenant=o.tenant AND x.account_id=o.account_id AND x.identity=?4)"
    );
    let rows = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(message_key),
            j(&actor.identity),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ObservationRow>()
    .map_err(|_| Error::Storage)?;
    let mut graph = None;
    let mut target = None;
    for row in rows {
        let view = decode_observation(env, actor, account, row).await?;
        let (key, headers) = observation_headers(actor, account, &view.payload)?;
        if graph.is_none() {
            graph = Some(EmailThreadGraph::try_new(key.scope()).map_err(|_| Error::Storage)?);
        }
        graph
            .as_mut()
            .ok_or(Error::Storage)?
            .observe(headers)
            .map_err(|_| Error::Storage)?;
        if view.message_key == message_key {
            target = Some((view, key));
        }
    }
    let (mut view, key) = target.ok_or(Error::Forbidden)?;
    view.read_by_me = read_marks(&db, actor, account, vec![message_key])
        .await?
        .contains(message_key);
    let resolution = graph
        .ok_or(Error::Storage)?
        .resolve(&key)
        .map_err(|_| Error::Storage)?;
    draft_access(&db, actor, account, false).await?;
    Ok((view, resolution))
}

/// Read one authorized page of exact RFC thread members. The selected
/// observation and candidate ancestors are authenticated by the existing
/// domain graph. The shared indexed projection selects the page before body
/// decryption; ambiguous and pending observations remain isolated.
pub async fn get_observation_thread(
    env: &Env,
    actor: &Actor,
    account: &EmailAccountId,
    message_key: &str,
    token: &str,
    limit: u32,
) -> Result<(
    ObservationView,
    crm_communications::EmailThreadResolution,
    Page<ObservationView>,
)> {
    if !(1..=100).contains(&limit) || token.len() > 160 {
        return Err(Error::Invalid);
    }
    let (mut target, resolution) = get_observation(env, actor, account, message_key).await?;
    set_thread_resolution(&mut target, &resolution);
    let Some(root_message_id) = target.root_message_id.as_deref() else {
        if !token.is_empty() {
            return Err(Error::Invalid);
        }
        let items = vec![target.clone()];
        return Ok((
            target,
            resolution,
            Page {
                items,
                next_page_token: None,
            },
        ));
    };
    let root_key = super::telegram_messages::email_observation_fingerprint(
        env,
        &actor.tenant,
        account.as_str(),
        "message",
        root_message_id,
    )
    .await
    .map_err(|_| Error::Storage)?;
    let (time, key) = if token.is_empty() {
        (JsValue::NULL, JsValue::NULL)
    } else {
        let (root, tail) = token.split_once(':').ok_or(Error::Invalid)?;
        let (time, key) = tail.split_once(':').ok_or(Error::Invalid)?;
        if root != root_key
            || !valid_observation_key(key)
            || time
                .parse::<i64>()
                .ok()
                .is_none_or(|value| value < 0 || value.to_string() != time)
        {
            return Err(Error::Invalid);
        }
        (j(time), j(key))
    };
    let db = human_db(env, actor)?;
    draft_access(&db, actor, account, false).await?;
    let projection = thread_projection(ThreadProjectionScope::RootComponent);
    let sql = format!(
        r#"WITH RECURSIVE {projection}
         SELECT {OBSERVATION_COLUMNS}
         FROM email_thread_members m JOIN crm_email_observations o
           ON o.tenant=?1 AND o.account_id=m.account_id AND o.message_key=m.message_key
         WHERE m.thread_key=?4 AND m.thread_state IN ('root','resolved')
           AND (?5 IS NULL OR o.occurred_at>CAST(?5 AS INTEGER)
             OR (o.occurred_at=CAST(?5 AS INTEGER) AND o.message_key>?6))
         ORDER BY o.occurred_at ASC,o.message_key ASC LIMIT ?7"#
    );
    let mut rows = bind(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(account.as_str()),
            j(&actor.identity),
            j(&root_key),
            time,
            key,
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| Error::Storage)?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ObservationRow>()
    .map_err(|_| Error::Storage)?;
    let next_page_token = if rows.len() > limit as usize {
        rows.truncate(limit as usize);
        rows.last()
            .map(|row| format!("{}:{}:{}", root_key, row.occurred_at, row.message_key))
    } else {
        None
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        if row.message_key == target.message_key {
            items.push(target.clone());
        } else {
            items.push(decode_observation(env, actor, account, row).await?);
        }
    }
    resolve_page_threads(env, actor, account, &db, &mut items).await?;
    if items
        .iter()
        .any(|item| item.root_message_id.as_deref() != Some(root_message_id))
        || (token.is_empty() && items.is_empty())
    {
        return Err(Error::Storage);
    }
    draft_access(&db, actor, account, false).await?;
    Ok((
        target,
        resolution,
        Page {
            items,
            next_page_token,
        },
    ))
}
