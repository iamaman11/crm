//! Web Chat replies remain local intents until the mapped adapter supplies
//! provider evidence. This module never executes an HTTP transport.
use super::*;
use crm_communications::{ExternalEffectState, ProviderReceiptId};
use crm_contact_points::{ContactPointKind, ContactPointStatus};

#[derive(Deserialize)]
pub(crate) struct Grant {
    pub employee_identity: String,
    enabled: i64,
    version: String,
}
impl Grant {
    pub fn enabled(&self) -> bool {
        self.enabled == 1
    }
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
}

pub(crate) async fn set_grant(
    env: &Env,
    op: &Mutation<'_>,
    source_id: &str,
    employee: &str,
    enabled: bool,
    expected: Option<i64>,
) -> Result<Receipt> {
    id(source_id)?;
    if employee.is_empty() || employee.len() > 254 || employee.starts_with("service:") {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    source(&db, op.actor, source_id).await?;
    let enabled = if enabled { "1" } else { "0" };
    let hash = digest(&[
        "reply_grant",
        source_id,
        employee,
        enabled,
        &expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    let stmt = if let Some(expected) = expected {
        statement(
            &db,
            "UPDATE crm_web_chat_reply_grants SET enabled=CAST(?1 AS INTEGER),version=version+1,\
            actor_identity=?2,request_id=?3,idem_key=?4,command_digest=?5 WHERE tenant=?6 AND source_id=?7 \
            AND employee_identity=?8 AND version=CAST(?9 AS INTEGER) AND enabled<>CAST(?1 AS INTEGER)",
            &[
                j(enabled),
                j(&op.actor.identity),
                j(op.request_id),
                j(op.key),
                j(&hash),
                j(&op.actor.tenant),
                j(source_id),
                j(employee),
                number(expected),
            ],
        )?
    } else {
        if enabled != "1" {
            return Err(Error::Invalid);
        }
        statement(
            &db,
            "INSERT INTO crm_web_chat_reply_grants(tenant,source_id,employee_identity,enabled,version,actor_identity,request_id,idem_key,command_digest) \
            SELECT ?1,?2,?3,1,1,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?1 \
            AND u.email=?3 AND u.active=1 AND u.email NOT LIKE 'service:%') ON CONFLICT DO NOTHING",
            &[
                j(&op.actor.tenant),
                j(source_id),
                j(employee),
                j(&op.actor.identity),
                j(op.request_id),
                j(op.key),
                j(&hash),
            ],
        )?
    };
    commit(&db, op, &hash, stmt).await
}

pub(crate) async fn list_grants(
    env: &Env,
    actor: &Actor,
    source_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Grant>> {
    let size = limit(size)?;
    if cursor.len() > 254 {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, actor).await?;
    source(&db, actor, source_id).await?;
    let rows=statement(&db,"SELECT g.employee_identity,g.enabled,CAST(g.version AS TEXT) version \
        FROM crm_web_chat_reply_grants g JOIN crm_users u ON u.tenant_id=g.tenant AND u.email=?2 AND u.active=1 \
        AND u.role='admin' AND u.email NOT LIKE 'service:%' WHERE g.tenant=?1 AND g.source_id=?3 AND g.employee_identity>?4 \
        ORDER BY g.employee_identity LIMIT ?5",
        &[j(&actor.tenant),j(&actor.identity),j(source_id),j(cursor),JsValue::from_f64(f64::from(size+1))])?
        .all().await.map_err(|_|Error::Storage)?.results::<Grant>().map_err(|_|Error::Storage)?;
    Ok(page(rows, size, |r| r.employee_identity.clone()))
}

fn endpoint(tenant: &str, source: &str, participant: &str) -> String {
    // Stable opaque endpoint avoids placing provider identifiers into the
    // normalized contact address. The original owner must verify it first.
    format!(
        "webchat:{}",
        telegram_messages::stable_id("participant", &[tenant, source, participant])
    )
}
pub(super) async fn verified_contact(
    db: &D1Database,
    tenant: &str,
    thread: &Thread,
    party: &str,
    contact: &str,
) -> Result<i64> {
    verified_participant_contact(
        db,
        tenant,
        &thread.source_id,
        &thread.participant_source_id,
        party,
        contact,
    )
    .await
}
pub(super) async fn verified_participant_contact(
    db: &D1Database,
    tenant: &str,
    source: &str,
    participant: &str,
    party: &str,
    contact: &str,
) -> Result<i64> {
    let point = crate::contact_points::load(db, tenant, contact)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)?;
    if point.party_ref().as_str() != party
        || point.kind() != ContactPointKind::Messaging
        || point.status() != ContactPointStatus::Active
        || !point.is_valid_at(now_nanos())
        || !point.verification().is_verified()
        || point.normalized_value() != endpoint(tenant, source, participant)
    {
        return Err(Error::Forbidden);
    }
    Ok(point.version())
}
pub(crate) async fn link_participant(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    party: &str,
    contact: &str,
    participant: Option<&str>,
    expected: i64,
) -> Result<Receipt> {
    id(thread_id)?;
    id(party)?;
    id(contact)?;
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let version = expected.to_string();
    let mut fields = vec![
        "link_participant",
        thread_id,
        party,
        contact,
        version.as_str(),
    ];
    if let Some(participant) = participant {
        ProviderParticipantId::try_new(participant).map_err(|_| Error::Invalid)?;
        fields.push(participant);
    }
    let hash = digest(&fields);
    let selected = thread(&db, op.actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    let participant = match (selected.group_conversation(), participant) {
        (true, Some(participant)) => {
            if statement(&db, "SELECT participant_source_id FROM crm_web_chat_events WHERE tenant=?1 AND source_id=?2 AND thread_id=?3 AND participant_source_id=?4 AND kind='visitor' LIMIT 1",
                &[j(&op.actor.tenant), j(&selected.source_id), j(thread_id), j(participant)])?
                .first::<String>(Some("participant_source_id")).await.map_err(|_| Error::Storage)?.is_none() {
                return Err(Error::Forbidden);
            }
            participant
        }
        (false, None) => selected.participant_source_id.as_str(),
        _ => return Err(Error::Forbidden),
    };
    if selected.version()? != expected || selected.party_id.is_some() {
        return Err(Error::Conflict);
    }
    let contact_version = verified_participant_contact(
        &db,
        &op.actor.tenant,
        &selected.source_id,
        participant,
        party,
        contact,
    )
    .await?;
    let stmt = statement(
        &db,
        "INSERT INTO crm_web_chat_participant_links(tenant,source_id,participant_source_id,thread_id,party_id,contact_point_id,\
         contact_version,base_version,actor_identity,request_id,idem_key,command_digest) \
         SELECT ?1,?2,?3,?4,?5,?6,CAST(?7 AS INTEGER),CAST(?8 AS INTEGER),?9,?10,?11,?12 \
         WHERE EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=?1 AND t.thread_id=?4 AND t.version=CAST(?8 AS INTEGER)) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(participant),
            j(thread_id),
            j(party),
            j(contact),
            number(contact_version),
            number(expected),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}

#[derive(Deserialize)]
struct Policy {
    revision: String,
    party_id: Option<String>,
    contact_point_id: Option<String>,
}
async fn policy_revision(
    db: &D1Database,
    tenant: &str,
    thread_id: &str,
    participant: Option<&str>,
) -> Result<Policy> {
    statement(db,"SELECT revision,party_id,contact_point_id FROM crm_web_chat_recipient_policy WHERE tenant=?1 AND thread_id=?2 AND participant_source_id IS ?3",
        &[j(tenant),j(thread_id),optional(participant)])?.first::<Policy>(None).await.map_err(|_|Error::Storage)?.ok_or(Error::Forbidden)
}
async fn support_policy(
    db: &D1Database,
    tenant: &str,
    selected: &Thread,
    participant: Option<&str>,
    proactive: bool,
) -> Result<String> {
    if selected.group_conversation() != participant.is_some() {
        return Err(Error::Forbidden);
    }
    let before = policy_revision(db, tenant, &selected.thread_id, participant).await?;
    if participant.is_none()
        && (before.party_id != selected.party_id
            || before.contact_point_id != selected.contact_point_id)
    {
        return Err(Error::Conflict);
    }
    match (&before.party_id, &before.contact_point_id) {
        (Some(party), Some(contact)) => {
            verified_participant_contact(
                db,
                tenant,
                &selected.source_id,
                participant.unwrap_or(&selected.participant_source_id),
                party,
                contact,
            )
            .await?;
            let decision = crate::consents::evaluate_typed(
                crate::consents::ScopeInput {
                    party_id: party.clone(),
                    contact_point_id: Some(contact.clone()),
                    purpose: "customer_support".to_owned(),
                    channel: crate::consents::ChannelInput::Messaging,
                },
                db,
                tenant,
            )
            .await
            .map_err(|_| Error::Storage)?
            .map_err(|_| Error::Forbidden)?;
            let permitted = if proactive {
                decision.permits_proactive()
            } else {
                decision.permits_inbound_support()
            };
            if !permitted {
                return Err(Error::Forbidden);
            }
            crate::communication_preferences::check_support(
                db,
                tenant,
                party,
                crate::communication_preferences::Channel::WebChat,
            )
            .await
            .map_err(|e| match e {
                crate::communication_preferences::SupportError::Blocked(code) => {
                    Error::PreferenceRestricted(code)
                }
                crate::communication_preferences::SupportError::Storage => Error::Storage,
            })?;
        }
        (None, None) if participant.is_none() && !proactive => {} // Original inbound support thread.
        _ => return Err(Error::Storage),
    }
    if before.revision
        != policy_revision(db, tenant, &selected.thread_id, participant)
            .await?
            .revision
    {
        return Err(Error::Conflict);
    }
    Ok(before.revision)
}
#[derive(Deserialize)]
struct Authority {
    source_version: String,
    grant_version: String,
    membership_version: String,
}
async fn authority(
    db: &D1Database,
    tenant: &str,
    thread_id: &str,
    employee: &str,
    participant: Option<&str>,
) -> Result<Authority> {
    statement(db,"SELECT CAST(s.version AS TEXT) source_version,CAST(g.version AS TEXT) grant_version,CAST(u.version AS TEXT) membership_version \
        FROM crm_web_chat_threads t JOIN crm_web_chat_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id \
        JOIN crm_web_chat_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=?2 \
        JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=g.employee_identity WHERE t.tenant=?1 AND t.thread_id=?3 \
        AND EXISTS(SELECT 1 FROM crm_web_chat_recipient_policy p WHERE p.tenant=t.tenant AND p.thread_id=t.thread_id AND p.participant_source_id IS ?4) AND t.handling='human' AND t.assigned_identity=?2 AND s.enabled=1 AND g.enabled=1 AND u.active=1 \
        AND u.email NOT LIKE 'service:%' AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.thread_id=t.thread_id AND e.kind='visitor')",
        &[j(tenant),j(employee),j(thread_id),optional(participant)])?.first::<Authority>(None).await.map_err(|_|Error::Storage)?.ok_or(Error::Forbidden)
}
pub(crate) async fn can_queue(env: &Env, actor: &Actor, selected: &Thread) -> Result<bool> {
    can_queue_for(env, actor, selected, None).await
}
pub(super) async fn can_queue_for(
    env: &Env,
    actor: &Actor,
    selected: &Thread,
    participant: Option<&str>,
) -> Result<bool> {
    if actor.identity.starts_with("service:")
        || selected.group_conversation() != participant.is_some()
    {
        return Ok(false);
    }
    let db = db(env)?;
    match authority(
        &db,
        &actor.tenant,
        &selected.thread_id,
        &actor.identity,
        participant,
    )
    .await
    {
        Ok(_) => {}
        Err(Error::Forbidden) => return Ok(false),
        Err(e) => return Err(e),
    }
    if statement(
        &db,
        "SELECT reply_id FROM crm_web_chat_replies WHERE tenant=? AND thread_id=? \
        AND state IN ('queued','started','unknown') LIMIT 1",
        &[j(&actor.tenant), j(&selected.thread_id)],
    )?
    .first::<String>(Some("reply_id"))
    .await
    .map_err(|_| Error::Storage)?
    .is_some()
    {
        return Ok(false);
    }
    match support_policy(&db, &actor.tenant, selected, participant, false).await {
        Ok(_) => Ok(true),
        Err(
            Error::Forbidden | Error::PreferenceRestricted(_) | Error::NotFound | Error::Conflict,
        ) => Ok(false),
        Err(e) => Err(e),
    }
}

pub(crate) async fn queue_reply(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    reply_id: &str,
    thread_version: i64,
    body: Zeroizing<String>,
    participant: Option<&str>,
) -> Result<Receipt> {
    id(reply_id)?;
    if op.actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    if reply_id.starts_with("automation-") || op.key.starts_with("automation-") {
        return Err(Error::Invalid);
    }
    if thread_version <= 0 || body.trim().is_empty() || body.chars().count() > 16000 {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    let selected = thread(&db, op.actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let version = thread_version.to_string();
    let mut fields = vec![
        "queue_reply",
        reply_id,
        thread_id,
        version.as_str(),
        &op.actor.identity,
        body.as_str(),
    ];
    if let Some(participant) = participant {
        ProviderParticipantId::try_new(participant).map_err(|_| Error::Invalid)?;
        fields.push(participant);
    }
    let hash =
        telegram_messages::web_chat_digest(env, &op.actor.tenant, &selected.source_id, &fields)
            .await
            .map_err(|_| Error::Storage)?;
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    if selected.group_conversation() != participant.is_some() {
        return Err(Error::Forbidden);
    }
    if selected.version()? != thread_version {
        return Err(Error::Conflict);
    }
    let grant = authority(
        &db,
        &op.actor.tenant,
        thread_id,
        &op.actor.identity,
        participant,
    )
    .await?;
    let policy = support_policy(&db, &op.actor.tenant, &selected, participant, false).await?;
    let (ciphertext, nonce, key_version) = telegram_messages::encrypt_web_chat_body(
        env,
        &op.actor.tenant,
        &selected.source_id,
        &format!("reply:{reply_id}"),
        body.as_str(),
    )
    .await
    .map_err(|_| Error::Storage)?;
    let stmt = statement(
        &db,
        "INSERT INTO crm_web_chat_replies(tenant,source_id,thread_id,reply_id,employee_identity,\
        source_version,grant_version,membership_version,thread_version,policy_revision,body_ciphertext,nonce,key_version,state,\
        version,queued_at,actor_identity,request_id,idem_key,command_digest,participant_source_id) VALUES(?1,?2,?3,?4,?5,\
        CAST(?6 AS INTEGER),CAST(?7 AS INTEGER),CAST(?8 AS INTEGER),CAST(?9 AS INTEGER),?10,?11,?12,?13,'queued',1,\
        CAST(?14 AS INTEGER),?5,?15,?16,?17,?18) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(thread_id),
            j(reply_id),
            j(&op.actor.identity),
            j(&grant.source_version),
            j(&grant.grant_version),
            j(&grant.membership_version),
            number(thread_version),
            j(&policy),
            js_sys::Uint8Array::from(ciphertext.as_slice())
                .buffer()
                .into(),
            js_sys::Uint8Array::from(nonce.as_slice()).buffer().into(),
            JsValue::from_f64(f64::from(key_version)),
            number(now_nanos()),
            j(op.request_id),
            j(op.key),
            j(&hash),
            optional(participant),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
type WorkflowTarget = crm_activities::automation::SendWebChatAction;

pub(crate) fn workflow_error(error: Error) -> connectrpc::ConnectError {
    use connectrpc::{ConnectError, ErrorCode};
    match error {
        Error::Invalid => ConnectError::invalid_argument("AUTOMATION_WEB_CHAT_INVALID"),
        Error::Forbidden => ConnectError::permission_denied("AUTOMATION_WEB_CHAT_NOT_AUTHORIZED"),
        Error::PreferenceRestricted(code) => ConnectError::permission_denied(code),
        Error::Conflict => ConnectError::new(ErrorCode::Aborted, "AUTOMATION_WEB_CHAT_CONFLICT"),
        Error::NotFound => ConnectError::not_found("AUTOMATION_WEB_CHAT_NOT_FOUND"),
        Error::Unconfirmed => ConnectError::unavailable("AUTOMATION_WEB_CHAT_UNCONFIRMED"),
        Error::Storage => ConnectError::unavailable("AUTOMATION_WEB_CHAT_STORAGE"),
    }
}

async fn workflow_body(
    db: &D1Database,
    tenant: &str,
    target: &WorkflowTarget,
) -> Result<Zeroizing<String>> {
    target.validate().map_err(|_| Error::Invalid)?;
    let account = crate::accounts::load(db, tenant, &target.account_id)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)?;
    if account.status() != crm_customer_accounts::AccountStatus::Active
        || !account
            .party_associations()
            .iter()
            .any(|a| a.party().as_str() == target.party_id)
    {
        return Err(Error::Forbidden);
    }
    let (mut templates, _) = crate::support_cases::reply_templates::list(
        db,
        tenant,
        Some(&target.template_id),
        false,
        "",
        1,
    )
    .await
    .map_err(|_| Error::Storage)?;
    let template = templates.pop().ok_or(Error::NotFound)?;
    if template.version != target.template_version
        || template.active != 1
        || !template.steps.is_empty()
        || template.body.trim().is_empty()
        || template.body.chars().count() > 16000
    {
        return Err(Error::Forbidden);
    }
    Ok(Zeroizing::new(template.body))
}

async fn workflow_coordinates(
    db: &D1Database,
    tenant: &str,
    target: &WorkflowTarget,
) -> Result<(Thread, Authority, String)> {
    let selected = thread_for_reader(db, tenant, &target.employee_identity, &target.thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    if selected.group_conversation()
        || selected.version()? != target.thread_version
        || selected.party_id.as_deref() != Some(target.party_id.as_str())
        || selected.contact_point_id.as_deref() != Some(target.contact_point_id.as_str())
    {
        return Err(Error::Forbidden);
    }
    let grant = authority(
        db,
        tenant,
        &target.thread_id,
        &target.employee_identity,
        None,
    )
    .await?;
    if grant.source_version != target.source_version.to_string()
        || grant.grant_version != target.grant_version.to_string()
        || grant.membership_version != target.membership_version.to_string()
    {
        return Err(Error::Forbidden);
    }
    let policy = support_policy(db, tenant, &selected, None, true).await?;
    Ok((selected, grant, policy))
}

pub(crate) async fn validate_workflow_target(
    db: &D1Database,
    tenant: &str,
    target: &WorkflowTarget,
) -> Result<()> {
    workflow_body(db, tenant, target).await?;
    workflow_coordinates(db, tenant, target).await?;
    Ok(())
}

#[derive(Deserialize)]
struct WorkflowIntent {
    account_id: String,
    resource_id: String,
    expected_resource_version: i64,
    send_web_chat: WorkflowTarget,
}
async fn workflow_intent(db: &D1Database, tenant: &str, key: &str) -> Result<WorkflowTarget> {
    let raw = statement(db,
        "SELECT i.intent_json FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='send_web_chat' AND i.capability_version=2 AND a.source_schedule_millis>0 AND a.manual_initiator_version=0",
        &[j(tenant),j(key)])?.first::<String>(Some("intent_json")).await
        .map_err(|_|Error::Storage)?.ok_or(Error::Forbidden)?;
    let intent: WorkflowIntent = serde_json::from_str(&raw).map_err(|_| Error::Storage)?;
    if !key.starts_with("automation-")
        || intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != intent.send_web_chat.account_id
    {
        return Err(Error::Forbidden);
    }
    Ok(intent.send_web_chat)
}
async fn workflow_receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    statement(db,
        "SELECT resource_id,original_request_id,command_digest,CAST(resource_version AS TEXT) version FROM crm_web_chat_receipts WHERE tenant=?1 AND idem_key=?2 AND resource_id=?2 AND operation='queue_reply' AND actor_identity='service:crm-automation' AND resource_version=1",
        &[j(tenant),j(key)])?.first::<Receipt>(None).await.map_err(|_|Error::Storage)
}

/// Queue the exact published action as the actual automation service. The
/// assigned employee is only the original authorization coordinate, never
/// a fabricated Actor. The provider adapter remains the transport owner.
pub(crate) async fn queue_workflow_reply(
    env: &Env,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<Receipt> {
    let db = db(env)?;
    let target = workflow_intent(&db, tenant, key).await?;
    let encoded = serde_json::to_string(&target).map_err(|_| Error::Storage)?;
    let hash = digest(&["workflow_reply_v1", tenant, key, &encoded]);
    if let Some(saved) = workflow_receipt(&db, tenant, key).await? {
        return saved.check(&hash);
    }
    let body = workflow_body(&db, tenant, &target).await?;
    let (selected, grant, policy) = workflow_coordinates(&db, tenant, &target).await?;
    let (ciphertext, nonce, key_version) = telegram_messages::encrypt_web_chat_body(
        env,
        tenant,
        &selected.source_id,
        &format!("reply:{key}"),
        body.as_str(),
    )
    .await
    .map_err(|_| Error::Storage)?;
    let stmt = statement(&db,
        "INSERT INTO crm_web_chat_replies(tenant,source_id,thread_id,reply_id,employee_identity,source_version,grant_version,membership_version,thread_version,policy_revision,body_ciphertext,nonce,key_version,state,version,queued_at,actor_identity,request_id,idem_key,command_digest,participant_source_id)
         SELECT ?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),CAST(?7 AS INTEGER),CAST(?8 AS INTEGER),CAST(?9 AS INTEGER),?10,?11,?12,?13,'queued',1,CAST(?14 AS INTEGER),'service:crm-automation',?15,?4,?16,NULL
         WHERE EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission l WHERE l.tenant=?1 AND l.effect_key=?4 AND l.request_id=?15 AND l.actor='service:crm-automation' AND l.action_kind='send_web_chat' AND l.source_schedule_millis>0) ON CONFLICT DO NOTHING",
        &[j(tenant),j(&selected.source_id),j(&selected.thread_id),j(key),j(&target.employee_identity),
          j(&grant.source_version),j(&grant.grant_version),j(&grant.membership_version),number(target.thread_version),
          j(&policy),js_sys::Uint8Array::from(ciphertext.as_slice()).buffer().into(),
          js_sys::Uint8Array::from(nonce.as_slice()).buffer().into(),JsValue::from_f64(f64::from(key_version)),
          number(now_nanos()),j(trace),j(&hash)])?;
    let outcome = stmt.run().await;
    if let Some(saved) = workflow_receipt(&db, tenant, key)
        .await
        .map_err(|_| Error::Unconfirmed)?
    {
        return saved.check(&hash);
    }
    match outcome {
        Ok(_) => Err(Error::Conflict),
        Err(_) => Err(Error::Unconfirmed),
    }
}

#[derive(Deserialize)]
struct ReplyRow {
    reply_id: String,
    participant_source_id: Option<String>,
    source_id: String,
    thread_id: String,
    employee_identity: String,
    state: String,
    version: String,
    source_version: String,
    grant_version: String,
    membership_version: String,
    policy_revision: String,
    queued_at: String,
    provider_receipt_id: Option<String>,
    provider_message_id: Option<String>,
    body_ciphertext: Vec<u8>,
    nonce: Vec<u8>,
    key_version: u32,
}
impl ReplyRow {
    fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }
    fn effect(&self) -> Result<ExternalEffectState> {
        match self.state.as_str() {
            "queued" => Ok(ExternalEffectState::Queued),
            "started" => Ok(ExternalEffectState::Started),
            "unknown" => Ok(ExternalEffectState::Unknown),
            "confirmed" => Ok(ExternalEffectState::Confirmed(
                ProviderReceiptId::try_new(
                    self.provider_receipt_id.as_deref().ok_or(Error::Storage)?,
                )
                .map_err(|_| Error::Storage)?,
            )),
            "rejected" => Ok(ExternalEffectState::DefinitivelyRejected),
            "cancelled" => Ok(ExternalEffectState::Cancelled),
            _ => Err(Error::Storage),
        }
    }
}
const REPLY_COLUMNS: &str = "r.reply_id,r.participant_source_id,r.source_id,r.thread_id,r.employee_identity,r.state,CAST(r.version AS TEXT) version,\
    CAST(r.source_version AS TEXT) source_version,CAST(r.grant_version AS TEXT) grant_version,CAST(r.membership_version AS TEXT) membership_version,\
    r.policy_revision,CAST(r.queued_at AS TEXT) queued_at,r.provider_receipt_id,r.provider_message_id,r.body_ciphertext,r.nonce,r.key_version";
async fn reply(db: &D1Database, actor: &Actor, key: &str) -> Result<ReplyRow> {
    id(key)?;
    let sql = format!(
        "SELECT {REPLY_COLUMNS} FROM crm_web_chat_replies r JOIN crm_web_chat_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
        JOIN crm_users u ON u.tenant_id=r.tenant AND u.email=?2 AND u.active=1 WHERE r.tenant=?1 AND r.reply_id=?3 \
        AND (u.email NOT LIKE 'service:%' OR (s.adapter_identity=u.email AND u.role='admin'))"
    );
    statement(db, &sql, &[j(&actor.tenant), j(&actor.identity), j(key)])?
        .first::<ReplyRow>(None)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)
}
pub(crate) enum Transition {
    Begin,
    Unknown,
    Cancel,
    Confirm {
        receipt_id: String,
        message_id: String,
    },
    Reject {
        receipt_id: String,
    },
}
pub(crate) struct Permit {
    pub reply_id: String,
    pub source_id: String,
    pub provider_thread_id: String,
    pub participant_source_id: String,
    pub body: Zeroizing<String>,
}
pub(crate) struct TransitionResult {
    pub receipt: Receipt,
    pub participant_source_id: Option<String>,
    pub permit: Option<Permit>,
}

pub(crate) async fn transition_reply(
    env: &Env,
    op: &Mutation<'_>,
    reply_id: &str,
    expected: i64,
    transition: Transition,
    participant: Option<&str>,
) -> Result<TransitionResult> {
    let db = db(env)?;
    let row = reply(&db, op.actor, reply_id).await?;
    let service = op.actor.identity.starts_with("service:");
    let (state, provider, message) = match &transition {
        Transition::Begin => ("started", None, None),
        Transition::Unknown => ("unknown", None, None),
        Transition::Cancel => ("cancelled", None, None),
        Transition::Confirm {
            receipt_id,
            message_id,
        } => (
            "confirmed",
            Some(receipt_id.as_str()),
            Some(message_id.as_str()),
        ),
        Transition::Reject { receipt_id } => ("rejected", Some(receipt_id.as_str()), None),
    };
    let provider_id = provider
        .map(ProviderReceiptId::try_new)
        .transpose()
        .map_err(|_| Error::Invalid)?;
    if let Some(message) = message {
        ProviderMessageId::try_new(message).map_err(|_| Error::Invalid)?;
    }
    if service {
        if matches!(&transition, Transition::Cancel) {
            return Err(Error::Forbidden);
        }
    } else if !matches!(&transition, Transition::Cancel | Transition::Unknown)
        || (op.actor.role != "admin" && op.actor.identity != row.employee_identity)
    {
        return Err(Error::Forbidden);
    }
    if matches!(&transition, Transition::Begin | Transition::Confirm { .. })
        && row.participant_source_id.as_deref() != participant
    {
        return Err(Error::Forbidden);
    }
    let version = expected.to_string();
    let mut fields = vec![
        "transition_reply",
        reply_id,
        version.as_str(),
        state,
        provider.unwrap_or_default(),
        message.unwrap_or_default(),
    ];
    if let Some(participant) = participant {
        fields.push(participant);
    }
    let hash = digest(&fields);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return Ok(TransitionResult {
            receipt: saved.check(&hash)?,
            participant_source_id: None,
            permit: None,
        });
    }
    if row.version()? != expected {
        return Err(Error::Conflict);
    }
    let mut effect = row.effect()?;
    let mut permit = None;
    let policy = match &transition {
        Transition::Begin => {
            effect
                .begin_after_authorization()
                .map_err(|_| Error::Conflict)?;
            let grant = authority(
                &db,
                &op.actor.tenant,
                &row.thread_id,
                &row.employee_identity,
                row.participant_source_id.as_deref(),
            )
            .await?;
            if grant.source_version != row.source_version
                || grant.grant_version != row.grant_version
                || grant.membership_version != row.membership_version
            {
                return Err(Error::Forbidden);
            }
            let selected = thread(&db, op.actor, &row.thread_id)
                .await?
                .ok_or(Error::Forbidden)?;
            // Decrypt the immutable owner payload before the final policy
            // evaluation. The adapter receives the exact destination and body
            // only after the existing version-fenced Begin commits.
            let body = telegram_messages::decrypt_web_chat_body(
                env,
                &op.actor.tenant,
                &row.source_id,
                &format!("reply:{}", row.reply_id),
                row.key_version,
                &row.nonce,
                &row.body_ciphertext,
            )
            .await
            .map_err(|_| Error::Storage)?;
            let proactive = reply_id.starts_with("automation-");
            if proactive {
                if workflow_receipt(&db, &op.actor.tenant, reply_id)
                    .await?
                    .is_none()
                {
                    return Err(Error::Forbidden);
                }
                let target = workflow_intent(&db, &op.actor.tenant, reply_id).await?;
                // Recheck the active account and exact template revision. The
                // SQL Begin fence below also requires the committed run and
                // original still-current publication authority.
                workflow_body(&db, &op.actor.tenant, &target).await?;
                if selected.group_conversation()
                    || selected.party_id.as_deref() != Some(target.party_id.as_str())
                    || selected.contact_point_id.as_deref()
                        != Some(target.contact_point_id.as_str())
                    || row.employee_identity != target.employee_identity
                {
                    return Err(Error::Forbidden);
                }
            }
            let policy = support_policy(
                &db,
                &op.actor.tenant,
                &selected,
                row.participant_source_id.as_deref(),
                proactive,
            )
            .await?;
            permit = Some(Permit {
                reply_id: row.reply_id.clone(),
                source_id: row.source_id.clone(),
                provider_thread_id: selected.provider_thread_id,
                participant_source_id: row
                    .participant_source_id
                    .clone()
                    .unwrap_or(selected.participant_source_id),
                body,
            });
            policy
        }
        Transition::Unknown => {
            if row.state != "started" {
                return Err(Error::Conflict);
            }
            effect.mark_unknown().map_err(|_| Error::Conflict)?;
            row.policy_revision.clone()
        }
        Transition::Cancel => {
            if row.state != "queued" {
                return Err(Error::Conflict);
            }
            effect.cancel_unstarted().map_err(|_| Error::Conflict)?;
            row.policy_revision.clone()
        }
        Transition::Confirm { .. } => {
            if !matches!(
                effect,
                ExternalEffectState::Started | ExternalEffectState::Unknown
            ) {
                return Err(Error::Conflict);
            }
            effect
                .reconcile_confirmed(provider_id.ok_or(Error::Invalid)?)
                .map_err(|_| Error::Conflict)?;
            row.policy_revision.clone()
        }
        Transition::Reject { .. } => {
            if !matches!(
                effect,
                ExternalEffectState::Started | ExternalEffectState::Unknown
            ) {
                return Err(Error::Conflict);
            }
            effect.reconcile_rejected().map_err(|_| Error::Conflict)?;
            row.policy_revision.clone()
        }
    };
    // A queued anonymous support reply cannot become a message authorized
    // for a newly linked CRM recipient. Re-evaluate the live policy, but
    // keep the original Party/contact coordinates across the Begin CAS.
    // The existing SQL trigger also checks the new revision against live
    // owner state, closing a link/consent race between evaluation and write.
    let stmt = statement(
        &db,
        "UPDATE crm_web_chat_replies SET state=?1,provider_receipt_id=?2,provider_message_id=?3,\
        policy_revision=?4,version=version+1,actor_identity=?5,request_id=?6,idem_key=?7,command_digest=?8 \
        WHERE tenant=?9 AND reply_id=?10 AND version=CAST(?11 AS INTEGER) AND state=?12 \
        AND (?1<>'started' OR (json_type(policy_revision,'$[0]')='array' \
        AND json_extract(policy_revision,'$[0][0]') IS json_extract(?4,'$[0][0]') \
        AND json_extract(policy_revision,'$[0][1]') IS json_extract(?4,'$[0][1]')))",
        &[
            j(state),
            optional(provider),
            optional(message),
            j(&policy),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            j(&op.actor.tenant),
            j(reply_id),
            number(expected),
            j(&row.state),
        ],
    )?;
    let saved = commit(&db, op, &hash, stmt).await?;
    if !saved.fresh_commit {
        permit = None;
    }
    let participant_source_id = if permit.is_some() {
        row.participant_source_id
    } else {
        None
    };
    Ok(TransitionResult {
        receipt: saved,
        participant_source_id,
        permit,
    })
}
pub(crate) struct Reply {
    pub reply_id: String,
    pub participant_source_id: Option<String>,
    pub thread_id: String,
    pub employee_identity: String,
    pub state: String,
    pub version: i64,
    pub queued_at: i64,
    pub provider_receipt_id: Option<String>,
    pub provider_message_id: Option<String>,
    pub body: Zeroizing<String>,
}
pub(crate) async fn list_replies(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Reply>> {
    let size = limit(size)?;
    if !cursor.is_empty() {
        id(cursor)?;
    }
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let sql = format!(
        "SELECT {REPLY_COLUMNS} FROM crm_web_chat_replies r JOIN crm_web_chat_source_readers a \
        ON a.tenant=r.tenant AND a.source_id=r.source_id AND a.identity=?2 WHERE r.tenant=?1 AND r.thread_id=?3 \
        AND r.reply_id>?4 ORDER BY r.reply_id LIMIT ?5"
    );
    let rows = statement(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(thread_id),
            j(cursor),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ReplyRow>()
    .map_err(|_| Error::Storage)?;
    let paged = page(rows, size, |r| r.reply_id.clone());
    let mut items = Vec::with_capacity(paged.items.len());
    for row in paged.items {
        let body = telegram_messages::decrypt_web_chat_body(
            env,
            &actor.tenant,
            &selected.source_id,
            &format!("reply:{}", row.reply_id),
            row.key_version,
            &row.nonce,
            &row.body_ciphertext,
        )
        .await
        .map_err(|_| Error::Storage)?;
        let version = row.version()?;
        items.push(Reply {
            reply_id: row.reply_id,
            participant_source_id: row.participant_source_id,
            thread_id: row.thread_id,
            employee_identity: row.employee_identity,
            state: row.state,
            version,
            queued_at: row.queued_at.parse().map_err(|_| Error::Storage)?,
            provider_receipt_id: row.provider_receipt_id,
            provider_message_id: row.provider_message_id,
            body,
        });
    }
    let current = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::Forbidden)?;
    if current.version()? != selected.version()? {
        return Err(Error::Conflict);
    }
    Ok(Page {
        items,
        next: paged.next,
    })
}
