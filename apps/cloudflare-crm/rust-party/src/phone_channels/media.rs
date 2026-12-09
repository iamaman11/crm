//! Governed call metadata, never file content or recording initiation.
use super::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaKind {
    Recording,
    Transcript,
}
impl MediaKind {
    fn name(self) -> &'static str {
        match self {
            Self::Recording => "recording",
            Self::Transcript => "transcript",
        }
    }
    fn parse(value: &str) -> Result<Self> {
        match value {
            "recording" => Ok(Self::Recording),
            "transcript" => Ok(Self::Transcript),
            _ => Err(Error::Storage),
        }
    }
    fn accepts(self, mime: &str) -> bool {
        if !(3..=255).contains(&mime.len())
            || !mime.bytes().all(|b| {
                b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || matches!(b, b'/' | b'-' | b'+' | b'.')
            })
        {
            return false;
        }
        match self {
            Self::Recording => mime
                .strip_prefix("audio/")
                .is_some_and(|suffix| !suffix.is_empty() && !suffix.contains('/')),
            Self::Transcript => matches!(mime, "text/plain" | "text/vtt" | "application/json"),
        }
    }
}
#[derive(Deserialize)]
struct Policy {
    revision: String,
}
async fn policy(db: &D1Database, tenant: &str, selected: &Thread) -> Result<(i64, String)> {
    let party = selected.party_id.as_deref().ok_or(Error::Forbidden)?;
    let contact = selected
        .contact_point_id
        .as_deref()
        .ok_or(Error::Forbidden)?;
    let before = statement(
        db,
        "SELECT revision FROM crm_sms_reply_policy WHERE tenant=? AND thread_id=?",
        &[j(tenant), j(&selected.thread_id)],
    )?
    .first::<Policy>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::Forbidden)?;
    let version = replies::verified_contact(db, tenant, selected, party, contact).await?;
    if crate::customer_privacy::active_processing_restriction(db, tenant, party)
        .await
        .map_err(|_| Error::Storage)?
    {
        return Err(Error::Forbidden);
    }
    let decision = crate::consents::evaluate_typed(
        crate::consents::ScopeInput {
            party_id: party.to_owned(),
            contact_point_id: Some(contact.to_owned()),
            purpose: "call_media_reference".to_owned(),
            channel: crate::consents::ChannelInput::Phone,
        },
        db,
        tenant,
    )
    .await
    .map_err(|_| Error::Storage)?
    .map_err(|_| Error::Forbidden)?;
    // NoApplicableGrant does not establish lawful recording or access.
    // The human authorization is an independent reference to documented
    // external authority; a known original Consent/Privacy deny blocks it.
    if !matches!(
        decision.reason,
        crm_consents::CommunicationAuthorizationReason::ActiveGrant
            | crm_consents::CommunicationAuthorizationReason::NoApplicableGrant
    ) {
        return Err(Error::Forbidden);
    }
    let after = statement(
        db,
        "SELECT revision FROM crm_sms_reply_policy WHERE tenant=? AND thread_id=?",
        &[j(tenant), j(&selected.thread_id)],
    )?
    .first::<Policy>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::Forbidden)?;
    if before.revision != after.revision {
        return Err(Error::Conflict);
    }
    Ok((version, before.revision))
}
async fn ended_call(
    db: &D1Database,
    tenant: &str,
    selected: &Thread,
    record_id: &str,
) -> Result<()> {
    id(record_id)?;
    if selected.channel()? != Channel::Telephony {
        return Err(Error::Invalid);
    }
    let valid=statement(db,"SELECT record_id FROM crm_phone_records WHERE tenant=? AND source_id=? AND thread_id=? AND record_id=? AND channel='telephony' AND status='ended'",
        &[j(tenant),j(&selected.source_id),j(&selected.thread_id),j(record_id)])?.first::<String>(Some("record_id")).await.map_err(|_|Error::Storage)?;
    if valid.is_none() {
        return Err(Error::NotFound);
    }
    Ok(())
}
pub(crate) struct MediaAuthorization {
    pub authorization_id: String,
    pub thread_id: String,
    pub record_id: String,
    pub kind: MediaKind,
    pub reader_identity: String,
    pub authority_reference: String,
    pub access_until: i64,
}
pub(crate) async fn authorize_media(
    env: &Env,
    op: &Mutation<'_>,
    input: MediaAuthorization,
) -> Result<Receipt> {
    id(&input.authorization_id)?;
    id(&input.authority_reference)?;
    if input.reader_identity.is_empty()
        || input.reader_identity.len() > 254
        || input.reader_identity.starts_with("service:")
    {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let hash = digest(&[
        "authorize_media",
        &input.authorization_id,
        &input.thread_id,
        &input.record_id,
        input.kind.name(),
        &input.reader_identity,
        &input.authority_reference,
        &input.access_until.to_string(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    let selected = thread(&db, op.actor, &input.thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    ended_call(&db, &op.actor.tenant, &selected, &input.record_id).await?;
    let party = selected.party_id.as_deref().ok_or(Error::Forbidden)?;
    let contact = selected
        .contact_point_id
        .as_deref()
        .ok_or(Error::Forbidden)?;
    let (contact_version, revision) = policy(&db, &op.actor.tenant, &selected).await?;
    let now = now_nanos();
    if input.access_until <= now {
        return Err(Error::Invalid);
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_call_media_authorizations(tenant,source_id,thread_id,record_id,authorization_id,kind,reader_identity,reader_version,\
        authority_reference,party_id,contact_point_id,contact_version,policy_revision,access_until,created_at,revoked,version,actor_identity,request_id,idem_key,command_digest) \
        SELECT ?1,?2,?3,?4,?5,?6,?7,u.version,?8,?9,?10,CAST(?11 AS INTEGER),?12,CAST(?13 AS INTEGER),CAST(?14 AS INTEGER),0,1,?15,?16,?17,?18 \
        FROM crm_users u WHERE u.tenant_id=?1 AND u.email=?7 AND u.active=1 ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(&input.thread_id),
            j(&input.record_id),
            j(&input.authorization_id),
            j(input.kind.name()),
            j(&input.reader_identity),
            j(&input.authority_reference),
            j(party),
            j(contact),
            number(contact_version),
            j(&revision),
            number(input.access_until),
            number(now),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
pub(crate) async fn revoke_media(
    env: &Env,
    op: &Mutation<'_>,
    key: &str,
    expected: i64,
) -> Result<Receipt> {
    id(key)?;
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let hash = digest(&["revoke_media", key, &expected.to_string()]);
    let stmt = statement(
        &db,
        "UPDATE crm_call_media_authorizations SET revoked=1,version=version+1,actor_identity=?1,request_id=?2,idem_key=?3,command_digest=?4 \
        WHERE tenant=?5 AND authorization_id=?6 AND version=CAST(?7 AS INTEGER) AND revoked=0",
        &[
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            j(&op.actor.tenant),
            j(key),
            number(expected),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
#[derive(Deserialize)]
struct AuthorizationRow {
    thread_id: String,
    kind: String,
    version: String,
    access_until: String,
    revoked: i64,
    policy_revision: String,
}
pub(crate) struct MediaObservation {
    pub authorization_id: String,
    pub source_id: String,
    pub source_version: i64,
    pub provider_event_id: String,
    pub provider_artifact_id: String,
    pub media_type: String,
    pub size_bytes: Option<i64>,
    pub expected: i64,
}
pub(crate) async fn observe_media(
    env: &Env,
    op: &Mutation<'_>,
    input: MediaObservation,
) -> Result<Receipt> {
    id(&input.authorization_id)?;
    // The reference is opaque and deliberately cannot be a URL, path, token
    // envelope or provider download capability.
    id(&input.provider_event_id)?;
    id(&input.provider_artifact_id)?;
    if input.source_version <= 0 || input.expected <= 0 || input.size_bytes.is_some_and(|n| n < 0) {
        return Err(Error::Invalid);
    }
    let db = db(env)?;
    let selected = source(&db, op.actor, &input.source_id).await?;
    if selected.channel()? != Channel::Telephony
        || selected.adapter_identity != op.actor.identity
        || !selected.enabled()
        || selected.version()? != input.source_version
        || op.actor.role != "admin"
    {
        return Err(Error::Forbidden);
    }
    let hash = digest(&[
        "observe_media",
        &input.authorization_id,
        &input.source_id,
        &input.source_version.to_string(),
        &input.provider_event_id,
        &input.provider_artifact_id,
        &input.media_type,
        &input.size_bytes.map(|n| n.to_string()).unwrap_or_default(),
        &input.expected.to_string(),
    ]);
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    let grant=statement(&db,"SELECT thread_id,kind,CAST(version AS TEXT) version,CAST(access_until AS TEXT) access_until,revoked,policy_revision \
        FROM crm_call_media_authorizations WHERE tenant=? AND source_id=? AND authorization_id=?",
        &[j(&op.actor.tenant),j(&input.source_id),j(&input.authorization_id)])?.first::<AuthorizationRow>(None).await.map_err(|_|Error::Storage)?.ok_or(Error::NotFound)?;
    if grant.revoked != 0 || parse(&grant.access_until)? <= now_nanos() {
        return Err(Error::Forbidden);
    }
    if parse(&grant.version)? != input.expected {
        return Err(Error::Conflict);
    }
    if !MediaKind::parse(&grant.kind)?.accepts(&input.media_type) {
        return Err(Error::Invalid);
    }
    let selected_thread = thread(&db, op.actor, &grant.thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let (_, revision) = policy(&db, &op.actor.tenant, &selected_thread).await?;
    if revision != grant.policy_revision {
        return Err(Error::Forbidden);
    }
    // The same exact provider event may reserve another request key, but
    // not create a second observation or reuse the key for another command.
    #[derive(Deserialize)]
    struct Existing {
        command_digest: String,
        idem_key: String,
    }
    let existing=statement(&db,"SELECT command_digest,idem_key FROM crm_call_media_observations WHERE tenant=? AND source_id=? AND provider_event_id=?",
        &[j(&op.actor.tenant),j(&input.source_id),j(&input.provider_event_id)])?.first::<Existing>(None).await.map_err(|_|Error::Storage)?;
    if let Some(existing) = existing {
        if existing.command_digest != hash {
            return Err(Error::Conflict);
        }
        let stmt = statement(
            &db,
            "INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,actor_identity,command_digest,original_request_id) \
            SELECT r.tenant,?1,r.source_id,r.resource_id,r.operation,r.resource_version,r.actor_identity,r.command_digest,r.original_request_id \
            FROM crm_phone_receipts r JOIN crm_call_media_authorizations a ON a.tenant=r.tenant AND a.authorization_id=r.resource_id \
            JOIN crm_phone_sources s ON s.tenant=a.tenant AND s.source_id=a.source_id JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity \
            JOIN crm_sms_reply_policy p ON p.tenant=a.tenant AND p.thread_id=a.thread_id AND p.revision=a.policy_revision \
            JOIN crm_users reader ON reader.tenant_id=a.tenant AND reader.email=a.reader_identity AND reader.active=1 AND reader.version=a.reader_version \
            WHERE r.tenant=?2 AND r.idem_key=?3 AND r.actor_identity=?4 AND r.operation='observe_media' AND a.revoked=0 \
            AND a.version=CAST(?5 AS INTEGER) AND a.access_until>CAST(?6 AS INTEGER) AND s.enabled=1 AND s.version=CAST(?7 AS INTEGER) \
            AND s.adapter_identity=?4 AND u.active=1 AND u.role='admin' ON CONFLICT DO NOTHING",
            &[
                j(op.key),
                j(&op.actor.tenant),
                j(&existing.idem_key),
                j(&op.actor.identity),
                number(input.expected),
                number(now_nanos()),
                number(input.source_version),
            ],
        )?;
        return commit(&db, op, &hash, stmt).await;
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_call_media_observations(tenant,authorization_id,source_id,source_version,authorization_version,provider_event_id,\
        provider_artifact_id,media_type,size_bytes,observed_at,actor_identity,request_id,idem_key,command_digest) \
        VALUES(?1,?2,?3,CAST(?4 AS INTEGER),CAST(?5 AS INTEGER),?6,?7,?8,CAST(?9 AS INTEGER),CAST(?10 AS INTEGER),?11,?12,?13,?14) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&input.authorization_id),
            j(&input.source_id),
            number(input.source_version),
            number(input.expected),
            j(&input.provider_event_id),
            j(&input.provider_artifact_id),
            j(&input.media_type),
            input.size_bytes.map_or(JsValue::NULL, number),
            number(now_nanos()),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}
#[derive(Deserialize)]
struct MediaRow {
    authorization_id: String,
    record_id: String,
    kind: String,
    reader_identity: String,
    access_until: String,
    version: String,
    revoked: i64,
    observed: i64,
    policy_matches: i64,
    reader_active: i64,
    provider_artifact_id: Option<String>,
    media_type: Option<String>,
    size_bytes: Option<String>,
}
pub(crate) enum MediaState {
    Awaiting,
    Observed,
    Revoked,
    Expired,
    Restricted,
}
pub(crate) struct MediaReference {
    pub authorization_id: String,
    pub record_id: String,
    pub kind: MediaKind,
    pub reader_identity: String,
    pub access_until: i64,
    pub version: i64,
    pub state: MediaState,
    pub provider_artifact_id: Option<String>,
    pub media_type: Option<String>,
    pub size_bytes: Option<i64>,
}
pub(crate) async fn list_media(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    record_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Page<MediaReference>> {
    if actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    let size = limit(size)?;
    let after = scoped_cursor(record_id, cursor)?;
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    ended_call(&db, &actor.tenant, &selected, record_id).await?;
    let (allowed, revision) = match policy(&db, &actor.tenant, &selected).await {
        Ok((_, revision)) => (true, revision),
        Err(Error::Forbidden | Error::NotFound | Error::Conflict) => (false, String::new()),
        Err(other) => return Err(other),
    };
    let now = now_nanos();
    // SQL itself redacts the protected fields. Admin can manage grants
    // without automatically gaining access to another person's reference.
    let rows=statement(&db,"WITH visible AS (SELECT a.*,CAST(p.revision=a.policy_revision AND p.revision=?6 AS INTEGER) policy_matches,\
        CAST(COALESCE(reader.active=1 AND reader.version=a.reader_version,0) AS INTEGER) reader_active,\
        (a.reader_identity=?2 AND reader.active=1 AND reader.version=a.reader_version AND a.revoked=0 AND a.access_until>CAST(?7 AS INTEGER) \
         AND p.revision=a.policy_revision AND p.revision=?6 AND ?8=1) AS disclose \
        FROM crm_call_media_authorizations a JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=?2 AND u.active=1 AND u.email NOT LIKE 'service:%' \
        JOIN crm_phone_source_readers sr ON sr.tenant=a.tenant AND sr.source_id=a.source_id AND sr.identity=u.email \
        LEFT JOIN crm_users reader ON reader.tenant_id=a.tenant AND reader.email=a.reader_identity \
        LEFT JOIN crm_sms_reply_policy p ON p.tenant=a.tenant AND p.thread_id=a.thread_id \
        WHERE a.tenant=?1 AND a.thread_id=?3 AND a.record_id=?4 AND a.authorization_id>?5 AND (u.role='admin' OR a.reader_identity=u.email)) \
        SELECT v.authorization_id,v.record_id,v.kind,v.reader_identity,CAST(v.access_until AS TEXT) access_until,CAST(v.version AS TEXT) version,\
        v.revoked,CAST(o.authorization_id IS NOT NULL AS INTEGER) observed,COALESCE(v.policy_matches,0) policy_matches,v.reader_active,\
        CASE WHEN v.disclose THEN o.provider_artifact_id END provider_artifact_id,CASE WHEN v.disclose THEN o.media_type END media_type,\
        CASE WHEN v.disclose THEN CAST(o.size_bytes AS TEXT) END size_bytes FROM visible v \
        LEFT JOIN crm_call_media_observations o ON o.tenant=v.tenant AND o.authorization_id=v.authorization_id ORDER BY v.authorization_id LIMIT ?9",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),j(record_id),j(after),j(&revision),number(now),JsValue::from_f64(if allowed{1.0}else{0.0}),JsValue::from_f64(f64::from(size+1))])?
        .all().await.map_err(|_|Error::Storage)?.results::<MediaRow>().map_err(|_|Error::Storage)?;
    let paged = page(rows, size, |r| {
        format!("{record_id}:{}", r.authorization_id)
    });
    let items = paged
        .items
        .into_iter()
        .map(|r| {
            let access_until = parse(&r.access_until)?;
            let state = if r.revoked != 0 {
                MediaState::Revoked
            } else if access_until <= now {
                MediaState::Expired
            } else if !allowed || r.policy_matches != 1 || r.reader_active != 1 {
                MediaState::Restricted
            } else if r.observed == 1 {
                MediaState::Observed
            } else {
                MediaState::Awaiting
            };
            Ok(MediaReference {
                authorization_id: r.authorization_id,
                record_id: r.record_id,
                kind: MediaKind::parse(&r.kind)?,
                reader_identity: r.reader_identity,
                access_until,
                version: parse(&r.version)?,
                state,
                provider_artifact_id: r.provider_artifact_id,
                media_type: r.media_type,
                size_bytes: r.size_bytes.as_deref().map(parse).transpose()?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Page {
        items,
        next: paged.next,
    })
}
