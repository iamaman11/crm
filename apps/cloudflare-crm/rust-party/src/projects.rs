//! Scope-local D1 persistence for the typed Projects and FieldWork owners.
//! All business writes are append-only owner versions. SQL guards recheck
//! tenant, membership, source references, assignment and CAS at commit.
use super::{access, bind, d1_write, diagnostics, now_nanos};
use connectrpc::ConnectError;
use crm_projects::{
    field_work::WorkOrder,
    grant::{CustomerProject, Grant},
    project::{self, Project, TaskLink, WorkTemplate},
    scheduling::{Appointment, ResourceProfile},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use wasm_bindgen::JsValue;
use worker::D1Database;

pub(super) type Result<T> = std::result::Result<T, ConnectError>;

pub(super) fn storage() -> ConnectError {
    ConnectError::unavailable("PROJECTS_D1_UNAVAILABLE")
}
pub(super) fn invalid(code: &'static str) -> ConnectError {
    ConnectError::invalid_argument(code)
}
pub(super) fn conflict(code: &'static str) -> ConnectError {
    ConnectError::aborted(code)
}
pub(super) fn missing() -> ConnectError {
    ConnectError::not_found("PROJECTS_RECORD_NOT_FOUND")
}
pub(super) fn domain(code: &'static str) -> ConnectError {
    match code {
        "PROJECTS_TECHNICIAN_REQUIRED" | "PROJECTS_PART_REJECTION_DENIED" => {
            ConnectError::permission_denied(code)
        }
        "PROJECTS_CUSTOMER_NOT_FOUND" => missing(),
        "PROJECTS_TASK_OPEN"
        | "PROJECTS_PREREQUISITE_OPEN"
        | "PROJECTS_WORK_OPEN"
        | "PROJECTS_CHECKLIST_OPEN"
        | "PROJECTS_SLOT_CONFLICT"
        | "PROJECTS_CAPACITY_EXCEEDED"
        | "PROJECTS_WORK_ASSIGNMENT_CHANGED" => conflict(code),
        _ => invalid(code),
    }
}
pub(super) fn now() -> i64 {
    now_nanos() / 1_000_000_000
}
pub(super) fn s(value: &str) -> JsValue {
    JsValue::from_str(value)
}
pub(super) fn n(value: i64) -> JsValue {
    JsValue::from_f64(value as f64)
}
pub(super) fn optional(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, s)
}
pub(super) fn optional_number(value: Option<i64>) -> JsValue {
    value.map_or(JsValue::NULL, n)
}

pub(super) trait Versioned: Serialize + DeserializeOwned + PartialEq {
    const KIND: &'static str;
    const HISTORY: &'static str;
    const CURRENT: &'static str;
    fn id(&self) -> &str;
    fn version(&self) -> i64;
}
macro_rules! versioned {
    ($ty:ty, $kind:literal, $id:ident) => {
        impl Versioned for $ty {
            const KIND: &'static str = $kind;
            const HISTORY: &'static str = concat!("crm_projects_", $kind, "_versions");
            const CURRENT: &'static str = concat!("crm_projects_", $kind, "_current");
            fn id(&self) -> &str {
                &self.$id
            }
            fn version(&self) -> i64 {
                self.version
            }
        }
    };
}
versioned!(Project, "project", id);
versioned!(WorkTemplate, "template", id);
versioned!(Grant, "grant", id);
versioned!(ResourceProfile, "resource_profile", member);
versioned!(Appointment, "appointment", id);
versioned!(WorkOrder, "work_order", id);

#[derive(Deserialize)]
struct StateRow {
    state: String,
}
#[derive(Deserialize)]
pub(super) struct HistoryRow {
    pub version: i64,
    pub action: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    pub state: String,
}
#[derive(Deserialize)]
struct ReceiptRow {
    digest: String,
    state: String,
    resource_kind: String,
    resource_id: String,
    version: i64,
    original_request_id: String,
}
#[derive(Deserialize)]
struct IdRow {
    id: String,
}
#[derive(Deserialize)]
struct CountRow {
    count: i64,
}

pub(super) fn decode<T: DeserializeOwned>(state: &str) -> Result<T> {
    serde_json::from_str(state).map_err(|_| storage())
}
fn encode<T: Serialize>(state: &T) -> Result<String> {
    let encoded = serde_json::to_string(state).map_err(|_| storage())?;
    if encoded.len() > 250_000 {
        return Err(invalid("PROJECTS_STATE_LIMIT"));
    }
    Ok(encoded)
}
fn validate_id<T: Versioned>(id: &str) -> Result<()> {
    let valid = if T::KIND == "resource_profile" {
        crm_projects::identity(id)
    } else {
        crm_projects::valid_id(id)
    };
    if !valid {
        return Err(invalid("PROJECTS_ID_INVALID"));
    }
    Ok(())
}
pub(super) async fn admin(db: &D1Database, actor: &access::Actor) -> Result<()> {
    if actor.role != "admin" {
        return Err(ConnectError::permission_denied("PROJECTS_ADMIN_REQUIRED"));
    }
    let row = bind(
        db,
        "SELECT COUNT(*) AS count FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
        &[s(&actor.tenant), s(&actor.identity)],
    )
    .map_err(|_| storage())?
    .first::<CountRow>(None)
    .await
    .map_err(|_| storage())?;
    if !row.is_some_and(|r| r.count == 1) {
        return Err(ConnectError::permission_denied("PROJECTS_ADMIN_REQUIRED"));
    }
    Ok(())
}

pub(super) async fn get<T: Versioned>(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: Option<i64>,
) -> Result<T> {
    validate_id::<T>(id)?;
    if version.is_some_and(|v| v <= 0) {
        return Err(invalid("PROJECTS_VERSION_INVALID"));
    }
    let (sql, args) = if let Some(version) = version {
        (
            format!(
                "SELECT state FROM {} WHERE tenant=? AND id=? AND version=?",
                T::HISTORY
            ),
            vec![s(tenant), s(id), n(version)],
        )
    } else {
        (
            format!("SELECT state FROM {} WHERE tenant=? AND id=?", T::CURRENT),
            vec![s(tenant), s(id)],
        )
    };
    let row = bind(db, &sql, &args)
        .map_err(|_| storage())?
        .first::<StateRow>(None)
        .await
        .map_err(|_| storage())?
        .ok_or_else(missing)?;
    decode(&row.state)
}

// Filters are owner-specific fixed SQL, never caller-supplied SQL.
pub(super) enum Filter<'a> {
    All,
    Project {
        account: Option<&'a str>,
        status: Option<&'a str>,
        owner_kind: Option<&'a str>,
        owner_id: Option<&'a str>,
        search: Option<&'a str>,
        deadline_before: Option<i64>,
        deadline_after: Option<i64>,
    },
    Grant {
        project: &'a str,
    },
    Appointment {
        account: Option<&'a str>,
        member: Option<&'a str>,
        order: Option<&'a str>,
        starts_before: Option<i64>,
        ends_after: Option<i64>,
        status: Option<&'a str>,
    },
    WorkOrder {
        account: Option<&'a str>,
        case_id: Option<&'a str>,
        status: Option<&'a str>,
        member: Option<&'a str>,
    },
}
impl Filter<'_> {
    fn sql(self) -> (&'static str, Vec<JsValue>) {
        match self {
            Self::All => ("", Vec::new()),
            Self::Project { account, status, owner_kind, owner_id, search, deadline_before, deadline_after } => (
                " AND (?3 IS NULL OR json_extract(v.state,'$.account_id')=?3)
                 AND (?4 IS NULL OR json_extract(v.state,'$.status')=?4)
                 AND (?5 IS NULL OR (json_extract(v.state,'$.details.owner.kind')=?5 AND json_extract(v.state,'$.details.owner.id')=?6))
                 AND (?7 IS NULL OR instr(lower(json_extract(v.state,'$.details.title')),lower(?7))>0)
                 AND ((?8 IS NULL AND ?9 IS NULL)
                 OR (json_extract(v.state,'$.details.deadline') IS NOT NULL AND (?8 IS NULL OR json_extract(v.state,'$.details.deadline')<CAST(?8 AS INTEGER))
                   AND (?9 IS NULL OR json_extract(v.state,'$.details.deadline')>=CAST(?9 AS INTEGER)))
                 OR EXISTS(SELECT 1 FROM json_each(v.state,'$.milestones') m WHERE json_extract(m.value,'$.deadline') IS NOT NULL
                   AND (?8 IS NULL OR json_extract(m.value,'$.deadline')<CAST(?8 AS INTEGER))
                   AND (?9 IS NULL OR json_extract(m.value,'$.deadline')>=CAST(?9 AS INTEGER))))",
                vec![optional(account), optional(status), optional(owner_kind), optional(owner_id), optional(search), optional_number(deadline_before), optional_number(deadline_after)],
            ),
            Self::Grant { project } => (
                " AND json_extract(v.state,'$.project_id')=?3",
                vec![s(project)],
            ),
            Self::Appointment { account, member, order, starts_before, ends_after, status } => (
                " AND (?3 IS NULL OR json_extract(v.state,'$.account_id')=?3)
                 AND (?4 IS NULL OR json_extract(v.state,'$.reservation.member')=?4)
                 AND (?5 IS NULL OR json_extract(v.state,'$.work_order_id')=?5)
                 AND (?6 IS NULL OR json_extract(v.state,'$.reservation.window.start')<CAST(?6 AS INTEGER))
                 AND (?7 IS NULL OR json_extract(v.state,'$.reservation.window.end')>CAST(?7 AS INTEGER))
                 AND (?8 IS NULL OR json_extract(v.state,'$.status')=?8)",
                vec![optional(account), optional(member), optional(order), optional_number(starts_before), optional_number(ends_after), optional(status)],
            ),
            Self::WorkOrder { account, case_id, status, member } => (
                " AND (?3 IS NULL OR json_extract(v.state,'$.source.account_id')=?3)
                 AND (?4 IS NULL OR json_extract(v.state,'$.source.case.id')=?4)
                 AND (?5 IS NULL OR json_extract(v.state,'$.status')=?5)
                 AND (?6 IS NULL OR json_extract(v.state,'$.technician')=?6 OR EXISTS(
                   SELECT 1 FROM crm_projects_appointment_current a WHERE a.tenant=v.tenant
                   AND json_extract(a.state,'$.work_order_id')=v.id
                   AND json_extract(a.state,'$.status')='reserved'
                   AND json_extract(a.state,'$.reservation.member')=?6))",
                vec![optional(account), optional(case_id), optional(status), optional(member)],
            ),
        }
    }
}

pub(super) async fn list<T: Versioned>(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: u32,
    filter: Filter<'_>,
) -> Result<(Vec<T>, String)> {
    if !after.is_empty() {
        validate_id::<T>(after)?;
    }
    if !(1..=100).contains(&size) {
        return Err(invalid("PROJECTS_PAGE_INVALID"));
    }
    let (filter, mut filter_values) = filter.sql();
    let mut args = vec![s(tenant), s(after)];
    args.append(&mut filter_values);
    args.push(n(i64::from(size) + 1));
    let sql = format!(
        "SELECT v.state FROM {} v WHERE v.tenant=?1 AND v.id>?2{} ORDER BY v.id LIMIT ?{}",
        T::CURRENT,
        filter,
        args.len()
    );
    let rows = bind(db, &sql, &args)
        .map_err(|_| storage())?
        .all()
        .await
        .map_err(|_| storage())?
        .results::<StateRow>()
        .map_err(|_| storage())?;
    let more = rows.len() > size as usize;
    let items = rows
        .into_iter()
        .take(size as usize)
        .map(|r| decode::<T>(&r.state))
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        items.last().map(|r| r.id().to_owned()).unwrap_or_default()
    } else {
        String::new()
    };
    Ok((items, next))
}

pub(super) async fn history<T: Versioned>(
    db: &D1Database,
    tenant: &str,
    id: &str,
    after: &str,
    size: u32,
) -> Result<(Vec<HistoryRow>, String)> {
    validate_id::<T>(id)?;
    let cursor = if after.is_empty() {
        0
    } else {
        after
            .parse::<i64>()
            .ok()
            .filter(|v| *v > 0 && v.to_string() == after)
            .ok_or_else(|| invalid("PROJECTS_CURSOR_INVALID"))?
    };
    if !(1..=100).contains(&size) {
        return Err(invalid("PROJECTS_PAGE_INVALID"));
    }
    let sql = format!(
        "SELECT version,action,actor,occurred_at,request_id,state FROM {} WHERE tenant=? AND id=? AND version>? ORDER BY version LIMIT ?",
        T::HISTORY
    );
    let mut rows = bind(
        db,
        &sql,
        &[s(tenant), s(id), n(cursor), n(i64::from(size) + 1)],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<HistoryRow>()
    .map_err(|_| storage())?;
    let more = rows.len() > size as usize;
    rows.truncate(size as usize);
    let next = if more {
        rows.last()
            .map(|r| r.version.to_string())
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((rows, next))
}

async fn receipt(db: &D1Database, tenant: &str, key: &str) -> worker::Result<Option<ReceiptRow>> {
    bind(db, "SELECT digest,state,resource_kind,resource_id,version,original_request_id FROM crm_projects_receipts WHERE tenant=? AND key=?",
        &[s(tenant), s(key)])?.first(None).await
}

pub(super) struct Saved<T> {
    pub value: T,
    pub original_request_id: String,
    pub replayed: bool,
}

// Private owner persistence only, not a generic CRUD RPC or second router.
#[derive(Serialize)]
pub(super) enum ProjectIntent {
    Action(project::Action),
    Link {
        milestone: String,
        task: String,
        version: i64,
    },
    Template {
        id: String,
        version: i64,
        period: String,
        application: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        case_values: Vec<crm_projects::operational_case::FieldValue>,
    },
}
impl ProjectIntent {
    pub(super) fn action(&self) -> &'static str {
        match self {
            Self::Link { .. } => "link_task",
            Self::Template { .. } => "apply_template",
            Self::Action(v) => match v {
                project::Action::Edit(_) => "edit",
                project::Action::Transition(_) => "transition",
                project::Action::AddWorkstream(_) => "add_workstream",
                project::Action::SaveMilestone(_) => "save_milestone",
                project::Action::SetChecklist { .. } => "set_checklist",
                project::Action::LinkTask(_) => "link_task",
                project::Action::CompleteMilestone(_) => "complete_milestone",
                project::Action::RecordRiskIssueDecision(_) => "record_risk_issue_decision",
                project::Action::ResolveRecord { .. } => "resolve_record",
                project::Action::RecordObservation(_) => "record_observation",
                project::Action::ApplyTemplate { .. } => "apply_template",
            },
        }
    }
    async fn resolve(
        self,
        db: &D1Database,
        tenant: &str,
        project: &project::Project,
    ) -> Result<project::Action> {
        match self {
            Self::Action(action) => Ok(action),
            Self::Link {
                milestone,
                task,
                version,
            } => Ok(project::Action::LinkTask(
                task_link(db, tenant, &project.account_id, milestone, task, version).await?,
            )),
            Self::Template {
                id,
                version,
                period,
                application,
                case_values,
            } => {
                if version <= 0 {
                    return Err(invalid("PROJECTS_TEMPLATE_VERSION_INVALID"));
                }
                let template = get::<project::WorkTemplate>(db, tenant, &id, Some(version)).await?;
                Ok(project::Action::ApplyTemplate {
                    template,
                    period_key: period,
                    application_id: application,
                    case_values,
                })
            }
        }
    }
}
async fn resolve_project_intent(
    intent: &ProjectIntent,
    db: &D1Database,
    tenant: &str,
    project: &project::Project,
) -> Result<project::Action> {
    // Resolve only after replay lookup so an accepted original command still
    // replays if a linked Task or template later changes.
    match intent {
        ProjectIntent::Action(a) => Ok(a.clone()),
        ProjectIntent::Link {
            milestone,
            task,
            version,
        } => {
            ProjectIntent::Link {
                milestone: milestone.clone(),
                task: task.clone(),
                version: *version,
            }
            .resolve(db, tenant, project)
            .await
        }
        ProjectIntent::Template {
            id,
            version,
            period,
            application,
            case_values,
        } => {
            ProjectIntent::Template {
                id: id.clone(),
                version: *version,
                period: period.clone(),
                application: application.clone(),
                case_values: case_values.clone(),
            }
            .resolve(db, tenant, project)
            .await
        }
    }
}

pub(super) struct Mutation<'a> {
    pub db: &'a D1Database,
    pub tenant: &'a str,
    pub identity: &'a str,
    pub key: &'a str,
    pub request_id: &'a str,
    pub expected: i64,
    pub id: &'a str,
    pub action: &'static str,
    pub at: i64,
}

impl Mutation<'_> {
    /// Resolve and apply a typed Project command only after checking its
    /// original receipt. Transport callers must establish write authority.
    pub(super) async fn change_project(&self, intent: &ProjectIntent) -> Result<Saved<Project>> {
        if self.action != intent.action() {
            return Err(invalid("PROJECTS_CHANGE_REQUIRED"));
        }
        if let Some(saved) = self.prior::<Project>(intent).await? {
            return Ok(saved);
        }
        let project = self.current::<Project>().await?;
        let action = resolve_project_intent(intent, self.db, self.tenant, &project).await?;
        let completed = completed_tasks(self.db, self.tenant, &project).await?;
        let next = project.apply(action, self.at, &completed).map_err(domain)?;
        self.append(next, intent).await
    }

    fn fingerprint<T: Versioned>(&self, intent: &impl Serialize) -> Result<String> {
        validate_id::<T>(self.id)?;
        if !(8..=120).contains(&self.key.len())
            || !(0..9_000_000_000_000_000).contains(&self.expected)
        {
            return Err(invalid("PROJECTS_PRECONDITION_INVALID"));
        }
        let bytes = serde_json::to_vec(&(
            T::KIND,
            self.action,
            self.tenant,
            self.identity,
            self.id,
            self.expected,
            intent,
        ))
        .map_err(|_| storage())?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }

    fn saved_from_receipt<T: Versioned>(
        &self,
        row: ReceiptRow,
        digest: &str,
        replayed: bool,
    ) -> Result<Saved<T>> {
        if row.digest != digest
            || row.resource_kind != T::KIND
            || row.resource_id != self.id
            || row.version != self.expected + 1
        {
            return Err(conflict("PROJECTS_IDEMPOTENCY_CONFLICT"));
        }
        let value: T = decode(&row.state)?;
        if value.id() != self.id
            || value.version() != row.version
            || row.original_request_id.is_empty()
        {
            return Err(storage());
        }
        Ok(Saved {
            value,
            original_request_id: row.original_request_id,
            replayed,
        })
    }

    pub(super) async fn prior<T: Versioned>(
        &self,
        intent: &impl Serialize,
    ) -> Result<Option<Saved<T>>> {
        let digest = self.fingerprint::<T>(intent)?;
        receipt(self.db, self.tenant, self.key)
            .await
            .map_err(|_| storage())?
            .map(|row| self.saved_from_receipt(row, &digest, true))
            .transpose()
    }

    pub(super) async fn current<T: Versioned>(&self) -> Result<T> {
        let value: T = get(self.db, self.tenant, self.id, None).await?;
        if value.version() != self.expected {
            return Err(conflict("PROJECTS_VERSION_CONFLICT"));
        }
        Ok(value)
    }

    pub(super) async fn append<T: Versioned>(
        &self,
        value: T,
        intent: &impl Serialize,
    ) -> Result<Saved<T>> {
        let digest = self.fingerprint::<T>(intent)?;
        if value.id() != self.id || value.version() != self.expected + 1 {
            return Err(conflict("PROJECTS_VERSION_CONFLICT"));
        }
        let state = encode(&value)?;
        let sql = format!(
            "INSERT INTO {} (tenant,id,version,state,action,actor,occurred_at,idem_key,idem_digest,request_id)
             VALUES(?,?,?,?,?,?,?,?,?,?)",
            T::HISTORY,
        );
        let write = bind(
            self.db,
            &sql,
            &[
                s(self.tenant),
                s(self.id),
                n(value.version()),
                s(&state),
                s(self.action),
                s(self.identity),
                n(self.at),
                s(self.key),
                s(&digest),
                s(self.request_id),
            ],
        )
        .map_err(|_| storage())?
        .run()
        .await;
        let result = d1_write::confirm(
            write,
            receipt(self.db, self.tenant, self.key),
            "PROJECTS_VERSION_OR_SOURCE_CONFLICT",
            "PROJECTS_COMMIT_UNCONFIRMED",
        )
        .await
        .map_err(|failure| diagnostics::mutation_error(self.action, self.request_id, failure))?;
        match result {
            d1_write::Confirmation::Applied => {
                let row = d1_write::require_receipt(
                    receipt(self.db, self.tenant, self.key),
                    "PROJECTS_COMMIT_UNCONFIRMED",
                )
                .await
                .map_err(|failure| failure.connect(self.action, self.request_id))?;
                let saved = self.saved_from_receipt(row, &digest, false)?;
                if saved.value != value {
                    return Err(diagnostics::mutation_adapter_error(
                        self.action,
                        self.request_id,
                        "PROJECTS_COMMIT_UNCONFIRMED",
                    ));
                }
                Ok(saved)
            }
            d1_write::Confirmation::Replayed(row) => self.saved_from_receipt(row, &digest, true),
        }
    }
}

/// Read the original Project and exact historical template. A recurring work
/// template must not be a one-time operational case type.
pub(super) async fn automation_target_version(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::ApplyProjectTemplateAction,
) -> Result<i64> {
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let project = get::<Project>(db, tenant, &target.project_id, None).await?;
    if project.account_id != target.account_id {
        return Err(invalid("PROJECTS_AUTOMATION_ACCOUNT_MISMATCH"));
    }
    let template = get::<WorkTemplate>(
        db,
        tenant,
        &target.template_id,
        Some(target.template_version),
    )
    .await?;
    if !template.case_fields.is_empty() {
        return Err(invalid("PROJECTS_AUTOMATION_RECURRING_TEMPLATE_REQUIRED"));
    }
    Ok(project.version)
}

/// Only a persisted scheduled graph intent can reach this original owner.
/// The D1 Project write guard rechecks its live lease and exact pinned input.
pub(super) async fn apply_template_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    request_id: &str,
) -> Result<Saved<Project>> {
    #[derive(Deserialize)]
    struct PinnedRow {
        intent_json: String,
        source_schedule_millis: i64,
    }
    #[derive(Deserialize)]
    struct PinnedIntent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        apply_project_template: crm_activities::automation::PlannedProjectTemplate,
    }
    let row = bind(
        db,
        "SELECT i.intent_json,a.source_schedule_millis FROM crm_activity_automation_action_intents i
         JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
         WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='apply_project_template'
         AND i.capability_version=2 AND a.manual_initiator_version=0 AND a.source_schedule_millis>0",
        &[s(tenant), s(key)],
    )
    .map_err(|_| storage())?
    .first::<PinnedRow>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(|| ConnectError::permission_denied("PROJECTS_AUTOMATION_EFFECT_FENCE"))?;
    let pinned: PinnedIntent = decode(&row.intent_json)?;
    let effect = pinned.apply_project_template;
    if !effect.validate_occurrence(row.source_schedule_millis, key)
        || effect.target.project_id != pinned.resource_id
        || effect.target.account_id != pinned.account_id
        || pinned.expected_resource_version < 1
    {
        return Err(ConnectError::permission_denied(
            "PROJECTS_AUTOMATION_EFFECT_FENCE",
        ));
    }
    let intent = ProjectIntent::Template {
        id: effect.target.template_id.clone(),
        version: effect.target.template_version,
        period: effect.period_key,
        application: effect.application_id,
        case_values: Vec::new(),
    };
    let mutation = Mutation {
        db,
        tenant,
        identity: super::activity_automation::AUTOMATION_ACTOR,
        key,
        request_id,
        expected: pinned.expected_resource_version,
        id: &pinned.resource_id,
        action: "apply_template",
        at: now(),
    };
    if let Some(saved) = mutation.prior::<Project>(&intent).await? {
        return Ok(saved);
    }
    if automation_target_version(db, tenant, &effect.target).await? != mutation.expected {
        return Err(conflict("PROJECTS_VERSION_CONFLICT"));
    }
    mutation.change_project(&intent).await
}

pub(super) async fn evidence<T: Versioned>(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    validate_id::<T>(id)?;
    let sql = format!(
        "SELECT r.version,r.original_request_id FROM crm_projects_receipts r JOIN {} v
         ON v.tenant=r.tenant AND v.id=r.resource_id AND v.version=r.version
         WHERE r.tenant=? AND r.key=? AND r.resource_kind=? AND r.resource_id=?
         AND (?=1 OR v.actor=?)",
        T::HISTORY
    );
    #[derive(Deserialize)]
    struct Evidence {
        version: i64,
        original_request_id: String,
    }
    let row = bind(
        db,
        &sql,
        &[
            s(&actor.tenant),
            s(key),
            s(T::KIND),
            s(id),
            n(i64::from(actor.role == "admin")),
            s(&actor.identity),
        ],
    )
    .map_err(|_| storage())?
    .first::<Evidence>(None)
    .await
    .map_err(|_| storage())?;
    Ok(row.map(|r| (r.version, r.original_request_id)))
}

// Original Task receipt and live account are resolved inside the signed tenant.
pub(super) async fn task_link(
    db: &D1Database,
    tenant: &str,
    account: &str,
    milestone: String,
    task: String,
    expected: i64,
) -> Result<TaskLink> {
    if !crm_projects::valid_id(&task) || expected <= 0 {
        return Err(invalid("PROJECTS_TASK_LINK_INVALID"));
    }
    #[derive(Deserialize)]
    struct TaskReceipt {
        original_request_id: String,
    }
    let row = bind(db,
        "SELECT r.original_request_id FROM crm_activity_task_records t JOIN crm_activity_task_receipts r
         ON r.tenant=t.tenant AND json_extract(r.state,'$.task_id')=t.id
         AND json_extract(r.state,'$.version')=t.version
         WHERE t.tenant=? AND t.id=? AND t.account_id=? AND t.version=?
         AND r.original_request_id IS NOT NULL AND length(r.original_request_id)>0
         ORDER BY r.original_request_id LIMIT 1",
        &[s(tenant),s(&task),s(account),n(expected)]).
        map_err(|_| storage())?.first::<TaskReceipt>(None).await.map_err(|_| storage())?
        .ok_or_else(|| conflict("PROJECTS_TASK_SOURCE_CONFLICT"))?;
    Ok(TaskLink {
        milestone_id: milestone,
        task_id: task,
        linked_version: expected,
        original_request_id: row.original_request_id,
    })
}

pub(super) async fn completed_tasks(
    db: &D1Database,
    tenant: &str,
    project: &Project,
) -> Result<BTreeSet<String>> {
    let ids = serde_json::to_string(&project.tasks.iter().map(|t| &t.task_id).collect::<Vec<_>>())
        .map_err(|_| storage())?;
    let rows = bind(
        db,
        "SELECT id FROM crm_activity_task_records WHERE tenant=? AND account_id=?
         AND id IN (SELECT value FROM json_each(?)) AND json_extract(state,'$.status')='completed'",
        &[s(tenant), s(&project.account_id), s(&ids)],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<IdRow>()
    .map_err(|_| storage())?;
    Ok(rows.into_iter().map(|r| r.id).collect())
}

pub(super) async fn assigned_appointment(
    db: &D1Database,
    tenant: &str,
    work_order: &str,
) -> Result<Option<Appointment>> {
    let row = bind(db,
        "SELECT state FROM crm_projects_appointment_current WHERE tenant=?
         AND json_extract(state,'$.work_order_id')=? AND json_extract(state,'$.status')='reserved' LIMIT 1",
        &[s(tenant),s(work_order)]).
        map_err(|_| storage())?.first::<StateRow>(None).await.map_err(|_| storage())?;
    row.map(|r| decode(&r.state)).transpose()
}

// A single query checks current grant/project and exact signed human subject.
// No client-selected tenant, no internal data in the returned projection.
pub(super) async fn customer_project(
    db: &D1Database,
    signed_subject: &str,
    id: &str,
) -> Result<CustomerProject> {
    if !crm_projects::identity(signed_subject) || !crm_projects::valid_id(id) {
        return Err(missing());
    }
    #[derive(Deserialize)]
    struct CustomerRow {
        grant_state: String,
        project_state: String,
    }
    let at = now();
    let row = bind(db,
        "SELECT g.state AS grant_state,p.state AS project_state FROM crm_projects_grant_current g
         JOIN crm_projects_project_current p ON p.tenant=g.tenant AND p.id=json_extract(g.state,'$.project_id')
         WHERE g.id=? AND json_extract(g.state,'$.subject')=? AND json_extract(g.state,'$.revoked_at') IS NULL
         AND json_extract(g.state,'$.expires_at')>? AND json_extract(p.state,'$.details.customer_visible')=1
         AND json_extract(p.state,'$.kind')<>'internal_operations' AND json_extract(p.state,'$.status')<>'cancelled'",
        &[s(id),s(signed_subject),n(at)]).
        map_err(|_| storage())?.first::<CustomerRow>(None).await.map_err(|_| storage())?
        .ok_or_else(missing)?;
    let grant: Grant = decode(&row.grant_state)?;
    let project: Project = decode(&row.project_state)?;
    grant.project(&project, signed_subject, at).map_err(domain)
}

pub(super) async fn check_reservation(
    db: &D1Database,
    tenant: &str,
    appointment_id: &str,
    reservation: &crm_projects::scheduling::Reservation,
) -> Result<()> {
    use crm_projects::scheduling::SkillRef;
    let profile: ResourceProfile = get(db, tenant, &reservation.member, None).await?;
    if profile.version != reservation.profile_version {
        return Err(conflict("PROJECTS_PROFILE_VERSION_CONFLICT"));
    }
    let period = profile
        .availability
        .iter()
        .find(|w| w.contains(&reservation.window))
        .ok_or_else(|| conflict("PROJECTS_RESOURCE_UNAVAILABLE"))?;
    let rows = bind(
        db,
        "SELECT state FROM crm_projects_appointment_current WHERE tenant=? AND id<>?
         AND json_extract(state,'$.reservation.member')=?
         AND json_extract(state,'$.status')='reserved'
         AND json_extract(state,'$.reservation.window.start')<?
         AND json_extract(state,'$.reservation.window.end')>?",
        &[
            s(tenant),
            s(appointment_id),
            s(&reservation.member),
            n(period.end),
            n(period.start),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<StateRow>()
    .map_err(|_| storage())?;
    let existing = rows
        .into_iter()
        .map(|r| decode::<Appointment>(&r.state).map(|a| a.reservation.window))
        .collect::<Result<Vec<_>>>()?;
    let skills = bind(db,
        "SELECT k.skill_id AS id,k.version AS version FROM crm_support_member_routing_profiles_current p,
         json_each(p.skill_assignments_json) a JOIN crm_support_skills_current k
         ON k.tenant=p.tenant AND k.skill_id=json_extract(a.value,'$.skill_id')
         AND k.version=json_extract(a.value,'$.skill_version') AND k.active=1
         WHERE p.tenant=? AND p.member_email=? AND p.active=1",
        &[s(tenant),s(&reservation.member)]).map_err(|_|storage())?
        .all().await.map_err(|_|storage())?.results::<SkillRef>().map_err(|_|storage())?;
    profile
        .check_assignment(
            &reservation.window,
            &reservation.territory,
            &reservation.skills,
            &skills,
            &existing,
        )
        .map_err(domain)
}

pub(super) async fn portfolio(
    db: &D1Database,
    tenant: &str,
    account: Option<&str>,
    at: i64,
) -> Result<crm_projects::portfolio::Portfolio> {
    // All metrics use the same SQLite snapshot; integer money sums remain
    // inside JSON text until decoded by Rust, never via JavaScript doubles.
    let row = bind(db, "WITH p AS (
       SELECT state FROM crm_projects_project_current WHERE tenant=?1
       AND (?2 IS NULL OR json_extract(state,'$.account_id')=?2)
     ), o AS (SELECT j.value AS state FROM p,json_each(p.state,'$.observations') j),
     m AS (SELECT j.value AS state FROM p,json_each(p.state,'$.milestones') j),
     costs AS (SELECT json_extract(state,'$.cost.currency_code') AS currency,
       SUM(json_extract(state,'$.cost.minor_units')) AS amount,COUNT(*) AS count
       FROM o WHERE json_extract(state,'$.cost') IS NOT NULL GROUP BY currency)
     SELECT json_object(
       'project_count',(SELECT COUNT(*) FROM p),
       'active_count',(SELECT COUNT(*) FROM p WHERE json_extract(state,'$.status')='active'),
       'completed_count',(SELECT COUNT(*) FROM p WHERE json_extract(state,'$.status')='completed'),
       'overdue_count',(SELECT COUNT(*) FROM p WHERE json_extract(state,'$.status') NOT IN ('completed','cancelled')
         AND json_extract(state,'$.details.deadline')<?3),
       'milestone_count',(SELECT COUNT(*) FROM m),
       'completed_milestone_count',(SELECT COUNT(*) FROM m WHERE json_extract(state,'$.completed_at') IS NOT NULL),
       'observation_count',(SELECT COUNT(*) FROM o),
       'observed_seconds',(SELECT SUM(json_extract(state,'$.seconds')) FROM o),
       'unknown_duration_count',(SELECT COUNT(*) FROM o WHERE json_extract(state,'$.seconds') IS NULL),
       'unknown_cost_count',(SELECT COUNT(*) FROM o WHERE json_extract(state,'$.cost') IS NULL),
       'costs',json((SELECT json_group_object(currency,json_array(amount,count)) FROM costs))
     ) AS state", &[s(tenant),optional(account),n(at)])
      .map_err(|_|storage())?.first::<StateRow>(None).await.map_err(|_|storage())?.ok_or_else(storage)?;
    decode(&row.state)
}
