//! Local calendar change requests and links. The signed adapter is the only
//! actor allowed to begin an effect or report its provider outcome.
use super::*;
use crm_communications::{
    CalendarIntentObservation, ExternalCalendarIntent, ExternalCalendarLink,
    ExternalCalendarLinkKind, ExternalEffectState, ProviderReceiptId,
};

#[derive(Deserialize)]
pub(crate) struct ChangeRow {
    pub source_id: String,
    pub intent_id: String,
    pub external_event_id: String,
    base_revision: String,
    source_version: String,
    version: String,
    desired: String,
    pub state: String,
    pub provider_receipt_id: Option<String>,
    pub result_observation_id: Option<String>,
}

impl ChangeRow {
    pub fn base_revision(&self) -> Result<i64> {
        self.base_revision.parse().map_err(|_| Error::Storage)
    }

    pub fn source_version(&self) -> Result<i64> {
        self.source_version.parse().map_err(|_| Error::Storage)
    }

    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }

    pub fn desired(&self) -> Result<Snapshot> {
        let mut snapshot: Snapshot =
            serde_json::from_str(&self.desired).map_err(|_| Error::Storage)?;
        snapshot.canonical().map_err(|_| Error::Storage)?;
        Ok(snapshot)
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

const CHANGE_COLUMNS: &str = "c.source_id,c.intent_id,c.external_event_id,CAST(c.base_revision AS TEXT) AS base_revision,\
     CAST(c.source_version AS TEXT) AS source_version,CAST(c.version AS TEXT) AS version,\
     c.desired,c.state,c.provider_receipt_id,c.result_observation_id";

async fn change(
    db: &D1Database,
    actor: &Actor,
    source_id: &str,
    intent_id: &str,
) -> Result<ChangeRow> {
    let sql = format!(
        "SELECT {CHANGE_COLUMNS} FROM crm_external_calendar_changes c JOIN crm_external_calendar_sources s \
         ON s.tenant=c.tenant AND s.source_id=c.source_id WHERE s.tenant=?1 AND {SOURCE_ACCESS} \
         AND c.source_id=?3 AND c.intent_id=?4"
    );
    statement(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(source_id),
            j(intent_id),
        ],
    )?
    .first::<ChangeRow>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::NotFound)
}

fn observation(actor: &Actor, row: &Event) -> Result<ExternalCalendarObservation> {
    let key = ExternalCalendarKey::try_new(
        TenantId::try_new(&actor.tenant).map_err(|_| Error::Invalid)?,
        &row.source_id,
        &row.external_event_id,
    )
    .map_err(|_| Error::Storage)?;
    ExternalCalendarObservation::try_new(
        key,
        row.revision()?,
        row.value()?.canonical().map_err(|_| Error::Storage)?,
    )
    .map_err(|_| Error::Storage)
}

pub(crate) struct QueueChange {
    pub source_id: String,
    pub event_id: String,
    pub intent_id: String,
    pub base_revision: i64,
    pub source_version: i64,
    pub desired: Snapshot,
}

pub(crate) async fn queue_change(
    env: &Env,
    op: &Mutation<'_>,
    mut input: QueueChange,
) -> Result<Receipt> {
    source_id(&input.source_id)?;
    opaque(&input.event_id)?;
    source_id(&input.intent_id)?;
    if input.base_revision <= 0 || input.source_version <= 0 {
        return Err(Error::Invalid);
    }
    let desired = input.desired.canonical()?;
    let encoded = serde_json::to_string(&input.desired).map_err(|_| Error::Invalid)?;
    let digest = hash(&[
        "queue_change",
        &input.source_id,
        &input.event_id,
        &input.intent_id,
        &input.base_revision.to_string(),
        &input.source_version.to_string(),
        &encoded,
    ]);
    let db = db(env)?;
    require_admin(&db, op.actor).await?;
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&digest);
    }
    let selected = source(&db, op.actor, &input.source_id).await?;
    if !selected.enabled() || selected.version()? != input.source_version {
        return Err(Error::Conflict);
    }
    let base = current(&db, op.actor, &input.source_id, &input.event_id)
        .await?
        .ok_or(Error::NotFound)?;
    if base.revision()? != input.base_revision {
        return Err(Error::Conflict);
    }
    ExternalCalendarIntent::try_new(observation(op.actor, &base)?, desired)
        .map_err(|_| Error::Invalid)?;
    let stmt = statement(
        &db,
        "INSERT INTO crm_external_calendar_changes(tenant,source_id,intent_id,external_event_id,\
         base_revision,source_version,desired,state,version,requested_by,actor_identity,request_id,\
         idem_key,command_digest) SELECT ?1,?2,?3,?4,CAST(?5 AS INTEGER),CAST(?6 AS INTEGER),?7,\
         'queued',1,?8,?8,?9,?10,?11 WHERE EXISTS(SELECT 1 FROM crm_external_calendar_sources s \
         WHERE s.tenant=?1 AND s.source_id=?2 AND s.enabled=1 AND s.version=CAST(?6 AS INTEGER)) \
         AND EXISTS(SELECT 1 FROM crm_external_calendar_events e WHERE e.tenant=?1 AND e.source_id=?2 \
         AND e.external_event_id=?4 AND e.provider_revision=CAST(?5 AS INTEGER) AND e.cancelled=0) \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(&input.source_id),
            j(&input.intent_id),
            j(&input.event_id),
            number(input.base_revision),
            number(input.source_version),
            j(&encoded),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
        ],
    )?;
    commit(&db, op, &digest, stmt).await
}

pub(crate) enum Transition {
    Begin,
    Unknown,
    Cancel,
    Confirm {
        receipt_id: String,
        observation_id: String,
    },
    Reject {
        receipt_id: String,
    },
}

impl Transition {
    fn fields(&self) -> (&'static str, Option<&str>, Option<&str>) {
        match self {
            Self::Begin => ("started", None, None),
            Self::Unknown => ("unknown", None, None),
            Self::Cancel => ("cancelled", None, None),
            Self::Confirm {
                receipt_id,
                observation_id,
            } => ("confirmed", Some(receipt_id), Some(observation_id)),
            Self::Reject { receipt_id } => ("rejected", Some(receipt_id), None),
        }
    }
}

async fn accepted_revision(
    db: &D1Database,
    actor: &Actor,
    row: &ChangeRow,
    revision: i64,
) -> Result<Event> {
    let sql = format!(
        "SELECT {EVENT_COLUMNS} FROM crm_external_calendar_observations o \
         JOIN crm_external_calendar_sources s ON s.tenant=o.tenant AND s.source_id=o.source_id \
         WHERE s.tenant=?1 AND {SOURCE_ACCESS} AND o.source_id=?3 AND o.external_event_id=?4 \
         AND o.disposition='advance' AND o.provider_revision=CAST(?5 AS INTEGER)"
    );
    statement(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(&row.source_id),
            j(&row.external_event_id),
            number(revision),
        ],
    )?
    .first::<Event>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::NotFound)
}

async fn confirmation_observation(
    db: &D1Database,
    actor: &Actor,
    row: &ChangeRow,
    observation_id: &str,
) -> Result<Event> {
    let sql = format!(
        "SELECT {EVENT_COLUMNS} FROM crm_external_calendar_observations o \
         JOIN crm_external_calendar_sources s ON s.tenant=o.tenant AND s.source_id=o.source_id \
         WHERE s.tenant=?1 AND {SOURCE_ACCESS} AND o.source_id=?3 AND o.external_event_id=?4 \
         AND o.disposition='advance' AND o.observation_id=?5"
    );
    statement(
        db,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(&row.source_id),
            j(&row.external_event_id),
            j(observation_id),
        ],
    )?
    .first::<Event>(None)
    .await
    .map_err(|_| Error::Storage)?
    .ok_or(Error::Conflict)
}

pub(crate) async fn transition_change(
    env: &Env,
    op: &Mutation<'_>,
    source_key: &str,
    intent_id: &str,
    expected: i64,
    transition: Transition,
) -> Result<Receipt> {
    source_id(source_key)?;
    source_id(intent_id)?;
    let (state, provider_receipt, result_observation) = transition.fields();
    let provider_id = provider_receipt
        .map(ProviderReceiptId::try_new)
        .transpose()
        .map_err(|_| Error::Invalid)?;
    if let Some(id) = result_observation {
        opaque(id)?;
    }
    let digest = hash(&[
        "transition_change",
        source_key,
        intent_id,
        &expected.to_string(),
        state,
        provider_receipt.unwrap_or_default(),
        result_observation.unwrap_or_default(),
    ]);
    let db = db(env)?;
    let selected = source(&db, op.actor, source_key).await?;
    let service = op.actor.identity == selected.adapter_identity
        && selected.enabled()
        && op.actor.role == "admin";
    if matches!(transition, Transition::Cancel)
        || (matches!(transition, Transition::Unknown) && !service)
    {
        require_admin(&db, op.actor).await?;
    } else if !service {
        return Err(Error::Forbidden);
    }
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&digest);
    }
    let row = change(&db, op.actor, source_key, intent_id).await?;
    if row.version()? != expected {
        return Err(Error::Conflict);
    }
    let mut effect = row.effect()?;
    match &transition {
        Transition::Begin => {
            if selected.version()? != row.source_version()? {
                return Err(Error::Conflict);
            }
            let event = current(&db, op.actor, source_key, &row.external_event_id)
                .await?
                .ok_or(Error::NotFound)?;
            if event.revision()? != row.base_revision()? {
                return Err(Error::Conflict);
            }
            effect
                .begin_after_authorization()
                .map_err(|_| Error::Conflict)?;
        }
        Transition::Unknown => {
            if row.state != "started" {
                return Err(Error::Conflict);
            }
            effect.mark_unknown().map_err(|_| Error::Conflict)?;
        }
        Transition::Cancel => {
            if row.state != "queued" {
                return Err(Error::Conflict);
            }
            effect.cancel_unstarted().map_err(|_| Error::Conflict)?;
        }
        Transition::Confirm { observation_id, .. } => {
            if !matches!(
                effect,
                ExternalEffectState::Started | ExternalEffectState::Unknown
            ) {
                return Err(Error::Conflict);
            }
            let base = accepted_revision(&db, op.actor, &row, row.base_revision()?).await?;
            let intended = ExternalCalendarIntent::try_new(
                observation(op.actor, &base)?,
                row.desired()?.canonical().map_err(|_| Error::Storage)?,
            )
            .map_err(|_| Error::Storage)?;
            let result = confirmation_observation(&db, op.actor, &row, observation_id).await?;
            if intended.classify_observation(&observation(op.actor, &result)?)
                != CalendarIntentObservation::MatchesDesired
            {
                return Err(Error::Conflict);
            }
            effect
                .reconcile_confirmed(provider_id.ok_or(Error::Invalid)?)
                .map_err(|_| Error::Conflict)?;
        }
        Transition::Reject { .. } => {
            if !matches!(
                effect,
                ExternalEffectState::Started | ExternalEffectState::Unknown
            ) {
                return Err(Error::Conflict);
            }
            effect.reconcile_rejected().map_err(|_| Error::Conflict)?;
        }
    }
    let stmt = statement(
        &db,
        "UPDATE crm_external_calendar_changes SET state=?1,provider_receipt_id=?2,\
         result_observation_id=?3,version=version+1,actor_identity=?4,request_id=?5,idem_key=?6,\
         command_digest=?7 WHERE tenant=?8 AND source_id=?9 AND intent_id=?10 \
         AND version=CAST(?11 AS INTEGER) AND state=?12",
        &[
            j(state),
            provider_receipt.map_or(JsValue::NULL, j),
            result_observation.map_or(JsValue::NULL, j),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            j(&op.actor.tenant),
            j(source_key),
            j(intent_id),
            number(expected),
            j(&row.state),
        ],
    )?;
    commit(&db, op, &digest, stmt).await
}

pub(crate) async fn list_changes(
    env: &Env,
    actor: &Actor,
    source_key: &str,
    event_id: Option<&str>,
    cursor: &str,
    limit: u32,
) -> Result<Page<ChangeRow>> {
    source_id(source_key)?;
    if !cursor.is_empty() {
        source_id(cursor)?;
    }
    if let Some(id) = event_id {
        opaque(id)?;
    }
    let limit = page_size(limit)?;
    let sql = format!(
        "SELECT {CHANGE_COLUMNS} FROM crm_external_calendar_changes c JOIN crm_external_calendar_sources s \
         ON s.tenant=c.tenant AND s.source_id=c.source_id WHERE s.tenant=?1 AND {SOURCE_ACCESS} \
         AND c.source_id=?3 AND c.intent_id>?4 AND (?6 IS NULL OR c.external_event_id=?6) \
         ORDER BY c.intent_id LIMIT ?5"
    );
    let rows = statement(
        &db(env)?,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(source_key),
            j(cursor),
            JsValue::from_f64(f64::from(limit + 1)),
            event_id.map_or(JsValue::NULL, j),
        ],
    )?
    .all()
    .await
    .map_err(|_| Error::Storage)?
    .results::<ChangeRow>()
    .map_err(|_| Error::Storage)?;
    Ok(page(rows, limit, |row| &row.intent_id))
}

#[derive(Deserialize)]
pub(crate) struct ActivityLinkRow {
    task_id: Option<String>,
    interaction_id: Option<String>,
    version: String,
}

impl ActivityLinkRow {
    pub fn version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| Error::Storage)
    }

    pub fn link(&self) -> Result<Option<ExternalCalendarLink>> {
        match (&self.task_id, &self.interaction_id) {
            (Some(id), None) => ExternalCalendarLink::task(id)
                .map(Some)
                .map_err(|_| Error::Storage),
            (None, Some(id)) => ExternalCalendarLink::interaction(id)
                .map(Some)
                .map_err(|_| Error::Storage),
            (None, None) => Ok(None),
            _ => Err(Error::Storage),
        }
    }
}

async fn link_visible(db: &D1Database, actor: &Actor, link: &ExternalCalendarLink) -> Result<bool> {
    match link.kind() {
        ExternalCalendarLinkKind::Task => {
            Ok(crate::activity_tasks::stored(db, &actor.tenant, link.id())
                .await
                .map_err(|_| Error::Storage)?
                .is_some())
        }
        ExternalCalendarLinkKind::Interaction => {
            Ok(
                crate::activity_interactions::get_visible(db, actor, link.id())
                    .await
                    .map_err(|_| Error::Storage)?
                    .is_some(),
            )
        }
    }
}

pub(crate) async fn get_activity_link(
    env: &Env,
    actor: &Actor,
    source_key: &str,
    event_id: &str,
) -> Result<Option<ActivityLinkRow>> {
    if actor.identity.starts_with("service:") {
        return Err(Error::Forbidden);
    }
    get_event(env, actor, source_key, event_id).await?;
    let db = db(env)?;
    let sql = format!(
        "SELECT l.task_id,l.interaction_id,CAST(l.version AS TEXT) AS version \
         FROM crm_external_calendar_activity_links l JOIN crm_external_calendar_sources s \
         ON s.tenant=l.tenant AND s.source_id=l.source_id WHERE s.tenant=?1 AND {SOURCE_ACCESS} \
         AND l.source_id=?3 AND l.external_event_id=?4"
    );
    let row = statement(
        &db,
        &sql,
        &[
            j(&actor.tenant),
            j(&actor.identity),
            j(source_key),
            j(event_id),
        ],
    )?
    .first::<ActivityLinkRow>(None)
    .await
    .map_err(|_| Error::Storage)?;
    if let Some(link) = row
        .as_ref()
        .map(ActivityLinkRow::link)
        .transpose()?
        .flatten()
        && !link_visible(&db, actor, &link).await?
    {
        return Err(Error::NotFound);
    }
    Ok(row)
}

pub(crate) async fn set_activity_link(
    env: &Env,
    op: &Mutation<'_>,
    source_key: &str,
    event_id: &str,
    link: Option<ExternalCalendarLink>,
    expected: Option<i64>,
) -> Result<Receipt> {
    source_id(source_key)?;
    opaque(event_id)?;
    let db = db(env)?;
    require_admin(&db, op.actor).await?;
    let (task, interaction) = match &link {
        Some(link) if link.kind() == ExternalCalendarLinkKind::Task => (Some(link.id()), None),
        Some(link) => (None, Some(link.id())),
        None => (None, None),
    };
    let digest = hash(&[
        "link_activity",
        source_key,
        event_id,
        task.unwrap_or_default(),
        interaction.unwrap_or_default(),
        &expected.map(|v| v.to_string()).unwrap_or_default(),
    ]);
    get_event(env, op.actor, source_key, event_id).await?;
    if let Some(link) = &link
        && !link_visible(&db, op.actor, link).await?
    {
        return Err(Error::NotFound);
    }
    if let Some(saved) = receipt(&db, op.actor, op.key).await? {
        return saved.check(&digest);
    }
    let existing = get_activity_link(env, op.actor, source_key, event_id).await?;
    if existing
        .as_ref()
        .map(ActivityLinkRow::version)
        .transpose()?
        != expected
    {
        return Err(Error::Conflict);
    }
    if existing
        .as_ref()
        .map(ActivityLinkRow::link)
        .transpose()?
        .flatten()
        == link
    {
        return Err(Error::Conflict);
    }
    let stmt = statement(
        &db,
        "INSERT INTO crm_external_calendar_activity_links(tenant,source_id,external_event_id,\
         task_id,interaction_id,version,actor_identity,request_id,idem_key,command_digest) \
         SELECT ?1,?2,?3,?4,?5,1,?6,?7,?8,?9 WHERE ?10 IS NULL \
         ON CONFLICT DO NOTHING",
        &[
            j(&op.actor.tenant),
            j(source_key),
            j(event_id),
            task.map_or(JsValue::NULL, j),
            interaction.map_or(JsValue::NULL, j),
            j(&op.actor.identity),
            j(op.request_id),
            j(op.key),
            j(&digest),
            optional_number(expected),
        ],
    )?;
    if let Some(expected) = expected {
        let update = statement(
            &db,
            "UPDATE crm_external_calendar_activity_links SET task_id=?1,interaction_id=?2,\
             version=version+1,actor_identity=?3,request_id=?4,idem_key=?5,command_digest=?6 \
             WHERE tenant=?7 AND source_id=?8 AND external_event_id=?9 AND version=CAST(?10 AS INTEGER)",
            &[
                task.map_or(JsValue::NULL, j),
                interaction.map_or(JsValue::NULL, j),
                j(&op.actor.identity),
                j(op.request_id),
                j(op.key),
                j(&digest),
                j(&op.actor.tenant),
                j(source_key),
                j(event_id),
                number(expected),
            ],
        )?;
        commit(&db, op, &digest, update).await
    } else {
        commit(&db, op, &digest, stmt).await
    }
}
