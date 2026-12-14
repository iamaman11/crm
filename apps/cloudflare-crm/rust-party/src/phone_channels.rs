//! Original Communications boundary for signed SMS and call observations.
use super::{access::Actor, bind, now_nanos, telegram_messages};
use crm_communications::{
    ExternalCallIdentity, ExternalChannelAccount, ExternalChannelKind, ExternalMessageIdentity,
    ExternalParticipantIdentity, ExternalThreadIdentity, ObservationDisposition, ProviderCallId,
    ProviderCallState, ProviderEventId, ProviderMessageId, ProviderMessageState,
    ProviderParticipantId, ProviderThreadId, TenantId, classify_call_observation,
    classify_message_observation,
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, d1::D1PreparedStatement};
use zeroize::Zeroizing;

mod replies;
pub(super) use replies::*;
mod history;
pub(super) use history::*;
mod media;
pub(super) use media::*;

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
    pub thread_id: Option<String>,
    pub disposition: Option<String>,
    pub original_request_id: String,
    version: String,
    command_digest: String,
    #[serde(skip)]
    pub fresh_commit: bool,
}
impl Receipt {
    pub fn version(&self) -> Result<i64> {
        parse(&self.version)
    }
    fn check(self, digest: &str) -> Result<Self> {
        if self.command_digest == digest {
            Ok(self)
        } else {
            Err(Error::Conflict)
        }
    }
}
fn parse(value: &str) -> Result<i64> {
    value.parse().map_err(|_| Error::Storage)
}
fn digest(fields: &[&str]) -> String {
    telegram_messages::stable_id("phone-command", fields)
}
async fn receipt(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    statement(db,"SELECT r.resource_id,r.thread_id,r.disposition,r.original_request_id,r.command_digest,CAST(r.resource_version AS TEXT) version \
       FROM crm_phone_receipts r WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idem_key=?3 \
       AND (EXISTS(SELECT 1 FROM crm_phone_source_readers a WHERE a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2) \
        OR (r.operation='transition_reply' AND EXISTS(SELECT 1 FROM crm_phone_sources s JOIN crm_users u \
        ON u.tenant_id=s.tenant AND u.email=s.adapter_identity WHERE s.tenant=r.tenant AND s.source_id=r.source_id \
        AND s.adapter_identity=?2 AND u.active=1 AND u.role='admin')))",
        &[j(&actor.tenant),j(&actor.identity),j(key)])?.first::<Receipt>(None).await.map_err(|_|Error::Storage)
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
    hash: &str,
    stmt: D1PreparedStatement,
) -> Result<Receipt> {
    if let Some(saved) = receipt(db, op.actor, op.key).await? {
        return saved.check(hash);
    }
    let result = stmt.run().await;
    // D1 counts trigger writes too; the exact receipt identifies the winning request.
    let changed = result.as_ref().is_ok_and(|value| {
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
        return saved.check(hash);
    }
    match result {
        Ok(value)
            if value.success()
                && value.meta().ok().flatten().and_then(|m| m.changes) == Some(0) =>
        {
            Err(Error::Conflict)
        }
        _ => Err(Error::Unconfirmed),
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Channel {
    Sms,
    Telephony,
}
impl Channel {
    pub fn name(self) -> &'static str {
        match self {
            Self::Sms => "sms",
            Self::Telephony => "telephony",
        }
    }
    fn parse(value: &str) -> Result<Self> {
        match value {
            "sms" => Ok(Self::Sms),
            "telephony" => Ok(Self::Telephony),
            _ => Err(Error::Storage),
        }
    }
    fn domain(self) -> ExternalChannelKind {
        match self {
            Self::Sms => ExternalChannelKind::Sms,
            Self::Telephony => ExternalChannelKind::Telephony,
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Direction {
    Inbound,
    Outbound,
}
impl Direction {
    pub fn name(self) -> &'static str {
        match self {
            Self::Inbound => "inbound",
            Self::Outbound => "outbound",
        }
    }
    fn parse(value: &str) -> Result<Self> {
        match value {
            "inbound" => Ok(Self::Inbound),
            "outbound" => Ok(Self::Outbound),
            _ => Err(Error::Storage),
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Status {
    Sms(ProviderMessageState),
    Call(ProviderCallState),
}
impl Status {
    pub fn channel(self) -> Channel {
        match self {
            Self::Sms(_) => Channel::Sms,
            Self::Call(_) => Channel::Telephony,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::Sms(ProviderMessageState::Accepted) => "accepted",
            Self::Sms(ProviderMessageState::Delivered) => "delivered",
            Self::Sms(ProviderMessageState::Read) => "read",
            Self::Sms(ProviderMessageState::Bounced) => "bounced",
            Self::Sms(ProviderMessageState::Failed) => "failed",
            Self::Call(ProviderCallState::Ringing) => "ringing",
            Self::Call(ProviderCallState::Answered) => "answered",
            Self::Call(ProviderCallState::Ended) => "ended",
            Self::Call(ProviderCallState::NoAnswer) => "no_answer",
        }
    }
    fn parse(channel: Channel, status: &str) -> Result<Self> {
        use ProviderCallState as C;
        use ProviderMessageState as M;
        match (channel, status) {
            (Channel::Sms, "accepted") => Ok(Self::Sms(M::Accepted)),
            (Channel::Sms, "delivered") => Ok(Self::Sms(M::Delivered)),
            (Channel::Sms, "read") => Ok(Self::Sms(M::Read)),
            (Channel::Sms, "bounced") => Ok(Self::Sms(M::Bounced)),
            (Channel::Sms, "failed") => Ok(Self::Sms(M::Failed)),
            (Channel::Telephony, "ringing") => Ok(Self::Call(C::Ringing)),
            (Channel::Telephony, "answered") => Ok(Self::Call(C::Answered)),
            (Channel::Telephony, "ended") => Ok(Self::Call(C::Ended)),
            (Channel::Telephony, "no_answer") => Ok(Self::Call(C::NoAnswer)),
            _ => Err(Error::Storage),
        }
    }
    fn classify(
        self,
        prior_revision: i64,
        prior: Self,
        revision: i64,
    ) -> Result<ObservationDisposition> {
        match (prior, self) {
            (Self::Sms(a), Self::Sms(b)) => {
                classify_message_observation(prior_revision, a, revision, b)
            }
            (Self::Call(a), Self::Call(b)) => {
                classify_call_observation(prior_revision, a, revision, b)
            }
            _ => return Err(Error::Conflict),
        }
        .map_err(|_| Error::Invalid)
    }
}
fn disposition_name(value: ObservationDisposition) -> &'static str {
    match value {
        ObservationDisposition::Advance => "advance",
        ObservationDisposition::Replay => "replay",
        ObservationDisposition::Older => "older",
        ObservationDisposition::Conflict => "conflict",
    }
}

#[derive(Deserialize)]
pub(super) struct Source {
    pub source_id: String,
    pub label: String,
    pub adapter_identity: String,
    pub auto_case_queue_id: Option<String>,
    channel: String,
    enabled: i64,
    version: String,
}
impl Source {
    pub fn version(&self) -> Result<i64> {
        parse(&self.version)
    }
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
    pub fn channel(&self) -> Result<Channel> {
        Channel::parse(&self.channel)
    }
}
const SOURCE_COLUMNS: &str =
    "s.source_id,s.label,s.adapter_identity,s.auto_case_queue_id,s.channel,s.enabled,CAST(s.version AS TEXT) version";
async fn source(db: &D1Database, actor: &Actor, key: &str) -> Result<Source> {
    id(key)?;
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_phone_sources s JOIN crm_phone_source_readers a \
        ON a.tenant=s.tenant AND a.source_id=s.source_id AND a.identity=?2 WHERE s.tenant=?1 AND s.source_id=?3"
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
    channel: Channel,
    label: &str,
    adapter: &str,
    auto_case_queue_id: Option<&str>,
) -> Result<Receipt> {
    id(key)?;
    if label.is_empty()
        || label.trim() != label
        || label.chars().count() > 120
        || label.chars().any(char::is_control)
        || !adapter.starts_with("service:")
        || adapter.len() > 256
    {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let mut fields = vec!["register", key, channel.name(), label, adapter];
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
        "INSERT INTO crm_phone_sources(tenant,source_id,channel,label,adapter_identity,enabled,version,\
        actor_identity,request_id,idem_key,command_digest,auto_case_queue_id) SELECT ?1,?2,?3,?4,?5,1,1,?6,?7,?8,?9,?10 \
        WHERE EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?5 AND role='admin' AND active=1) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(key),
            j(channel.name()),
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
    enabled: bool,
    version: i64,
    intake_queue: Option<Option<&str>>,
) -> Result<Receipt> {
    id(key)?;
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let enabled = if enabled { "1" } else { "0" };
    let version_text = version.to_string();
    let mut fields = vec!["set_enabled", key, enabled, version_text.as_str()];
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
        "UPDATE crm_phone_sources SET enabled=CAST(?1 AS INTEGER),auto_case_queue_id=CASE WHEN ?9='1' THEN ?10 ELSE auto_case_queue_id END,version=version+1,actor_identity=?2,\
        request_id=?3,idem_key=?4,command_digest=?5 WHERE tenant=?6 AND source_id=?7 AND version=CAST(?8 AS INTEGER) AND (enabled<>CAST(?1 AS INTEGER) OR (?9='1' AND auto_case_queue_id IS NOT ?10))",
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
    pub provider_thread_id: String,
    pub participant_source_id: String,
    group_conversation: i64,
    channel: String,
    version: String,
    last_activity: String,
    source_enabled: i64,
    pub party_id: Option<String>,
    pub contact_point_id: Option<String>,
    pub assigned_identity: Option<String>,
    pub case_id: Option<String>,
    unread: i64,
}
impl Thread {
    pub fn version(&self) -> Result<i64> {
        parse(&self.version)
    }
    pub fn last_activity(&self) -> Result<i64> {
        parse(&self.last_activity)
    }
    pub fn channel(&self) -> Result<Channel> {
        Channel::parse(&self.channel)
    }
    pub fn source_enabled(&self) -> bool {
        self.source_enabled == 1
    }
    pub fn unread(&self) -> bool {
        self.unread == 1
    }
    pub fn group_conversation(&self) -> bool {
        self.group_conversation == 1
    }
}
const THREAD_COLUMNS: &str = "t.thread_id,t.source_id,t.provider_thread_id,t.participant_source_id,t.group_conversation,s.channel,CAST(t.version AS TEXT) version,CAST(t.last_activity AS TEXT) last_activity,s.enabled source_enabled,l.party_id,l.contact_point_id,t.assigned_identity,c.case_id,CAST(t.inbound_count>COALESCE(p.inbound_count,0) AND a.identity NOT LIKE 'service:%' AS INTEGER) unread";
const THREAD_FROM: &str = "FROM crm_phone_threads t JOIN crm_phone_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id \
    JOIN crm_phone_source_readers a ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 \
    LEFT JOIN crm_phone_participant_links l ON t.group_conversation=0 AND l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id \
    LEFT JOIN crm_phone_current_case_links c ON c.tenant=t.tenant AND c.thread_id=t.thread_id AND c.party_id=l.party_id \
    AND EXISTS(SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=c.tenant AND sc.id=c.case_id AND sc.party_id=c.party_id) \
    LEFT JOIN crm_phone_read_positions p ON p.tenant=t.tenant AND p.thread_id=t.thread_id AND p.identity=?2";
async fn thread(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Thread>> {
    id(key)?;
    let sql = format!("SELECT {THREAD_COLUMNS} {THREAD_FROM} WHERE t.tenant=?1 AND t.thread_id=?3");
    statement(db, &sql, &[j(&actor.tenant), j(&actor.identity), j(key)])?
        .first::<Thread>(None)
        .await
        .map_err(|_| Error::Storage)
}
pub(super) async fn get_thread(env: &Env, actor: &Actor, key: &str) -> Result<Thread> {
    thread(&db(env)?, actor, key).await?.ok_or(Error::NotFound)
}
pub(super) struct Observation {
    pub source_id: String,
    pub source_version: i64,
    pub provider_thread_id: String,
    pub participant_source_id: String,
    pub group_conversation: bool,
    pub provider_event_id: String,
    pub provider_record_id: String,
    pub revision: i64,
    pub direction: Direction,
    pub occurred_at: i64,
    pub status: Status,
    pub body: Option<Zeroizing<String>>,
    pub expected: Option<i64>,
}
#[derive(Deserialize)]
struct Current {
    thread_id: String,
    provider_record_id: String,
    participant_source_id: String,
    channel: String,
    direction: String,
    status: String,
    revision: String,
    body_digest: Option<String>,
}
async fn current(db: &D1Database, actor: &Actor, record_id: &str) -> Result<Option<Current>> {
    statement(db,"SELECT r.thread_id,r.provider_record_id,r.participant_source_id,r.channel,r.direction,r.status,CAST(r.provider_revision AS TEXT) revision,b.body_digest \
       FROM crm_phone_records r JOIN crm_phone_source_readers a ON a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2 \
       LEFT JOIN crm_phone_record_bodies b ON b.tenant=r.tenant AND b.record_id=r.record_id WHERE r.tenant=?1 AND r.record_id=?3",
        &[j(&actor.tenant),j(&actor.identity),j(record_id)])?.first::<Current>(None).await.map_err(|_|Error::Storage)
}
#[derive(Deserialize)]
struct Existing {
    payload_digest: String,
    idem_key: String,
}
async fn replay(
    db: &D1Database,
    op: &Mutation<'_>,
    input: &Observation,
    payload: &str,
    command: &str,
) -> Result<Option<Receipt>> {
    let existing=statement(db,"SELECT e.payload_digest,e.idem_key FROM crm_phone_events e JOIN crm_phone_source_readers a \
        ON a.tenant=e.tenant AND a.source_id=e.source_id AND a.identity=?2 WHERE e.tenant=?1 AND e.source_id=?3 AND e.provider_event_id=?4",
        &[j(&op.actor.tenant),j(&op.actor.identity),j(&input.source_id),j(&input.provider_event_id)])?
        .first::<Existing>(None).await.map_err(|_|Error::Storage)?;
    let Some(existing) = existing else {
        return Ok(None);
    };
    if existing.payload_digest != payload {
        return Err(Error::Conflict);
    }
    let stmt = statement(
        db,
        "INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,thread_id,operation,resource_version,disposition,\
        actor_identity,command_digest,original_request_id) SELECT r.tenant,?1,r.source_id,r.resource_id,r.thread_id,r.operation,r.resource_version,\
        r.disposition,r.actor_identity,?2,r.original_request_id FROM crm_phone_receipts r JOIN crm_phone_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
        JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity WHERE r.tenant=?3 AND r.source_id=?4 AND r.idem_key=?5 AND r.actor_identity=?6 \
        AND r.operation='observe' AND s.adapter_identity=?6 AND s.enabled=1 AND s.version=CAST(?7 AS INTEGER) AND u.active=1 AND u.role='admin' ON CONFLICT DO NOTHING",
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
    if input.source_version <= 0
        || input.revision <= 0
        || input.occurred_at < 0
        || input.occurred_at > now_nanos()
        || input
            .body
            .as_ref()
            .is_some_and(|b| b.trim().is_empty() || b.chars().count() > 16000)
        || (input.status.channel() == Channel::Telephony && input.body.is_some())
    {
        return Err(Error::Invalid);
    }
    let channel = input.status.channel();
    let scope = ExternalChannelAccount::try_new(channel.domain(), &input.source_id)
        .map_err(|_| Error::Invalid)?
        .scope(TenantId::try_new(&op.actor.tenant).map_err(|_| Error::Invalid)?);
    let identity = ExternalThreadIdentity::try_new(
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
    match channel {
        Channel::Sms => {
            ExternalMessageIdentity::try_new(
                identity,
                ProviderMessageId::try_new(&input.provider_record_id)
                    .map_err(|_| Error::Invalid)?,
            )
            .map_err(|_| Error::Invalid)?;
        }
        Channel::Telephony => {
            ExternalCallIdentity::try_new(
                identity,
                ProviderCallId::try_new(&input.provider_record_id).map_err(|_| Error::Invalid)?,
            )
            .map_err(|_| Error::Invalid)?;
        }
    }
    let db = db(env)?;
    let selected = source(&db, op.actor, &input.source_id).await?;
    if selected.adapter_identity != op.actor.identity
        || !selected.enabled()
        || selected.version()? != input.source_version
        || op.actor.role != "admin"
        || selected.channel()? != channel
    {
        return Err(Error::Forbidden);
    }
    let thread_id = telegram_messages::stable_id(
        "phone-thread",
        &[
            &op.actor.tenant,
            &input.source_id,
            channel.name(),
            &input.provider_thread_id,
        ],
    );
    let record_id = telegram_messages::stable_id(
        "phone-record",
        &[
            &op.actor.tenant,
            &input.source_id,
            channel.name(),
            &input.provider_thread_id,
            &input.provider_record_id,
        ],
    );
    let body_digest = if let Some(body) = &input.body {
        Some(
            telegram_messages::phone_digest(
                env,
                &op.actor.tenant,
                &input.source_id,
                &["body", &record_id, body.as_str()],
            )
            .await
            .map_err(|_| Error::Storage)?,
        )
    } else {
        None
    };
    let revision = input.revision.to_string();
    let occurred_at = input.occurred_at.to_string();
    let mut fields = vec![
        "observation",
        input.source_id.as_str(),
        thread_id.as_str(),
        record_id.as_str(),
        input.participant_source_id.as_str(),
        input.provider_event_id.as_str(),
        revision.as_str(),
        input.direction.name(),
        input.status.name(),
        occurred_at.as_str(),
        body_digest.as_deref().unwrap_or_default(),
    ];
    if input.group_conversation {
        fields.push("group-conversation");
    }
    let payload = digest(&fields);
    let command = digest(&[
        "observe",
        &payload,
        &input.source_version.to_string(),
        &input.expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&command);
    }
    if let Some(saved) = replay(&db, op, &input, &payload, &command).await? {
        return Ok(saved);
    }
    if thread(&db, op.actor, &thread_id).await?.is_some_and(|t| {
        t.group_conversation() != input.group_conversation
            || (!input.group_conversation && t.participant_source_id != input.participant_source_id)
    }) {
        return Err(Error::Conflict);
    }
    if channel == Channel::Sms
        && input.group_conversation
        && statement(
            &db,
            "SELECT reply_id FROM crm_sms_replies WHERE tenant=?1 AND source_id=?2 AND thread_id=?3 \
             AND provider_message_id=?4 AND participant_source_id IS NOT NULL \
             AND (?5<>'outbound' OR participant_source_id<>?6)",
            &[
                j(&op.actor.tenant),
                j(&input.source_id),
                j(&thread_id),
                j(&input.provider_record_id),
                j(input.direction.name()),
                j(&input.participant_source_id),
            ],
        )?
        .first::<String>(Some("reply_id"))
        .await
        .map_err(|_| Error::Storage)?
        .is_some()
    {
        return Err(Error::Conflict);
    }
    let previous = current(&db, op.actor, &record_id).await?;
    if previous.as_ref().map(|r| parse(&r.revision)).transpose()? != input.expected {
        return Err(Error::Conflict);
    }
    let disposition = if let Some(prior) = previous {
        if prior.thread_id != thread_id
            || prior.provider_record_id != input.provider_record_id
            || prior.participant_source_id != input.participant_source_id
            || Direction::parse(&prior.direction)? != input.direction
            || Channel::parse(&prior.channel)? != channel
        {
            return Err(Error::Conflict);
        }
        let prior_revision = parse(&prior.revision)?;
        let classified = input.status.classify(
            prior_revision,
            Status::parse(channel, &prior.status)?,
            input.revision,
        )?;
        let body_conflict = body_digest.is_some()
            && ((input.revision >= prior_revision
                && prior.body_digest.is_some()
                && body_digest != prior.body_digest)
                || (input.revision == prior_revision && prior.body_digest.is_none()));
        if body_conflict {
            ObservationDisposition::Conflict
        } else {
            classified
        }
    } else {
        ObservationDisposition::Advance
    };
    let (ciphertext, nonce, key_version) = if let Some(body) = &input.body {
        let (ciphertext, nonce, version) = telegram_messages::encrypt_phone_body(
            env,
            &op.actor.tenant,
            &input.source_id,
            &record_id,
            body.as_str(),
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
        "INSERT INTO crm_phone_events(tenant,source_id,thread_id,provider_thread_id,participant_source_id,record_id,provider_record_id,\
       provider_event_id,provider_revision,base_revision,source_version,channel,direction,status,occurred_at,disposition,body_ciphertext,nonce,key_version,body_digest,\
       payload_digest,actor_identity,request_id,idem_key,command_digest,group_conversation,intake_contact_version) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,CAST(?9 AS INTEGER),CAST(?10 AS INTEGER),\
       CAST(?11 AS INTEGER),?12,?13,?14,CAST(?15 AS INTEGER),?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,CAST(?26 AS INTEGER),(SELECT cp.version FROM crm_phone_sources s JOIN crm_phone_participant_links l ON l.tenant=s.tenant AND l.source_id=s.source_id AND l.participant_source_id=?5 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id WHERE s.tenant=?1 AND s.source_id=?2 AND s.version=CAST(?11 AS INTEGER) AND s.enabled=1 AND s.auto_case_queue_id IS NOT NULL AND ?13='inbound' AND ?16='advance' AND ?10 IS NULL)) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&thread_id),
            j(&input.provider_thread_id),
            j(&input.participant_source_id),
            j(&record_id),
            j(&input.provider_record_id),
            j(&input.provider_event_id),
            number(input.revision),
            input.expected.map_or(JsValue::NULL, number),
            number(input.source_version),
            j(channel.name()),
            j(input.direction.name()),
            j(input.status.name()),
            number(input.occurred_at),
            j(disposition_name(disposition)),
            ciphertext,
            nonce,
            key_version,
            optional(body_digest.as_deref()),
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
            replay(&db, op, &input, &payload, &command)
                .await?
                .ok_or(failure)
        }
        Err(other) => Err(other),
    }
}

/// One original inbound record, regardless of provider status revisions.
pub(super) async fn intake_case(
    env: &Env,
    op: &Mutation<'_>,
    source_id: &str,
    record_id: &str,
    channel: Channel,
) -> Result<Option<(String, String)>> {
    let db = db(env)?;
    recover_intake_case(
        &db,
        &op.actor.tenant,
        &op.actor.identity,
        source_id,
        record_id,
        channel,
    )
    .await
}

pub(super) async fn recover_intake_case(
    db: &D1Database,
    tenant: &str,
    adapter: &str,
    source_id: &str,
    record_id: &str,
    channel: Channel,
) -> Result<Option<(String, String)>> {
    use crate::support_cases::{self, CommunicationChannel};
    let channel = match channel {
        Channel::Sms => CommunicationChannel::Sms,
        Channel::Telephony => CommunicationChannel::Telephony,
    };
    let (case_id, key) = support_cases::communication_identity(tenant, channel, source_id, record_id);
    if let Some((_, request_id)) =
        support_cases::evidence(db, tenant, &key, "case", &case_id)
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
         FROM crm_phone_events e JOIN crm_phone_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id \
         JOIN crm_phone_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id \
         AND l.participant_source_id=e.participant_source_id \
         WHERE e.tenant=?1 AND e.source_id=?2 AND e.record_id=?3 AND e.channel=?5 \
         AND e.direction='inbound' AND e.disposition='advance' AND e.base_revision IS NULL \
         AND s.enabled=1 AND s.version=e.source_version AND s.adapter_identity=?4 AND e.actor_identity=?4 AND s.auto_case_queue_id IS NOT NULL \
         AND e.intake_contact_version IS NOT NULL AND EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id AND cp.version=e.intake_contact_version)",
        &[
            j(tenant),
            j(source_id),
            j(record_id),
            j(adapter),
            j(channel.name()),
        ],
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
    let ctx = support_cases::Context {
        db,
        tenant,
        actor: adapter,
        request_id: &candidate.original_request_id,
        key: &key,
    };
    let saved = support_cases::create_communication_case(
        &ctx,
        case_id,
        support_cases::CommunicationIntake {
            party_id: candidate.party_id,
            queue_id: candidate.queue_id,
            origin: support_cases::CommunicationOrigin {
                channel,
                source_id: source_id.to_owned(),
                record_id: record_id.to_owned(),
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
fn scoped_cursor<'a>(scope: &str, cursor: &'a str) -> Result<&'a str> {
    if cursor.is_empty() {
        return Ok("");
    }
    let (prefix, key) = cursor.split_once(':').ok_or(Error::Invalid)?;
    if prefix != scope {
        return Err(Error::Invalid);
    }
    id(key)?;
    Ok(key)
}
pub(super) async fn list_sources(
    env: &Env,
    actor: &Actor,
    cursor: &str,
    size: u32,
    key: Option<&str>,
) -> Result<Page<Source>> {
    let size = limit(size)?;
    if !cursor.is_empty() {
        id(cursor)?;
    }
    if let Some(key) = key {
        id(key)?;
        if !cursor.is_empty() {
            return Err(Error::Invalid);
        }
    }
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_phone_sources s JOIN crm_phone_source_readers a ON a.tenant=s.tenant AND a.source_id=s.source_id \
       AND a.identity=?2 WHERE s.tenant=?1 AND s.source_id>?3 AND (?5 IS NULL OR s.source_id=?5) ORDER BY s.source_id LIMIT ?4"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(cursor),
            JsValue::from_f64(f64::from(size + 1)),
            optional(key),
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
    source_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Thread>> {
    let size = limit(size)?;
    id(source_id)?;
    let after = scoped_cursor(source_id, cursor)?;
    let sql = format!(
        "SELECT {THREAD_COLUMNS} {THREAD_FROM} WHERE t.tenant=?1 AND t.source_id=?3 AND t.thread_id>?4 ORDER BY t.thread_id LIMIT ?5"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(source_id),
            j(after),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<Thread>()
    .map_err(|_| Error::Storage)?;
    Ok(page(rows, size, |r| format!("{source_id}:{}", r.thread_id)))
}
#[derive(Deserialize)]
struct RecordRow {
    record_id: String,
    provider_record_id: String,
    observed_participant_source_id: String,
    linked_party_id: Option<String>,
    linked_contact_point_id: Option<String>,
    linked_case_id: Option<String>,
    auto_case_id: Option<String>,
    direction: String,
    channel: String,
    status: String,
    revision: String,
    occurred_at: String,
    has_conflict: i64,
    body_ciphertext: Option<Vec<u8>>,
    nonce: Option<Vec<u8>>,
    key_version: Option<u32>,
}
pub(super) struct Record {
    pub record_id: String,
    pub thread_id: String,
    pub provider_record_id: String,
    pub observed_participant_source_id: String,
    pub linked_party_id: Option<String>,
    pub linked_contact_point_id: Option<String>,
    pub linked_case_id: Option<String>,
    pub auto_case_id: Option<String>,
    pub can_queue_addressed_reply: bool,
    pub direction: Direction,
    pub status: Status,
    pub revision: i64,
    pub occurred_at: i64,
    pub has_conflict: bool,
    pub body: Option<Zeroizing<String>>,
}
pub(super) async fn list_records(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    cursor: &str,
    size: u32,
    key: Option<&str>,
) -> Result<Page<Record>> {
    let size = limit(size)?;
    let (after_time, after_id) = if cursor.is_empty() {
        (-1, "")
    } else {
        let (scope, rest) = cursor.split_once(':').ok_or(Error::Invalid)?;
        let (time, key) = rest.split_once(':').ok_or(Error::Invalid)?;
        if scope != thread_id {
            return Err(Error::Invalid);
        }
        id(key)?;
        let time = time
            .parse::<i64>()
            .ok()
            .filter(|v| *v >= 0 && v.to_string() == time)
            .ok_or(Error::Invalid)?;
        (time, key)
    };
    if let Some(key) = key {
        id(key)?;
        if !cursor.is_empty() {
            return Err(Error::Invalid);
        }
    }
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let rows=statement(&db,"SELECT r.record_id,r.provider_record_id,r.participant_source_id observed_participant_source_id,l.party_id linked_party_id,l.contact_point_id linked_contact_point_id,c.case_id linked_case_id,ac.id auto_case_id,r.direction,r.channel,r.status,CAST(r.provider_revision AS TEXT) revision,\
        CAST(r.occurred_at AS TEXT) occurred_at,CAST(r.has_conflict AS INTEGER) has_conflict,b.body_ciphertext,b.nonce,b.key_version \
        FROM crm_phone_records r JOIN crm_phone_source_readers a ON a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2 \
        LEFT JOIN crm_phone_record_bodies b ON b.tenant=r.tenant AND b.record_id=r.record_id \
        LEFT JOIN crm_phone_participant_links l ON r.group_conversation=1 AND l.tenant=r.tenant AND l.source_id=r.source_id AND l.participant_source_id=r.participant_source_id \
         LEFT JOIN crm_phone_participant_case_links c ON c.tenant=r.tenant AND c.thread_id=r.thread_id AND c.participant_source_id=r.participant_source_id AND c.party_id=l.party_id \
         AND EXISTS(SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=c.tenant AND sc.id=c.case_id AND sc.party_id=c.party_id) \
         LEFT JOIN crm_support_cases ac ON ac.tenant=r.tenant AND ac.communication_channel=r.channel AND ac.communication_source_id=r.source_id AND ac.communication_record_id=r.record_id WHERE r.tenant=?1 AND r.thread_id=?3 \
        AND (r.occurred_at>CAST(?4 AS INTEGER) OR (r.occurred_at=CAST(?4 AS INTEGER) AND r.record_id>?5)) \
        AND (?7 IS NULL OR r.record_id=?7) ORDER BY r.occurred_at,r.record_id LIMIT ?6",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),number(after_time),j(after_id),JsValue::from_f64(f64::from(size+1)),optional(key)])?
        .all().await.map_err(|_|Error::Storage)?.results::<RecordRow>().map_err(|_|Error::Storage)?;
    let paged = page(rows, size, |r| {
        format!("{thread_id}:{}:{}", r.occurred_at, r.record_id)
    });
    let mut items = Vec::with_capacity(paged.items.len());
    for r in paged.items {
        let body = match (&r.body_ciphertext, &r.nonce, r.key_version) {
            (Some(ciphertext), Some(nonce), Some(version)) => Some(
                telegram_messages::decrypt_phone_body(
                    env,
                    &actor.tenant,
                    &selected.source_id,
                    &r.record_id,
                    version,
                    nonce,
                    ciphertext,
                )
                .await
                .map_err(|_| Error::Storage)?,
            ),
            (None, None, None) => None,
            _ => return Err(Error::Storage),
        };
        let can_queue_addressed_reply =
            if selected.group_conversation() && r.linked_party_id.is_some() {
                replies::can_queue_for(
                    env,
                    actor,
                    &selected,
                    Some(&r.observed_participant_source_id),
                )
                .await?
            } else {
                false
            };
        items.push(Record {
            record_id: r.record_id,
            thread_id: thread_id.to_owned(),
            provider_record_id: r.provider_record_id,
            observed_participant_source_id: r.observed_participant_source_id,
            linked_party_id: r.linked_party_id,
            linked_contact_point_id: r.linked_contact_point_id,
            linked_case_id: r.linked_case_id,
            auto_case_id: r.auto_case_id,
            can_queue_addressed_reply,
            direction: Direction::parse(&r.direction)?,
            status: Status::parse(Channel::parse(&r.channel)?, &r.status)?,
            revision: parse(&r.revision)?,
            occurred_at: parse(&r.occurred_at)?,
            has_conflict: r.has_conflict == 1,
            body,
        });
    }
    let latest = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::Forbidden)?;
    if latest.version()? != selected.version()? {
        return Err(Error::Conflict);
    }
    Ok(Page {
        items,
        next: paged.next,
    })
}
#[derive(Deserialize)]
pub(super) struct Evidence {
    pub provider_event_id: String,
    pub observed_participant_source_id: String,
    pub disposition: String,
    channel: String,
    status: String,
    revision: String,
    occurred_at: String,
}
impl Evidence {
    pub fn revision(&self) -> Result<i64> {
        parse(&self.revision)
    }
    pub fn occurred_at(&self) -> Result<i64> {
        parse(&self.occurred_at)
    }
    pub fn status(&self) -> Result<Status> {
        Status::parse(Channel::parse(&self.channel)?, &self.status)
    }
}
pub(super) async fn list_evidence(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    record_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Evidence>> {
    let size = limit(size)?;
    id(record_id)?;
    let (revision, after) = if cursor.is_empty() {
        (0, "")
    } else {
        let (scope, rest) = cursor.split_once(':').ok_or(Error::Invalid)?;
        let (revision, key) = rest.split_once(':').ok_or(Error::Invalid)?;
        if scope != record_id {
            return Err(Error::Invalid);
        }
        ProviderEventId::try_new(key).map_err(|_| Error::Invalid)?;
        let revision = revision
            .parse::<i64>()
            .ok()
            .filter(|v| *v > 0)
            .ok_or(Error::Invalid)?;
        (revision, key)
    };
    let db = db(env)?;
    thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let rows=statement(&db,"SELECT e.provider_event_id,e.participant_source_id observed_participant_source_id,e.disposition,e.channel,e.status,CAST(e.provider_revision AS TEXT) revision,\
       CAST(e.occurred_at AS TEXT) occurred_at FROM crm_phone_events e JOIN crm_phone_source_readers a ON a.tenant=e.tenant AND a.source_id=e.source_id \
       AND a.identity=?2 WHERE e.tenant=?1 AND e.thread_id=?3 AND e.record_id=?4 AND (e.provider_revision>CAST(?5 AS INTEGER) \
       OR (e.provider_revision=CAST(?5 AS INTEGER) AND e.provider_event_id>?6)) ORDER BY e.provider_revision,e.provider_event_id LIMIT ?7",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),j(record_id),number(revision),j(after),JsValue::from_f64(f64::from(size+1))])?
        .all().await.map_err(|_|Error::Storage)?.results::<Evidence>().map_err(|_|Error::Storage)?;
    Ok(page(rows, size, |r| {
        format!("{record_id}:{}:{}", r.revision, r.provider_event_id)
    }))
}
