//! Signed Web Chat boundary. Only the original Communications owner may
//! project the site transcript. Site names never establish CRM Party identity.
use super::{access::Actor, bind, now_nanos, telegram_messages};
use crm_communications::{
    ExternalChannelAccount, ExternalChannelKind, ExternalMessageIdentity,
    ExternalParticipantIdentity, ExternalThreadIdentity, ProviderEventId, ProviderMessageId,
    ProviderParticipantId, ProviderThreadId, TenantId,
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, d1::D1PreparedStatement};
use zeroize::Zeroizing;

mod replies;
pub(super) use replies::*;
mod history;
pub(super) use history::*;

#[derive(Debug)]
pub(super) enum Error {
    Invalid,
    Forbidden,
    PreferenceRestricted(&'static str),
    Conflict,
    NotFound,
    Unconfirmed,
    Storage,
}
type Result<T> = std::result::Result<T, Error>;

fn j(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    j(&value.to_string())
}
fn optional(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, j)
}
fn db(env: &Env) -> Result<D1Database> {
    env.d1("DB").map_err(|_| Error::Storage)
}
fn statement(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<D1PreparedStatement> {
    bind(db, sql, values).map_err(|_| Error::Storage)
}
fn id(value: &str) -> Result<()> {
    if value.trim() != value
        || value.contains('/')
        || value.contains(':')
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(Error::Invalid);
    }
    crm_module_sdk::RecordId::try_new(value.to_owned()).map_err(|_| Error::Invalid)?;
    Ok(())
}
fn origin(value: &str) -> Result<()> {
    // Canonical HTTPS origins only, no userinfo, path, query or fragment.
    let parsed = web_sys::Url::new(value).map_err(|_| Error::Invalid)?;
    if value.len() > 253
        || parsed.protocol() != "https:"
        || parsed.origin() != value
        || parsed.hostname().is_empty()
        || !parsed.username().is_empty()
        || !parsed.password().is_empty()
    {
        return Err(Error::Invalid);
    }
    Ok(())
}
async fn human_admin(db: &D1Database, actor: &Actor) -> Result<()> {
    if actor.role != "admin" || actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    if statement(
        db,
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
        &[j(&actor.tenant), j(&actor.identity)],
    )?
    .first::<String>(Some("email"))
    .await
    .map_err(|_| Error::Storage)?
    .is_none()
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}

#[derive(Deserialize)]
pub(super) struct Receipt {
    pub resource_id: String,
    pub original_request_id: String,
    version: String,
    command_digest: String,
    #[serde(skip)]
    pub fresh_commit: bool,
}
impl Receipt {
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
    fn check(self, digest: &str) -> Result<Self> {
        if self.command_digest == digest {
            Ok(self)
        } else {
            Err(Error::Conflict)
        }
    }
}
async fn receipt(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    statement(db,
        "SELECT r.resource_id,r.original_request_id,r.command_digest,CAST(r.resource_version AS TEXT) version \
         FROM crm_web_chat_receipts r WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idem_key=?3 \
         AND (EXISTS(SELECT 1 FROM crm_web_chat_source_readers a WHERE a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2) \
         OR (r.operation='transition_reply' AND EXISTS(SELECT 1 FROM crm_web_chat_sources s JOIN crm_users u \
           ON u.tenant_id=s.tenant AND u.email=s.adapter_identity WHERE s.tenant=r.tenant AND s.source_id=r.source_id \
           AND s.adapter_identity=?2 AND u.active=1 AND u.role='admin')))",
        &[j(&actor.tenant), j(&actor.identity), j(key)],
    )?.first::<Receipt>(None).await.map_err(|_| Error::Storage)
}
pub(super) async fn recover(env: &Env, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    if !(8..=120).contains(&key.len()) {
        return Err(Error::Invalid);
    }
    receipt(&db(env)?, actor, key).await
}
async fn commit(
    db: &D1Database,
    op: &Mutation<'_>,
    digest: &str,
    stmt: D1PreparedStatement,
) -> Result<Receipt> {
    if let Some(saved) = receipt(db, op.actor, op.key).await? {
        return saved.check(digest);
    }
    let outcome = stmt.run().await;
    // D1 counts trigger writes too; the exact receipt identifies the winning request.
    let changed = outcome.as_ref().is_ok_and(|value| {
        value.success()
            && value
                .meta()
                .ok()
                .flatten()
                .and_then(|meta| meta.changes)
                .is_some_and(|count| count > 0)
    });
    if let Some(mut saved) = receipt(db, op.actor, op.key)
        .await
        .map_err(|_| Error::Unconfirmed)?
    {
        saved.fresh_commit = changed && saved.original_request_id == op.request_id;
        return saved.check(digest);
    }
    match outcome {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}
const COMMAND_DIGEST_DOMAIN: &str = "web-chat-command";

fn digest(fields: &[&str]) -> String {
    telegram_messages::stable_id(COMMAND_DIGEST_DOMAIN, fields)
}

// Workflow keeps the original owner receipt, including its domain label.
pub(super) fn command_digest_hash(value: &str) -> Option<&str> {
    value.strip_prefix(COMMAND_DIGEST_DOMAIN)?.strip_prefix('-')
}

#[derive(Deserialize)]
pub(super) struct Source {
    pub source_id: String,
    pub site_origin: String,
    pub label: String,
    pub adapter_identity: String,
    pub auto_case_queue_id: Option<String>,
    enabled: i64,
    version: String,
}
impl Source {
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
}
const SOURCE_COLUMNS: &str = "s.source_id,s.site_origin,s.label,s.adapter_identity,s.auto_case_queue_id,s.enabled,CAST(s.version AS TEXT) AS version";
async fn source(db: &D1Database, actor: &Actor, key: &str) -> Result<Source> {
    id(key)?;
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_web_chat_sources s JOIN crm_web_chat_source_readers a \
        ON a.tenant=s.tenant AND a.source_id=s.source_id AND a.identity=?2 \
        WHERE s.tenant=?1 AND s.source_id=?3"
    );
    statement(db, &sql, &[j(&actor.tenant), j(&actor.identity), j(key)])?
        .first::<Source>(None)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)
}
pub(super) async fn register_source(
    env: &Env,
    op: &Mutation<'_>,
    key: &str,
    site: &str,
    label: &str,
    adapter: &str,
    auto_case_queue_id: Option<&str>,
) -> Result<Receipt> {
    id(key)?;
    origin(site)?;
    if label.trim() != label
        || label.is_empty()
        || label.chars().count() > 120
        || label.chars().any(char::is_control)
        || !adapter.starts_with("service:")
        || adapter.len() > 256
    {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let mut fields = vec!["register", key, site, label, adapter];
    if let Some(queue) = auto_case_queue_id {
        id(queue)?;
        fields.push(queue);
    }
    let hash = digest(&fields);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    if let Some(queue) = auto_case_queue_id {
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
    let stmt = statement(
        &db,
        "INSERT INTO crm_web_chat_sources(tenant,source_id,site_origin,label,adapter_identity,enabled,version,\
         actor_identity,request_id,idem_key,command_digest,auto_case_queue_id) \
         SELECT ?1,?2,?3,?4,?5,1,1,?6,?7,?8,?9,?10 WHERE EXISTS(SELECT 1 FROM crm_users \
         WHERE tenant_id=?1 AND email=?5 AND role='admin' AND active=1) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(key),
            j(site),
            j(label),
            j(adapter),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            optional(auto_case_queue_id),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
pub(super) async fn set_enabled(
    env: &Env,
    op: &Mutation<'_>,
    key: &str,
    version: i64,
    enabled: bool,
    intake_queue: Option<Option<&str>>,
) -> Result<Receipt> {
    id(key)?;
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let enabled = if enabled { "1" } else { "0" };
    let version_text = version.to_string();
    let mut fields = vec!["set_enabled", key, version_text.as_str(), enabled];
    if let Some(queue) = intake_queue {
        fields.push("configure_intake");
        fields.push(queue.unwrap_or_default());
    }
    let hash = digest(&fields);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    if let Some(Some(queue)) = intake_queue {
        id(queue)?;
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
    let stmt = statement(
        &db,
        "UPDATE crm_web_chat_sources SET enabled=CAST(?1 AS INTEGER),auto_case_queue_id=CASE WHEN ?9='1' THEN ?10 ELSE auto_case_queue_id END,version=version+1,actor_identity=?2,\
         request_id=?3,idem_key=?4,command_digest=?5 WHERE tenant=?6 AND source_id=?7 \
         AND version=CAST(?8 AS INTEGER) AND (enabled<>CAST(?1 AS INTEGER) OR (?9='1' AND auto_case_queue_id IS NOT ?10))",
        &[
            j(enabled),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            j(&op.actor.tenant),
            j(key),
            number(version),
            j(if intake_queue.is_some() { "1" } else { "0" }),
            optional(intake_queue.flatten()),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}

#[derive(Deserialize)]
pub(super) struct Thread {
    pub thread_id: String,
    pub source_id: String,
    pub site_origin: String,
    pub provider_thread_id: String,
    pub participant_source_id: String,
    group_conversation: i64,
    pub handling: String,
    pub assigned_identity: Option<String>,
    pub party_id: Option<String>,
    pub contact_point_id: Option<String>,
    pub case_id: Option<String>,
    version: String,
    latest_provider_sequence: String,
    last_activity: String,
    source_enabled: i64,
    unread: i64,
}
impl Thread {
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
    pub fn sequence(&self) -> Result<i64> {
        self.latest_provider_sequence
            .parse()
            .map_err(|_| Error::Storage)
    }
    pub fn last_activity(&self) -> Result<i64> {
        self.last_activity.parse().map_err(|_| Error::Storage)
    }
    pub fn source_enabled(&self) -> bool {
        self.source_enabled == 1
    }
    pub fn group_conversation(&self) -> bool {
        self.group_conversation == 1
    }
    pub fn unread(&self) -> bool {
        self.unread == 1
    }
}
const THREAD_COLUMNS: &str = "t.thread_id,t.source_id,s.site_origin,t.provider_thread_id,t.participant_source_id,t.group_conversation,\
    t.handling,t.assigned_identity,l.party_id,l.contact_point_id,c.case_id,CAST(t.version AS TEXT) version,CAST(t.latest_provider_sequence AS TEXT) latest_provider_sequence,\
    CAST(t.last_activity AS TEXT) last_activity,s.enabled source_enabled,\
    CAST(EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.thread_id=t.thread_id \
       AND e.kind='visitor' AND NOT EXISTS(SELECT 1 FROM crm_web_chat_read_positions p WHERE p.tenant=t.tenant \
       AND p.thread_id=t.thread_id AND p.identity=?2 AND p.read_version>=COALESCE(e.base_version,0)+1)) AS INTEGER) unread";
const THREAD_FROM: &str = "FROM crm_web_chat_threads t JOIN crm_web_chat_sources s \
    ON s.tenant=t.tenant AND s.source_id=t.source_id JOIN crm_web_chat_source_readers a \
    ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 \
    LEFT JOIN crm_web_chat_participant_links l ON t.group_conversation=0 AND l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    LEFT JOIN crm_web_chat_current_case_links c ON c.tenant=t.tenant AND c.thread_id=t.thread_id \
    AND c.party_id=l.party_id AND EXISTS(SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=c.tenant AND sc.id=c.case_id AND sc.party_id=c.party_id)";
async fn thread(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Thread>> {
    thread_for_reader(db, &actor.tenant, &actor.identity, key).await
}
async fn thread_for_reader(
    db: &D1Database,
    tenant: &str,
    reader: &str,
    key: &str,
) -> Result<Option<Thread>> {
    id(key)?;
    let sql = format!("SELECT {THREAD_COLUMNS} {THREAD_FROM} WHERE t.tenant=?1 AND t.thread_id=?3");
    statement(db, &sql, &[j(tenant), j(reader), j(key)])?
        .first::<Thread>(None)
        .await
        .map_err(|_| Error::Storage)
}
pub(super) async fn get_thread(env: &Env, actor: &Actor, key: &str) -> Result<Thread> {
    thread(&db(env)?, actor, key).await?.ok_or(Error::NotFound)
}

// Only provider observation metadata; never a FileId, URL, storage key,
// filename, scan result or authorization to obtain the bytes.
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Attachment {
    pub provider_attachment_id: String,
    pub media_type: String,
    pub size_bytes: Option<String>,
}
pub(crate) fn canonical_attachments(mut values: Vec<Attachment>) -> Result<Vec<Attachment>> {
    if values.len() > 32 {
        return Err(Error::Invalid);
    }
    for value in &values {
        id(&value.provider_attachment_id)?;
        if value.provider_attachment_id.len() > 128 {
            return Err(Error::Invalid);
        }
        let mime = &value.media_type;
        let (kind, subtype) = mime.split_once('/').ok_or(Error::Invalid)?;
        if kind.is_empty()
            || subtype.is_empty()
            || mime.len() > 255
            || subtype.contains('/')
            || !mime.bytes().all(|b| {
                b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || matches!(b, b'/' | b'-' | b'+' | b'.')
            })
        {
            return Err(Error::Invalid);
        }
        if let Some(size) = &value.size_bytes {
            size.parse::<i64>()
                .ok()
                .filter(|n| *n >= 0 && n.to_string() == *size)
                .ok_or(Error::Invalid)?;
        }
    }
    values.sort_by(|a, b| a.provider_attachment_id.cmp(&b.provider_attachment_id));
    if values
        .windows(2)
        .any(|pair| pair[0].provider_attachment_id == pair[1].provider_attachment_id)
    {
        return Err(Error::Invalid);
    }
    Ok(values)
}

pub(super) enum EventKind {
    Visitor {
        message_id: String,
        body: Zeroizing<String>,
    },
    Bot {
        message_id: String,
        body: Zeroizing<String>,
    },
    Handoff,
}
impl EventKind {
    fn fields(&self) -> (&'static str, Option<&str>, Option<&str>) {
        match self {
            Self::Visitor { message_id, body } => {
                ("visitor", Some(message_id), Some(body.as_str()))
            }
            Self::Bot { message_id, body } => ("bot", Some(message_id), Some(body.as_str())),
            Self::Handoff => ("handoff", None, None),
        }
    }
}
pub(super) struct Observation {
    pub source_id: String,
    pub source_version: i64,
    pub site_origin: String,
    pub provider_thread_id: String,
    pub participant_source_id: String,
    pub group_conversation: bool,
    pub provider_event_id: String,
    pub sequence: i64,
    pub occurred_at: i64,
    pub event: EventKind,
    pub attachments: Option<Vec<Attachment>>,
    pub expected: Option<i64>,
}
#[derive(Deserialize)]
struct ExistingEvent {
    payload_digest: String,
    idem_key: String,
}
async fn existing_event(
    db: &D1Database,
    op: &Mutation<'_>,
    input: &Observation,
    hash: &str,
    command: &str,
) -> Result<Option<Receipt>> {
    let existing=statement(db,
        "SELECT e.payload_digest,e.idem_key FROM crm_web_chat_events e JOIN crm_web_chat_source_readers a \
         ON a.tenant=e.tenant AND a.source_id=e.source_id AND a.identity=?2 \
         WHERE e.tenant=?1 AND e.source_id=?3 AND e.provider_event_id=?4",
        &[j(&op.actor.tenant),j(&op.actor.identity),j(&input.source_id),j(&input.provider_event_id)],
    )?.first::<ExistingEvent>(None).await.map_err(|_|Error::Storage)?;
    let Some(existing) = existing else {
        return Ok(None);
    };
    if existing.payload_digest != hash {
        return Err(Error::Conflict);
    }
    // Reserve the new request key against the exact replay command while
    // retaining the original committed resource version and request ID.
    // No transcript, thread revision or business audit is added.
    let stmt = statement(
        db,
        "INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,\
          actor_identity,command_digest,original_request_id) \
         SELECT r.tenant,?1,r.source_id,r.resource_id,r.resource_version,r.operation,r.actor_identity,?2,r.original_request_id \
         FROM crm_web_chat_receipts r JOIN crm_web_chat_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
         JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity \
         WHERE r.tenant=?3 AND r.source_id=?4 AND r.idem_key=?5 AND r.actor_identity=?6 AND r.operation='observe' \
         AND s.adapter_identity=?6 AND s.enabled=1 AND s.version=CAST(?7 AS INTEGER) AND u.active=1 AND u.role='admin' \
         ON CONFLICT DO NOTHING",
        &[
            j(op.key),
            j(command),
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&existing.idem_key),
            j(&op.actor.identity),
            number(input.source_version),
        ],
    )?;
    commit(db, op, command, stmt).await.map(Some)
}
pub(super) async fn observe(env: &Env, op: &Mutation<'_>, input: Observation) -> Result<Receipt> {
    origin(&input.site_origin)?;
    if input.source_version <= 0
        || input.sequence <= 0
        || input.occurred_at < 0
        || input.occurred_at > now_nanos()
    {
        return Err(Error::Invalid);
    }
    let scope = ExternalChannelAccount::try_new(ExternalChannelKind::WebChat, &input.source_id)
        .map_err(|_| Error::Invalid)?
        .scope(TenantId::try_new(&op.actor.tenant).map_err(|_| Error::Invalid)?);
    let thread_identity = ExternalThreadIdentity::try_new(
        scope.clone(),
        ProviderThreadId::try_new(&input.provider_thread_id).map_err(|_| Error::Invalid)?,
    )
    .map_err(|_| Error::Invalid)?;
    ExternalParticipantIdentity::try_new(
        scope,
        ProviderParticipantId::try_new(&input.participant_source_id).map_err(|_| Error::Invalid)?,
    )
    .map_err(|_| Error::Invalid)?;
    ProviderEventId::try_new(&input.provider_event_id).map_err(|_| Error::Invalid)?;
    let (kind, message, body) = input.event.fields();
    if let Some(message) = message {
        ExternalMessageIdentity::try_new(
            thread_identity,
            ProviderMessageId::try_new(message).map_err(|_| Error::Invalid)?,
        )
        .map_err(|_| Error::Invalid)?;
    }
    let attachments = input
        .attachments
        .clone()
        .map(canonical_attachments)
        .transpose()?;
    if (body.is_none() && attachments.is_some())
        || body.is_some_and(|body| {
            body.chars().count() > 16000
                || (body.trim().is_empty() && attachments.as_ref().is_none_or(Vec::is_empty))
        })
    {
        return Err(Error::Invalid);
    }
    let attachment_json = attachments
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| Error::Storage)?;
    let db = db(env)?;
    let selected = source(&db, op.actor, &input.source_id).await?;
    if selected.adapter_identity != op.actor.identity
        || !selected.enabled()
        || selected.version()? != input.source_version
        || selected.site_origin != input.site_origin
        || op.actor.role != "admin"
    {
        return Err(Error::Forbidden);
    }
    let thread_id = telegram_messages::stable_id(
        "web-chat-thread",
        &[
            &op.actor.tenant,
            &input.source_id,
            &input.provider_thread_id,
        ],
    );
    let entry_id = telegram_messages::stable_id(
        "web-chat-entry",
        &[&op.actor.tenant, &input.source_id, &input.provider_event_id],
    );
    let sequence = input.sequence.to_string();
    let occurred_at = input.occurred_at.to_string();
    let mut fields = vec![
        input.provider_thread_id.as_str(),
        input.participant_source_id.as_str(),
        input.provider_event_id.as_str(),
        sequence.as_str(),
        occurred_at.as_str(),
        kind,
        message.unwrap_or_default(),
        body.unwrap_or_default(),
        attachment_json.as_deref().unwrap_or("unobserved"),
    ];
    // Preserve the exact digest of existing direct observations.
    if input.group_conversation {
        fields.push("group-conversation");
    }
    let payload =
        telegram_messages::web_chat_digest(env, &op.actor.tenant, &input.source_id, &fields)
            .await
            .map_err(|_| Error::Storage)?;
    let command = digest(&[
        "observe",
        &payload,
        &input.source_version.to_string(),
        &input.expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&command);
    }
    if let Some(saved) = existing_event(&db, op, &input, &payload, &command).await? {
        return Ok(saved);
    }
    let previous = thread(&db, op.actor, &thread_id).await?;
    if previous.as_ref().map(Thread::version).transpose()? != input.expected
        || previous.as_ref().is_some_and(|t| {
            t.group_conversation() != input.group_conversation
                || (!input.group_conversation
                    && t.participant_source_id != input.participant_source_id)
        })
    {
        return Err(Error::Conflict);
    }
    let (ciphertext, nonce, key_version) = if let Some(body) = body {
        let (ciphertext, nonce, version) = telegram_messages::encrypt_web_chat_body(
            env,
            &op.actor.tenant,
            &input.source_id,
            &entry_id,
            body,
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
    } else {
        (JsValue::NULL, JsValue::NULL, JsValue::NULL)
    };
    let stmt = statement(
        &db,
        "INSERT INTO crm_web_chat_events(tenant,source_id,thread_id,provider_thread_id,participant_source_id,entry_id,\
         provider_event_id,provider_sequence,occurred_at,source_version,base_version,kind,provider_message_id,\
         body_ciphertext,nonce,key_version,attachments_json,payload_digest,actor_identity,request_id,idem_key,command_digest,group_conversation,intake_contact_version) \
         VALUES(?1,?2,?3,?4,?5,?6,?7,CAST(?8 AS INTEGER),CAST(?9 AS INTEGER),CAST(?10 AS INTEGER),\
         CAST(?11 AS INTEGER),?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,CAST(?23 AS INTEGER),(SELECT cp.version FROM crm_web_chat_sources s JOIN crm_web_chat_participant_links l ON l.tenant=s.tenant AND l.source_id=s.source_id AND l.participant_source_id=?5 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id WHERE s.tenant=?1 AND s.source_id=?2 AND s.version=CAST(?10 AS INTEGER) AND s.enabled=1 AND s.auto_case_queue_id IS NOT NULL AND (?12='visitor' OR (?12='handoff' AND EXISTS(SELECT 1 FROM crm_web_chat_events v WHERE v.tenant=?1 AND v.source_id=?2 AND v.thread_id=?3 AND v.participant_source_id=?5 AND v.kind='visitor' AND v.provider_sequence<CAST(?8 AS INTEGER)))))) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&thread_id),
            j(&input.provider_thread_id),
            j(&input.participant_source_id),
            j(&entry_id),
            j(&input.provider_event_id),
            number(input.sequence),
            number(input.occurred_at),
            number(input.source_version),
            input.expected.map_or(JsValue::NULL, number),
            j(kind),
            optional(message),
            ciphertext,
            nonce,
            key_version,
            optional(attachment_json.as_deref()),
            j(&payload),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&command),
            number(i64::from(input.group_conversation)),
        ],
    )?;
    match commit(&db, op, &command, stmt).await {
        Ok(saved) => Ok(saved),
        Err(failure @ (Error::Conflict | Error::Unconfirmed)) => {
            if let Some(saved) = receipt(&db, op.actor, op.key).await? {
                return saved.check(&command);
            }
            existing_event(&db, op, &input, &payload, &command)
                .await?
                .ok_or(failure)
        }
        Err(other) => Err(other),
    }
}

/// Runs only after the signed source observation has its original receipt.
/// A replay recovers the same Support receipt even after the Case changes.
pub(super) async fn intake_case(
    env: &Env,
    op: &Mutation<'_>,
    source_id: &str,
    provider_event_id: &str,
) -> Result<Option<(String, String)>> {
    let db = db(env)?;
    let entry_id = telegram_messages::stable_id(
        "web-chat-entry",
        &[&op.actor.tenant, source_id, provider_event_id],
    );
    recover_intake_case(
        &db,
        &op.actor.tenant,
        &op.actor.identity,
        source_id,
        &entry_id,
    )
    .await
}

pub(super) async fn recover_intake_case(
    db: &D1Database,
    tenant: &str,
    adapter: &str,
    source_id: &str,
    entry_id: &str,
) -> Result<Option<(String, String)>> {
    let channel = crate::support_cases::CommunicationChannel::WebChat;
    let (case_id, key) =
        crate::support_cases::communication_identity(tenant, channel, source_id, entry_id);
    if let Some((_, request_id)) =
        crate::support_cases::evidence(db, tenant, &key, "case", &case_id)
            .await
            .map_err(|_| Error::Storage)?
    {
        return Ok(Some((case_id, request_id)));
    }
    #[derive(Deserialize)]
    struct Intake {
        queue_id: String,
        party_id: String,
        contact_point_id: String,
        participant_source_id: String,
        original_request_id: String,
    }
    let candidate = statement(
        db,
        "SELECT s.auto_case_queue_id queue_id,l.party_id,l.contact_point_id,e.participant_source_id,e.request_id original_request_id \
         FROM crm_web_chat_events e JOIN crm_web_chat_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id \
         JOIN crm_web_chat_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id \
         AND l.participant_source_id=e.participant_source_id \
         WHERE e.tenant=?1 AND e.source_id=?2 AND e.entry_id=?3 AND (e.kind='visitor' OR (e.kind='handoff' AND EXISTS(SELECT 1 FROM crm_web_chat_events v WHERE v.tenant=e.tenant AND v.source_id=e.source_id AND v.thread_id=e.thread_id AND v.participant_source_id=e.participant_source_id AND v.kind='visitor' AND v.provider_sequence<e.provider_sequence))) \
         AND s.enabled=1 AND s.version=e.source_version AND s.adapter_identity=?4 AND e.actor_identity=?4 AND s.auto_case_queue_id IS NOT NULL \
         AND e.intake_contact_version IS NOT NULL AND EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id AND cp.version=e.intake_contact_version)",
        &[j(tenant), j(source_id), j(entry_id), j(adapter)],
    )?
    .first::<Intake>(None)
    .await
    .map_err(|_| Error::Storage)?;
    let Some(candidate) = candidate else {
        return Ok(None);
    };
    let contact_version = match replies::verified_participant_contact(
        db,
        tenant,
        source_id,
        &candidate.participant_source_id,
        &candidate.party_id,
        &candidate.contact_point_id,
    )
    .await
    {
        Ok(version) => version,
        Err(Error::Forbidden | Error::NotFound) => return Ok(None),
        Err(error) => return Err(error),
    };
    let ctx = crate::support_cases::Context {
        db,
        tenant,
        actor: adapter,
        request_id: &candidate.original_request_id,
        key: &key,
    };
    let saved = crate::support_cases::create_communication_case(
        &ctx,
        case_id,
        crate::support_cases::CommunicationIntake {
            party_id: candidate.party_id,
            queue_id: candidate.queue_id,
            origin: crate::support_cases::CommunicationOrigin {
                channel,
                source_id: source_id.to_owned(),
                record_id: entry_id.to_owned(),
                contact_version,
            },
        },
    )
    .await
    .map_err(|_| Error::Storage)?
    .map_err(|_| Error::Unconfirmed)?;
    Ok(Some((saved.record.id, saved.original_request_id)))
}

pub(super) struct Page<T> {
    pub items: Vec<T>,
    pub next: String,
}
fn limit(value: u32) -> Result<u32> {
    if (1..=100).contains(&value) {
        Ok(value)
    } else {
        Err(Error::Invalid)
    }
}
fn page<T>(mut rows: Vec<T>, size: u32, key: impl Fn(&T) -> String) -> Page<T> {
    let more = rows.len() > size as usize;
    rows.truncate(size as usize);
    let next = if more {
        rows.last().map(key).unwrap_or_default()
    } else {
        String::new()
    };
    Page { items: rows, next }
}
pub(super) async fn list_sources(
    env: &Env,
    actor: &Actor,
    cursor: &str,
    size: u32,
) -> Result<Page<Source>> {
    let size = limit(size)?;
    if !cursor.is_empty() {
        id(cursor)?;
    }
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_web_chat_sources s JOIN crm_web_chat_source_readers a \
       ON a.tenant=s.tenant AND a.source_id=s.source_id AND a.identity=?2 WHERE s.tenant=?1 AND s.source_id>?3 \
       ORDER BY s.source_id LIMIT ?4"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(cursor),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<Source>()
    .map_err(|_| Error::Storage)?;
    Ok(page(rows, size, |r| r.source_id.clone()))
}
pub(super) async fn list_threads(
    env: &Env,
    actor: &Actor,
    source_key: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Thread>> {
    let size = limit(size)?;
    id(source_key)?;
    if !cursor.is_empty() {
        id(cursor)?;
    }
    let sql = format!(
        "SELECT {THREAD_COLUMNS} {THREAD_FROM} WHERE t.tenant=?1 AND t.source_id=?3 AND t.thread_id>?4 \
        ORDER BY t.thread_id LIMIT ?5"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(source_key),
            j(cursor),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<Thread>()
    .map_err(|_| Error::Storage)?;
    Ok(page(rows, size, |r| r.thread_id.clone()))
}
pub(super) async fn operator_event(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    expected: i64,
    employee: Option<&str>,
) -> Result<Receipt> {
    let db = db(env)?;
    if employee.is_some() {
        human_admin(&db, op.actor).await?;
    } else if op.actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    let operation = if employee.is_some() { "assign" } else { "read" };
    let hash = digest(&[
        operation,
        thread_id,
        &expected.to_string(),
        employee.unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    let selected = thread(&db, op.actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    if selected.version()? != expected {
        return Err(Error::Conflict);
    }
    if let Some(employee) = employee {
        if employee.starts_with("service:") || employee.is_empty() || employee.len() > 254 {
            return Err(Error::Invalid);
        }
        if selected.handling == "bot" || selected.assigned_identity.as_deref() == Some(employee) {
            return Err(Error::Conflict);
        }
        if statement(
            &db,
            "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND active=1",
            &[j(&op.actor.tenant), j(employee)],
        )?
        .first::<String>(Some("email"))
        .await
        .map_err(|_| Error::Storage)?
        .is_none()
        {
            return Err(Error::Forbidden);
        }
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_web_chat_operator_events(tenant,source_id,thread_id,idem_key,base_version,operation,\
         employee_identity,actor_identity,request_id,command_digest) SELECT ?1,?2,?3,?4,CAST(?5 AS INTEGER),\
         ?6,?7,?8,?9,?10 WHERE EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=?1 AND t.thread_id=?3 \
         AND t.version=CAST(?5 AS INTEGER)) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(thread_id),
            j(op.key),
            number(expected),
            j(operation),
            optional(employee),
            j(&op.actor.identity),
            j(op.request_id),
            j(&hash),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
