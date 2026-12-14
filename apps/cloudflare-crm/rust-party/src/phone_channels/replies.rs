//! SMS replies to actual inbound support conversations, not a bulk send API.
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
    if source(&db, op.actor, source_id).await?.channel()? != Channel::Sms {
        return Err(Error::Invalid);
    }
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
            "UPDATE crm_sms_reply_grants SET enabled=CAST(?1 AS INTEGER),version=version+1,\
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
            "INSERT INTO crm_sms_reply_grants(tenant,source_id,employee_identity,enabled,version,actor_identity,request_id,idem_key,command_digest) \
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
    if source(&db, actor, source_id).await?.channel()? != Channel::Sms {
        return Err(Error::Invalid);
    }
    let rows=statement(&db,"SELECT g.employee_identity,g.enabled,CAST(g.version AS TEXT) version \
        FROM crm_sms_reply_grants g JOIN crm_users u ON u.tenant_id=g.tenant AND u.email=?2 AND u.active=1 \
        AND u.role='admin' AND u.email NOT LIKE 'service:%' WHERE g.tenant=?1 AND g.source_id=?3 AND g.employee_identity>?4 \
        ORDER BY g.employee_identity LIMIT ?5",
        &[j(&actor.tenant),j(&actor.identity),j(source_id),j(cursor),JsValue::from_f64(f64::from(size+1))])?
        .all().await.map_err(|_|Error::Storage)?.results::<Grant>().map_err(|_|Error::Storage)?;
    Ok(page(rows, size, |r| r.employee_identity.clone()))
}

fn verified_number(number: &str) -> bool {
    let Some(digits) = number.strip_prefix('+') else {
        return false;
    };
    (7..=15).contains(&digits.len())
        && digits.bytes().all(|b| b.is_ascii_digit())
        && !digits.starts_with('0')
}
pub(super) async fn verified_contact(
    db: &D1Database,
    tenant: &str,
    selected: &Thread,
    party: &str,
    contact: &str,
) -> Result<i64> {
    verified_participant_contact(db, tenant, &selected.participant_source_id, party, contact).await
}
pub(super) async fn verified_participant_contact(
    db: &D1Database,
    tenant: &str,
    participant: &str,
    party: &str,
    contact: &str,
) -> Result<i64> {
    let point = crate::contact_points::load(db, tenant, contact)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::NotFound)?;
    if point.party_ref().as_str() != party
        || point.kind() != ContactPointKind::Phone
        || point.status() != ContactPointStatus::Active
        || !point.is_valid_at(now_nanos())
        || !point.verification().is_verified()
        || !verified_number(participant)
        || point.normalized_value() != participant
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
            if statement(&db, "SELECT participant_source_id FROM crm_phone_events WHERE tenant=?1 AND source_id=?2 AND thread_id=?3 AND participant_source_id=?4 AND disposition='advance' LIMIT 1",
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
    let contact_version =
        verified_participant_contact(&db, &op.actor.tenant, participant, party, contact).await?;
    let stmt = statement(
        &db,
        "INSERT INTO crm_phone_participant_links(tenant,source_id,participant_source_id,thread_id,party_id,contact_point_id,\
        contact_version,base_version,actor_identity,request_id,idem_key,command_digest) \
        SELECT ?1,?2,?3,?4,?5,?6,CAST(?7 AS INTEGER),CAST(?8 AS INTEGER),?9,?10,?11,?12 \
        WHERE EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=?1 AND t.thread_id=?4 AND t.version=CAST(?8 AS INTEGER)) ON CONFLICT DO NOTHING",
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
pub(crate) async fn assign_thread(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    employee: &str,
    expected: i64,
) -> Result<Receipt> {
    id(thread_id)?;
    if employee.is_empty() || employee.len() > 254 || employee.starts_with("service:") {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let selected = thread(&db, op.actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let hash = digest(&["assign", thread_id, employee, &expected.to_string()]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    if selected.version()? != expected || selected.assigned_identity.as_deref() == Some(employee) {
        return Err(Error::Conflict);
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_phone_assignment_events(tenant,source_id,thread_id,base_version,employee_identity,actor_identity,request_id,idem_key,command_digest) \
        SELECT ?1,?2,?3,CAST(?4 AS INTEGER),?5,?6,?7,?8,?9 WHERE EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?1 AND u.email=?5 \
        AND u.active=1 AND u.email NOT LIKE 'service:%') AND EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=?1 AND t.thread_id=?3 \
        AND t.version=CAST(?4 AS INTEGER)) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(thread_id),
            number(expected),
            j(employee),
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
    party_id: String,
    contact_point_id: String,
}
async fn policy_snapshot(
    db: &D1Database,
    tenant: &str,
    thread_id: &str,
    participant: Option<&str>,
) -> Result<Policy> {
    statement(db,"SELECT revision,party_id,contact_point_id FROM crm_sms_recipient_policy WHERE tenant=?1 AND thread_id=?2 AND participant_source_id IS ?3",
        &[j(tenant),j(thread_id),optional(participant)])?.first::<Policy>(None).await.map_err(|_|Error::Storage)?.ok_or(Error::Forbidden)
}
async fn support_policy(
    db: &D1Database,
    tenant: &str,
    selected: &Thread,
    participant: Option<&str>,
) -> Result<String> {
    if selected.group_conversation() != participant.is_some() {
        return Err(Error::Forbidden);
    }
    let before = policy_snapshot(db, tenant, &selected.thread_id, participant).await?;
    if participant.is_none()
        && (selected.party_id.as_deref() != Some(before.party_id.as_str())
            || selected.contact_point_id.as_deref() != Some(before.contact_point_id.as_str()))
    {
        return Err(Error::Conflict);
    }
    verified_participant_contact(
        db,
        tenant,
        participant.unwrap_or(&selected.participant_source_id),
        &before.party_id,
        &before.contact_point_id,
    )
    .await?;
    // Only an inbound support reply is in scope. NoApplicableGrant is not
    // sufficient for a proactive SMS or any other grant-dependent purpose.
    let decision = crate::consents::evaluate_typed(
        crate::consents::ScopeInput {
            party_id: before.party_id.clone(),
            contact_point_id: Some(before.contact_point_id),
            purpose: "customer_support".to_owned(),
            channel: crate::consents::ChannelInput::Sms,
        },
        db,
        tenant,
    )
    .await
    .map_err(|_| Error::Storage)?
    .map_err(|_| Error::Forbidden)?;
    if !matches!(
        decision.reason,
        crm_consents::CommunicationAuthorizationReason::ActiveGrant
            | crm_consents::CommunicationAuthorizationReason::NoApplicableGrant
    ) {
        return Err(Error::Forbidden);
    }
    crate::communication_preferences::check_support(
        db,
        tenant,
        &before.party_id,
        crate::communication_preferences::Channel::Sms,
    )
    .await
    .map_err(|e| match e {
        crate::communication_preferences::SupportError::Blocked(code) => {
            Error::PreferenceRestricted(code)
        }
        crate::communication_preferences::SupportError::Storage => Error::Storage,
    })?;
    if before.revision
        != policy_snapshot(db, tenant, &selected.thread_id, participant)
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
    assignment_version: String,
}
async fn authority(
    db: &D1Database,
    tenant: &str,
    thread_id: &str,
    employee: &str,
    participant: Option<&str>,
) -> Result<Authority> {
    statement(db,"SELECT CAST(source_version AS TEXT) source_version,CAST(grant_version AS TEXT) grant_version,\
        CAST(membership_version AS TEXT) membership_version,CAST(assignment_version AS TEXT) assignment_version \
        FROM crm_sms_reply_authority WHERE tenant=?1 AND thread_id=?3 AND employee_identity=?2 AND participant_source_id IS ?4",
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
        || selected.channel()? != Channel::Sms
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
    if statement(&db,"SELECT reply_id FROM crm_sms_replies WHERE tenant=? AND thread_id=? AND state IN ('queued','started','unknown') LIMIT 1",
        &[j(&actor.tenant),j(&selected.thread_id)])?.first::<String>(Some("reply_id")).await.map_err(|_|Error::Storage)?.is_some(){return Ok(false);}
    match support_policy(&db, &actor.tenant, selected, participant).await {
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
    if thread_version <= 0 || body.trim().is_empty() || body.chars().count() > 1600 {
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
    let hash = telegram_messages::phone_digest(env, &op.actor.tenant, &selected.source_id, &fields)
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
    let policy = support_policy(&db, &op.actor.tenant, &selected, participant).await?;
    let (ciphertext, nonce, key_version) = telegram_messages::encrypt_phone_body(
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
        "INSERT INTO crm_sms_replies(tenant,source_id,thread_id,reply_id,employee_identity,source_version,grant_version,\
        membership_version,assignment_version,thread_version,policy_revision,body_ciphertext,nonce,key_version,state,version,queued_at,\
        actor_identity,request_id,idem_key,command_digest,participant_source_id) VALUES(?1,?2,?3,?4,?5,CAST(?6 AS INTEGER),CAST(?7 AS INTEGER),\
        CAST(?8 AS INTEGER),CAST(?9 AS INTEGER),CAST(?10 AS INTEGER),?11,?12,?13,?14,'queued',1,CAST(?15 AS INTEGER),?5,?16,?17,?18,?19) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(thread_id),
            j(reply_id),
            j(&op.actor.identity),
            j(&grant.source_version),
            j(&grant.grant_version),
            j(&grant.membership_version),
            j(&grant.assignment_version),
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
    assignment_version: String,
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
        parse(&self.version)
    }
    fn effect(&self) -> Result<ExternalEffectState> {
        match self.state.as_str() {
            "queued" => Ok(ExternalEffectState::Queued),
            "started" => Ok(ExternalEffectState::Started),
            "unknown" => Ok(ExternalEffectState::Unknown),
            "cancelled" => Ok(ExternalEffectState::Cancelled),
            "rejected" => Ok(ExternalEffectState::DefinitivelyRejected),
            "confirmed" => Ok(ExternalEffectState::Confirmed(
                ProviderReceiptId::try_new(
                    self.provider_receipt_id.as_deref().ok_or(Error::Storage)?,
                )
                .map_err(|_| Error::Storage)?,
            )),
            _ => Err(Error::Storage),
        }
    }
    async fn body(&self, env: &Env, tenant: &str) -> Result<Zeroizing<String>> {
        telegram_messages::decrypt_phone_body(
            env,
            tenant,
            &self.source_id,
            &format!("reply:{}", self.reply_id),
            self.key_version,
            &self.nonce,
            &self.body_ciphertext,
        )
        .await
        .map_err(|_| Error::Storage)
    }
}
const REPLY_COLUMNS: &str = "r.reply_id,r.participant_source_id,r.source_id,r.thread_id,r.employee_identity,r.state,CAST(r.version AS TEXT) version,\
    CAST(r.source_version AS TEXT) source_version,CAST(r.grant_version AS TEXT) grant_version,CAST(r.membership_version AS TEXT) membership_version,\
    CAST(r.assignment_version AS TEXT) assignment_version,r.policy_revision,CAST(r.queued_at AS TEXT) queued_at,\
    r.provider_receipt_id,r.provider_message_id,r.body_ciphertext,r.nonce,r.key_version";
async fn reply(db: &D1Database, actor: &Actor, key: &str) -> Result<ReplyRow> {
    id(key)?;
    let sql = format!(
        "SELECT {REPLY_COLUMNS} FROM crm_sms_replies r JOIN crm_phone_sources s ON s.tenant=r.tenant AND s.source_id=r.source_id \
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
    pub recipient: String,
    pub body: Zeroizing<String>,
}
pub(crate) struct TransitionResult {
    pub receipt: Receipt,
    pub permit: Option<Permit>,
}

pub(crate) async fn transition_reply(
    env: &Env,
    op: &Mutation<'_>,
    reply_id: &str,
    expected: i64,
    transition: Transition,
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
    let hash = digest(&[
        "transition_reply",
        reply_id,
        &expected.to_string(),
        state,
        provider.unwrap_or_default(),
        message.unwrap_or_default(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return Ok(TransitionResult {
            receipt: saved.check(&hash)?,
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
                || grant.assignment_version != row.assignment_version
            {
                return Err(Error::Forbidden);
            }
            let selected = thread(&db, op.actor, &row.thread_id)
                .await?
                .ok_or(Error::Forbidden)?;
            let body = row.body(env, &op.actor.tenant).await?;
            // Evaluate current validity and Consent after decrypt, as close
            // as possible to the atomic version-fenced Begin.
            let policy = support_policy(
                &db,
                &op.actor.tenant,
                &selected,
                row.participant_source_id.as_deref(),
            )
            .await?;
            permit = Some(Permit {
                reply_id: reply_id.to_owned(),
                recipient: row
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
    let stmt = statement(
        &db,
        "UPDATE crm_sms_replies SET state=?1,provider_receipt_id=?2,provider_message_id=?3,\
        policy_revision=?4,version=version+1,actor_identity=?5,request_id=?6,idem_key=?7,command_digest=?8 \
        WHERE tenant=?9 AND reply_id=?10 AND version=CAST(?11 AS INTEGER) AND state=?12",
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
    Ok(TransitionResult {
        receipt: saved,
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
    pub body: Option<Zeroizing<String>>,
}
pub(crate) async fn list_replies(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<Reply>> {
    let size = limit(size)?;
    let after = scoped_cursor(thread_id, cursor)?;
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let sql = format!(
        "SELECT {REPLY_COLUMNS} FROM crm_sms_replies r JOIN crm_phone_source_readers a \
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
            j(after),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ReplyRow>()
    .map_err(|_| Error::Storage)?;
    let paged = page(rows, size, |r| format!("{thread_id}:{}", r.reply_id));
    let mut items = Vec::with_capacity(paged.items.len());
    for row in paged.items {
        let body = if actor.identity.starts_with("service:") {
            None
        } else {
            Some(row.body(env, &actor.tenant).await?)
        };
        let version = row.version()?;
        items.push(Reply {
            reply_id: row.reply_id,
            participant_source_id: row.participant_source_id,
            thread_id: row.thread_id,
            employee_identity: row.employee_identity,
            state: row.state,
            version,
            queued_at: parse(&row.queued_at)?,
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
