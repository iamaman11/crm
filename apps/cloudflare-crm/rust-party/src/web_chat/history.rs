//! Read projection and audited association in the original Communications owner.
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
            "SELECT l.party_id,l.contact_point_id,c.case_id FROM crm_web_chat_participant_links l \
             LEFT JOIN crm_web_chat_participant_case_links c ON c.tenant=l.tenant AND c.thread_id=?3 \
             AND c.participant_source_id=l.participant_source_id \
             WHERE l.tenant=?1 AND l.source_id=?2 AND l.participant_source_id=?4 AND EXISTS(\
               SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=l.tenant AND e.source_id=l.source_id \
               AND e.thread_id=?3 AND e.participant_source_id=l.participant_source_id AND e.kind='visitor')",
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
        replies::verified_participant_contact(
            &db,
            &op.actor.tenant,
            &selected.source_id,
            participant,
            party,
            contact,
        )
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
        "INSERT INTO crm_web_chat_case_links(tenant,source_id,thread_id,base_version,case_id,case_version,party_id,\
          contact_version,actor_identity,request_id,idem_key,command_digest,participant_source_id) \
         SELECT ?1,?2,?3,CAST(?4 AS INTEGER),?5,CAST(?6 AS INTEGER),?7,CAST(?8 AS INTEGER),?9,?10,?11,?12,?13 \
         WHERE EXISTS(SELECT 1 FROM crm_web_chat_threads WHERE tenant=?1 AND thread_id=?3 AND version=CAST(?4 AS INTEGER)) \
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

#[derive(Deserialize)]
struct HistoryRow {
    entry_id: String,
    sort_at: String,
    sort_key: String,
    provider_event_id: Option<String>,
    observed_participant_source_id: Option<String>,
    linked_party_id: Option<String>,
    linked_contact_point_id: Option<String>,
    linked_case_id: Option<String>,
    auto_case_id: Option<String>,
    provider_sequence: Option<String>,
    kind: String,
    provider_message_id: Option<String>,
    body_ciphertext: Option<Vec<u8>>,
    nonce: Option<Vec<u8>>,
    key_version: Option<u32>,
    attachments_json: Option<String>,
    reply_id: Option<String>,
    reply_participant_source_id: Option<String>,
    employee_identity: Option<String>,
    reply_state: Option<String>,
    reply_version: Option<String>,
    provider_receipt_id: Option<String>,
}
pub(crate) enum TimelineValue {
    Observation(EventKind),
    Reply(Reply),
}
pub(crate) struct Timeline {
    pub entry_id: String,
    pub provider_event_id: Option<String>,
    pub observed_participant_source_id: Option<String>,
    pub linked_party_id: Option<String>,
    pub linked_contact_point_id: Option<String>,
    pub linked_case_id: Option<String>,
    pub auto_case_id: Option<String>,
    pub can_queue_addressed_reply: bool,
    pub sequence: Option<i64>,
    pub occurred_at: i64,
    pub value: TimelineValue,
    pub attachments: Option<Vec<Attachment>>,
}
fn parse_number(value: &str) -> Result<i64> {
    value.parse().map_err(|_| Error::Storage)
}
fn entry_key(value: &str) -> Result<()> {
    if let Some(reply) = value.strip_prefix("reply:") {
        return id(reply);
    }
    if value.strip_prefix("web-chat-entry-").is_some_and(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) {
        return Ok(());
    }
    Err(Error::Invalid)
}
fn cursor_key(key: &str) -> Result<()> {
    if key.starts_with("reply:") {
        return entry_key(key);
    }
    let (sequence, entry) = key
        .strip_prefix("event:")
        .and_then(|v| v.split_once(':'))
        .ok_or(Error::Invalid)?;
    if sequence.len() != 19 || sequence.parse::<i64>().ok().filter(|v| *v > 0).is_none() {
        return Err(Error::Invalid);
    }
    entry_key(entry)
}
fn cursor_parts<'a>(thread_id: &str, cursor: &'a str) -> Result<(i64, &'a str)> {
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
    let timestamp = time
        .parse::<i64>()
        .ok()
        .filter(|v| *v >= 0 && v.to_string() == time)
        .ok_or(Error::Invalid)?;
    cursor_key(key)?;
    Ok((timestamp, key))
}
pub(crate) async fn timeline(
    env: &Env,
    actor: &Actor,
    thread_id: &str,
    cursor: &str,
    size: u32,
    entry_id: Option<&str>,
) -> Result<Page<Timeline>> {
    let size = limit(size)?;
    if let Some(entry) = entry_id {
        entry_key(entry)?;
        if !cursor.is_empty() {
            return Err(Error::Invalid);
        }
    }
    let (after, key) = cursor_parts(thread_id, cursor)?;
    let db = db(env)?;
    let selected = thread(&db, actor, thread_id)
        .await?
        .ok_or(Error::NotFound)?;
    let rows=statement(&db,
        "SELECT h.entry_id,CAST(h.sort_at AS TEXT) sort_at,h.sort_key,h.provider_event_id,\
        CAST(h.provider_sequence AS TEXT) provider_sequence,h.kind,h.provider_message_id,h.body_ciphertext,h.nonce,h.key_version,h.attachments_json,\
        e.participant_source_id observed_participant_source_id,l.party_id linked_party_id,l.contact_point_id linked_contact_point_id,c.case_id linked_case_id,ac.id auto_case_id,\
        h.reply_id,q.participant_source_id reply_participant_source_id,h.employee_identity,h.reply_state,CAST(h.reply_version AS TEXT) reply_version,h.provider_receipt_id \
        FROM crm_web_chat_timeline h JOIN crm_web_chat_source_readers a ON a.tenant=h.tenant AND a.source_id=h.source_id \
        AND a.identity=?2 LEFT JOIN crm_web_chat_events e ON e.tenant=h.tenant AND e.source_id=h.source_id \
        AND e.thread_id=h.thread_id AND e.entry_id=h.entry_id AND e.provider_event_id=h.provider_event_id \
        LEFT JOIN crm_web_chat_participant_links l ON e.group_conversation=1 AND e.kind='visitor' AND l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id \
        LEFT JOIN crm_web_chat_participant_case_links c ON c.tenant=e.tenant AND c.thread_id=e.thread_id AND c.participant_source_id=e.participant_source_id AND c.party_id=l.party_id \
        AND EXISTS(SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=c.tenant AND sc.id=c.case_id AND sc.party_id=c.party_id) \
        LEFT JOIN crm_web_chat_replies q ON q.tenant=h.tenant AND q.thread_id=h.thread_id AND q.reply_id=h.reply_id \
        LEFT JOIN crm_support_cases ac ON ac.tenant=e.tenant AND ac.communication_channel='web_chat' AND ac.communication_source_id=e.source_id AND ac.communication_record_id=e.entry_id \
        WHERE h.tenant=?1 AND h.thread_id=?3 AND (?7 IS NULL OR h.entry_id=?7) \
        AND (h.sort_at>CAST(?4 AS INTEGER) OR (h.sort_at=CAST(?4 AS INTEGER) AND h.sort_key>?5)) \
        ORDER BY h.sort_at,h.sort_key LIMIT ?6",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),number(after),j(key),
          JsValue::from_f64(f64::from(size+1)),optional(entry_id)])?
        .all().await.map_err(|_|Error::Storage)?.results::<HistoryRow>().map_err(|_|Error::Storage)?;
    let paged = page(rows, size, |r| {
        format!("{thread_id}:{}:{}", r.sort_at, r.sort_key)
    });
    let mut items = Vec::with_capacity(paged.items.len());
    let mut reply_versions = Vec::new();
    for row in paged.items {
        let occurred_at = parse_number(&row.sort_at)?;
        if row.provider_event_id.is_some() != row.observed_participant_source_id.is_some() {
            return Err(Error::Storage);
        }
        let value = if row.kind == "handoff" {
            TimelineValue::Observation(EventKind::Handoff)
        } else {
            // Entry ID is also the exact original encryption AAD key.
            let body = telegram_messages::decrypt_web_chat_body(
                env,
                &actor.tenant,
                &selected.source_id,
                &row.entry_id,
                row.key_version.ok_or(Error::Storage)?,
                row.nonce.as_deref().ok_or(Error::Storage)?,
                row.body_ciphertext.as_deref().ok_or(Error::Storage)?,
            )
            .await
            .map_err(|_| Error::Storage)?;
            match row.kind.as_str() {
                "visitor" => TimelineValue::Observation(EventKind::Visitor {
                    message_id: row.provider_message_id.ok_or(Error::Storage)?,
                    body,
                }),
                "bot" => TimelineValue::Observation(EventKind::Bot {
                    message_id: row.provider_message_id.ok_or(Error::Storage)?,
                    body,
                }),
                "reply" => {
                    let reply_id = row.reply_id.ok_or(Error::Storage)?;
                    let version =
                        parse_number(row.reply_version.as_deref().ok_or(Error::Storage)?)?;
                    reply_versions.push((reply_id.clone(), version));
                    TimelineValue::Reply(Reply {
                        reply_id,
                        participant_source_id: row.reply_participant_source_id,
                        thread_id: thread_id.to_owned(),
                        employee_identity: row.employee_identity.ok_or(Error::Storage)?,
                        state: row.reply_state.ok_or(Error::Storage)?,
                        version,
                        queued_at: occurred_at,
                        provider_receipt_id: row.provider_receipt_id,
                        provider_message_id: row.provider_message_id,
                        body,
                    })
                }
                _ => return Err(Error::Storage),
            }
        };
        let attachments = row
            .attachments_json
            .as_deref()
            .map(|raw| {
                let values: Vec<Attachment> =
                    serde_json::from_str(raw).map_err(|_| Error::Storage)?;
                canonical_attachments(values).map_err(|_| Error::Storage)
            })
            .transpose()?;
        let can_queue_addressed_reply =
            if selected.group_conversation() && row.linked_party_id.is_some() {
                replies::can_queue_for(
                    env,
                    actor,
                    &selected,
                    row.observed_participant_source_id.as_deref(),
                )
                .await?
            } else {
                false
            };
        items.push(Timeline {
            entry_id: row.entry_id,
            provider_event_id: row.provider_event_id,
            observed_participant_source_id: row.observed_participant_source_id,
            linked_party_id: row.linked_party_id,
            linked_contact_point_id: row.linked_contact_point_id,
            linked_case_id: row.linked_case_id,
            auto_case_id: row.auto_case_id,
            can_queue_addressed_reply,
            sequence: row
                .provider_sequence
                .as_deref()
                .map(parse_number)
                .transpose()?,
            occurred_at,
            value,
            attachments,
        });
    }
    // A read across decrypt awaits may not return a stale reply outcome or
    // survive a lost membership/source permission. Only one bounded recheck.
    let versions = serde_json::to_string(&reply_versions).map_err(|_| Error::Storage)?;
    let valid=statement(&db,
        "SELECT t.thread_id FROM crm_web_chat_threads t JOIN crm_web_chat_source_readers a \
        ON a.tenant=t.tenant AND a.source_id=t.source_id AND a.identity=?2 WHERE t.tenant=?1 AND t.thread_id=?3 \
        AND t.version=CAST(?4 AS INTEGER) AND NOT EXISTS(SELECT 1 FROM json_each(?5) x WHERE NOT EXISTS(\
        SELECT 1 FROM crm_web_chat_replies r WHERE r.tenant=t.tenant AND r.thread_id=t.thread_id \
        AND r.reply_id=json_extract(x.value,'$[0]') AND r.version=CAST(json_extract(x.value,'$[1]') AS INTEGER)))",
        &[j(&actor.tenant),j(&actor.identity),j(thread_id),number(selected.version()?),j(&versions)])?
        .first::<String>(Some("thread_id")).await.map_err(|_|Error::Storage)?;
    if valid.is_none() {
        return Err(Error::Conflict);
    }
    Ok(Page {
        items,
        next: paged.next,
    })
}
