//! Support persistence; all writes use the original domain lifecycle and signed tenant.
use super::{
    access_members, access_teams, accounts, bind,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos, parties,
};
use crm_contracts::service_terms::{ResolvedServiceScope, ServiceScopeRequest};
use crm_customer_accounts::AccountStatus;
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use crm_support::{CaseStatus, LifecycleCommand, Priority};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SUPPORT_COMMIT_UNCONFIRMED";
const CASE_FIELDS: &str = "id,party_id,account_id,subject,description,priority,status,queue_id,team_id,assignee,version,created_at,updated_at,commercial_scope";
const QUEUE_FIELDS: &str = "id,name,active,team_id,version";

pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub tenant: &'a str,
    pub actor: &'a str,
    pub request_id: &'a str,
    pub key: &'a str,
}

#[derive(Clone, Deserialize)]
pub(super) struct Queue {
    pub id: String,
    pub name: String,
    pub active: i64,
    pub team_id: String,
    pub version: i64,
}

#[derive(Clone, Deserialize)]
pub(super) struct Case {
    pub id: String,
    pub party_id: Option<String>,
    pub account_id: Option<String>,
    pub subject: String,
    pub description: String,
    pub priority: Priority,
    pub status: CaseStatus,
    pub queue_id: String,
    pub team_id: String,
    pub assignee: Option<String>,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, deserialize_with = "decode_scope")]
    pub commercial_scope: Option<ResolvedServiceScope>,
}

// SQLite and historical receipts carry the same exact JSON string.
fn decode_scope<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<ResolvedServiceScope>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|raw| serde_json::from_str(&raw).map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Deserialize)]
pub(super) struct Event {
    pub version: i64,
    pub kind: String,
    pub from_status: Option<CaseStatus>,
    pub to_status: CaseStatus,
    pub reason: String,
    pub note_text: String,
    pub visibility: Option<String>,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    pub snapshot: String,
}

#[derive(Serialize)]
pub(super) struct CreateInput {
    pub id: String,
    pub party_id: Option<String>,
    pub account_id: Option<String>,
    pub subject: String,
    pub description: String,
    pub priority: Priority,
    pub queue_id: String,
    pub assignee: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commercial_scope: Option<ServiceScopeRequest>,
}

#[derive(Serialize)]
pub(super) enum Change {
    Assign {
        queue_id: String,
        assignee: Option<String>,
    },
    Priority(Priority),
    Lifecycle(LifecycleCommand, String),
    Note(String),
}

#[derive(Deserialize)]
struct Receipt {
    digest: String,
    resource_kind: String,
    resource_id: String,
    version: i64,
    state: String,
    original_request_id: String,
}

pub(super) struct Saved<T> {
    pub record: T,
    pub original_request_id: String,
    pub replayed: bool,
}

fn text(s: &str) -> JsValue {
    JsValue::from_str(s)
}

fn optional(s: Option<&str>) -> JsValue {
    s.map(text).unwrap_or(JsValue::NULL)
}

fn number(n: i64) -> JsValue {
    // Decimal string preserves full i64; numeric SQL columns have INTEGER affinity.
    text(&n.to_string())
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}

fn not_found(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::NotFound)
}

fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}

fn domain(e: SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(e))
}

fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

fn id(raw: &str) -> bool {
    raw == raw.trim() && !raw.contains('/') && RecordId::try_new(raw).is_ok()
}

pub(super) const fn status(s: CaseStatus) -> &'static str {
    match s {
        CaseStatus::Open => "open",
        CaseStatus::InProgress => "in_progress",
        CaseStatus::Resolved => "resolved",
    }
}

pub(super) const fn priority(p: Priority) -> &'static str {
    match p {
        Priority::Low => "low",
        Priority::Normal => "normal",
        Priority::High => "high",
        Priority::Urgent => "urgent",
    }
}

fn digest(ctx: &Context<'_>, command: impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(&(ctx.actor, command))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_support_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)],
    )?.first(None).await
}

fn saved<T: serde::de::DeserializeOwned>(
    row: Receipt,
    digest: &str,
    ctx: &Context<'_>,
) -> WriteResult<Saved<T>> {
    if row.digest != digest {
        return Err(conflict("SUPPORT_IDEMPOTENCY_CONFLICT"));
    }
    let record = serde_json::from_str(&row.state)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(Saved {
        record,
        replayed: row.original_request_id != ctx.request_id,
        original_request_id: row.original_request_id,
    })
}

pub(super) async fn existing<T: serde::de::DeserializeOwned>(
    ctx: &Context<'_>,
    digest: &str,
) -> WriteResult<Option<Saved<T>>> {
    match prior(ctx).await {
        Ok(Some(row)) => saved(row, digest, ctx).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

async fn reject_or_replay<T: serde::de::DeserializeOwned>(
    ctx: &Context<'_>,
    digest: &str,
    error: MutationFailure,
) -> WriteResult<Saved<T>> {
    existing(ctx, digest).await?.ok_or(error)
}

pub(super) async fn finish<T: serde::de::DeserializeOwned>(
    ctx: &Context<'_>,
    digest: &str,
    write: Result<worker::D1Result>,
) -> WriteResult<Saved<T>> {
    match d1_write::confirm(write, prior(ctx), "SUPPORT_WRITE_CONFLICT", UNCONFIRMED).await? {
        Confirmation::Applied => existing(ctx, digest)
            .await?
            .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound)),
        Confirmation::Replayed(row) => saved(row, digest, ctx),
    }
}

pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
    kind: &str,
    resource_id: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_support_receipts WHERE tenant=? AND key=?",
        &[text(tenant), text(key)],
    )?.first::<Receipt>(None).await?;
    Ok(row
        .filter(|r| r.resource_kind == kind && r.resource_id == resource_id)
        .map(|r| (r.version, r.original_request_id)))
}

pub(super) async fn get_queue(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Queue>> {
    bind(
        db,
        &format!("SELECT {QUEUE_FIELDS} FROM crm_support_queues WHERE tenant=? AND id=?"),
        &[text(tenant), text(id)],
    )?
    .first(None)
    .await
}

pub(super) async fn get_case(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Case>> {
    bind(
        db,
        &format!("SELECT {CASE_FIELDS} FROM crm_support_cases WHERE tenant=? AND id=?"),
        &[text(tenant), text(id)],
    )?
    .first(None)
    .await
}

#[derive(Deserialize)]
pub(super) struct CommunicationSource {
    pub channel: CommunicationChannel,
    pub source_id: String,
    pub thread_id: String,
    pub record_id: String,
}

/// A Case read never grants access to the original mailbox or conversation.
/// Resolve the immutable origin only through the live channel reader views.
/// No message body or contact identity is copied to Support.
pub(super) async fn communication_source(
    db: &D1Database,
    tenant: &str,
    actor: &str,
    case_id: &str,
) -> Result<Option<CommunicationSource>> {
    bind(
        db,
        "WITH origin AS (SELECT tenant,communication_channel channel,communication_source_id source_id,communication_record_id record_id \
         FROM crm_support_cases WHERE tenant=?1 AND id=?2 AND communication_channel IS NOT NULL) \
         SELECT x.channel,x.source_id,e.thread_id,x.record_id FROM origin x \
         JOIN crm_web_chat_events e ON e.tenant=x.tenant AND e.source_id=x.source_id AND e.entry_id=x.record_id \
         WHERE x.channel='web_chat' AND EXISTS(SELECT 1 FROM crm_web_chat_source_readers a WHERE a.tenant=x.tenant AND a.source_id=x.source_id AND a.identity=?3) \
         UNION ALL \
         SELECT x.channel,x.source_id,e.thread_id,x.record_id FROM origin x \
         JOIN crm_phone_records e ON e.tenant=x.tenant AND e.source_id=x.source_id AND e.record_id=x.record_id AND e.channel=x.channel \
         WHERE x.channel IN ('sms','telephony') AND EXISTS(SELECT 1 FROM crm_phone_source_readers a WHERE a.tenant=x.tenant AND a.source_id=x.source_id AND a.identity=?3) \
         UNION ALL \
         SELECT x.channel,x.source_id,m.conversation_id,x.record_id FROM origin x \
         JOIN crm_telegram_messages m ON m.tenant=x.tenant AND m.message_id=x.record_id \
         JOIN crm_telegram_conversations c ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id AND c.account_id=x.source_id \
         WHERE x.channel='telegram' AND EXISTS(SELECT 1 FROM crm_telegram_account_readers a WHERE a.tenant=x.tenant AND a.account_id=x.source_id AND a.identity=?3) \
         UNION ALL \
         SELECT x.channel,x.source_id,'' thread_id,x.record_id FROM origin x \
         JOIN crm_email_observations e ON e.tenant=x.tenant AND e.account_id=x.source_id AND e.message_key=x.record_id \
         WHERE x.channel='email' AND EXISTS(SELECT 1 FROM crm_email_account_access a WHERE a.tenant=x.tenant AND a.account_id=x.source_id AND a.identity=?3)",
        &[text(tenant), text(case_id), text(actor)],
    )?
    .first::<CommunicationSource>(None)
    .await
}

async fn valid_team(ctx: &Context<'_>, team_id: &str) -> Result<bool> {
    Ok(access_teams::get(ctx.db, ctx.tenant, team_id)
        .await?
        .is_some_and(|t| t.active))
}

pub(super) async fn assignment(
    ctx: &Context<'_>,
    queue_id: &str,
    assignee: Option<&str>,
) -> Result<WriteResult<String>> {
    let Some(queue) = get_queue(ctx.db, ctx.tenant, queue_id).await? else {
        return Ok(Err(invalid("SUPPORT_QUEUE_NOT_FOUND")));
    };
    let Some(team) = access_teams::get(ctx.db, ctx.tenant, &queue.team_id).await? else {
        return Ok(Err(invalid("SUPPORT_TEAM_NOT_FOUND")));
    };
    if queue.active != 1 || !team.active {
        return Ok(Err(invalid("SUPPORT_QUEUE_INACTIVE")));
    }
    if let Some(email) = assignee {
        if access_members::email(email).ok().as_deref() != Some(email)
            || !team.member_emails.iter().any(|e| e == email)
        {
            return Ok(Err(invalid("SUPPORT_ASSIGNEE_INELIGIBLE")));
        }
        if !access_members::get(ctx.db, ctx.tenant, email)
            .await?
            .is_some_and(|m| m.active == 1 && m.role == "admin")
        {
            return Ok(Err(invalid("SUPPORT_ASSIGNEE_INELIGIBLE")));
        }
    }
    Ok(Ok(queue.team_id))
}

pub(super) async fn save_queue(
    ctx: &Context<'_>,
    queue_id: &str,
    name: &str,
    team_id: &str,
    active: bool,
    expected: Option<i64>,
) -> Result<WriteResult<Saved<Queue>>> {
    let fingerprint = digest(ctx, ("queue", queue_id, name, team_id, active, expected))?;
    match existing(ctx, &fingerprint).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(e) => return Ok(Err(e)),
    }
    if !id(queue_id) || !id(team_id) || !valid_team(ctx, team_id).await? {
        return Ok(reject_or_replay(ctx, &fingerprint, invalid("SUPPORT_QUEUE_INVALID")).await);
    }
    let name = match crm_support::required_text(name, 200) {
        Ok(name) => name,
        Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, domain(e)).await),
    };
    let active = if active { 1 } else { 0 };
    let values = [
        text(ctx.tenant),
        text(queue_id),
        text(&name),
        number(active),
        text(team_id),
        text(ctx.key),
        text(&fingerprint),
        text(ctx.request_id),
        text(ctx.actor),
    ];
    let write = if let Some(version) = expected {
        let mut args = values.to_vec();
        args.push(number(version));
        bind(ctx.db,
            "UPDATE crm_support_queues SET name=?3,active=?4,team_id=?5,idem_key=?6,idem_digest=?7,request_id=?8,actor=?9,version=version+1 WHERE tenant=?1 AND id=?2 AND version=CAST(?10 AS INTEGER)",
            &args)?.run().await
    } else {
        bind(ctx.db,
            "INSERT INTO crm_support_queues(tenant,id,name,active,team_id,idem_key,idem_digest,request_id,actor,version) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(tenant,id) DO NOTHING",
            &values)?.run().await
    };
    Ok(finish(ctx, &fingerprint, write).await)
}

async fn validate_create(ctx: &Context<'_>, input: &CreateInput) -> Result<WriteResult<String>> {
    if !id(&input.id)
        || !id(&input.queue_id)
        || (input.party_id.is_none() && input.account_id.is_none())
        || input.party_id.as_deref().is_some_and(|p| !id(p))
        || input.account_id.as_deref().is_some_and(|a| !id(a))
        || input.description.len() > 16000
    {
        return Ok(Err(invalid("SUPPORT_CASE_INVALID")));
    }
    if let Some(party_id) = input.party_id.as_deref()
        && parties::stored(ctx.db, ctx.tenant, party_id)
            .await?
            .is_none()
    {
        return Ok(Err(invalid("SUPPORT_PARTY_NOT_FOUND")));
    }
    if let Some(account_id) = input.account_id.as_deref() {
        let Some(account) = accounts::load(ctx.db, ctx.tenant, account_id).await? else {
            return Ok(Err(invalid("SUPPORT_ACCOUNT_NOT_FOUND")));
        };
        if account.status() != AccountStatus::Active
            || input.party_id.as_deref().is_some_and(|party| {
                !account
                    .party_associations()
                    .iter()
                    .any(|a| a.party().as_str() == party)
            })
        {
            return Ok(Err(invalid("SUPPORT_ACCOUNT_INVALID")));
        }
    }
    assignment(ctx, &input.queue_id, input.assignee.as_deref()).await
}

pub(super) async fn create_case(
    ctx: &Context<'_>,
    input: CreateInput,
) -> Result<WriteResult<Saved<Case>>> {
    let fingerprint = digest(ctx, ("create_case", &input))?;
    create_case_record(ctx, input, &fingerprint, None, None).await
}

pub(super) async fn create_portal_case(
    ctx: &Context<'_>,
    grant_id: &str,
    source_case_id: &str,
    new_case_id: &str,
    subject: &str,
    description: &str,
) -> Result<WriteResult<Saved<Case>>> {
    if !portal::authorized(ctx.db, ctx.tenant, grant_id, source_case_id, ctx.actor).await? {
        return Ok(Err(not_found("SUPPORT_PORTAL_NOT_FOUND")));
    }
    let Some(scope) = portal::intake_scope(ctx, grant_id).await? else {
        return Ok(Err(rejected(
            "SUPPORT_PORTAL_INTAKE_NOT_ALLOWED",
            ErrorCategory::Authorization,
        )));
    };
    let fingerprint = digest(
        ctx,
        (
            "portal_intake",
            grant_id,
            source_case_id,
            new_case_id,
            subject,
            description,
        ),
    )?;
    let input = CreateInput {
        id: new_case_id.to_owned(),
        party_id: Some(scope.party_id),
        account_id: scope.account_id,
        subject: subject.to_owned(),
        description: description.to_owned(),
        priority: Priority::Normal,
        queue_id: scope.queue_id,
        assignee: None,
        commercial_scope: None,
    };
    create_case_record(ctx, input, &fingerprint, Some(grant_id), None).await
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum CommunicationChannel {
    WebChat,
    Sms,
    Telephony,
    Telegram,
    Email,
}
impl CommunicationChannel {
    pub(super) const fn name(self) -> &'static str {
        match self {
            Self::WebChat => "web_chat",
            Self::Sms => "sms",
            Self::Telephony => "telephony",
            Self::Telegram => "telegram",
            Self::Email => "email",
        }
    }
    const fn subject(self) -> &'static str {
        match self {
            Self::WebChat => "Входящее обращение Web Chat",
            Self::Sms => "Входящее SMS",
            Self::Telephony => "Входящий звонок",
            Self::Telegram => "Входящее сообщение Telegram",
            Self::Email => "Входящее письмо Email",
        }
    }
}

/// Immutable original message or call provenance, not a second Case store.
#[derive(Serialize)]
pub(super) struct CommunicationOrigin {
    pub channel: CommunicationChannel,
    pub source_id: String,
    pub record_id: String,
    pub contact_version: i64,
}

pub(super) struct CommunicationIntake {
    pub queue_id: String,
    pub party_id: String,
    pub origin: CommunicationOrigin,
}

pub(super) fn communication_identity(
    tenant: &str,
    channel: CommunicationChannel,
    source_id: &str,
    record_id: &str,
) -> (String, String) {
    let scope = [tenant, channel.name(), source_id, record_id];
    (
        super::telegram_messages::stable_id("communication-case", &scope),
        super::telegram_messages::stable_id("communication-intake", &scope),
    )
}

pub(super) async fn create_communication_case(
    ctx: &Context<'_>,
    id: String,
    intake: CommunicationIntake,
) -> Result<WriteResult<Saved<Case>>> {
    let input = CreateInput {
        id,
        party_id: Some(intake.party_id),
        account_id: None,
        subject: intake.origin.channel.subject().to_owned(),
        description: String::new(),
        priority: Priority::Normal,
        queue_id: intake.queue_id,
        assignee: None,
        commercial_scope: None,
    };
    let fingerprint = digest(ctx, ("communication_intake", &input, &intake.origin))?;
    create_case_record(ctx, input, &fingerprint, None, Some(&intake.origin)).await
}

async fn create_case_record(
    ctx: &Context<'_>,
    input: CreateInput,
    fingerprint: &str,
    portal_grant: Option<&str>,
    communication: Option<&CommunicationOrigin>,
) -> Result<WriteResult<Saved<Case>>> {
    match existing(ctx, fingerprint).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(e) => return Ok(Err(e)),
    }
    let subject = match crm_support::required_text(&input.subject, 240) {
        Ok(value) => value,
        Err(e) => return Ok(reject_or_replay(ctx, fingerprint, domain(e)).await),
    };
    let team = match validate_create(ctx, &input).await? {
        Ok(team) => team,
        Err(e) => return Ok(reject_or_replay(ctx, fingerprint, e).await),
    };
    let captured_at = now_nanos();
    let commercial_scope = match &input.commercial_scope {
        None => None,
        Some(scope) => {
            let Some(account) = input.account_id.as_deref() else {
                return Ok(reject_or_replay(
                    ctx,
                    fingerprint,
                    invalid("SUPPORT_COMMERCIAL_ACCOUNT_REQUIRED"),
                )
                .await);
            };
            match crate::contracts::resolve_service_scope(
                ctx.db,
                ctx.tenant,
                account,
                scope,
                captured_at,
            )
            .await
            {
                Ok(scope) => Some(scope),
                Err(e) => return Ok(reject_or_replay(ctx, fingerprint, e).await),
            }
        }
    };
    let at = captured_at / 1_000_000_000;
    let planned = Case {
        id: input.id.clone(),
        party_id: input.party_id.clone(),
        account_id: input.account_id.clone(),
        subject: subject.clone(),
        description: input.description.clone(),
        priority: input.priority,
        status: CaseStatus::Open,
        queue_id: input.queue_id.clone(),
        team_id: team.clone(),
        assignee: input.assignee.clone(),
        version: 1,
        created_at: at,
        updated_at: at,
        commercial_scope,
    };
    let scope_json = planned
        .commercial_scope
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let sla = match super::support_sla::prepare_case_lifecycle(ctx, None, &planned, "create", "")
        .await?
    {
        Ok(stmt) => stmt,
        Err(e) => return Ok(reject_or_replay(ctx, fingerprint, e).await),
    };
    let time = number(at);
    let statement = bind(
        ctx.db,
        "INSERT INTO crm_support_cases(tenant,id,party_id,account_id,subject,description,priority,status,queue_id,team_id,assignee,version,created_at,updated_at,event_kind,reason,note_text,idem_key,idem_digest,request_id,actor,commercial_scope,portal_intake_grant_id,communication_channel,communication_source_id,communication_record_id,communication_contact_version) VALUES(?,?,?,?,?,?,?,'open',?,?,?,1,?,?,'create','','',?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[
            text(ctx.tenant),
            text(&input.id),
            optional(input.party_id.as_deref()),
            optional(input.account_id.as_deref()),
            text(&subject),
            text(&input.description),
            text(priority(input.priority)),
            text(&input.queue_id),
            text(&team),
            optional(input.assignee.as_deref()),
            time.clone(),
            time,
            text(ctx.key),
            text(fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            optional(scope_json.as_deref()),
            optional(portal_grant),
            optional(communication.map(|o| o.channel.name())),
            optional(communication.map(|o| o.source_id.as_str())),
            optional(communication.map(|o| o.record_id.as_str())),
            communication.map_or(JsValue::NULL, |o| number(o.contact_version)),
        ],
    )?;
    let write = write_case(ctx, statement, sla).await;
    Ok(finish(ctx, fingerprint, write).await)
}

async fn change_record(
    ctx: &Context<'_>,
    current: &mut Case,
    expected: i64,
    change: Change,
) -> Result<WriteResult<(&'static str, String, String)>> {
    let version = match crm_support::next_version(current.version, expected) {
        Ok(v) => v,
        Err(e) => return Ok(Err(domain(e))),
    };
    let (kind, reason, note) = match change {
        Change::Assign { queue_id, assignee } => {
            let team = match assignment(ctx, &queue_id, assignee.as_deref()).await? {
                Ok(team) => team,
                Err(e) => return Ok(Err(e)),
            };
            current.queue_id = queue_id;
            current.team_id = team;
            current.assignee = assignee;
            ("assign", String::new(), String::new())
        }
        Change::Priority(priority) => {
            if current.priority == priority {
                return Ok(Err(invalid("SUPPORT_PRIORITY_UNCHANGED")));
            }
            current.priority = priority;
            ("priority", String::new(), String::new())
        }
        Change::Lifecycle(command, reason) => {
            let decision = match crm_support::transition(
                current.status,
                current.version,
                expected,
                command,
                &reason,
            ) {
                Ok(t) => t,
                Err(e) => return Ok(Err(domain(e))),
            };
            current.status = decision.to;
            let kind = match command {
                LifecycleCommand::Start => "start",
                LifecycleCommand::Resolve => "resolve",
                LifecycleCommand::Reopen => "reopen",
            };
            (kind, decision.reason, String::new())
        }
        Change::Note(note) => {
            let note = match crm_support::required_text(&note, 16000) {
                Ok(value) => value,
                Err(e) => return Ok(Err(domain(e))),
            };
            ("note", String::new(), note)
        }
    };
    current.version = version;
    current.updated_at = current.updated_at.max(now_nanos() / 1_000_000_000);
    Ok(Ok((kind, reason, note)))
}

pub(super) async fn change_case(
    ctx: &Context<'_>,
    case_id: &str,
    expected: i64,
    change: Change,
) -> Result<WriteResult<Saved<Case>>> {
    let fingerprint = digest(ctx, ("change_case", case_id, expected, &change))?;
    match existing(ctx, &fingerprint).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(e) => return Ok(Err(e)),
    }
    let Some(mut current) = get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(reject_or_replay(ctx, &fingerprint, not_found("SUPPORT_CASE_NOT_FOUND")).await);
    };
    let previous = current.clone();
    let (kind, reason, note) = match change_record(ctx, &mut current, expected, change).await? {
        Ok(change) => change,
        Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, e).await),
    };
    let sla = match super::support_sla::prepare_case_lifecycle(
        ctx,
        Some(&previous),
        &current,
        kind,
        &reason,
    )
    .await?
    {
        Ok(stmt) => stmt,
        Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, e).await),
    };
    let statement = bind(
        ctx.db,
        "UPDATE crm_support_cases SET priority=?,status=?,queue_id=?,team_id=?,assignee=?,version=?,updated_at=?,event_kind=?,reason=?,note_text=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER)",
        &[
            text(priority(current.priority)),
            text(status(current.status)),
            text(&current.queue_id),
            text(&current.team_id),
            optional(current.assignee.as_deref()),
            number(current.version),
            number(current.updated_at),
            text(kind),
            text(&reason),
            text(&note),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            text(ctx.tenant),
            text(case_id),
            number(expected),
        ],
    )?;
    let write = write_case(ctx, statement, sla).await;
    Ok(finish(ctx, &fingerprint, write).await)
}

/// Explicit prospective correction, not a rewrite of the original intake.
pub(super) async fn correct_commercial_scope(
    ctx: &Context<'_>,
    case_id: &str,
    expected: i64,
    selection: Option<ServiceScopeRequest>,
    reason: &str,
) -> Result<WriteResult<Saved<Case>>> {
    let fingerprint = digest(
        ctx,
        (
            "correct_commercial_scope",
            case_id,
            expected,
            &selection,
            reason,
        ),
    )?;
    match existing(ctx, &fingerprint).await {
        Ok(Some(saved)) => return Ok(Ok(saved)),
        Ok(None) => (),
        Err(e) => return Ok(Err(e)),
    }
    let Some(mut case) = get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(reject_or_replay(ctx, &fingerprint, not_found("SUPPORT_CASE_NOT_FOUND")).await);
    };
    if case.status == CaseStatus::Resolved || case.version != expected {
        return Ok(reject_or_replay(
            ctx,
            &fingerprint,
            conflict("SUPPORT_COMMERCIAL_CORRECTION_VERSION_OR_STATUS_CONFLICT"),
        )
        .await);
    }
    let Some(account) = case.account_id.as_deref() else {
        return Ok(reject_or_replay(
            ctx,
            &fingerprint,
            invalid("SUPPORT_COMMERCIAL_ACCOUNT_REQUIRED"),
        )
        .await);
    };
    let reason = match crm_support::required_text(reason, 4000) {
        Ok(reason) => reason,
        Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, domain(e)).await),
    };
    let at = now_nanos();
    if at / 1_000_000_000 < case.updated_at {
        return Ok(Err(conflict("SUPPORT_COMMERCIAL_CORRECTION_TIME_CONFLICT")));
    }
    let scope = match selection {
        None => None,
        Some(selection) => match crate::contracts::resolve_service_scope(
            ctx.db, ctx.tenant, account, &selection, at,
        )
        .await
        {
            Ok(scope) => Some(scope),
            Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, e).await),
        },
    };
    if scope == case.commercial_scope {
        return Ok(Err(invalid("SUPPORT_COMMERCIAL_SCOPE_UNCHANGED")));
    }
    if !crate::contract_subscriptions::case_usage_matches_scope(
        ctx.db,
        ctx.tenant,
        case_id,
        scope.as_ref(),
    )
    .await?
    {
        return Ok(Err(conflict(
            "SUPPORT_COMMERCIAL_CORRECTION_USAGE_CONFLICT",
        )));
    }
    case.version = match crm_support::next_version(case.version, expected) {
        Ok(version) => version,
        Err(e) => return Ok(Err(domain(e))),
    };
    case.updated_at = at / 1_000_000_000;
    case.commercial_scope = scope;
    let (sla, sla_version) =
        match crate::support_sla::prepare_scope_correction(ctx, &case, &reason, &fingerprint)
            .await?
        {
            Ok(result) => result,
            Err(e) => return Ok(reject_or_replay(ctx, &fingerprint, e).await),
        };
    let scope_json = case
        .commercial_scope
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    // The deployed Case CHECK already admits an internal note. The migration
    // projects this envelope as a distinct commercial_correction history
    // event and audit action only when the structured scope changes.
    let statement = bind(
        ctx.db,
        "UPDATE crm_support_cases SET commercial_scope=?,version=?,updated_at=?,event_kind='note',reason='',note_text=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND COALESCE((SELECT MAX(version) FROM crm_support_case_sla_events WHERE tenant=? AND case_id=?),0)=CAST(? AS INTEGER)",
        &[
            optional(scope_json.as_deref()),
            number(case.version),
            number(case.updated_at),
            text(&reason),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            text(ctx.tenant),
            text(case_id),
            number(expected),
            text(ctx.tenant),
            text(case_id),
            number(sla_version),
        ],
    )?;
    let write = write_case(ctx, statement, sla).await;
    Ok(finish(ctx, &fingerprint, write).await)
}

async fn write_case(
    ctx: &Context<'_>,
    statement: worker::d1::D1PreparedStatement,
    sla: Option<worker::d1::D1PreparedStatement>,
) -> Result<worker::D1Result> {
    match sla {
        Some(event) => ctx
            .db
            .batch(vec![statement, event])
            .await
            .and_then(|results| {
                results.into_iter().next().ok_or_else(|| {
                    worker::Error::RustError("missing Support case batch result".into())
                })
            }),
        None => statement.run().await,
    }
}

pub(super) async fn list_queues(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<Queue>, Option<String>)> {
    let mut rows = bind(db, &format!("SELECT {QUEUE_FIELDS} FROM crm_support_queues WHERE tenant=? AND id>? ORDER BY id LIMIT ?"),
        &[text(tenant), text(cursor), number((size + 1) as i64)])?.all().await?.results::<Queue>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.id.clone())
    } else {
        None
    };
    Ok((rows, next))
}

#[derive(Default)]
pub(super) struct Filters {
    pub queue: Option<String>,
    pub status: Option<CaseStatus>,
    pub priority: Option<Priority>,
    pub assignee: Option<String>,
    pub team: Option<String>,
    pub party: Option<String>,
    pub account: Option<String>,
}

impl Filters {
    // Both case queries bind the optional queue at ?3. A direct equality lets
    // D1 use the existing (tenant, queue_id, id) index for sparse queues.
    pub(super) fn queue_predicate(&self) -> &'static str {
        if self.queue.is_some() {
            "queue_id=?3"
        } else {
            "(?3 IS NULL OR queue_id=?3)"
        }
    }
}

pub(super) async fn list_cases(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    f: Filters,
) -> Result<(Vec<Case>, Option<String>)> {
    let queue_predicate = f.queue_predicate();
    let party_predicate = if f.party.is_some() {
        "party_id=?8"
    } else {
        "(?8 IS NULL OR party_id=?8)"
    };
    let account_predicate = if f.account.is_some() {
        "account_id=?9"
    } else {
        "(?9 IS NULL OR account_id=?9)"
    };
    let query = format!(
        "SELECT {CASE_FIELDS} FROM crm_support_cases WHERE tenant=?1 AND id>?2 AND {queue_predicate} AND (?4 IS NULL OR status=?4) AND (?5 IS NULL OR priority=?5) AND (?6 IS NULL OR assignee=?6) AND (?7 IS NULL OR team_id=?7) AND {party_predicate} AND {account_predicate} ORDER BY id LIMIT ?10"
    );
    let mut rows = bind(
        db,
        &query,
        &[
            text(tenant),
            text(cursor),
            optional(f.queue.as_deref()),
            optional(f.status.map(status)),
            optional(f.priority.map(priority)),
            optional(f.assignee.as_deref()),
            optional(f.team.as_deref()),
            optional(f.party.as_deref()),
            optional(f.account.as_deref()),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?
    .results::<Case>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.id.clone())
    } else {
        None
    };
    Ok((rows, next))
}

pub(super) async fn list_events(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Event>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT e.version,e.kind,e.from_status,e.to_status,e.reason,e.note_text,e.visibility,e.actor,e.occurred_at,e.request_id,r.state AS snapshot FROM crm_support_case_events e JOIN crm_support_receipts r ON r.tenant=e.tenant AND r.resource_kind='case' AND r.resource_id=e.case_id AND r.version=e.version WHERE e.tenant=? AND e.case_id=? AND e.version>CAST(? AS INTEGER) ORDER BY e.version LIMIT ?",
        &[text(tenant), text(case_id), number(cursor), number((size + 1) as i64)])?.all().await?.results::<Event>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.version.to_string())
    } else {
        None
    };
    Ok((rows, next))
}

pub(super) mod portal;
pub(super) mod portal_outcomes;
pub(super) mod reply_templates;
pub(super) mod service_exceptions;

#[derive(Deserialize)]
pub(super) struct PublicReply {
    pub version: i64,
    pub case_version: i64,
    pub body: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    pub customer_grant_id: Option<String>,
    pub template_id: Option<String>,
    pub template_version: Option<i64>,
    #[serde(deserialize_with = "decode_optional_steps")]
    pub template_steps: Option<Vec<String>>,
    pub macro_action: Option<String>,
    pub macro_reason: Option<String>,
    idem_digest: String,
}

fn decode_optional_steps<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Vec<String>>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .map(|json| serde_json::from_str(&json).map_err(serde::de::Error::custom))
        .transpose()
}

#[derive(Deserialize)]
struct ReplyHead {
    version: i64,
}

async fn prior_public_reply(ctx: &Context<'_>) -> Result<Option<PublicReply>> {
    bind(ctx.db,
        "SELECT version,case_version,body,actor,occurred_at,request_id,idem_digest,customer_grant_id,template_id,template_version,template_steps,macro_action,macro_reason FROM crm_support_public_replies WHERE tenant=? AND idem_key=?",
        &[text(ctx.tenant), text(ctx.key)])?.first(None).await
}

fn saved_public_reply(
    record: PublicReply,
    fingerprint: &str,
    ctx: &Context<'_>,
) -> WriteResult<Saved<PublicReply>> {
    if record.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_PUBLIC_REPLY_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: record.request_id.clone(),
        replayed: record.request_id != ctx.request_id,
        record,
    })
}

pub(super) async fn add_public_reply(
    ctx: &Context<'_>,
    case_id: &str,
    expected_case_version: i64,
    expected: i64,
    body: &str,
    customer_grant: Option<&str>,
    application: Option<reply_templates::Application>,
) -> Result<WriteResult<Saved<PublicReply>>> {
    let fingerprint = digest(
        ctx,
        (
            "public_reply",
            case_id,
            expected_case_version,
            expected,
            body,
            customer_grant,
            &application,
        ),
    )?;
    if let Some(grant_id) = customer_grant
        && !portal::authorized(ctx.db, ctx.tenant, grant_id, case_id, ctx.actor).await?
    {
        return Ok(Err(not_found("SUPPORT_PORTAL_NOT_FOUND")));
    }
    match prior_public_reply(ctx).await {
        Ok(Some(record)) => return Ok(saved_public_reply(record, &fingerprint, ctx)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    let body = match crm_support::required_text(body, 16000) {
        Ok(body) => body,
        Err(e) => return Ok(Err(domain(e))),
    };
    let Some(case) = get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(Err(not_found("SUPPORT_CASE_NOT_FOUND")));
    };
    if case.version != expected_case_version {
        return Ok(Err(conflict("SUPPORT_CASE_VERSION_CONFLICT")));
    }
    let Some(version) = expected.checked_add(1).filter(|_| expected >= 0) else {
        return Ok(Err(conflict("SUPPORT_PUBLIC_REPLY_VERSION_CONFLICT")));
    };
    let template_steps = if let Some(app) = &application {
        if customer_grant.is_some() {
            return Ok(Err(invalid("SUPPORT_TEMPLATE_STAFF_ONLY")));
        }
        match reply_templates::validate_application(ctx, app).await? {
            Ok(steps) => Some(steps),
            Err(e) => return Ok(Err(e)),
        }
    } else {
        None
    };
    // A macro uses the same lifecycle validation and SLA preparation as
    // the individual Case commands. No status is inferred from message text.
    let macro_change = if let Some(app) = application.as_ref()
        && let Some(action) = app.macro_action
    {
        let mut changed = case.clone();
        let transition = change_record(
            ctx,
            &mut changed,
            expected_case_version,
            Change::Lifecycle(action.lifecycle(), app.macro_reason.clone()),
        )
        .await?;
        let (kind, reason, note) = match transition {
            Ok(transition) => transition,
            Err(error) => return Ok(Err(error)),
        };
        let sla = match super::support_sla::prepare_case_lifecycle(
            ctx,
            Some(&case),
            &changed,
            kind,
            &reason,
        )
        .await?
        {
            Ok(stmt) => stmt,
            Err(error) => return Ok(Err(error)),
        };
        Some((changed, kind, reason, note, sla))
    } else {
        None
    };
    let now = now_nanos();
    let occurred_at = now / 1_000_000_000;
    // Pin the exact SLA version for the first staff reply. A concurrent
    // SLA change, including an attach after an empty read, fails the SQL guard.
    let first_staff_reply = customer_grant.is_none()
        && first_public_response(ctx.db, ctx.tenant, case_id, expected)
            .await?
            .is_none();
    let (public_sla_version, public_sla_clock) = if first_staff_reply {
        if let Some(current) = super::support_sla::get_case_sla(ctx.db, ctx.tenant, case_id).await?
        {
            let clock = super::support_sla::public_response_projection(
                ctx.db,
                ctx.tenant,
                &current,
                occurred_at,
                true,
            )
            .await?
            .map(|projection| serde_json::to_string(&projection.first_response))
            .transpose()
            .map_err(|e| worker::Error::RustError(e.to_string()))?;
            (Some(current.version), clock)
        } else {
            (None, None)
        }
    } else {
        (None, None)
    };
    // The receipt is the immutable reply row itself. The audit trigger is in
    // the same statement, so a failed audit cannot leave a visible message.
    let reply_statement = bind(
        ctx.db,
        "INSERT INTO crm_support_public_replies(tenant,case_id,version,case_version,body,actor,occurred_at,idem_key,idem_digest,request_id,customer_grant_id,template_id,template_version,template_steps,public_sla_version,public_sla_clock,macro_action,macro_reason) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_support_cases WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER)) AND COALESCE((SELECT MAX(version) FROM crm_support_public_replies WHERE tenant=? AND case_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_support_public_replies WHERE tenant=? AND idem_key=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM crm_support_portal_case_authority g WHERE g.tenant=? AND g.grant_id=? AND g.case_id=? AND g.subject=? AND g.expires_at>CAST(? AS INTEGER) AND (g.valid_from IS NULL OR g.valid_from<=CAST(? AS INTEGER)) AND (g.valid_until IS NULL OR g.valid_until>CAST(? AS INTEGER))))",
        &[
            text(ctx.tenant),
            text(case_id),
            number(version),
            number(expected_case_version),
            text(&body),
            text(ctx.actor),
            number(occurred_at),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
            optional(customer_grant),
            optional(application.as_ref().map(|a| a.template_id.as_str())),
            application
                .as_ref()
                .map(|a| number(a.template_version))
                .unwrap_or(JsValue::NULL),
            optional(template_steps.as_deref()),
            public_sla_version.map(number).unwrap_or(JsValue::NULL),
            optional(public_sla_clock.as_deref()),
            optional(macro_change.as_ref().map(|(_, kind, _, _, _)| *kind)),
            optional(
                macro_change
                    .as_ref()
                    .map(|(_, _, reason, _, _)| reason.as_str()),
            ),
            text(ctx.tenant),
            text(case_id),
            number(expected_case_version),
            text(ctx.tenant),
            text(case_id),
            number(expected),
            text(ctx.tenant),
            text(ctx.key),
            optional(customer_grant),
            text(ctx.tenant),
            optional(customer_grant),
            text(case_id),
            text(ctx.actor),
            number(occurred_at),
            number(now),
            number(now),
        ],
    )?;
    let write = if let Some((changed, kind, reason, note, sla)) = macro_change {
        // The reply's original receipt is the execution receipt. A guarded
        // original Case update and the original SLA event share its transaction.
        let case_statement = bind(
            ctx.db,
            "UPDATE crm_support_cases SET priority=?,status=?,queue_id=?,team_id=?,assignee=?,version=?,updated_at=?,event_kind=?,reason=?,note_text=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND EXISTS(SELECT 1 FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND version=CAST(? AS INTEGER) AND idem_key=? AND request_id=? AND macro_action=?)",
            &[
                text(priority(changed.priority)),
                text(status(changed.status)),
                text(&changed.queue_id),
                text(&changed.team_id),
                optional(changed.assignee.as_deref()),
                number(changed.version),
                number(changed.updated_at),
                text(kind),
                text(&reason),
                text(&note),
                text(ctx.key),
                text(&fingerprint),
                text(ctx.request_id),
                text(ctx.actor),
                text(ctx.tenant),
                text(case_id),
                number(expected_case_version),
                text(ctx.tenant),
                text(case_id),
                number(version),
                text(ctx.key),
                text(ctx.request_id),
                text(kind),
            ],
        )?;
        let mut statements = vec![reply_statement, case_statement];
        statements.extend(sla);
        ctx.db.batch(statements).await.and_then(|results| {
            results.into_iter().next().ok_or_else(|| {
                worker::Error::RustError("missing Support macro batch result".into())
            })
        })
    } else {
        reply_statement.run().await
    };
    let confirmation = d1_write::confirm(
        write,
        prior_public_reply(ctx),
        "SUPPORT_PUBLIC_REPLY_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await;
    Ok(match confirmation {
        Ok(Confirmation::Applied) => match prior_public_reply(ctx).await {
            Ok(Some(record)) => saved_public_reply(record, &fingerprint, ctx),
            Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Ok(Confirmation::Replayed(record)) => saved_public_reply(record, &fingerprint, ctx),
        Err(error) => Err(error),
    })
}

pub(super) async fn public_reply_evidence(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,
        "SELECT version,case_version,body,actor,occurred_at,request_id,idem_digest,customer_grant_id,template_id,template_version,template_steps,macro_action,macro_reason FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND idem_key=?",
        &[text(tenant),text(case_id),text(key)])?.first::<PublicReply>(None).await?;
    Ok(row.map(|row| (row.version, row.request_id)))
}

pub(super) async fn list_public_replies(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<PublicReply>, i64, Option<String>)> {
    let head = bind(db,
        "SELECT COALESCE(MAX(version),0) AS version FROM crm_support_public_replies WHERE tenant=? AND case_id=?",
        &[text(tenant),text(case_id)])?.first::<ReplyHead>(None).await?.map_or(0, |row| row.version);
    let mut rows = bind(db,
        "SELECT version,case_version,body,actor,occurred_at,request_id,idem_digest,customer_grant_id,template_id,template_version,template_steps,macro_action,macro_reason FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND version>CAST(? AS INTEGER) AND version<=CAST(? AS INTEGER) ORDER BY version LIMIT ?",
        &[text(tenant),text(case_id),number(cursor),number(head),number((size+1) as i64)])?.all().await?.results::<PublicReply>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.version.to_string())
    } else {
        None
    };
    Ok((rows, head, next))
}

// A customer's receipt recovery cannot recover another participant's receipt.
pub(super) async fn portal_reply_evidence(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    grant_id: &str,
    actor: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,
        "SELECT version,case_version,body,actor,occurred_at,request_id,idem_digest,customer_grant_id,template_id,template_version,template_steps,macro_action,macro_reason FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND customer_grant_id=? AND actor=? AND idem_key=?",
        &[text(tenant),text(case_id),text(grant_id),text(actor),text(key)])?.first::<PublicReply>(None).await?;
    Ok(row.map(|row| (row.version, row.request_id)))
}

#[derive(Deserialize)]
pub(super) struct FirstPublicResponse {
    pub version: i64,
    pub occurred_at: i64,
}

pub(super) async fn first_public_response(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    head: i64,
) -> Result<Option<FirstPublicResponse>> {
    bind(db, "SELECT version,occurred_at FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND customer_grant_id IS NULL AND version<=CAST(? AS INTEGER) ORDER BY version LIMIT 1",
        &[text(tenant),text(case_id),number(head)])?.first(None).await
}

mod communication_intake;

pub(super) async fn dispatch_communication_intake(db: &D1Database) -> Result<(u32, u32)> {
    communication_intake::dispatch(db).await
}
