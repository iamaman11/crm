//! Document-owned circulation receipts and scoped reads; issued HTML stays in
//! the original immutable commercial document event.
use super::*;
use crm_documents::circulation::{ArtifactPolicy, Change, Delivery, SignatureState};

#[derive(Deserialize)]
struct Event {
    state: String,
    version: i64,
    digest: String,
    request_id: String,
}

async fn event_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
    delivery: bool,
) -> worker::Result<Option<Event>> {
    let sql = if delivery {
        "SELECT state,version,digest,request_id FROM crm_document_delivery_events WHERE tenant=? AND idem_key=?"
    } else {
        "SELECT state,version,digest,request_id FROM crm_document_artifact_policy_events WHERE tenant=? AND idem_key=?"
    };
    bind(db, sql, &[text(tenant), text(key)])?.first(None).await
}

fn replay_event<T: DeserializeOwned>(event: Event, digest: &str) -> Result<Saved<T>> {
    if event.digest != digest {
        return Err(conflict("DOCUMENT_CIRCULATION_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        value: decode(&event.state)?,
        version: event.version,
        original_request_id: event.request_id,
        replayed: true,
    })
}

async fn confirm_event<T: DeserializeOwned + PartialEq>(
    ctx: &Context<'_>,
    digest: &str,
    delivery: bool,
    next: T,
    write: worker::Result<worker::D1Result>,
) -> Result<Saved<T>> {
    let lookup = || event_receipt(ctx.db, &ctx.actor.tenant, ctx.key, delivery);
    let status = d1_write::confirm(
        write,
        lookup(),
        "DOCUMENT_CIRCULATION_CONFLICT",
        "DOCUMENT_CIRCULATION_UNCONFIRMED",
    )
    .await
    .map_err(|failure| {
        crate::diagnostics::mutation_error("documents.circulation", ctx.trace, failure)
    })?;
    match status {
        d1_write::Confirmation::Replayed(event) => replay_event(event, digest),
        d1_write::Confirmation::Applied => {
            let event = lookup().await.map_err(|_| storage())?.ok_or_else(storage)?;
            let mut saved = replay_event(event, digest)?;
            if saved.value != next || saved.original_request_id != ctx.trace {
                return Err(storage());
            }
            saved.replayed = false;
            Ok(saved)
        }
    }
}

pub(crate) async fn delivery(db: &D1Database, tenant: &str, delivery_id: &str) -> Result<Delivery> {
    id(delivery_id)?;
    let row = bind(
        db,
        "SELECT state FROM crm_document_delivery_heads WHERE tenant=? AND delivery_id=?",
        &[text(tenant), text(delivery_id)],
    )
    .map_err(|_| storage())?
    .first::<Row>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(missing)?;
    decode(&row.state)
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    cursor: &str,
    size: u32,
) -> Result<Vec<Delivery>> {
    id(document_id)?;
    optional_id(cursor)?;
    let rows = bind(db, "SELECT state FROM crm_document_delivery_heads WHERE tenant=? AND document_id=? AND delivery_id>? ORDER BY delivery_id LIMIT CAST(? AS INTEGER)",
        &[text(tenant),text(document_id),text(cursor),number(i64::from(size)+1)])
        .map_err(|_| storage())?.all().await.map_err(|_| storage())?.results::<Row>().map_err(|_| storage())?;
    rows.into_iter().map(|r| decode(&r.state)).collect()
}

pub(crate) async fn policy(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
) -> Result<Option<ArtifactPolicy>> {
    id(document_id)?;
    let row = bind(
        db,
        "SELECT state FROM crm_document_artifact_policy_heads WHERE tenant=? AND document_id=?",
        &[text(tenant), text(document_id)],
    )
    .map_err(|_| storage())?
    .first::<Row>(None)
    .await
    .map_err(|_| storage())?;
    row.map(|r| decode(&r.state)).transpose()
}

pub(crate) async fn receipt_evidence(
    db: &D1Database,
    tenant: &str,
    resource_id: &str,
    key: &str,
    is_delivery: bool,
) -> Result<Option<(i64, String)>> {
    let Some(event) = event_receipt(db, tenant, key, is_delivery)
        .await
        .map_err(|_| storage())?
    else {
        return Ok(None);
    };
    let matches = if is_delivery {
        decode::<Delivery>(&event.state)?.id == resource_id
    } else {
        decode::<ArtifactPolicy>(&event.state)?.document_id == resource_id
    };
    Ok(matches.then_some((event.version, event.request_id)))
}

#[derive(Serialize)]
pub(crate) struct RequestDelivery {
    pub id: String,
    pub document_id: String,
    pub document_version: i64,
    pub recipient: String,
    pub expires_at_ms: i64,
    pub request_signature: bool,
}

pub(crate) async fn request(ctx: &Context<'_>, input: RequestDelivery) -> Result<Saved<Delivery>> {
    let actor_version = ctx.admin().await?;
    let digest = hash(&("request", &ctx.actor.identity, &input))?;
    if let Some(event) = event_receipt(ctx.db, &ctx.actor.tenant, ctx.key, true)
        .await
        .map_err(|_| storage())?
    {
        return replay_event(event, &digest);
    }
    if policy(ctx.db, &ctx.actor.tenant, &input.document_id)
        .await?
        .is_some_and(|current| {
            current.quarantined
                || current
                    .retain_until_ms
                    .is_some_and(|expires| expires <= now())
        })
    {
        return Err(conflict("DOCUMENT_ARTIFACT_UNAVAILABLE"));
    }
    let doc = get(
        ctx.db,
        &ctx.actor.tenant,
        &input.document_id,
        Some(input.document_version),
    )
    .await?;
    if doc.status != Status::Issued {
        return Err(conflict("DOCUMENT_DELIVERY_NOT_ISSUED"));
    }
    let artifact = file_from_document(doc, Status::Issued)?;
    let next = Delivery {
        id: input.id,
        document_id: input.document_id,
        document_version: input.document_version,
        artifact_sha256: artifact.digest,
        recipient: input.recipient,
        expires_at_ms: input.expires_at_ms,
        version: 1,
        revoked: false,
        signature_state: if input.request_signature {
            SignatureState::Requested
        } else {
            SignatureState::NotRequested
        },
        observation: None,
    };
    next.validate_new(now()).map_err(invalid)?;
    append_delivery(ctx, &digest, next, "request", 0, actor_version).await
}

pub(crate) async fn change(
    ctx: &Context<'_>,
    delivery_id: &str,
    expected: i64,
    command: Change,
) -> Result<Saved<Delivery>> {
    let actor_version = ctx.admin().await?;
    let digest = hash(&(
        "change",
        &ctx.actor.identity,
        delivery_id,
        expected,
        &command,
    ))?;
    if let Some(event) = event_receipt(ctx.db, &ctx.actor.tenant, ctx.key, true)
        .await
        .map_err(|_| storage())?
    {
        return replay_event(event, &digest);
    }
    if let Change::Observe(observation) = &command {
        let prior = bind(ctx.db, "SELECT state,version,digest,request_id FROM crm_document_delivery_events WHERE tenant=? AND action='observe' AND json_extract(state,'$.observation.origin')=? AND json_extract(state,'$.observation.event_reference')=?",
            &[text(&ctx.actor.tenant),text(match observation.origin {crm_documents::circulation::EvidenceOrigin::Manual=>"manual",crm_documents::circulation::EvidenceOrigin::Fixture=>"fixture"}),text(&observation.event_reference)])
            .map_err(|_| storage())?.first::<Event>(None).await.map_err(|_| storage())?;
        if let Some(event) = prior {
            return replay_event(event, &digest);
        }
    }
    let current = delivery(ctx.db, &ctx.actor.tenant, delivery_id).await?;
    if current.version != expected {
        return Err(conflict("DOCUMENT_DELIVERY_VERSION_CONFLICT"));
    }
    let action = match &command {
        Change::Revoke => "revoke",
        Change::Observe(_) => "observe",
        Change::CancelSignature => "cancel",
        Change::ExpireSignature => "expire",
    };
    let next = current.change(command, now()).map_err(invalid)?;
    append_delivery(ctx, &digest, next, action, expected, actor_version).await
}

async fn append_delivery(
    ctx: &Context<'_>,
    digest: &str,
    next: Delivery,
    action: &str,
    expected: i64,
    actor_version: i64,
) -> Result<Saved<Delivery>> {
    let state = encode(&next)?;
    let write = bind(ctx.db, "INSERT INTO crm_document_delivery_events(tenant,delivery_id,document_id,document_version,version,action,state,actor,request_id,idem_key,digest) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_document_delivery_events WHERE tenant=? AND idem_key=?) AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1 AND version=CAST(? AS INTEGER)) AND (?<>'request' OR (EXISTS(SELECT 1 FROM crm_document_heads WHERE tenant=? AND document_id=? AND version=CAST(? AS INTEGER) AND status='issued') AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=? AND p.document_id=? AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=CAST(? AS INTEGER)))))",
        &[text(&ctx.actor.tenant),text(&next.id),text(&next.document_id),number(next.document_version),number(next.version),text(action),text(&state),text(&ctx.actor.identity),text(ctx.trace),text(ctx.key),text(digest),
          text(&ctx.actor.tenant),text(&next.id),number(expected),text(&ctx.actor.tenant),text(ctx.key),text(&ctx.actor.tenant),text(&ctx.actor.identity),number(actor_version),
          text(action),text(&ctx.actor.tenant),text(&next.document_id),number(next.document_version),text(&ctx.actor.tenant),text(&next.document_id),number(now())])
        .map_err(|_| storage())?.run().await;
    confirm_event(ctx, digest, true, next, write).await
}

#[derive(Serialize)]
pub(crate) struct PolicyInput {
    pub document_id: String,
    pub document_version: i64,
    pub retain_until_ms: Option<i64>,
    pub legal_hold: bool,
    pub quarantined: bool,
    pub reason: String,
}

pub(crate) async fn set_policy(
    ctx: &Context<'_>,
    input: PolicyInput,
    expected: Option<i64>,
) -> Result<Saved<ArtifactPolicy>> {
    let actor_version = ctx.admin().await?;
    let digest = hash(&("policy", &ctx.actor.identity, expected, &input))?;
    if let Some(event) = event_receipt(ctx.db, &ctx.actor.tenant, ctx.key, false)
        .await
        .map_err(|_| storage())?
    {
        return replay_event(event, &digest);
    }
    let current = policy(ctx.db, &ctx.actor.tenant, &input.document_id).await?;
    if current.as_ref().map(|p| p.version) != expected {
        return Err(conflict("DOCUMENT_ARTIFACT_POLICY_CONFLICT"));
    }
    let doc = get(
        ctx.db,
        &ctx.actor.tenant,
        &input.document_id,
        Some(input.document_version),
    )
    .await?;
    if doc.status != Status::Issued {
        return Err(conflict("DOCUMENT_ARTIFACT_NOT_ISSUED"));
    }
    let file = file_from_document(doc, Status::Issued)?;
    let next = ArtifactPolicy {
        document_id: input.document_id,
        document_version: input.document_version,
        artifact_sha256: file.digest,
        version: expected
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(|| conflict("DOCUMENT_ARTIFACT_POLICY_CONFLICT"))?,
        retain_until_ms: input.retain_until_ms,
        legal_hold: input.legal_hold,
        quarantined: input.quarantined,
        reason: input.reason,
    };
    next.validate(current.as_ref()).map_err(invalid)?;
    let state = encode(&next)?;
    let write = bind(ctx.db, "INSERT INTO crm_document_artifact_policy_events(tenant,document_id,document_version,version,state,actor,request_id,idem_key,digest) SELECT ?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_document_artifact_policy_events WHERE tenant=? AND document_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_events WHERE tenant=? AND idem_key=?) AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1 AND version=CAST(? AS INTEGER))",
        &[text(&ctx.actor.tenant),text(&next.document_id),number(next.document_version),number(next.version),text(&state),text(&ctx.actor.identity),text(ctx.trace),text(ctx.key),text(&digest),
          text(&ctx.actor.tenant),text(&next.document_id),number(expected.unwrap_or(0)),text(&ctx.actor.tenant),text(ctx.key),text(&ctx.actor.tenant),text(&ctx.actor.identity),number(actor_version)])
        .map_err(|_| storage())?.run().await;
    confirm_event(ctx, &digest, false, next, write).await
}

pub(crate) async fn buyer_download(
    db: &D1Database,
    actor: &access::Actor,
    delivery_id: &str,
    document_version: i64,
) -> Result<(Download, Delivery)> {
    id(delivery_id)?;
    version(document_version)?;
    let deny = || ConnectError::permission_denied("DOCUMENT_DELIVERY_DENIED");
    if actor.role != "buyer" || actor.scope_grant_id.as_deref() != Some(delivery_id) {
        return Err(deny());
    }
    #[derive(Deserialize)]
    struct Artifact {
        document_state: String,
        delivery_state: String,
    }
    let row = bind(db, "SELECT d.state document_state,g.state delivery_state FROM crm_document_delivery_heads g JOIN crm_document_heads d ON d.tenant=g.tenant AND d.document_id=g.document_id AND d.version=g.document_version WHERE g.tenant=? AND g.delivery_id=? AND g.document_version=CAST(? AS INTEGER) AND d.status='issued' AND json_extract(g.state,'$.recipient')=? AND json_extract(g.state,'$.revoked')=0 AND json_extract(g.state,'$.expires_at_ms')>CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=d.tenant AND p.document_id=d.document_id AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=CAST(? AS INTEGER)))",
        &[text(&actor.tenant),text(delivery_id),number(document_version),text(&actor.identity),number(now()),number(now())])
        .map_err(|_| storage())?.first::<Artifact>(None).await.map_err(|_| storage())?.ok_or_else(deny)?;
    let grant: Delivery = decode(&row.delivery_state)?;
    let file = file_from_document(decode(&row.document_state)?, Status::Issued)?;
    if file.digest != grant.artifact_sha256 {
        return Err(storage());
    }
    Ok((file, grant))
}
