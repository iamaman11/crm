use super::*;

const BATCH: f64 = 32.0;

#[derive(Default, Deserialize)]
struct Cursor {
    channel: String,
    tenant: String,
    source_id: String,
    record_id: String,
}

impl Cursor {
    fn values(&self) -> [JsValue; 4] {
        [
            text(&self.channel),
            text(&self.tenant),
            text(&self.source_id),
            text(&self.record_id),
        ]
    }
}

#[derive(Deserialize)]
struct Pending {
    #[serde(flatten)]
    cursor: Cursor,
    actor_identity: String,
}

async fn pending(db: &D1Database, after: &Cursor) -> Result<Vec<Pending>> {
    let mut values = after.values().to_vec();
    values.push(JsValue::from_f64(BATCH));
    bind(
        db,
        "SELECT channel,tenant,source_id,record_id,actor_identity FROM crm_communication_intake_pending WHERE (channel,tenant,source_id,record_id)>(?1,?2,?3,?4) ORDER BY channel,tenant,source_id,record_id LIMIT ?5",
        &values,
    )?
    .all()
    .await?
    .results()
}

/// The original signed event supplies the service identity and correlation ID.
/// No synthetic HTTP request or independent Case executor is introduced.
pub(super) async fn dispatch(db: &D1Database) -> Result<(u32, u32)> {
    let mut after = bind(
        db,
        "SELECT channel,tenant,source_id,record_id FROM crm_communication_intake_cursor WHERE id=1",
        &[],
    )?
    .first::<Cursor>(None)
    .await?
    .unwrap_or_default();
    let mut rows = pending(db, &after).await?;
    if rows.is_empty() && !after.channel.is_empty() {
        bind(db, "DELETE FROM crm_communication_intake_cursor WHERE id=1 AND (channel,tenant,source_id,record_id)=(?1,?2,?3,?4)", &after.values())?
            .run()
            .await?;
        after = Cursor::default();
        rows = pending(db, &after).await?;
    }
    let mut processed = 0;
    let mut failed = 0;
    for row in rows {
        let c = &row.cursor;
        let result = match c.channel.as_str() {
            "web_chat" => crate::web_chat::recover_intake_case(
                db,
                &c.tenant,
                &row.actor_identity,
                &c.source_id,
                &c.record_id,
            )
            .await
            .map_err(|error| format!("{error:?}")),
            "sms" | "telephony" => crate::phone_channels::recover_intake_case(
                db,
                &c.tenant,
                &row.actor_identity,
                &c.source_id,
                &c.record_id,
                if c.channel == "sms" {
                    crate::phone_channels::Channel::Sms
                } else {
                    crate::phone_channels::Channel::Telephony
                },
            )
            .await
            .map_err(|error| format!("{error:?}")),
            "telegram" | "email" => recover_pinned(
                db,
                &c.tenant,
                &c.source_id,
                &c.record_id,
                if c.channel == "telegram" {
                    CommunicationChannel::Telegram
                } else {
                    CommunicationChannel::Email
                },
            )
            .await
            .map_err(|error| error.to_string()),
            _ => Err("INVALID_CHANNEL".to_owned()),
        };
        match result {
            Ok(Some(_)) => processed += 1,
            Ok(None) => (),
            Err(code) => {
                failed += 1;
                worker::console_error!(
                    "CRM_COMMUNICATION_INTAKE_RECOVERY_FAILED record={} code={}",
                    c.record_id,
                    code
                );
            }
        }
        let mut values = c.values().to_vec();
        values.extend(after.values());
        if after.channel.is_empty() {
            bind(db, "INSERT INTO crm_communication_intake_cursor(id,channel,tenant,source_id,record_id) VALUES(1,?1,?2,?3,?4) ON CONFLICT(id) DO NOTHING", &values[..4])?.run().await?;
        } else {
            bind(db, "UPDATE crm_communication_intake_cursor SET channel=?1,tenant=?2,source_id=?3,record_id=?4 WHERE id=1 AND (channel,tenant,source_id,record_id)=(?5,?6,?7,?8)", &values)?.run().await?;
        }
        after = row.cursor;
    }
    Ok((processed, failed))
}

/// Both original observation owners expose the same live, pinned authority.
async fn recover_pinned(
    db: &D1Database,
    tenant: &str,
    source_id: &str,
    record_id: &str,
    channel: CommunicationChannel,
) -> Result<Option<(String, String)>> {
    let query = match channel {
        CommunicationChannel::Telegram => {
            "SELECT party_id,contact_point_id,contact_version,queue_id,request_id,actor_identity FROM crm_telegram_intake_records WHERE tenant=? AND source_id=? AND record_id=?"
        }
        CommunicationChannel::Email => {
            "SELECT party_id,contact_point_id,contact_version,queue_id,request_id,actor_identity FROM crm_email_intake_records WHERE tenant=? AND source_id=? AND record_id=?"
        }
        _ => {
            return Err(worker::Error::RustError(
                "INVALID_PINNED_CHANNEL".to_owned(),
            ));
        }
    };
    let (case_id, key) = communication_identity(tenant, channel, source_id, record_id);
    if let Some((_, request_id)) = evidence(db, tenant, &key, "case", &case_id).await? {
        return Ok(Some((case_id, request_id)));
    }
    #[derive(Deserialize)]
    struct Intake {
        party_id: String,
        contact_point_id: String,
        contact_version: i64,
        queue_id: String,
        request_id: String,
        actor_identity: String,
    }
    let Some(candidate) = bind(db, query, &[text(tenant), text(source_id), text(record_id)])?
        .first::<Intake>(None)
        .await?
    else {
        return Ok(None);
    };
    let Some(point) = crate::contact_points::load(db, tenant, &candidate.contact_point_id).await?
    else {
        return Ok(None);
    };
    if point.version() != candidate.contact_version
        || !point.is_valid_at(now_nanos())
        || !point.verification().is_verified()
    {
        return Ok(None);
    }
    let ctx = Context {
        db,
        tenant,
        actor: &candidate.actor_identity,
        request_id: &candidate.request_id,
        key: &key,
    };
    let result = create_communication_case(
        &ctx,
        case_id,
        CommunicationIntake {
            party_id: candidate.party_id,
            queue_id: candidate.queue_id,
            origin: CommunicationOrigin {
                channel,
                source_id: source_id.to_owned(),
                record_id: record_id.to_owned(),
                contact_version: candidate.contact_version,
            },
        },
    )
    .await?;
    let saved = result
        .map_err(|_| worker::Error::RustError(format!("{}_INTAKE_UNCONFIRMED", channel.name())))?;
    Ok(Some((saved.record.id, saved.original_request_id)))
}
