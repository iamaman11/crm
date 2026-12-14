//! Shared phone history, same-party Support references and individual read marks.
use super::*;

pub(crate) async fn set_case_link(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    case_id: Option<&str>,
    participant: Option<&str>,
    expected: i64,
) -> Result<Receipt> {
    id(thread_id)?;
    if let Some(case_id) = case_id {
        id(case_id)?;
    }
    let db = db(env)?;
    human_admin(&db, op.actor).await?;
    let version = expected.to_string();
    let mut fields = vec![
        "case_link",
        thread_id,
        case_id.unwrap_or_default(),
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
    if selected.group_conversation() != participant.is_some() {
        return Err(Error::Forbidden);
    }
    if selected.version()? != expected
        || (participant.is_none() && selected.case_id.as_deref() == case_id)
    {
        return Err(Error::Conflict);
    }
    #[derive(Deserialize)]
    struct Association {
        party_id: String,
        contact_point_id: String,
        case_id: Option<String>,
    }
    let association = if let Some(participant) = participant {
        statement(
            &db,
            "SELECT l.party_id,l.contact_point_id,c.case_id FROM crm_phone_participant_links l \
             LEFT JOIN crm_phone_participant_case_links c ON c.tenant=l.tenant AND c.thread_id=?3 \
             AND c.participant_source_id=l.participant_source_id \
             WHERE l.tenant=?1 AND l.source_id=?2 AND l.participant_source_id=?4 AND EXISTS(\
               SELECT 1 FROM crm_phone_events e WHERE e.tenant=l.tenant AND e.source_id=l.source_id \
               AND e.thread_id=?3 AND e.participant_source_id=l.participant_source_id AND e.disposition='advance')",
            &[
                j(&op.actor.tenant),
                j(&selected.source_id),
                j(thread_id),
                j(participant),
            ],
        )?
        .first::<Association>(None)
        .await
        .map_err(|_| Error::Storage)?
        .ok_or(Error::Forbidden)?
    } else {
        Association {
            party_id: selected.party_id.clone().ok_or(Error::Forbidden)?,
            contact_point_id: selected.contact_point_id.clone().ok_or(Error::Forbidden)?,
            case_id: selected.case_id.clone(),
        }
    };
    if association.case_id.as_deref() == case_id {
        return Err(Error::Conflict);
    }
    let party = association.party_id.as_str();
    let contact = association.contact_point_id.as_str();
    let contact_version = if let Some(participant) = participant {
        replies::verified_participant_contact(&db, &op.actor.tenant, participant, party, contact)
            .await?
    } else {
        replies::verified_contact(&db, &op.actor.tenant, &selected, party, contact).await?
    };
    let case_version = if let Some(case_id) = case_id {
        let case = crate::support_cases::get_case(&db, &op.actor.tenant, case_id)
            .await
            .map_err(|_| Error::Storage)?
            .ok_or(Error::NotFound)?;
        if case.party_id.as_deref() != Some(party) {
            return Err(Error::Forbidden);
        }
        Some(case.version)
    } else {
        None
    };
    let stmt = statement(
        &db,
        "INSERT INTO crm_phone_case_links(tenant,source_id,thread_id,base_version,case_id,case_version,party_id,\
          contact_version,actor_identity,request_id,idem_key,command_digest,participant_source_id) \
         SELECT ?1,?2,?3,CAST(?4 AS INTEGER),?5,CAST(?6 AS INTEGER),?7,CAST(?8 AS INTEGER),?9,?10,?11,?12,?13 \
         WHERE EXISTS(SELECT 1 FROM crm_phone_threads WHERE tenant=?1 AND thread_id=?3 AND version=CAST(?4 AS INTEGER)) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&selected.source_id),
            j(thread_id),
            number(expected),
            optional(case_id),
            case_version.map_or(JsValue::NULL, number),
            j(party),
            number(contact_version),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&hash),
            optional(participant),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}

pub(crate) async fn mark_read(
    env: &Env,
    op: &Mutation<'_>,
    thread_id: &str,
    expected: i64,
) -> Result<Receipt> {
    id(thread_id)?;
    if op.actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    let db = db(env)?;
    let hash = digest(&["read", thread_id, &expected.to_string()]);
    let selected = thread(&db, op.actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&hash);
    }
    if selected.version()? != expected {
        return Err(Error::Conflict);
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_phone_read_events(tenant,source_id,thread_id,base_version,inbound_count,actor_identity,request_id,idem_key,command_digest) \
       SELECT t.tenant,t.source_id,t.thread_id,t.version,t.inbound_count,?2,?5,?6,?7 FROM crm_phone_threads t \
       JOIN crm_phone_source_readers a ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 \
       WHERE t.tenant=?1 AND t.thread_id=?3 AND t.version=CAST(?4 AS INTEGER) ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&op.actor.identity),
            j(thread_id),
            number(expected),
            j(op.request_id),
            j(op.key),
            j(&hash),
        ],
    )?;
    commit(&db, op, &hash, stmt).await
}

pub(crate) enum TimelineValue {
    Observation(Record),
    Reply {
        reply: Reply,
        observation: Option<Record>,
    },
}
pub(crate) struct Timeline {
    pub entry_id: String,
    pub occurred_at: i64,
    pub value: TimelineValue,
}
#[derive(Deserialize)]
struct Row {
    entry_id: String,
    sort_at: String,
    observation_id: Option<String>,
    reply_id: Option<String>,
    reply_participant_source_id: Option<String>,
    provider_record_id: Option<String>,
    observed_participant_source_id: Option<String>,
    linked_party_id: Option<String>,
    linked_contact_point_id: Option<String>,
    linked_case_id: Option<String>,
    auto_case_id: Option<String>,
    direction: Option<String>,
    channel: Option<String>,
    status: Option<String>,
    revision: Option<String>,
    observed_at: Option<String>,
    has_conflict: Option<i64>,
    observed_ciphertext: Option<Vec<u8>>,
    observed_nonce: Option<Vec<u8>>,
    observed_key_version: Option<u32>,
    employee_identity: Option<String>,
    reply_state: Option<String>,
    reply_version: Option<String>,
    queued_at: Option<String>,
    provider_receipt_id: Option<String>,
    provider_message_id: Option<String>,
    reply_ciphertext: Option<Vec<u8>>,
    reply_nonce: Option<Vec<u8>>,
    reply_key_version: Option<u32>,
}
fn timeline_key(key: &str) -> Result<()> {
    if let Some(reply) = key.strip_prefix("reply:") {
        return id(reply);
    }
    if key.strip_prefix("phone-record-").is_some_and(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Ok(());
    }
    Err(Error::Invalid)
}
fn timeline_cursor<'a>(thread_id: &str, cursor: &'a str) -> Result<(i64, &'a str)> {
    if cursor.is_empty() {
        return Ok((-1, ""));
    }
    if cursor.len() > 512 {
        return Err(Error::Invalid);
    }
    let (scope, rest) = cursor.split_once(':').ok_or(Error::Invalid)?;
    let (time, key) = rest.split_once(':').ok_or(Error::Invalid)?;
    if scope != thread_id {
        return Err(Error::Invalid);
    }
    timeline_key(key)?;
    let time = time
        .parse::<i64>()
        .ok()
        .filter(|v| *v >= 0 && v.to_string() == time)
        .ok_or(Error::Invalid)?;
    Ok((time, key))
}
async fn decode_observation(
    env: &Env,
    actor: &Actor,
    selected: &Thread,
    row: &Row,
) -> Result<Option<Record>> {
    let Some(record_id) = row.observation_id.as_deref() else {
        return Ok(None);
    };
    let body = match (
        &row.observed_ciphertext,
        &row.observed_nonce,
        row.observed_key_version,
    ) {
        (Some(ciphertext), Some(nonce), Some(version)) => Some(
            telegram_messages::decrypt_phone_body(
                env,
                &actor.tenant,
                &selected.source_id,
                record_id,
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
    Ok(Some(Record {
        record_id: record_id.to_owned(),
        thread_id: selected.thread_id.clone(),
        provider_record_id: row.provider_record_id.clone().ok_or(Error::Storage)?,
        observed_participant_source_id: row
            .observed_participant_source_id
            .clone()
            .ok_or(Error::Storage)?,
        linked_party_id: row.linked_party_id.clone(),
        linked_contact_point_id: row.linked_contact_point_id.clone(),
        linked_case_id: row.linked_case_id.clone(),
        auto_case_id: row.auto_case_id.clone(),
        can_queue_addressed_reply: if selected.group_conversation() && row.linked_party_id.is_some()
        {
            replies::can_queue_for(
                env,
                actor,
                selected,
                row.observed_participant_source_id.as_deref(),
            )
            .await?
        } else {
            false
        },
        direction: Direction::parse(row.direction.as_deref().ok_or(Error::Storage)?)?,
        status: Status::parse(
            Channel::parse(row.channel.as_deref().ok_or(Error::Storage)?)?,
            row.status.as_deref().ok_or(Error::Storage)?,
        )?,
        revision: parse(row.revision.as_deref().ok_or(Error::Storage)?)?,
        occurred_at: parse(row.observed_at.as_deref().ok_or(Error::Storage)?)?,
        has_conflict: row.has_conflict.ok_or(Error::Storage)? == 1,
        body,
    }))
}
pub(crate) async fn timeline(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    cursor: &str,
    size: u32,
    key: Option<&str>,
) -> Result<Page<Timeline>> {
    let size = limit(size)?;
    let (after_time, after_key) = timeline_cursor(thread_id, cursor)?;
    if let Some(key) = key {
        timeline_key(key)?;
        if !cursor.is_empty() {
            return Err(Error::Invalid);
        }
    }
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let rows=statement(&db,"SELECT h.entry_id,CAST(h.sort_at AS TEXT) sort_at,h.observation_id,h.reply_id,\
        r.provider_record_id,r.participant_source_id observed_participant_source_id,l.party_id linked_party_id,l.contact_point_id linked_contact_point_id,c.case_id linked_case_id,ac.id auto_case_id,r.direction,r.channel,r.status,CAST(r.provider_revision AS TEXT) revision,\
        CAST(r.occurred_at AS TEXT) observed_at,CAST(r.has_conflict AS INTEGER) has_conflict,\
        b.body_ciphertext observed_ciphertext,b.nonce observed_nonce,b.key_version observed_key_version,\
        q.participant_source_id reply_participant_source_id,q.employee_identity,q.state reply_state,CAST(q.version AS TEXT) reply_version,CAST(q.queued_at AS TEXT) queued_at,\
        q.provider_receipt_id,q.provider_message_id,q.body_ciphertext reply_ciphertext,q.nonce reply_nonce,q.key_version reply_key_version \
        FROM crm_phone_timeline h JOIN crm_phone_source_readers a ON a.tenant=h.tenant AND a.source_id=h.source_id AND a.identity=?2 \
        LEFT JOIN crm_phone_records r ON r.tenant=h.tenant AND r.record_id=h.observation_id \
        LEFT JOIN crm_phone_record_bodies b ON b.tenant=h.tenant AND b.record_id=h.observation_id \
        LEFT JOIN crm_phone_participant_links l ON r.group_conversation=1 AND l.tenant=r.tenant AND l.source_id=r.source_id AND l.participant_source_id=r.participant_source_id \
        LEFT JOIN crm_phone_participant_case_links c ON c.tenant=r.tenant AND c.thread_id=r.thread_id AND c.participant_source_id=r.participant_source_id AND c.party_id=l.party_id \
        AND EXISTS(SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=c.tenant AND sc.id=c.case_id AND sc.party_id=c.party_id) \
        LEFT JOIN crm_support_cases ac ON ac.tenant=r.tenant AND ac.communication_channel=r.channel AND ac.communication_source_id=r.source_id AND ac.communication_record_id=r.record_id \
        LEFT JOIN crm_sms_replies q ON q.tenant=h.tenant AND q.reply_id=h.reply_id \
        WHERE h.tenant=?1 AND h.thread_id=?3 AND (?7 IS NULL OR h.entry_id=?7 OR h.observation_id=?7) \
        AND (h.sort_at>CAST(?4 AS INTEGER) OR (h.sort_at=CAST(?4 AS INTEGER) AND h.entry_id>?5)) \
        ORDER BY h.sort_at,h.entry_id LIMIT ?6",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),number(after_time),j(after_key),
          JsValue::from_f64(f64::from(size+1)),optional(key)])?.all().await.map_err(|_|Error::Storage)?.results::<Row>().map_err(|_|Error::Storage)?;
    let paged = page(rows, size, |r| {
        format!("{thread_id}:{}:{}", r.sort_at, r.entry_id)
    });
    let mut items = Vec::with_capacity(paged.items.len());
    for row in paged.items {
        let observation = decode_observation(env, actor, &selected, &row).await?;
        let occurred_at = parse(&row.sort_at)?;
        let value = if let Some(reply_id) = row.reply_id {
            let body = if actor.identity.starts_with("service:") {
                None
            } else {
                Some(
                    telegram_messages::decrypt_phone_body(
                        env,
                        &actor.tenant,
                        &selected.source_id,
                        &row.entry_id,
                        row.reply_key_version.ok_or(Error::Storage)?,
                        row.reply_nonce.as_deref().ok_or(Error::Storage)?,
                        row.reply_ciphertext.as_deref().ok_or(Error::Storage)?,
                    )
                    .await
                    .map_err(|_| Error::Storage)?,
                )
            };
            TimelineValue::Reply {
                reply: Reply {
                    reply_id,
                    participant_source_id: row.reply_participant_source_id,
                    thread_id: thread_id.to_owned(),
                    employee_identity: row.employee_identity.ok_or(Error::Storage)?,
                    state: row.reply_state.ok_or(Error::Storage)?,
                    version: parse(row.reply_version.as_deref().ok_or(Error::Storage)?)?,
                    queued_at: parse(row.queued_at.as_deref().ok_or(Error::Storage)?)?,
                    provider_receipt_id: row.provider_receipt_id,
                    provider_message_id: row.provider_message_id,
                    body,
                },
                observation,
            }
        } else {
            TimelineValue::Observation(observation.ok_or(Error::Storage)?)
        };
        items.push(Timeline {
            entry_id: row.entry_id,
            occurred_at,
            value,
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
