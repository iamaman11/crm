//! Support-owned routing persistence. Access identities/teams are read only
//! through their original owners; cases remain in the original Support aggregate.
use super::{
    access_members, access_teams, bind,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos,
    support_cases::{self, Case, Context, Queue, Saved},
};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use crm_support::routing::{self, Candidate, CandidateInput, ProfileInput, SkillRequirement};
use crm_support::{CaseStatus, Priority};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SUPPORT_ROUTING_COMMIT_UNCONFIRMED";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Skill {
    pub skill_id: String,
    pub name: String,
    pub description: String,
    pub active: bool,
    pub version: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct MemberProfile {
    pub member_email: String,
    pub skills: Vec<SkillRequirement>,
    pub max_open_cases: i64,
    pub active: bool,
    pub version: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Policy {
    pub queue_id: String,
    pub active: bool,
    pub required_skills: Vec<SkillRequirement>,
    pub strategy: String,
    pub version: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Decision {
    pub decision_id: String,
    pub case_id: String,
    pub case_version: i64,
    pub queue_id: String,
    pub team_id: String,
    pub policy_version: i64,
    pub profile_version: i64,
    pub selected_member_email: String,
    pub selected_open_case_count: i64,
    pub selected_capacity: i64,
    pub required_skills: Vec<SkillRequirement>,
    pub candidates: Vec<Candidate>,
    pub strategy: String,
    pub case_priority: Priority,
    pub case_status: CaseStatus,
    pub occurred_at: i64,
    pub actor: String,
    pub request_id: String,
}

pub(super) struct SavedRouting<T> {
    pub record: T,
    pub original_request_id: String,
    pub replayed: bool,
}

pub(super) struct SavedDispatch {
    pub case: Saved<Case>,
    pub decision: Decision,
}

pub(super) struct Preview {
    pub case: Case,
    pub policy: Option<Policy>,
    pub policy_current: bool,
    pub queue_active: bool,
    pub team_active: bool,
    pub candidates: Vec<Candidate>,
    pub selected_member_email: Option<String>,
    pub explanation: String,
}

pub(super) struct Workload {
    pub queue_id: String,
    pub open_case_count: i64,
    pub unassigned_case_count: i64,
    pub policy: Option<Policy>,
    pub policy_current: bool,
    pub candidates: Vec<Candidate>,
    pub explanation: String,
}

#[derive(Deserialize)]
struct SkillRow {
    skill_id: String,
    name: String,
    description: String,
    active: i64,
    version: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct ProfileRow {
    member_email: String,
    skill_assignments_json: String,
    max_open_cases: i64,
    active: i64,
    version: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct PolicyRow {
    queue_id: String,
    required_skills_json: String,
    active: i64,
    strategy: String,
    version: i64,
    updated_at: i64,
}

#[derive(Deserialize)]
struct OpenCount {
    assignee: String,
    open_case_count: i64,
}

#[derive(Deserialize)]
struct WorkloadCount {
    open_case_count: i64,
    unassigned_case_count: i64,
}

#[derive(Deserialize)]
struct DecisionRow {
    decision_id: String,
    case_id: String,
    case_version: i64,
    queue_id: String,
    team_id: String,
    policy_version: i64,
    profile_version: i64,
    selected_member_email: String,
    selected_open_case_count: i64,
    selected_capacity: i64,
    required_skills_json: String,
    candidates_json: String,
    strategy: String,
    case_priority: Priority,
    case_status: CaseStatus,
    occurred_at: i64,
    actor: String,
    request_id: String,
}

#[derive(Deserialize)]
struct RoutingEvidence {
    resource_kind: String,
    resource_id: String,
    version: i64,
    original_request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    text(&value.to_string())
}
fn optional(value: Option<&str>) -> JsValue {
    value.map(text).unwrap_or(JsValue::NULL)
}
fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}
fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}
fn not_found(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::NotFound)
}
fn domain(error: SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(error))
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
fn digest(ctx: &Context<'_>, command: impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(&(ctx.actor, command))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| worker::Error::RustError(error.to_string()))
}
fn decode<T: DeserializeOwned>(raw: &str) -> Result<T> {
    serde_json::from_str(raw).map_err(|error| worker::Error::RustError(error.to_string()))
}
fn next_version(expected: Option<i64>, current: Option<i64>) -> WriteResult<i64> {
    match (expected, current) {
        (None, None) => Ok(1),
        (Some(expected), Some(current)) if expected > 0 && expected == current => current
            .checked_add(1)
            .ok_or_else(|| conflict("SUPPORT_ROUTING_VERSION_EXHAUSTED")),
        _ => Err(conflict("SUPPORT_ROUTING_VERSION_CONFLICT")),
    }
}

async fn routing_prior(ctx: &Context<'_>) -> Result<Option<d1_write::Receipt>> {
    bind(ctx.db,
        "SELECT digest,state,original_request_id FROM crm_support_routing_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)])?
        .first(None).await
}

fn routing_saved<T: DeserializeOwned>(
    row: d1_write::Receipt,
    fingerprint: &str,
    ctx: &Context<'_>,
) -> WriteResult<SavedRouting<T>> {
    if row.digest != fingerprint {
        return Err(conflict("SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT"));
    }
    let record = decode(&row.state).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let original_request_id = row
        .original_request_id
        .ok_or_else(|| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(SavedRouting {
        record,
        replayed: original_request_id != ctx.request_id,
        original_request_id,
    })
}

async fn routing_existing<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
) -> WriteResult<Option<SavedRouting<T>>> {
    match routing_prior(ctx).await {
        Ok(Some(row)) => routing_saved(row, fingerprint, ctx).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

async fn routing_finish<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
    write: Result<worker::D1Result>,
) -> WriteResult<SavedRouting<T>> {
    match d1_write::confirm(
        write,
        routing_prior(ctx),
        "SUPPORT_ROUTING_WRITE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => routing_existing(ctx, fingerprint)
            .await?
            .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound)),
        Confirmation::Replayed(row) => routing_saved(row, fingerprint, ctx),
    }
}

/// A key can be reused only inside the same original owner and for the same
/// command fingerprint. The database triggers repeat this guard atomically.
async fn key_used_elsewhere(ctx: &Context<'_>) -> Result<bool> {
    let row = bind(ctx.db,
        "SELECT EXISTS(SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?2) OR EXISTS(SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?2) OR EXISTS(SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?2) OR EXISTS(SELECT 1 FROM crm_support_routing_decisions WHERE tenant=?1 AND idem_key=?2) AS used",
        &[text(ctx.tenant), text(ctx.key)])?
        .first::<serde_json::Value>(None).await?;
    Ok(row
        .and_then(|value| value.get("used").and_then(serde_json::Value::as_i64))
        .is_some_and(|used| used != 0))
}

fn skill_from_row(row: SkillRow) -> Skill {
    Skill {
        skill_id: row.skill_id,
        name: row.name,
        description: row.description,
        active: row.active == 1,
        version: row.version,
        updated_at: row.updated_at,
    }
}
fn profile_from_row(row: ProfileRow) -> Result<MemberProfile> {
    Ok(MemberProfile {
        member_email: row.member_email,
        skills: decode(&row.skill_assignments_json)?,
        max_open_cases: row.max_open_cases,
        active: row.active == 1,
        version: row.version,
        updated_at: row.updated_at,
    })
}
fn policy_from_row(row: PolicyRow) -> Result<Policy> {
    Ok(Policy {
        queue_id: row.queue_id,
        required_skills: decode(&row.required_skills_json)?,
        active: row.active == 1,
        strategy: row.strategy,
        version: row.version,
        updated_at: row.updated_at,
    })
}

pub(super) async fn get_skill(
    db: &D1Database,
    tenant: &str,
    skill_id: &str,
) -> Result<Option<Skill>> {
    let row = bind(db,
        "SELECT skill_id,name,description,active,version,occurred_at AS updated_at FROM crm_support_skills_current WHERE tenant=? AND skill_id=?",
        &[text(tenant), text(skill_id)])?
        .first::<SkillRow>(None).await?;
    Ok(row.map(skill_from_row))
}

pub(super) async fn get_profile(
    db: &D1Database,
    tenant: &str,
    email: &str,
) -> Result<Option<MemberProfile>> {
    let row = bind(db,
        "SELECT member_email,skill_assignments_json,max_open_cases,active,version,occurred_at AS updated_at FROM crm_support_member_routing_profiles_current WHERE tenant=? AND member_email=?",
        &[text(tenant), text(email)])?
        .first::<ProfileRow>(None).await?;
    row.map(profile_from_row).transpose()
}

pub(super) async fn get_policy(
    db: &D1Database,
    tenant: &str,
    queue_id: &str,
) -> Result<Option<Policy>> {
    let row = bind(db,
        "SELECT queue_id,required_skills_json,active,strategy,version,occurred_at AS updated_at FROM crm_support_routing_policies_current WHERE tenant=? AND queue_id=?",
        &[text(tenant), text(queue_id)])?
        .first::<PolicyRow>(None).await?;
    row.map(policy_from_row).transpose()
}

async fn policy_is_current(db: &D1Database, tenant: &str, policy: &Policy) -> Result<bool> {
    for required in &policy.required_skills {
        if !get_skill(db, tenant, &required.skill_id)
            .await?
            .is_some_and(|skill| skill.active && skill.version == required.skill_version)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) async fn save_skill(
    ctx: &Context<'_>,
    skill_id: &str,
    name: &str,
    description: &str,
    active: bool,
    expected: Option<i64>,
) -> Result<WriteResult<SavedRouting<Skill>>> {
    let fingerprint = digest(
        ctx,
        ("save_skill", skill_id, name, description, active, expected),
    )?;
    match routing_existing(ctx, &fingerprint).await {
        Ok(Some(saved)) => return Ok(Ok(saved)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    if key_used_elsewhere(ctx).await? {
        return Ok(Err(conflict("SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT")));
    }
    if !id(skill_id) || description.len() > 1000 {
        return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_INVALID")));
    }
    let name = match crm_support::required_text(name, 120) {
        Ok(value) => value,
        Err(error) => return Ok(Err(domain(error))),
    };
    let current = get_skill(ctx.db, ctx.tenant, skill_id).await?;
    let version = match next_version(expected, current.as_ref().map(|skill| skill.version)) {
        Ok(version) => version,
        Err(error) => return Ok(Err(error)),
    };
    let occurred_at = now_nanos() / 1_000_000_000;
    let active = if active { 1 } else { 0 };
    let statement = bind(
        ctx.db,
        "INSERT INTO crm_support_skill_versions(tenant,skill_id,version,name,description,active,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,skill_id,version) DO NOTHING",
        &[
            text(ctx.tenant),
            text(skill_id),
            number(version),
            text(&name),
            text(description),
            number(active),
            text(ctx.actor),
            number(occurred_at),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
        ],
    )?;
    Ok(routing_finish(ctx, &fingerprint, statement.run().await).await)
}

pub(super) async fn list_skills(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    include_inactive: bool,
) -> Result<(Vec<Skill>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT skill_id,name,description,active,version,occurred_at AS updated_at FROM crm_support_skills_current WHERE tenant=? AND skill_id>? AND (CAST(? AS INTEGER)=1 OR active=1) ORDER BY skill_id LIMIT ?",
        &[text(tenant),text(cursor),number(if include_inactive { 1 } else { 0 }),number((size+1) as i64)])?
        .all().await?.results::<SkillRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.skill_id.clone())
    } else {
        None
    };
    Ok((rows.into_iter().map(skill_from_row).collect(), next))
}

pub(super) async fn set_profile(
    ctx: &Context<'_>,
    member_email: &str,
    skill_ids: &[String],
    max_open_cases: i64,
    active: bool,
    expected: Option<i64>,
) -> Result<WriteResult<SavedRouting<MemberProfile>>> {
    let fingerprint = digest(
        ctx,
        (
            "set_member_profile",
            member_email,
            skill_ids,
            max_open_cases,
            active,
            expected,
        ),
    )?;
    match routing_existing(ctx, &fingerprint).await {
        Ok(Some(saved)) => return Ok(Ok(saved)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    if key_used_elsewhere(ctx).await? {
        return Ok(Err(conflict("SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT")));
    }
    let email = match access_members::email(member_email) {
        Ok(email) => email,
        Err(_) => return Ok(Err(invalid("SUPPORT_ROUTING_MEMBER_INVALID"))),
    };
    if max_open_cases <= 0 || max_open_cases > 1000 {
        return Ok(Err(invalid("SUPPORT_ROUTING_CAPACITY_INVALID")));
    }
    let Some(member) = access_members::get(ctx.db, ctx.tenant, &email).await? else {
        return Ok(Err(not_found("SUPPORT_ROUTING_MEMBER_NOT_FOUND")));
    };
    if (active && (member.active != 1 || member.role != "admin"))
        || member.email.starts_with("service:")
    {
        return Ok(Err(invalid("SUPPORT_ROUTING_MEMBER_INELIGIBLE")));
    }
    let mut ids = skill_ids.to_vec();
    ids.sort();
    if ids.windows(2).any(|pair| pair[0] == pair[1]) || ids.iter().any(|skill_id| !id(skill_id)) {
        return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_ASSIGNMENTS_INVALID")));
    }
    let mut skills = Vec::with_capacity(ids.len());
    for skill_id in ids {
        let Some(skill) = get_skill(ctx.db, ctx.tenant, &skill_id).await? else {
            return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_NOT_FOUND")));
        };
        if active && !skill.active {
            return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_INACTIVE")));
        }
        skills.push(SkillRequirement {
            skill_id: skill.skill_id,
            skill_version: skill.version,
        });
    }
    let current = get_profile(ctx.db, ctx.tenant, &email).await?;
    let version = match next_version(expected, current.as_ref().map(|profile| profile.version)) {
        Ok(version) => version,
        Err(error) => return Ok(Err(error)),
    };
    let occurred_at = now_nanos() / 1_000_000_000;
    let assignments = encode(&skills)?;
    let active = if active { 1 } else { 0 };
    let statement = bind(
        ctx.db,
        "INSERT INTO crm_support_member_routing_profile_versions(tenant,member_email,version,active,skill_assignments_json,max_open_cases,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,member_email,version) DO NOTHING",
        &[
            text(ctx.tenant),
            text(&email),
            number(version),
            number(active),
            text(&assignments),
            number(max_open_cases),
            text(ctx.actor),
            number(occurred_at),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
        ],
    )?;
    Ok(routing_finish(ctx, &fingerprint, statement.run().await).await)
}

pub(super) async fn list_profiles(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    include_inactive: bool,
) -> Result<(Vec<MemberProfile>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT member_email,skill_assignments_json,max_open_cases,active,version,occurred_at AS updated_at FROM crm_support_member_routing_profiles_current WHERE tenant=? AND member_email>? AND (CAST(? AS INTEGER)=1 OR active=1) ORDER BY member_email LIMIT ?",
        &[text(tenant),text(cursor),number(if include_inactive { 1 } else { 0 }),number((size+1) as i64)])?
        .all().await?.results::<ProfileRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.member_email.clone())
    } else {
        None
    };
    rows.into_iter()
        .map(profile_from_row)
        .collect::<Result<Vec<_>>>()
        .map(|rows| (rows, next))
}

pub(super) async fn save_policy(
    ctx: &Context<'_>,
    queue_id: &str,
    active: bool,
    required_skill_ids: &[String],
    strategy_name: &str,
    expected: Option<i64>,
) -> Result<WriteResult<SavedRouting<Policy>>> {
    let fingerprint = digest(
        ctx,
        (
            "save_queue_policy",
            queue_id,
            active,
            required_skill_ids,
            strategy_name,
            expected,
        ),
    )?;
    match routing_existing(ctx, &fingerprint).await {
        Ok(Some(saved)) => return Ok(Ok(saved)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    if key_used_elsewhere(ctx).await? {
        return Ok(Err(conflict("SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT")));
    }
    if !id(queue_id) || strategy_name != "least_utilized_v1" {
        return Ok(Err(invalid("SUPPORT_ROUTING_POLICY_INVALID")));
    }
    let Some(queue) = support_cases::get_queue(ctx.db, ctx.tenant, queue_id).await? else {
        return Ok(Err(not_found("SUPPORT_QUEUE_NOT_FOUND")));
    };
    let Some(team) = access_teams::get(ctx.db, ctx.tenant, &queue.team_id).await? else {
        return Ok(Err(not_found("SUPPORT_TEAM_NOT_FOUND")));
    };
    if active && (queue.active != 1 || !team.active) {
        return Ok(Err(invalid("SUPPORT_ROUTING_QUEUE_INACTIVE")));
    }
    let mut ids = required_skill_ids.to_vec();
    ids.sort();
    if ids.windows(2).any(|pair| pair[0] == pair[1]) || ids.iter().any(|skill_id| !id(skill_id)) {
        return Ok(Err(invalid("SUPPORT_ROUTING_REQUIRED_SKILLS_INVALID")));
    }
    let mut required = Vec::with_capacity(ids.len());
    for skill_id in ids {
        let Some(skill) = get_skill(ctx.db, ctx.tenant, &skill_id).await? else {
            return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_NOT_FOUND")));
        };
        if active && !skill.active {
            return Ok(Err(invalid("SUPPORT_ROUTING_SKILL_INACTIVE")));
        }
        required.push(SkillRequirement {
            skill_id: skill.skill_id,
            skill_version: skill.version,
        });
    }
    let current = get_policy(ctx.db, ctx.tenant, queue_id).await?;
    let version = match next_version(expected, current.as_ref().map(|policy| policy.version)) {
        Ok(version) => version,
        Err(error) => return Ok(Err(error)),
    };
    let occurred_at = now_nanos() / 1_000_000_000;
    let required_json = encode(&required)?;
    let active = if active { 1 } else { 0 };
    let statement = bind(
        ctx.db,
        "INSERT INTO crm_support_routing_policy_versions(tenant,queue_id,version,active,required_skills_json,strategy,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,queue_id,version) DO NOTHING",
        &[
            text(ctx.tenant),
            text(queue_id),
            number(version),
            number(active),
            text(&required_json),
            text(strategy_name),
            text(ctx.actor),
            number(occurred_at),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
        ],
    )?;
    Ok(routing_finish(ctx, &fingerprint, statement.run().await).await)
}

pub(super) async fn get_queue_policy(
    db: &D1Database,
    tenant: &str,
    queue_id: &str,
) -> Result<(Option<Policy>, bool)> {
    let policy = get_policy(db, tenant, queue_id).await?;
    let current = match policy.as_ref() {
        Some(policy) => policy_is_current(db, tenant, policy).await?,
        None => false,
    };
    Ok((policy, current))
}

async fn candidate_inputs(
    db: &D1Database,
    tenant: &str,
    queue: &Queue,
    team: &access_teams::Team,
    required: &[SkillRequirement],
    exclude_case_id: &str,
) -> Result<Vec<Candidate>> {
    let rows = bind(db,
        "SELECT assignee,COUNT(*) AS open_case_count FROM crm_support_cases WHERE tenant=? AND assignee IS NOT NULL AND status IN ('open','in_progress') AND id<>? GROUP BY assignee",
        &[text(tenant),text(exclude_case_id)])?
        .all().await?.results::<OpenCount>()?;
    let counts = rows
        .into_iter()
        .map(|row| (row.assignee, row.open_case_count))
        .collect::<BTreeMap<_, _>>();
    let mut members = Vec::new();
    let mut cursor = String::new();
    loop {
        let (page, next) = access_members::list(db, tenant, &cursor, 100, true).await?;
        members.extend(page);
        match next {
            Some(next) if next != cursor => cursor = next,
            Some(_) => {
                return Err(worker::Error::RustError(
                    "Access member cursor did not advance".into(),
                ));
            }
            None => break,
        }
    }
    let mut inputs = Vec::with_capacity(members.len());
    for member in members {
        let profile = get_profile(db, tenant, &member.email)
            .await?
            .map(|profile| ProfileInput {
                version: profile.version,
                active: profile.active,
                skill_assignments: profile.skills,
                max_open_cases: profile.max_open_cases,
            });
        inputs.push(CandidateInput {
            service_identity: member.email.starts_with("service:"),
            in_queue_team: team
                .member_emails
                .iter()
                .any(|email| email == &member.email),
            queue_active: queue.active == 1,
            team_active: team.active,
            member_email: member.email.clone(),
            member_active: member.active == 1,
            member_role: member.role,
            profile,
            open_case_count: counts.get(&member.email).copied().unwrap_or(0),
        });
    }
    Ok(routing::evaluate_candidates(inputs, required))
}

fn explanation(
    queue_active: bool,
    team_active: bool,
    policy: Option<&Policy>,
    policy_current: bool,
    selected: Option<&Candidate>,
    case_resolved: bool,
) -> String {
    if case_resolved {
        return "Решённое обращение нельзя маршрутизировать.".into();
    }
    if !queue_active {
        return "Очередь отключена.".into();
    }
    if !team_active {
        return "Команда очереди отключена.".into();
    }
    let Some(policy) = policy else {
        return "Политика маршрутизации очереди не настроена.".into();
    };
    if !policy.active {
        return "Политика маршрутизации отключена.".into();
    }
    if !policy_current {
        return "Версии навыков в политике устарели. Сохраните новую версию политики.".into();
    }
    if let Some(candidate) = selected {
        return format!(
            "Предлагаемый исполнитель: {}. Минимальная доля занятости с учётом ёмкости.",
            candidate.member_email
        );
    }
    "Нет активного сотрудника команды с нужными версиями навыков и свободной ёмкостью.".into()
}

pub(super) async fn workload(
    db: &D1Database,
    tenant: &str,
    queue_id: &str,
) -> Result<Option<Workload>> {
    let Some(queue) = support_cases::get_queue(db, tenant, queue_id).await? else {
        return Ok(None);
    };
    let Some(team) = access_teams::get(db, tenant, &queue.team_id).await? else {
        return Ok(None);
    };
    let (policy, policy_current) = get_queue_policy(db, tenant, queue_id).await?;
    let required = policy
        .as_ref()
        .map_or(&[][..], |p| p.required_skills.as_slice());
    let candidates = candidate_inputs(db, tenant, &queue, &team, required, "").await?;
    let count = bind(db,
        "SELECT COUNT(*) AS open_case_count,COALESCE(SUM(CASE WHEN assignee IS NULL THEN 1 ELSE 0 END),0) AS unassigned_case_count FROM crm_support_cases WHERE tenant=? AND queue_id=? AND status IN ('open','in_progress')",
        &[text(tenant),text(queue_id)])?
        .first::<WorkloadCount>(None).await?
        .unwrap_or(WorkloadCount {open_case_count:0,unassigned_case_count:0});
    let selected = if queue.active == 1
        && team.active
        && policy.as_ref().is_some_and(|p| p.active)
        && policy_current
    {
        routing::select_candidate(&candidates)
    } else {
        None
    };
    let explanation = explanation(
        queue.active == 1,
        team.active,
        policy.as_ref(),
        policy_current,
        selected,
        false,
    );
    Ok(Some(Workload {
        queue_id: queue.id,
        open_case_count: count.open_case_count,
        unassigned_case_count: count.unassigned_case_count,
        policy,
        policy_current,
        candidates,
        explanation,
    }))
}

pub(super) async fn preview(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
) -> Result<Option<Preview>> {
    let Some(case) = support_cases::get_case(db, tenant, case_id).await? else {
        return Ok(None);
    };
    let Some(queue) = support_cases::get_queue(db, tenant, &case.queue_id).await? else {
        return Ok(None);
    };
    let Some(team) = access_teams::get(db, tenant, &queue.team_id).await? else {
        return Ok(None);
    };
    let (policy, policy_current) = get_queue_policy(db, tenant, &queue.id).await?;
    let required = policy
        .as_ref()
        .map_or(&[][..], |p| p.required_skills.as_slice());
    let candidates = candidate_inputs(db, tenant, &queue, &team, required, case_id).await?;
    let selected = if case.status != CaseStatus::Resolved
        && queue.active == 1
        && team.active
        && policy.as_ref().is_some_and(|p| p.active)
        && policy_current
    {
        routing::select_candidate(&candidates).cloned()
    } else {
        None
    };
    let explanation = explanation(
        queue.active == 1,
        team.active,
        policy.as_ref(),
        policy_current,
        selected.as_ref(),
        case.status == CaseStatus::Resolved,
    );
    Ok(Some(Preview {
        case,
        policy,
        policy_current,
        queue_active: queue.active == 1,
        team_active: team.active,
        candidates,
        selected_member_email: selected.map(|candidate| candidate.member_email),
        explanation,
    }))
}

async fn decision(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    case_version: i64,
) -> Result<Option<Decision>> {
    let row = bind(db,
        "SELECT decision_id,case_id,case_version,queue_id,team_id,policy_version,profile_version,selected_member_email,selected_open_case_count,selected_capacity,required_skills_json,candidates_json,strategy,case_priority,case_status,occurred_at,actor,request_id FROM crm_support_routing_decisions WHERE tenant=? AND case_id=? AND case_version=?",
        &[text(tenant),text(case_id),number(case_version)])?
        .first::<DecisionRow>(None).await?;
    row.map(|row| {
        Ok(Decision {
            decision_id: row.decision_id,
            case_id: row.case_id,
            case_version: row.case_version,
            queue_id: row.queue_id,
            team_id: row.team_id,
            policy_version: row.policy_version,
            profile_version: row.profile_version,
            selected_member_email: row.selected_member_email,
            selected_open_case_count: row.selected_open_case_count,
            selected_capacity: row.selected_capacity,
            required_skills: decode(&row.required_skills_json)?,
            candidates: decode(&row.candidates_json)?,
            strategy: row.strategy,
            case_priority: row.case_priority,
            case_status: row.case_status,
            occurred_at: row.occurred_at,
            actor: row.actor,
            request_id: row.request_id,
        })
    })
    .transpose()
}

pub(super) async fn dispatch(
    ctx: &Context<'_>,
    case_id: &str,
    expected_case_version: i64,
    expected_policy_version: i64,
) -> Result<WriteResult<SavedDispatch>> {
    let fingerprint = digest(
        ctx,
        (
            "dispatch_case",
            case_id,
            expected_case_version,
            expected_policy_version,
        ),
    )?;
    match support_cases::existing::<Case>(ctx, &fingerprint).await {
        Ok(Some(saved)) => {
            let Some(decision) =
                decision(ctx.db, ctx.tenant, &saved.record.id, saved.record.version).await?
            else {
                return Ok(Err(uncertain(ReceiptUncertainty::NotFound)));
            };
            return Ok(Ok(SavedDispatch {
                case: saved,
                decision,
            }));
        }
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    if key_used_elsewhere(ctx).await? {
        return Ok(Err(conflict("SUPPORT_ROUTING_IDEMPOTENCY_CONFLICT")));
    }
    if expected_case_version <= 0 || expected_policy_version <= 0 || !id(case_id) {
        return Ok(Err(invalid("SUPPORT_ROUTING_PRECONDITION_INVALID")));
    }
    let Some(current) = support_cases::get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(Err(not_found("SUPPORT_CASE_NOT_FOUND")));
    };
    if current.version != expected_case_version {
        return Ok(Err(conflict("SUPPORT_ROUTING_CASE_VERSION_CONFLICT")));
    }
    if current.status == CaseStatus::Resolved {
        return Ok(Err(conflict("SUPPORT_ROUTING_CASE_RESOLVED")));
    }
    let Some(queue) = support_cases::get_queue(ctx.db, ctx.tenant, &current.queue_id).await? else {
        return Ok(Err(not_found("SUPPORT_QUEUE_NOT_FOUND")));
    };
    let Some(team) = access_teams::get(ctx.db, ctx.tenant, &queue.team_id).await? else {
        return Ok(Err(not_found("SUPPORT_TEAM_NOT_FOUND")));
    };
    if queue.active != 1 || !team.active {
        return Ok(Err(conflict("SUPPORT_ROUTING_QUEUE_INACTIVE")));
    }
    let Some(policy) = get_policy(ctx.db, ctx.tenant, &queue.id).await? else {
        return Ok(Err(conflict("SUPPORT_ROUTING_POLICY_NOT_CONFIGURED")));
    };
    if !policy.active {
        return Ok(Err(conflict("SUPPORT_ROUTING_POLICY_INACTIVE")));
    }
    if policy.version != expected_policy_version {
        return Ok(Err(conflict("SUPPORT_ROUTING_POLICY_VERSION_CONFLICT")));
    }
    if !policy_is_current(ctx.db, ctx.tenant, &policy).await? {
        return Ok(Err(conflict("SUPPORT_ROUTING_POLICY_SKILLS_STALE")));
    }
    let candidates = candidate_inputs(
        ctx.db,
        ctx.tenant,
        &queue,
        &team,
        &policy.required_skills,
        case_id,
    )
    .await?;
    let Some(selected) = routing::select_candidate(&candidates).cloned() else {
        return Ok(Err(conflict("SUPPORT_ROUTING_NO_ELIGIBLE_MEMBER")));
    };
    match support_cases::assignment(ctx, &queue.id, Some(&selected.member_email)).await? {
        Ok(_) => (),
        Err(error) => return Ok(Err(error)),
    }
    let version = match crm_support::next_version(current.version, expected_case_version) {
        Ok(version) => version,
        Err(error) => return Ok(Err(domain(error))),
    };
    let occurred_at = now_nanos() / 1_000_000_000;
    let updated = Case {
        assignee: Some(selected.member_email.clone()),
        version,
        updated_at: current.updated_at.max(occurred_at),
        ..current.clone()
    };
    let sla = match super::support_sla::prepare_case_lifecycle(
        ctx,
        Some(&current),
        &updated,
        "assign",
        "",
    )
    .await?
    {
        Ok(statement) => statement,
        Err(error) => return Ok(Err(error)),
    };
    let case_statement = bind(
        ctx.db,
        "UPDATE crm_support_cases SET priority=?,status=?,queue_id=?,team_id=?,assignee=?,version=?,updated_at=?,event_kind='assign',reason='',note_text='',idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER)",
        &[
            text(support_cases::priority(updated.priority)),
            text(support_cases::status(updated.status)),
            text(&updated.queue_id),
            text(&updated.team_id),
            optional(updated.assignee.as_deref()),
            number(updated.version),
            number(updated.updated_at),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            text(ctx.tenant),
            text(case_id),
            number(expected_case_version),
        ],
    )?;
    let required_json = encode(&policy.required_skills)?;
    let candidates_json = encode(&candidates)?;
    let decision_id = format!("{}:{}", case_id, version);
    let decision_statement = bind(
        ctx.db,
        "INSERT INTO crm_support_routing_decisions(tenant,decision_id,case_id,case_version,queue_id,team_id,policy_version,profile_version,selected_member_email,selected_open_case_count,selected_capacity,case_priority,case_status,required_skills_json,candidates_json,strategy,actor,occurred_at,request_id,idem_key,idem_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        &[
            text(ctx.tenant),
            text(&decision_id),
            text(case_id),
            number(version),
            text(&queue.id),
            text(&queue.team_id),
            number(policy.version),
            number(selected.profile_version),
            text(&selected.member_email),
            number(selected.open_case_count),
            number(selected.capacity),
            text(support_cases::priority(updated.priority)),
            text(support_cases::status(updated.status)),
            text(&required_json),
            text(&candidates_json),
            text(&policy.strategy),
            text(ctx.actor),
            number(occurred_at),
            text(ctx.request_id),
            text(ctx.key),
            text(&fingerprint),
        ],
    )?;
    let mut statements = vec![case_statement];
    if let Some(sla) = sla {
        statements.push(sla);
    }
    statements.push(decision_statement);
    let write = ctx.db.batch(statements).await.and_then(|mut results| {
        if results.is_empty() {
            Err(worker::Error::RustError(
                "missing Support routing batch result".into(),
            ))
        } else {
            Ok(results.remove(0))
        }
    });
    let saved: support_cases::Saved<support_cases::Case> =
        match support_cases::finish(ctx, &fingerprint, write).await {
            Ok(saved) => saved,
            Err(error) => return Ok(Err(error)),
        };
    let Some(decision) = decision(ctx.db, ctx.tenant, case_id, saved.record.version).await? else {
        return Ok(Err(uncertain(ReceiptUncertainty::NotFound)));
    };
    Ok(Ok(SavedDispatch {
        case: saved,
        decision,
    }))
}

pub(super) async fn list_history(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Decision>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT decision_id,case_id,case_version,queue_id,team_id,policy_version,profile_version,selected_member_email,selected_open_case_count,selected_capacity,required_skills_json,candidates_json,strategy,case_priority,case_status,occurred_at,actor,request_id FROM crm_support_routing_decisions WHERE tenant=? AND case_id=? AND case_version>CAST(? AS INTEGER) ORDER BY case_version LIMIT ?",
        &[text(tenant),text(case_id),number(cursor),number((size+1) as i64)])?
        .all().await?.results::<DecisionRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.case_version.to_string())
    } else {
        None
    };
    let decisions = rows
        .into_iter()
        .map(|row| {
            Ok(Decision {
                decision_id: row.decision_id,
                case_id: row.case_id,
                case_version: row.case_version,
                queue_id: row.queue_id,
                team_id: row.team_id,
                policy_version: row.policy_version,
                profile_version: row.profile_version,
                selected_member_email: row.selected_member_email,
                selected_open_case_count: row.selected_open_case_count,
                selected_capacity: row.selected_capacity,
                required_skills: decode(&row.required_skills_json)?,
                candidates: decode(&row.candidates_json)?,
                strategy: row.strategy,
                case_priority: row.case_priority,
                case_status: row.case_status,
                occurred_at: row.occurred_at,
                actor: row.actor,
                request_id: row.request_id,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((decisions, next))
}

pub(super) async fn routing_evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<(String, String, i64, String)>> {
    let row = bind(db,
        "SELECT resource_kind,resource_id,version,original_request_id FROM crm_support_routing_receipts WHERE tenant=?1 AND key=?2 UNION ALL SELECT 'case' AS resource_kind,case_id AS resource_id,case_version AS version,request_id AS original_request_id FROM crm_support_routing_decisions WHERE tenant=?1 AND idem_key=?2 LIMIT 1",
        &[text(tenant),text(key)])?
        .first::<RoutingEvidence>(None).await?;
    Ok(row.map(|row| {
        (
            row.resource_kind,
            row.resource_id,
            row.version,
            row.original_request_id,
        )
    }))
}
