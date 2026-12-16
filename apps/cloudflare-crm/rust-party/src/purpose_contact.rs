//! Purpose-bound scheduled contact preparation, owned by Communications.
//! The existing Consent decision and original Task owner are authoritative.
use super::{access::Actor, access_members, accounts, activity_tasks, bind, consents};
use connectrpc::ConnectError;
use crm_activities::automation::QueuePurposeContactAction;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, d1::D1PreparedStatement};

type Result<T> = std::result::Result<T, ConnectError>;

fn storage() -> ConnectError {
    ConnectError::unavailable("PURPOSE_CONTACT_STORAGE_UNAVAILABLE")
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("PURPOSE_CONTACT_INPUT_INVALID")
}
fn conflict() -> ConnectError {
    ConnectError::aborted("PURPOSE_CONTACT_VERSION_OR_POLICY_CONFLICT")
}
fn forbidden() -> ConnectError {
    ConnectError::permission_denied("PURPOSE_CONTACT_NOT_AUTHORIZED")
}
fn missing() -> ConnectError {
    ConnectError::not_found("PURPOSE_CONTACT_NOT_FOUND")
}
fn j(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    j(&value.to_string())
}
fn optional(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, j)
}
fn stmt(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<D1PreparedStatement> {
    bind(db, sql, values).map_err(|_| storage())
}
fn hash<T: Serialize>(value: &T) -> Result<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| invalid())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn id(value: &str) -> Result<()> {
    crm_module_sdk::RecordId::try_new(value).map_err(|_| invalid())?;
    if value.contains(['/', '\\', '%']) || value != value.trim() {
        return Err(invalid());
    }
    Ok(())
}
fn text(value: &str, max: usize) -> Result<()> {
    if value.is_empty()
        || value != value.trim()
        || value.chars().count() > max
        || value.chars().any(char::is_control)
    {
        return Err(invalid());
    }
    Ok(())
}
#[derive(Serialize)]
pub(super) struct Input {
    pub id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub account_id: String,
    pub purpose: String,
    pub subject: String,
    pub assignee_identity: String,
    pub due_at: i64,
}
impl Input {
    fn validate(&self) -> Result<()> {
        for value in [
            &self.id,
            &self.party_id,
            &self.contact_point_id,
            &self.account_id,
        ] {
            id(value)?;
        }
        text(&self.purpose, 128)?;
        text(&self.subject, 240)?;
        if self.due_at <= 0 {
            return Err(invalid());
        }
        Ok(())
    }
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}

#[derive(Deserialize)]
pub(super) struct Receipt {
    pub intent_id: String,
    pub version: String,
    pub request_id: String,
    command_digest: String,
}
impl Receipt {
    pub fn resource_version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| storage())
    }
    fn check(self, digest: &str) -> Result<Self> {
        if self.command_digest == digest {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    stmt(db,"SELECT intent_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_purpose_contact_events WHERE tenant=? AND idem_key=?",
        &[j(tenant),j(key)])?.first::<Receipt>(None).await.map_err(|_|storage())
}

async fn admin(db: &D1Database, actor: &Actor) -> Result<i64> {
    let member = access_members::get(db, &actor.tenant, &actor.identity)
        .await
        .map_err(|_| storage())?
        .ok_or_else(forbidden)?;
    if actor.role != "admin"
        || member.role != "admin"
        || member.active != 1
        || actor.identity.starts_with("service:")
    {
        return Err(forbidden());
    }
    Ok(member.version)
}

/// Read-only compare token for the existing typed grant decision. SQL does
/// not decide consent. It rejects a write if any input revision or validity
/// boundary changed while Rust evaluated the original Consent owner.
pub(super) fn grant_revision_sql(
    tenant: &str,
    account: &str,
    party: &str,
    contact: &str,
) -> String {
    let now = "(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)";
    format!(
        "json_array(\
         (SELECT CAST(version AS TEXT) FROM crm_account_records WHERE tenant={tenant} AND id={account}),\
         (SELECT CAST(version AS TEXT) FROM crm_party_records WHERE tenant={tenant} AND id={party}),\
         (SELECT json_array(CAST(version AS TEXT),\
          json_extract(state,'$.valid_from_unix_nanos')<={now},\
          json_extract(state,'$.valid_until_unix_nanos')<={now})\
          FROM crm_contact_point_records WHERE tenant={tenant} AND id={contact} AND party_id={party}),\
         (SELECT json_group_array(json_array(id,CAST(version AS TEXT),\
          json_extract(state,'$.effective_from_unix_nanos')<={now},\
          json_extract(state,'$.expires_at_unix_nanos')<={now},\
          json_extract(state,'$.withdrawn_at_unix_nanos')<={now}))\
          FROM (SELECT id,version,state FROM crm_consent_records WHERE tenant={tenant} AND party_id={party} ORDER BY id)),\
         (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM\
          (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant={tenant} AND party_id={party} ORDER BY id)))"
    )
}

pub(super) async fn grant_revision(
    db: &D1Database,
    tenant: &str,
    account: &str,
    party: &str,
    contact: &str,
) -> Result<String> {
    let sql = format!(
        "SELECT {} AS revision",
        grant_revision_sql("?1", "?2", "?3", "?4")
    );
    stmt(db, &sql, &[j(tenant), j(account), j(party), j(contact)])?
        .first::<String>(Some("revision"))
        .await
        .map_err(|_| storage())?
        .ok_or_else(storage)
}

pub(super) async fn grant(db: &D1Database, tenant: &str, input: &Input) -> Result<bool> {
    let Some(account) = accounts::load(db, tenant, &input.account_id)
        .await
        .map_err(|_| storage())?
    else {
        return Ok(false);
    };
    if account.status() != crm_customer_accounts::AccountStatus::Active
        || !account
            .party_associations()
            .iter()
            .any(|a| a.party().as_str() == input.party_id)
    {
        return Ok(false);
    }
    let outcome = consents::evaluate_typed(
        consents::ScopeInput {
            party_id: input.party_id.clone(),
            contact_point_id: Some(input.contact_point_id.clone()),
            purpose: input.purpose.clone(),
            channel: consents::ChannelInput::Email,
        },
        db,
        tenant,
    )
    .await
    .map_err(|_| storage())?;
    Ok(outcome.is_ok_and(|decision| decision.permits_proactive()))
}

pub(super) async fn queue(db: &D1Database, op: &Mutation<'_>, input: Input) -> Result<Receipt> {
    input.validate()?;
    if input.id.starts_with("cadence-")
        || input.id.starts_with("automation-")
        || op.key.starts_with("automation-")
    {
        return Err(invalid());
    }
    let publisher_version = admin(db, op.actor).await?;
    let digest = hash(&("queue", &op.actor.identity, &input))?;
    if let Some(saved) = receipt(db, &op.actor.tenant, op.key).await? {
        return saved.check(&digest);
    }
    let assignee = access_members::email(&input.assignee_identity).map_err(|_| invalid())?;
    let member = access_members::get(db, &op.actor.tenant, &assignee)
        .await
        .map_err(|_| storage())?
        .filter(|m| m.active == 1)
        .ok_or_else(forbidden)?;
    let revision = grant_revision(
        db,
        &op.actor.tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    if !grant(db, &op.actor.tenant, &input).await? {
        return Err(forbidden());
    }
    let task_id = format!("purpose-contact-{}", hash(&(&op.actor.tenant, &input.id))?);
    let sql = format!(
        "INSERT INTO crm_purpose_contact_intents(tenant,id,party_id,contact_point_id,account_id,purpose,subject,assignee_identity,assignee_version,publisher_identity,publisher_version,task_id,due_at,next_check_at,state,version,outcome_code,actor_identity,request_id,idem_key,command_digest) SELECT ?,?,?,?,?,?,?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),CAST(? AS INTEGER),'queued',1,'',?,?,?,? WHERE {}=? ON CONFLICT(tenant,id) DO NOTHING",
        grant_revision_sql("?1", "?5", "?3", "?4")
    );
    let result = stmt(
        db,
        &sql,
        &[
            j(&op.actor.tenant),
            j(&input.id),
            j(&input.party_id),
            j(&input.contact_point_id),
            j(&input.account_id),
            j(&input.purpose),
            j(&input.subject),
            j(&assignee),
            number(member.version),
            j(&op.actor.identity),
            number(publisher_version),
            j(&task_id),
            number(input.due_at),
            number(input.due_at),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            j(&revision),
        ],
    )?
    .run()
    .await;
    confirm(db, &op.actor.tenant, op.key, &digest, result.is_ok()).await
}
fn workflow_input(target: &QueuePurposeContactAction, key: &str, due_at: i64) -> Result<Input> {
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let input = Input {
        id: key.to_owned(),
        party_id: target.party_id.clone(),
        contact_point_id: target.contact_point_id.clone(),
        account_id: target.account_id.clone(),
        purpose: target.purpose.clone(),
        subject: target.subject.clone(),
        assignee_identity: target.assignee_identity.clone(),
        due_at,
    };
    input.validate()?;
    Ok(input)
}

async fn validate_workflow_input(
    db: &D1Database,
    tenant: &str,
    input: &Input,
    assignee_version: i64,
) -> Result<String> {
    let identity = access_members::email(&input.assignee_identity).map_err(|_| invalid())?;
    if identity != input.assignee_identity {
        return Err(invalid());
    }
    let member = access_members::get(db, tenant, &identity)
        .await
        .map_err(|_| storage())?
        .filter(|m| m.active == 1 && m.version == assignee_version)
        .ok_or_else(forbidden)?;
    if member.role != "admin" && member.role != "viewer" {
        return Err(forbidden());
    }
    let revision = grant_revision(
        db,
        tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    if !grant(db, tenant, input).await? {
        return Err(forbidden());
    }
    Ok(revision)
}

pub(super) async fn validate_workflow_target(
    db: &D1Database,
    tenant: &str,
    target: &QueuePurposeContactAction,
) -> Result<()> {
    let input = workflow_input(target, "automation-preview", 1)?;
    validate_workflow_input(db, tenant, &input, target.assignee_version).await?;
    Ok(())
}

/// Queue exactly the pinned contact preparation under a live Workflow
/// admission. Its own scheduler still rechecks consent before creating a Task.
pub(super) async fn queue_workflow(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<Receipt> {
    #[derive(Deserialize)]
    struct Pinned {
        intent_json: String,
        publisher_identity: String,
        publisher_version: String,
        schedule_millis: String,
    }
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        queue_purpose_contact: QueuePurposeContactAction,
    }
    let pinned = stmt(
        db,
        "SELECT i.intent_json,v.actor publisher_identity,CAST(v.publisher_member_version AS TEXT) publisher_version,CAST(a.source_schedule_millis AS TEXT) schedule_millis FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='queue_purpose_contact' AND i.capability_version=2 AND a.source_schedule_millis>0 AND a.manual_initiator_version=0",
        &[j(tenant), j(key)],
    )?
    .first::<Pinned>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(forbidden)?;
    let intent: Intent = serde_json::from_str(&pinned.intent_json).map_err(|_| storage())?;
    let target = intent.queue_purpose_contact;
    if !key.starts_with("automation-")
        || intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != target.account_id
    {
        return Err(forbidden());
    }
    let due_at = pinned
        .schedule_millis
        .parse::<i64>()
        .ok()
        .and_then(|millis| millis.checked_mul(1_000_000))
        .ok_or_else(invalid)?;
    let publisher_version = pinned
        .publisher_version
        .parse::<i64>()
        .map_err(|_| storage())?;
    let input = workflow_input(&target, key, due_at)?;
    let digest = hash(&(
        "workflow_queue",
        &target,
        due_at,
        &pinned.publisher_identity,
        publisher_version,
    ))?;
    if let Some(saved) = receipt(db, tenant, key).await? {
        return saved.check(&digest);
    }
    let revision = validate_workflow_input(db, tenant, &input, target.assignee_version).await?;
    let task_id = format!("purpose-contact-{}", hash(&(tenant, key))?);
    let sql = format!(
        "INSERT INTO crm_purpose_contact_intents(tenant,id,party_id,contact_point_id,account_id,purpose,subject,assignee_identity,assignee_version,publisher_identity,publisher_version,task_id,due_at,next_check_at,state,version,outcome_code,actor_identity,request_id,idem_key,command_digest) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,CAST(?9 AS INTEGER),?10,CAST(?11 AS INTEGER),?12,CAST(?13 AS INTEGER),CAST(?13 AS INTEGER),'queued',1,'','service:crm-automation',?14,?2,?15 WHERE {}=?16 AND EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission l WHERE l.tenant=?1 AND l.effect_key=?2 AND l.actor='service:crm-automation' AND l.request_id=?14 AND l.action_kind='queue_purpose_contact' AND l.source_schedule_millis>0) ON CONFLICT(tenant,id) DO NOTHING",
        grant_revision_sql("?1", "?5", "?3", "?4")
    );
    let result = stmt(
        db,
        &sql,
        &[
            j(tenant),
            j(key),
            j(&input.party_id),
            j(&input.contact_point_id),
            j(&input.account_id),
            j(&input.purpose),
            j(&input.subject),
            j(&input.assignee_identity),
            number(target.assignee_version),
            j(&pinned.publisher_identity),
            number(publisher_version),
            j(&task_id),
            number(due_at),
            j(trace),
            j(&digest),
            j(&revision),
        ],
    )?
    .run()
    .await;
    confirm(db, tenant, key, &digest, result.is_ok()).await
}

/// Scheduled internal seam: no synthesized human Actor. SQL binds the
/// original publisher and assignee versions to the claimed enrollment.
pub(super) struct CadenceAuthority<'a> {
    pub tenant: &'a str,
    pub enrollment_id: &'a str,
    pub publisher: &'a str,
    pub publisher_version: i64,
    pub assignee_version: i64,
}
pub(super) async fn queue_cadence(
    db: &D1Database,
    authority: CadenceAuthority<'_>,
    input: Input,
) -> Result<Receipt> {
    input.validate()?;
    if !input.id.starts_with("cadence-") {
        return Err(invalid());
    }
    let digest = hash(&("cadence", authority.enrollment_id, &input))?;
    if let Some(saved) = receipt(db, authority.tenant, &input.id).await? {
        return saved.check(&digest);
    }
    let revision = grant_revision(
        db,
        authority.tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    if !grant(db, authority.tenant, &input).await? {
        return Err(forbidden());
    }
    let task_id = format!("purpose-contact-{}", hash(&(authority.tenant, &input.id))?);
    let trace = super::native_request_id().map_err(|_| storage())?;
    let sql = format!(
        "INSERT INTO crm_purpose_contact_intents(tenant,id,party_id,contact_point_id,account_id,purpose,subject,assignee_identity,assignee_version,publisher_identity,publisher_version,task_id,cadence_enrollment_id,due_at,next_check_at,state,version,outcome_code,actor_identity,request_id,idem_key,command_digest ) SELECT ?,?,?,?,?,?,?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),'queued',1,'','service:crm-automation',?,?,? WHERE {}=? ON CONFLICT(tenant,id) DO NOTHING",
        grant_revision_sql("?1", "?5", "?3", "?4")
    );
    let result = stmt(
        db,
        &sql,
        &[
            j(authority.tenant),
            j(&input.id),
            j(&input.party_id),
            j(&input.contact_point_id),
            j(&input.account_id),
            j(&input.purpose),
            j(&input.subject),
            j(&input.assignee_identity),
            number(authority.assignee_version),
            j(authority.publisher),
            number(authority.publisher_version),
            j(&task_id),
            j(authority.enrollment_id),
            number(input.due_at),
            number(input.due_at),
            j(&trace),
            j(&input.id),
            j(&digest),
            j(&revision),
        ],
    )?
    .run()
    .await;
    confirm(db, authority.tenant, &input.id, &digest, result.is_ok()).await
}
pub(super) async fn find_cadence(
    db: &D1Database,
    tenant: &str,
    enrollment_id: &str,
    operation: &str,
) -> Result<Option<Row>> {
    stmt(db,&format!("SELECT {ROW} FROM crm_purpose_contact_intents WHERE tenant=? AND id=? AND cadence_enrollment_id=?"),
        &[j(tenant),j(operation),j(enrollment_id)])?.first::<Row>(None).await.map_err(|_|storage())
}

async fn confirm(
    db: &D1Database,
    tenant: &str,
    key: &str,
    digest: &str,
    known: bool,
) -> Result<Receipt> {
    if let Some(saved) = receipt(db, tenant, key).await? {
        return saved.check(digest);
    }
    if known {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "PURPOSE_CONTACT_WRITE_UNCONFIRMED",
        ))
    }
}
#[derive(Deserialize)]
pub(super) struct Row {
    pub tenant: String,
    pub id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub purpose: String,
    pub subject: String,
    pub assignee_identity: String,
    pub due_at: String,
    pub state: String,
    pub version: String,
    pub outcome_code: String,
    pub task_id: String,
    pub task_request_id: Option<String>,
    notification_acknowledged: i64,
}
impl Row {
    pub fn notification_acknowledged(&self) -> bool {
        self.notification_acknowledged == 1
    }

    pub fn resource_version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| storage())
    }
    pub fn due(&self) -> Result<i64> {
        self.due_at.parse().map_err(|_| storage())
    }
    fn input(&self) -> Result<Input> {
        Ok(Input {
            id: self.id.clone(),
            party_id: self.party_id.clone(),
            contact_point_id: self.contact_point_id.clone(),
            account_id: self.account_id.clone(),
            purpose: self.purpose.clone(),
            subject: self.subject.clone(),
            assignee_identity: self.assignee_identity.clone(),
            due_at: self.due()?,
        })
    }
}
const ROW: &str = "tenant,id,party_id,contact_point_id,account_id,purpose,subject,assignee_identity,CAST(due_at AS TEXT) due_at,state,CAST(version AS TEXT) version,outcome_code,task_id,task_request_id,CAST(EXISTS(SELECT 1 FROM crm_purpose_contact_events n WHERE n.tenant=crm_purpose_contact_intents.tenant AND n.intent_id=crm_purpose_contact_intents.id AND n.outcome_code='NOTIFICATION_ACKNOWLEDGED') AS INTEGER) notification_acknowledged,(SELECT e.deal_id FROM crm_sales_cadence_enrollments e WHERE e.tenant=crm_purpose_contact_intents.tenant AND e.id=crm_purpose_contact_intents.cadence_enrollment_id) AS deal_id";
pub(super) async fn get(db: &D1Database, tenant: &str, intent_id: &str) -> Result<Row> {
    id(intent_id)?;
    stmt(
        db,
        &format!("SELECT {ROW} FROM crm_purpose_contact_intents WHERE tenant=? AND id=?"),
        &[j(tenant), j(intent_id)],
    )?
    .first::<Row>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(missing)
}
/// Resolve the original prepared Task, never a queued intent or a guessed
/// task ID. Its immutable effect and Task receipt must agree.
pub(super) async fn prepared_by_task(
    db: &D1Database,
    tenant: &str,
    task_id: &str,
) -> Result<Option<(Row, bool)>> {
    id(task_id)?;
    let row = stmt(
        db,
        &format!("SELECT {ROW} FROM crm_purpose_contact_intents WHERE tenant=? AND task_id=? AND state='completed'"),
        &[j(tenant), j(task_id)],
    )?
    .first::<Row>(None)
    .await
    .map_err(|_| storage())?;
    let Some(row) = row else {
        return Ok(None);
    };
    let granted = prepared_grant(db, &row).await?;
    Ok(Some((row, granted)))
}

async fn prepared_grant(db: &D1Database, row: &Row) -> Result<bool> {
    let tenant = row.tenant.as_str();
    let original = effect(db, row).await?;
    if original.is_none() || original != row.task_request_id {
        return Err(storage());
    }
    let input = row.input()?;
    let before = grant_revision(
        db,
        tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    let granted = grant(db, tenant, &input).await?;
    let after = grant_revision(
        db,
        tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    if before != after {
        return Err(conflict());
    }
    Ok(granted)
}

const OPEN_RECIPIENT_TASK: &str = "EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=crm_purpose_contact_intents.tenant AND t.id=crm_purpose_contact_intents.task_id AND t.account_id=crm_purpose_contact_intents.account_id AND json_extract(t.state,'$.status')='open' AND json_extract(t.state,'$.owner.actor_id')=crm_purpose_contact_intents.assignee_identity)";

/// Record the original signed recipient's acknowledgement using the existing
/// intent/event ledger. This does not complete the Task or send a message.
pub(super) async fn acknowledge_notification(
    db: &D1Database,
    op: &Mutation<'_>,
    intent_id: &str,
    expected: i64,
) -> Result<Receipt> {
    let actor = op.actor;
    let member = access_members::get(db, &actor.tenant, &actor.identity)
        .await
        .map_err(|_| storage())?
        .filter(|m| {
            m.active == 1
                && m.role == actor.role
                && matches!(m.role.as_str(), "admin" | "viewer")
                && !actor.identity.starts_with("service:")
        })
        .ok_or_else(forbidden)?;
    let row = get(db, &actor.tenant, intent_id).await?;
    if row.assignee_identity != actor.identity {
        return Err(forbidden());
    }
    let digest = hash(&(
        "notification_acknowledged",
        intent_id,
        expected,
        &actor.identity,
    ))?;
    if let Some(saved) = receipt(db, &actor.tenant, op.key).await? {
        return saved.check(&digest);
    }
    if row.state != "completed"
        || row.resource_version()? != expected
        || row.notification_acknowledged()
    {
        return Err(conflict());
    }
    let revision = grant_revision(
        db,
        &actor.tenant,
        &row.account_id,
        &row.party_id,
        &row.contact_point_id,
    )
    .await?;
    if !prepared_grant(db, &row).await? {
        return Err(forbidden());
    }
    let sql = format!(
        "UPDATE crm_purpose_contact_intents SET version=version+1,actor_identity=?4,request_id=?5,idem_key=?6,command_digest=?7 WHERE tenant=?1 AND id=?2 AND version=CAST(?3 AS INTEGER) AND state='completed' AND assignee_identity=?4 AND {OPEN_RECIPIENT_TASK} AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_events n WHERE n.tenant=?1 AND n.intent_id=?2 AND n.outcome_code='NOTIFICATION_ACKNOWLEDGED') AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?1 AND u.email=?4 AND u.active=1 AND u.role=?8 AND u.version=CAST(?9 AS INTEGER)) AND {}=?10",
        grant_revision_sql(
            "crm_purpose_contact_intents.tenant",
            "crm_purpose_contact_intents.account_id",
            "crm_purpose_contact_intents.party_id",
            "crm_purpose_contact_intents.contact_point_id",
        )
    );
    let result = stmt(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(intent_id),
            number(expected),
            j(&actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            j(&actor.role),
            number(member.version),
            j(&revision),
        ],
    )?
    .run()
    .await;
    confirm(db, &actor.tenant, op.key, &digest, result.is_ok()).await
}

/// The recipient is the signed human, not a caller-selected identity.
/// Candidate selection uses the original Task and Communications owners.
/// The current grant is re-evaluated before any notification is returned.
pub(super) async fn personal_prepared(
    db: &D1Database,
    actor: &Actor,
    cursor: &str,
    size: u32,
) -> Result<(Vec<Row>, String)> {
    if !(1..=25).contains(&size) || cursor.len() > 180 {
        return Err(invalid());
    }
    let member = access_members::get(db, &actor.tenant, &actor.identity)
        .await
        .map_err(|_| storage())?
        .filter(|m| {
            m.active == 1
                && m.role == actor.role
                && matches!(m.role.as_str(), "admin" | "viewer")
                && !actor.identity.starts_with("service:")
        })
        .ok_or_else(forbidden)?;
    let task_condition = OPEN_RECIPIENT_TASK;
    let sql = format!(
        "SELECT {ROW} FROM crm_purpose_contact_intents WHERE tenant=? AND id>? AND assignee_identity=? AND state='completed' AND {task_condition} ORDER BY id LIMIT ?"
    );
    let mut rows = stmt(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(cursor),
            j(&actor.identity),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Row>()
    .map_err(|_| storage())?;
    let more = rows.len() > size as usize;
    rows.truncate(size as usize);
    let next = if more {
        rows.last().map(|row| row.id.clone()).unwrap_or_default()
    } else {
        String::new()
    };
    let mut visible = Vec::with_capacity(rows.len());
    for row in rows {
        if prepared_grant(db, &row).await? {
            let still_open = stmt(
                db,
                &format!("SELECT COUNT(*) AS n FROM crm_purpose_contact_intents WHERE tenant=? AND id=? AND {task_condition}"),
                &[j(&actor.tenant), j(&row.id)],
            )?
            .first::<i64>(Some("n"))
            .await
            .map_err(|_| storage())?;
            if still_open == Some(1) {
                visible.push(row);
            }
        }
    }
    let current = access_members::get(db, &actor.tenant, &actor.identity)
        .await
        .map_err(|_| storage())?
        .filter(|m| m.active == 1 && m.version == member.version && m.role == member.role);
    if current.is_none() {
        return Err(forbidden());
    }
    Ok((visible, next))
}

pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    party: Option<&str>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<Row>, String)> {
    if !(1..=100).contains(&size) || cursor.len() > 180 {
        return Err(invalid());
    }
    if let Some(party) = party {
        id(party)?;
    }
    let mut rows=stmt(db,&format!("SELECT {ROW} FROM crm_purpose_contact_intents WHERE tenant=?1 AND id>?2 AND (?3 IS NULL OR party_id=?3) ORDER BY id LIMIT ?4"),
        &[j(tenant),j(cursor),optional(party),JsValue::from_f64(f64::from(size+1))])?.all().await.map_err(|_|storage())?.results::<Row>().map_err(|_|storage())?;
    let more = rows.len() > size as usize;
    rows.truncate(size as usize);
    let next = if more {
        rows.last().map(|row| row.id.clone()).unwrap_or_default()
    } else {
        String::new()
    };
    Ok((rows, next))
}
struct Transition<'a> {
    state: &'a str,
    code: &'a str,
    revision: Option<&'a str>,
    task_request_id: Option<&'a str>,
    next_check_at: i64,
    actor: &'a str,
    key: &'a str,
    request_id: &'a str,
    digest: &'a str,
}
async fn transition(db: &D1Database, row: &Row, change: Transition<'_>) -> Result<Receipt> {
    let result=stmt(db,"UPDATE crm_purpose_contact_intents SET state=?,outcome_code=?,policy_revision=?,task_request_id=?,next_check_at=CAST(? AS INTEGER),actor_identity=?,request_id=?,idem_key=?,command_digest=?,version=version+1 WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND state IN ('queued','claimed') AND (?<>'CRITICAL_SERVICE' OR EXISTS(SELECT 1 FROM crm_sales_cadence_safety s WHERE s.tenant=crm_purpose_contact_intents.tenant AND s.id=crm_purpose_contact_intents.cadence_enrollment_id AND s.critical_service=1))",
        &[j(change.state),j(change.code),optional(change.revision),optional(change.task_request_id),number(change.next_check_at),j(change.actor),j(change.request_id),j(change.key),j(change.digest),j(&row.tenant),j(&row.id),j(&row.version),j(change.code)])?.run().await;
    confirm(db, &row.tenant, change.key, change.digest, result.is_ok()).await
}
pub(super) async fn cancel(
    db: &D1Database,
    op: &Mutation<'_>,
    intent_id: &str,
    expected: i64,
) -> Result<Receipt> {
    admin(db, op.actor).await?;
    let digest = hash(&("cancel", intent_id, expected, &op.actor.identity))?;
    if let Some(saved) = receipt(db, &op.actor.tenant, op.key).await? {
        return saved.check(&digest);
    }
    let row = get(db, &op.actor.tenant, intent_id).await?;
    if row.resource_version()? != expected || !matches!(row.state.as_str(), "queued" | "claimed") {
        return Err(conflict());
    }
    transition(
        db,
        &row,
        Transition {
            state: "cancelled",
            code: "CANCELLED",
            revision: None,
            task_request_id: None,
            next_check_at: row.due()?,
            actor: &op.actor.identity,
            key: op.key,
            request_id: op.request_id,
            digest: &digest,
        },
    )
    .await
}
#[derive(Deserialize, PartialEq, Eq)]
struct Policy {
    revision: String,
    authority: i64,
    campaign_gate: String,
    critical_service: i64,
}
async fn policy(db: &D1Database, row: &Row) -> Result<Policy> {
    stmt(
        db,
        "SELECT p.revision,p.authority,p.campaign_gate,COALESCE(s.critical_service,0) critical_service FROM crm_purpose_contact_policy p JOIN crm_purpose_contact_intents i ON i.tenant=p.tenant AND i.id=p.id LEFT JOIN crm_sales_cadence_safety s ON s.tenant=i.tenant AND s.id=i.cadence_enrollment_id WHERE p.tenant=? AND p.id=?",
        &[j(&row.tenant), j(&row.id)],
    )?
    .first::<Policy>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(storage)
}
async fn effect(db: &D1Database, row: &Row) -> Result<Option<String>> {
    stmt(db,"SELECT e.task_request_id FROM crm_purpose_contact_effects e JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE e.tenant=? AND e.intent_id=? AND e.task_id=? AND e.party_id=?",
        &[j(&row.tenant),j(&row.id),j(&row.task_id),j(&row.party_id)])?.first::<String>(Some("task_request_id")).await.map_err(|_|storage())
}
const SYSTEM: &str = super::activity_automation::AUTOMATION_ACTOR;
async fn system_transition(
    db: &D1Database,
    row: &Row,
    change: SystemChange<'_>,
) -> Result<Receipt> {
    let key = format!(
        "purpose-contact-event-{}",
        hash(&(&row.tenant, &row.id, &row.version, change.state))?
    );
    let trace = super::native_request_id().map_err(|_| storage())?;
    let digest = hash(&(
        &key,
        change.code,
        change.revision,
        change.task_request_id,
        change.next_check_at,
    ))?;
    transition(
        db,
        row,
        Transition {
            state: change.state,
            code: change.code,
            revision: change.revision,
            task_request_id: change.task_request_id,
            next_check_at: change.next_check_at,
            actor: SYSTEM,
            key: &key,
            request_id: &trace,
            digest: &digest,
        },
    )
    .await
}
struct SystemChange<'a> {
    state: &'a str,
    code: &'a str,
    revision: Option<&'a str>,
    task_request_id: Option<&'a str>,
    next_check_at: i64,
}
async fn completed(db: &D1Database, row: &Row, request: &str) -> Result<()> {
    system_transition(
        db,
        row,
        SystemChange {
            state: "completed",
            code: "TASK_PREPARED",
            revision: None,
            task_request_id: Some(request),
            next_check_at: row.due()?,
        },
    )
    .await?;
    Ok(())
}
async fn dispatch_one(db: &D1Database, row: Row, now: i64) -> Result<()> {
    if let Some(request) = effect(db, &row).await? {
        return completed(db, &row, &request).await;
    }
    let before = policy(db, &row).await?;
    let granted = grant(db, &row.tenant, &row.input()?).await?;
    if before.campaign_gate == "paused" && granted && before.critical_service == 0 {
        system_transition(
            db,
            &row,
            SystemChange {
                state: "queued",
                code: "CAMPAIGN_PAUSED",
                revision: None,
                task_request_id: None,
                next_check_at: now.saturating_add(300_000_000_000),
            },
        )
        .await?;
        return Ok(());
    }
    let eligible = before.authority == 1 && granted;
    let restriction = if eligible {
        match super::communication_preferences::check_proactive_email(
            db,
            &row.tenant,
            &row.party_id,
        )
        .await
        {
            Ok(()) => None,
            Err(super::communication_preferences::SupportError::Blocked(code)) => Some(code),
            Err(super::communication_preferences::SupportError::Storage) => return Err(storage()),
        }
    } else {
        None
    };
    if policy(db, &row).await? != before {
        return Err(conflict());
    }
    if !eligible || restriction == Some("COMMUNICATIONS_PREFERENCE_CHANNEL_AVOIDED") {
        system_transition(
            db,
            &row,
            SystemChange {
                state: "denied",
                code: if before.critical_service == 1 {
                    "CRITICAL_SERVICE"
                } else if before.authority != 1 {
                    "AUTHORITY_REVOKED"
                } else if !eligible {
                    "CONSENT_DENIED"
                } else {
                    "CHANNEL_AVOIDED"
                },
                revision: Some(&before.revision),
                task_request_id: None,
                next_check_at: row.due()?,
            },
        )
        .await?;
        return Ok(());
    }
    if let Some(code) = restriction {
        system_transition(
            db,
            &row,
            SystemChange {
                state: "queued",
                code,
                revision: None,
                task_request_id: None,
                next_check_at: now.saturating_add(300_000_000_000),
            },
        )
        .await?;
        return Ok(());
    }
    let saved = system_transition(
        db,
        &row,
        SystemChange {
            state: "claimed",
            code: "",
            revision: Some(&before.revision),
            task_request_id: None,
            next_check_at: row.due()?,
        },
    )
    .await?;
    let current = get(db, &row.tenant, &row.id).await?;
    if current.resource_version()? != saved.resource_version()? || current.state != "claimed" {
        return Err(conflict());
    }
    let due_at_unix_nanos = Some(row.due()?);
    let task = activity_tasks::CreateInput {
        id: row.task_id.clone(),
        subject: row.subject,
        description: None,
        account_id: row.account_id,
        deal_id: row.deal_id,
        assignee_email: Some(row.assignee_identity),
        owner_team_id: None,
        priority: activity_tasks::Priority::Normal,
        due_at_unix_nanos,
        reminder_at_unix_nanos: None,
    };
    let trace = super::native_request_id().map_err(|_| storage())?;
    // The D1 trigger checks the exact live policy again in the original Task
    // INSERT. A lost response leaves the claim and immutable Task receipt.
    let _ = activity_tasks::create_automation_typed(
        task,
        &row.task_id,
        db,
        &row.tenant,
        SYSTEM,
        &trace,
    )
    .await;
    if let Some(request) = effect(db, &current).await? {
        completed(db, &current, &request).await
    } else {
        Err(ConnectError::unavailable(
            "PURPOSE_CONTACT_TASK_UNCONFIRMED",
        ))
    }
}
pub(super) async fn dispatch(db: &D1Database, now: i64) -> Result<(u32, u32)> {
    // A queued owner receipt can precede the Workflow confirmation if its
    // response is lost. Reconcile any already recorded Task, but do not
    // prepare a new contact while the still-authorized run is pending.
    // Cancelled/revoked/failed runs remain selectable for terminal denial.
    let rows = stmt(
        db,
        &format!(
            "SELECT {ROW} FROM crm_purpose_contact_intents WHERE state IN ('queued','claimed') AND next_check_at<=CAST(? AS INTEGER) AND (EXISTS(SELECT 1 FROM crm_purpose_contact_effects e WHERE e.tenant=crm_purpose_contact_intents.tenant AND e.intent_id=crm_purpose_contact_intents.id) OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents a JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq JOIN crm_activity_automation_rule_authority v ON v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.rule_version JOIN crm_activity_automation_execution_version e ON e.tenant=r.tenant AND e.rule_id=r.rule_id AND e.version=r.rule_version WHERE a.tenant=crm_purpose_contact_intents.tenant AND a.effect_key=crm_purpose_contact_intents.id AND a.action_kind='queue_purpose_contact' AND r.status='pending' AND r.cancel_request_id IS NULL AND r.source_stale=0)) ORDER BY next_check_at,tenant,id LIMIT 50"
        ),
        &[number(now)],
    )?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Row>()
    .map_err(|_| storage())?;
    let mut processed = 0;
    let mut failed = 0;
    for row in rows {
        match dispatch_one(db, row, now).await {
            Ok(()) => processed += 1,
            Err(error) => {
                // Log only the Connect classification, never customer data.
                worker::console_error!("CRM_PURPOSE_CONTACT_ROW_FAILED: {}", error.code.as_str());
                failed += 1;
            }
        }
    }
    Ok((processed, failed))
}
