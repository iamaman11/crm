//! D1 adapter for the external calendar projection in crm-communications.
//! No external side effects or internal Activities writes.
use super::{access::Actor, bind, now_nanos};
use crm_communications::{
    ExternalCalendarInstant, ExternalCalendarInterval, ExternalCalendarKey,
    ExternalCalendarObservation, ExternalCalendarValue, ObservationDisposition, ProviderEventId,
    TenantId,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, d1::D1PreparedStatement};

mod changes;
pub(super) use changes::*;

#[derive(Debug)]
pub(super) enum Error {
    Invalid,
    Forbidden,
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
fn optional_number(value: Option<i64>) -> JsValue {
    value.map_or(JsValue::NULL, number)
}
fn hash(parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    for part in parts {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part.as_bytes());
    }
    format!("{:x}", digest.finalize())
}
fn db(env: &Env) -> Result<D1Database> {
    env.d1("DB").map_err(|_| Error::Storage)
}
fn statement(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<D1PreparedStatement> {
    bind(db, sql, values).map_err(|_| Error::Storage)
}
fn source_id(value: &str) -> Result<()> {
    if value.trim() != value {
        return Err(Error::Invalid);
    }
    crm_module_sdk::RecordId::try_new(value.to_owned()).map_err(|_| Error::Invalid)?;
    Ok(())
}
fn opaque(value: &str) -> Result<()> {
    ProviderEventId::try_new(value).map_err(|_| Error::Invalid)?;
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Time {
    pub utc_seconds: i64,
    pub offset_minutes: i32,
    pub timezone: String,
}
impl Time {
    fn domain(&self) -> Result<ExternalCalendarInstant> {
        ExternalCalendarInstant::try_new(self.utc_seconds, self.offset_minutes, &self.timezone)
            .map_err(|_| Error::Invalid)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Snapshot {
    Schedule {
        start: Time,
        end: Time,
        participants: Vec<String>,
    },
    Cancellation,
}
impl Snapshot {
    fn canonical(&mut self) -> Result<ExternalCalendarValue> {
        match self {
            Self::Cancellation => Ok(ExternalCalendarValue::Cancelled),
            Self::Schedule {
                start,
                end,
                participants,
            } => {
                let interval = ExternalCalendarInterval::try_new(
                    start.domain()?,
                    end.domain()?,
                    participants.clone(),
                )
                .map_err(|_| Error::Invalid)?;
                participants.sort();
                Ok(ExternalCalendarValue::Scheduled(interval))
            }
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Source {
    pub source_id: String,
    pub label: String,
    pub adapter_identity: String,
    enabled: i64,
    version: String,
}
impl Source {
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
}

#[derive(Deserialize)]
pub(super) struct Event {
    pub source_id: String,
    pub external_event_id: String,
    pub observation_id: String,
    pub disposition: String,
    pub snapshot: String,
    provider_revision: String,
    observed_at: String,
}
impl Event {
    pub fn revision(&self) -> Result<i64> {
        self.provider_revision.parse().map_err(|_| Error::Storage)
    }
    pub fn observed_at(&self) -> Result<i64> {
        self.observed_at.parse().map_err(|_| Error::Storage)
    }
    pub fn value(&self) -> Result<Snapshot> {
        let mut value: Snapshot =
            serde_json::from_str(&self.snapshot).map_err(|_| Error::Storage)?;
        value.canonical().map_err(|_| Error::Storage)?;
        Ok(value)
    }
}

#[derive(Deserialize)]
pub(super) struct Receipt {
    pub source_id: String,
    pub original_request_id: String,
    pub disposition: Option<String>,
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

pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub request_id: &'a str,
    pub key: &'a str,
}

// Live human membership for CRM reads; a signed service can read only its
// currently enabled source. No read can enroll a source or modify a receipt.
const SOURCE_ACCESS: &str = "EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=s.tenant AND u.email=?2 \
     AND u.active=1 AND (u.email NOT LIKE 'service:%' OR \
     (u.role='admin' AND s.enabled=1 AND s.adapter_identity=u.email)))";
const SOURCE_COLUMNS: &str =
    "s.source_id,s.label,s.adapter_identity,s.enabled,CAST(s.version AS TEXT) AS version";
const EVENT_COLUMNS: &str = "o.source_id,o.external_event_id,o.observation_id,o.disposition,o.snapshot,\
     CAST(o.provider_revision AS TEXT) AS provider_revision,CAST(o.observed_at AS TEXT) AS observed_at";

async fn source(db: &D1Database, actor: &Actor, id: &str) -> Result<Source> {
    source_id(id)?;
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_external_calendar_sources s WHERE s.tenant=?1 \
         AND {SOURCE_ACCESS} AND s.source_id=?3"
    );
    statement(db, &sql, &[j(&actor.tenant), j(&actor.identity), j(id)])?
        .first::<Source>(None)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)
}

async fn require_admin(db: &D1Database, actor: &Actor) -> Result<()> {
    if actor.role != "admin" || actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    let live = statement(
        db,
        "SELECT email FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
        &[j(&actor.tenant), j(&actor.identity)],
    )?
    .first::<String>(Some("email"))
    .await
    .map_err(|_| Error::Storage)?;
    if live.is_none() {
        return Err(Error::Forbidden);
    }
    Ok(())
}

async fn receipt(db: &D1Database, actor: &Actor, key: &str) -> Result<Option<Receipt>> {
    let sql = format!(
        "SELECT r.source_id,r.original_request_id,r.disposition,r.command_digest,\
         CAST(r.resource_version AS TEXT) AS version FROM crm_external_calendar_receipts r \
         JOIN crm_external_calendar_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
         WHERE r.tenant=?1 AND r.actor_identity=?2 AND r.idem_key=?3 AND {SOURCE_ACCESS} \
         AND (r.operation='observe' OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?1 \
         AND u.email=?2 AND u.active=1 AND u.role='admin'))"
    );
    statement(db, &sql, &[j(&actor.tenant), j(&actor.identity), j(key)])?
        .first::<Receipt>(None)
        .await
        .map_err(|_| Error::Storage)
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
    let write = stmt.run().await;
    // D1 counts trigger writes too; the exact receipt identifies the winning request.
    let changed = write.as_ref().is_ok_and(|value| {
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
    match write {
        Ok(result)
            if result.success()
                && result.meta().ok().flatten().and_then(|m| m.changes) == Some(0) =>
        {
            Err(Error::Conflict)
        }
        _ => Err(Error::Unconfirmed),
    }
}

pub(super) async fn register_source(
    env: &Env,
    op: &Mutation<'_>,
    id: &str,
    label: &str,
    adapter: &str,
) -> Result<Receipt> {
    source_id(id)?;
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
    require_admin(&db, op.actor).await?;
    let digest = hash(&["register", id, label, adapter]);
    let stmt = statement(
        &db,
        "INSERT INTO crm_external_calendar_sources(tenant,source_id,label,adapter_identity,enabled,\
         version,actor_identity,request_id,idem_key,command_digest) \
         SELECT ?1,?2,?3,?4,1,1,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 FROM crm_users u \
         WHERE u.tenant_id=?1 AND u.email=?4 AND u.active=1 AND u.role='admin') \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(id),
            j(label),
            j(adapter),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
        ],
    )?;
    commit(&db, op, &digest, stmt).await
}

pub(super) async fn set_enabled(
    env: &Env,
    op: &Mutation<'_>,
    id: &str,
    expected: i64,
    enabled: bool,
) -> Result<Receipt> {
    source_id(id)?;
    let db = db(env)?;
    require_admin(&db, op.actor).await?;
    let enabled = if enabled { "1" } else { "0" };
    let digest = hash(&["set_enabled", id, &expected.to_string(), enabled]);
    let stmt = statement(
        &db,
        "UPDATE crm_external_calendar_sources SET enabled=CAST(?1 AS INTEGER),version=version+1,\
         actor_identity=?2,request_id=?3,idem_key=?4,command_digest=?5 \
         WHERE tenant=?6 AND source_id=?7 AND version=CAST(?8 AS INTEGER) AND enabled<>CAST(?1 AS INTEGER)",
        &[
            j(enabled),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            j(&op.actor.tenant),
            j(id),
            number(expected),
        ],
    )?;
    commit(&db, op, &digest, stmt).await
}

pub(super) struct Observe {
    pub source_id: String,
    pub source_version: i64,
    pub event_id: String,
    pub observation_id: String,
    pub revision: i64,
    pub expected: Option<i64>,
    pub snapshot: Snapshot,
}

async fn current(
    db: &D1Database,
    actor: &Actor,
    source_id: &str,
    id: &str,
) -> Result<Option<Event>> {
    let sql = format!(
        "SELECT {EVENT_COLUMNS} FROM crm_external_calendar_events o \
         JOIN crm_external_calendar_sources s ON s.tenant=o.tenant AND s.source_id=o.source_id \
         WHERE s.tenant=?1 AND {SOURCE_ACCESS} AND o.source_id=?3 AND o.external_event_id=?4"
    );
    statement(
        db,
        &sql,
        &[j(&actor.tenant), j(&actor.identity), j(source_id), j(id)],
    )?
    .first::<Event>(None)
    .await
    .map_err(|_| Error::Storage)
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
struct PreviousObservation {
    observation_digest: String,
    idem_key: String,
}

async fn existing_observation(
    db: &D1Database,
    op: &Mutation<'_>,
    input: &Observe,
    digest: &str,
    command: &str,
) -> Result<Option<Receipt>> {
    let previous = statement(
        db,
        "SELECT o.observation_digest,o.idem_key FROM crm_external_calendar_observations o \
         JOIN crm_external_calendar_sources s ON s.tenant=o.tenant AND s.source_id=o.source_id \
         JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity \
         WHERE o.tenant=?1 AND o.source_id=?2 AND o.observation_id=?3 AND s.adapter_identity=?4 \
         AND s.enabled=1 AND u.active=1 AND u.role='admin'",
        &[
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&input.observation_id),
            j(&op.actor.identity),
        ],
    )?
    .first::<PreviousObservation>(None)
    .await
    .map_err(|_| Error::Storage)?;
    let Some(previous) = previous else {
        return Ok(None);
    };
    if previous.observation_digest != digest {
        return Err(Error::Conflict);
    }
    // A provider replay with a new request key must reserve that key,
    // otherwise a different observation could reuse an acknowledged key.
    let stmt = statement(
        db,
        "INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,\
          actor_identity,command_digest,original_request_id,disposition) \
         SELECT r.tenant,?1,r.source_id,r.operation,r.resource_version,r.actor_identity,?2,r.original_request_id,r.disposition \
         FROM crm_external_calendar_receipts r JOIN crm_external_calendar_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
         JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity \
         WHERE r.tenant=?3 AND r.source_id=?4 AND r.idem_key=?5 AND r.actor_identity=?6 AND r.operation='observe' \
         AND s.adapter_identity=?6 AND s.enabled=1 AND s.version=CAST(?7 AS INTEGER) AND u.active=1 AND u.role='admin' \
         ON CONFLICT DO NOTHING",
        &[
            j(op.key),
            j(command),
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&previous.idem_key),
            j(&op.actor.identity),
            number(input.source_version),
        ],
    )?;
    commit(db, op, command, stmt).await.map(Some)
}

pub(super) async fn observe(env: &Env, op: &Mutation<'_>, mut input: Observe) -> Result<Receipt> {
    opaque(&input.observation_id)?;
    let key = ExternalCalendarKey::try_new(
        TenantId::try_new(&op.actor.tenant).map_err(|_| Error::Invalid)?,
        &input.source_id,
        &input.event_id,
    )
    .map_err(|_| Error::Invalid)?;
    let value = input.snapshot.canonical()?;
    let next = ExternalCalendarObservation::try_new(key.clone(), input.revision, value)
        .map_err(|_| Error::Invalid)?;
    let db = db(env)?;
    let selected = source(&db, op.actor, &input.source_id).await?;
    if selected.adapter_identity != op.actor.identity
        || !selected.enabled()
        || op.actor.role != "admin"
        || selected.version()? != input.source_version
    {
        return Err(Error::Forbidden);
    }
    let snapshot = serde_json::to_string(&input.snapshot).map_err(|_| Error::Invalid)?;
    let observed_digest = hash(&[
        &input.source_id,
        &input.event_id,
        &input.observation_id,
        &input.revision.to_string(),
        &snapshot,
    ]);
    let digest = hash(&[
        "observe",
        &observed_digest,
        &input.source_version.to_string(),
        &input.expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&digest);
    }
    if let Some(saved) = existing_observation(&db, op, &input, &observed_digest, &digest).await? {
        return Ok(saved);
    }
    let prior = current(&db, op.actor, &input.source_id, &input.event_id).await?;
    let expected = prior.as_ref().map(Event::revision).transpose()?;
    if expected != input.expected {
        return Err(Error::Conflict);
    }
    let disposition = match prior {
        None => ObservationDisposition::Advance,
        Some(prior) => {
            let previous = ExternalCalendarObservation::try_new(
                key,
                prior.revision()?,
                prior.value()?.canonical().map_err(|_| Error::Storage)?,
            )
            .map_err(|_| Error::Storage)?;
            previous.classify(&next)
        }
    };
    let cancelled = matches!(next.value(), ExternalCalendarValue::Cancelled);
    let stmt = statement(
        &db,
        "INSERT INTO crm_external_calendar_observations(tenant,source_id,external_event_id,observation_id,\
         provider_revision,source_version,base_revision,cancelled,snapshot,disposition,observed_at,\
         actor_identity,request_id,idem_key,command_digest,observation_digest) VALUES(\
         ?1,?2,?3,?4,CAST(?5 AS INTEGER),CAST(?6 AS INTEGER),CAST(?7 AS INTEGER),CAST(?8 AS INTEGER),\
         ?9,?10,CAST(?11 AS INTEGER),?12,?13,?14,?15,?16) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&input.event_id),
            j(&input.observation_id),
            number(input.revision),
            number(input.source_version),
            optional_number(expected),
            j(if cancelled { "1" } else { "0" }),
            j(&snapshot),
            j(disposition_name(disposition)),
            number(now_nanos()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            j(&observed_digest),
        ],
    )?;
    match commit(&db, op, &digest, stmt).await {
        Ok(saved) => Ok(saved),
        Err(failure @ (Error::Conflict | Error::Unconfirmed)) => {
            // A concurrently committed different command using our key
            // must never be treated as replay of the provider observation.
            if let Some(saved) = receipt(&db, op.actor, op.key).await? {
                return saved.check(&digest);
            }
            existing_observation(&db, op, &input, &observed_digest, &digest)
                .await?
                .ok_or(failure)
        }
        Err(other) => Err(other),
    }
}

pub(super) struct Page<T> {
    pub items: Vec<T>,
    pub next: String,
}
fn page_size(limit: u32) -> Result<u32> {
    if (1..=100).contains(&limit) {
        Ok(limit)
    } else {
        Err(Error::Invalid)
    }
}
fn page<T>(mut rows: Vec<T>, limit: u32, id: impl Fn(&T) -> &str) -> Page<T> {
    let more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let next = if more {
        rows.last().map(id).unwrap_or_default().to_owned()
    } else {
        String::new()
    };
    Page { items: rows, next }
}

pub(super) async fn list_sources(
    env: &Env,
    actor: &Actor,
    cursor: &str,
    limit: u32,
    only: Option<&str>,
) -> Result<Page<Source>> {
    let limit = page_size(limit)?;
    if let Some(id) = only {
        source_id(id)?;
        if !cursor.is_empty() {
            return Err(Error::Invalid);
        }
    } else if !cursor.is_empty() {
        source_id(cursor)?;
    }
    let sql = format!(
        "SELECT {SOURCE_COLUMNS} FROM crm_external_calendar_sources s WHERE s.tenant=?1 \
         AND {SOURCE_ACCESS} AND s.source_id>?3 AND (?5 IS NULL OR s.source_id=?5) \
         ORDER BY s.source_id LIMIT ?4"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(cursor),
            JsValue::from_f64(f64::from(limit + 1)),
            only.map_or(JsValue::NULL, j),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<Source>()
    .map_err(|_| Error::Storage)?;
    Ok(page(rows, limit, |row| &row.source_id))
}

pub(super) async fn get_event(env: &Env, actor: &Actor, source: &str, id: &str) -> Result<Event> {
    source_id(source)?;
    opaque(id)?;
    current(&db(env)?, actor, source, id)
        .await?
        .ok_or(Error::NotFound)
}

pub(super) async fn list_events(
    env: &Env,
    actor: &Actor,
    source: &str,
    event: Option<&str>,
    cursor: &str,
    limit: u32,
) -> Result<Page<Event>> {
    source_id(source)?;
    let limit = page_size(limit)?;
    if !cursor.is_empty() {
        opaque(cursor)?;
    }
    if let Some(event) = event {
        opaque(event)?;
    }
    let (table, filter, order) = if event.is_some() {
        (
            "crm_external_calendar_observations",
            "AND o.external_event_id=?6",
            "o.observation_id",
        )
    } else {
        ("crm_external_calendar_events", "", "o.external_event_id")
    };
    let sql = format!(
        "SELECT {EVENT_COLUMNS} FROM {table} o JOIN crm_external_calendar_sources s \
         ON s.tenant=o.tenant AND s.source_id=o.source_id WHERE s.tenant=?1 AND {SOURCE_ACCESS} \
         AND o.source_id=?3 AND {order}>?4 {filter} ORDER BY {order} LIMIT ?5"
    );
    let mut bindings = vec![
        j(&actor.tenant),
        j(&actor.identity),
        j(source),
        j(cursor),
        JsValue::from_f64(f64::from(limit + 1)),
    ];
    if let Some(event) = event {
        bindings.push(j(event));
    }
    let rows = statement(&db(env)?, &sql, &bindings)?
        .all()
        .await
        .map_err(|_| Error::Storage)?
        .results::<Event>()
        .map_err(|_| Error::Storage)?;
    Ok(page(rows, limit, |row| {
        if event.is_some() {
            &row.observation_id
        } else {
            &row.external_event_id
        }
    }))
}
