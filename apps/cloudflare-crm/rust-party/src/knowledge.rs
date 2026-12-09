//! Knowledge owner persistence boundary: signed actor, tenant-scoped CAS and
//! original immutable receipts. D1 triggers commit state and audit together.
use super::{access, bind, d1_write, now_nanos};
use connectrpc::{ConnectError, ErrorCode};
use crm_knowledge::{Action, Content, Revision, Status, valid_id, valid_locale};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

type Result<T> = std::result::Result<T, ConnectError>;
#[derive(Deserialize)]
struct Row {
    state: String,
}
pub(super) struct Saved {
    pub revision: Revision,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}
fn storage() -> ConnectError {
    ConnectError::unavailable("KNOWLEDGE_D1_UNAVAILABLE")
}
fn invalid(code: &'static str) -> ConnectError {
    ConnectError::invalid_argument(code)
}
fn conflict(code: &'static str) -> ConnectError {
    ConnectError::new(ErrorCode::Aborted, code)
}
fn missing() -> ConnectError {
    ConnectError::not_found("KNOWLEDGE_REVISION_NOT_FOUND")
}
fn now() -> i64 {
    now_nanos() / 1_000_000
}
fn s(v: &str) -> JsValue {
    JsValue::from_str(v)
}
fn n(v: i64) -> JsValue {
    JsValue::from_f64(v as f64)
}
fn decode(value: &str) -> Result<Revision> {
    serde_json::from_str(value).map_err(|_| storage())
}
fn hash(value: serde_json::Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}
pub(super) fn identity(article: &str, locale: &str, revision: Option<&str>) -> Result<()> {
    if !valid_id(article) || !valid_locale(locale) || revision.is_some_and(|r| !valid_id(r)) {
        return Err(invalid("KNOWLEDGE_ID_INVALID"));
    }
    Ok(())
}
async fn admin(db: &D1Database, actor: &access::Actor) -> Result<()> {
    #[derive(Deserialize)]
    struct Active {
        active: i64,
    }
    if actor.role != "admin" {
        return Err(ConnectError::permission_denied("KNOWLEDGE_ADMIN_REQUIRED"));
    }
    let found = bind(
        db,
        "SELECT active FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
        &[s(&actor.tenant), s(&actor.identity)],
    )
    .map_err(|_| storage())?
    .first::<Active>(None)
    .await
    .map_err(|_| storage())?;
    if !found.is_some_and(|r| r.active == 1) {
        return Err(ConnectError::permission_denied("KNOWLEDGE_ADMIN_REQUIRED"));
    }
    Ok(())
}
async fn stored(
    db: &D1Database,
    actor: &access::Actor,
    article: &str,
    locale: &str,
    id: Option<&str>,
) -> Result<Revision> {
    identity(article, locale, id)?;
    let row = bind(db, "SELECT state FROM crm_knowledge_revisions WHERE tenant=? AND article_id=? AND locale=? AND ((?<>'' AND revision_id=?) OR (?='' AND status='published'))",
        &[s(&actor.tenant),s(article),s(locale),s(id.unwrap_or("")),s(id.unwrap_or("")),s(id.unwrap_or(""))])
        .map_err(|_| storage())?.first::<Row>(None).await.map_err(|_| storage())?.ok_or_else(missing)?;
    decode(&row.state)
}
pub(super) async fn get(
    db: &D1Database,
    actor: &access::Actor,
    article: &str,
    locale: &str,
    id: Option<&str>,
) -> Result<Revision> {
    let revision = stored(db, actor, article, locale, id).await?;
    if (actor.role != "admin" || id.is_none()) && !revision.visible(now()) {
        return Err(missing());
    }
    Ok(revision)
}
async fn receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> worker::Result<Option<d1_write::Receipt>> {
    bind(db,"SELECT digest,state,original_request_id FROM crm_knowledge_receipts WHERE tenant=? AND key=?", &[s(tenant),s(key)])?
        .first::<d1_write::Receipt>(None).await
}
fn replay(row: d1_write::Receipt, digest: &str) -> Result<Saved> {
    if row.digest != digest {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        revision: decode(&row.state)?,
        replayed: true,
        original_request_id: row.original_request_id,
    })
}
pub(super) async fn evidence(
    db: &D1Database,
    actor: &access::Actor,
    revision: &Revision,
    key: &str,
) -> Result<Option<(i64, String)>> {
    if actor.role != "admin" {
        return Ok(None);
    }
    let Some(row) = receipt(db, &actor.tenant, key)
        .await
        .map_err(|_| storage())?
    else {
        return Ok(None);
    };
    let previous = decode(&row.state)?;
    if previous.article_id != revision.article_id
        || previous.locale != revision.locale
        || previous.revision_id != revision.revision_id
    {
        return Ok(None);
    }
    Ok(row.original_request_id.map(|r| (previous.version, r)))
}
async fn finish(
    db: &D1Database,
    actor: &access::Actor,
    key: &str,
    digest: &str,
    trace: &str,
    next: Revision,
    write: worker::Result<worker::D1Result>,
) -> Result<Saved> {
    match d1_write::confirm(
        write,
        receipt(db, &actor.tenant, key),
        "KNOWLEDGE_VERSION_CONFLICT",
        "KNOWLEDGE_COMMIT_UNCONFIRMED",
    )
    .await
    .map_err(|failure| {
        super::diagnostics::mutation_error("knowledge.article.mutate", trace, failure)
    })? {
        d1_write::Confirmation::Applied => {
            let row = d1_write::require_receipt(
                receipt(db, &actor.tenant, key),
                "KNOWLEDGE_COMMIT_UNCONFIRMED",
            )
            .await
            .map_err(|failure| failure.connect("KnowledgeMutation", trace))?;
            let mut confirmed = replay(row, digest)?;
            if confirmed.revision != next {
                return Err(storage());
            }
            confirmed.replayed = false;
            Ok(confirmed)
        }
        d1_write::Confirmation::Replayed(r) => replay(r, digest),
    }
}
pub(super) struct Create {
    pub article: String,
    pub revision: String,
    pub locale: String,
    pub previous: i64,
    pub content: Content,
}
pub(super) async fn create(
    db: &D1Database,
    actor: &access::Actor,
    input: Create,
    key: &str,
    trace: &str,
) -> Result<Saved> {
    admin(db, actor).await?;
    identity(&input.article, &input.locale, Some(&input.revision))?;
    let digest = hash(json!([
        "create",
        actor.identity,
        input.article,
        input.revision,
        input.locale,
        input.previous,
        input.content
    ]));
    if let Some(r) = receipt(db, &actor.tenant, key)
        .await
        .map_err(|_| storage())?
    {
        return replay(r, &digest);
    }
    let next = Revision::create(
        input.article,
        input.revision,
        input.locale,
        input.previous,
        input.content,
        &actor.identity,
        now(),
    )
    .map_err(invalid)?;
    let state = serde_json::to_string(&next).map_err(|_| storage())?;
    let write=bind(db,concat!(
        "INSERT INTO crm_knowledge_revisions(tenant,article_id,revision_id,locale,revision_number,version,status,state,actor,action,idem_key,idem_digest,request_id)",
        " SELECT ?,?,?,?,?,1,'draft',?,?,'create',?,?,? WHERE ?=COALESCE((SELECT MAX(revision_number) FROM crm_knowledge_revisions",
        " WHERE tenant=? AND article_id=? AND locale=?),0) AND NOT EXISTS(SELECT 1 FROM crm_knowledge_revisions WHERE tenant=? AND revision_id=?)",
        " AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin')",
        " AND NOT EXISTS(SELECT 1 FROM crm_knowledge_receipts WHERE tenant=? AND key=?)"),
        &[s(&actor.tenant),s(&next.article_id),s(&next.revision_id),s(&next.locale),n(next.revision_number),s(&state),s(&actor.identity),s(key),s(&digest),s(trace),
          n(input.previous),s(&actor.tenant),s(&next.article_id),s(&next.locale),s(&actor.tenant),s(&next.revision_id),
          s(&actor.tenant),s(&actor.identity),s(&actor.tenant),s(key)]).map_err(|_|storage())?.run().await;
    finish(db, actor, key, &digest, trace, next, write).await
}
pub(super) struct Change<'a> {
    pub article: &'a str,
    pub revision: &'a str,
    pub locale: &'a str,
    pub expected: i64,
    pub action: Action,
}
pub(super) async fn change(
    db: &D1Database,
    actor: &access::Actor,
    input: Change<'_>,
    key: &str,
    trace: &str,
) -> Result<Saved> {
    admin(db, actor).await?;
    identity(input.article, input.locale, Some(input.revision))?;
    let digest = hash(json!([
        actor.identity,
        input.article,
        input.revision,
        input.locale,
        input.expected,
        input.action
    ]));
    if let Some(r) = receipt(db, &actor.tenant, key)
        .await
        .map_err(|_| storage())?
    {
        return replay(r, &digest);
    }
    let current = stored(db, actor, input.article, input.locale, Some(input.revision)).await?;
    if current.version != input.expected {
        return Err(conflict("KNOWLEDGE_VERSION_CONFLICT"));
    }
    let action = input.action.as_str();
    let next = current
        .apply(input.action, &actor.identity, now())
        .map_err(|code| {
            if code == "KNOWLEDGE_SELF_REVIEW_DENIED" {
                ConnectError::permission_denied(code)
            } else if code == "KNOWLEDGE_TRANSITION_DENIED" {
                ConnectError::failed_precondition(code)
            } else {
                invalid(code)
            }
        })?;
    let state = serde_json::to_string(&next).map_err(|_| storage())?;
    let write=bind(db,concat!("UPDATE crm_knowledge_revisions SET version=?,status=?,state=?,actor=?,action=?,idem_key=?,idem_digest=?,request_id=?",
        " WHERE tenant=? AND article_id=? AND locale=? AND revision_id=? AND version=?",
        " AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin')",
        " AND NOT EXISTS(SELECT 1 FROM crm_knowledge_receipts WHERE tenant=? AND key=?)",
        " AND (?<>'publish' OR NOT EXISTS(SELECT 1 FROM crm_knowledge_revisions p WHERE p.tenant=? AND p.article_id=? AND p.locale=?",
        " AND p.status IN ('published','retired') AND p.revision_number>=?))"),
        &[n(next.version),s(next.status.as_str()),s(&state),s(&actor.identity),s(action),s(key),s(&digest),s(trace),
          s(&actor.tenant),s(input.article),s(input.locale),s(input.revision),n(input.expected),
          s(&actor.tenant),s(&actor.identity),s(&actor.tenant),s(key),s(action),s(&actor.tenant),s(input.article),s(input.locale),n(next.revision_number)])
        .map_err(|_|storage())?.run().await;
    finish(db, actor, key, &digest, trace, next, write).await
}
pub(super) struct Filter<'a> {
    pub article: &'a str,
    pub locale: &'a str,
    pub category: &'a str,
    pub tag: &'a str,
    pub status: Option<Status>,
    pub history: bool,
    pub search: Option<&'a str>,
    pub request_id: &'a str,
    pub after: &'a str,
    pub size: u32,
}
pub(super) async fn list(
    db: &D1Database,
    actor: &access::Actor,
    f: Filter<'_>,
) -> Result<Vec<Revision>> {
    list_for_scope(db, &actor.tenant, actor.role == "admin", f).await
}

// The Support portal performs its own grant check before and after this
// read. This function can only use the published Knowledge projection.
pub(super) async fn list_published_for_scope(
    db: &D1Database,
    tenant: &str,
    f: Filter<'_>,
) -> Result<Vec<Revision>> {
    list_for_scope(db, tenant, false, f).await
}

async fn list_for_scope(
    db: &D1Database,
    tenant: &str,
    staff_admin: bool,
    f: Filter<'_>,
) -> Result<Vec<Revision>> {
    if (!f.article.is_empty() && !valid_id(f.article))
        || (!f.locale.is_empty() && !valid_locale(f.locale))
        || (!f.after.is_empty() && !valid_id(f.after))
        || f.category.len() > 120
        || f.tag.len() > 80
        || f.search
            .is_some_and(|q| q.chars().count() > 200 || q.chars().any(char::is_control))
        || f.size > 100
    {
        return Err(invalid("KNOWLEDGE_FILTER_INVALID"));
    }
    if f.history && !staff_admin {
        return Err(ConnectError::permission_denied(
            "KNOWLEDGE_HISTORY_ADMIN_REQUIRED",
        ));
    }
    let mode = if !staff_admin || f.search.is_some() {
        "published"
    } else if f.history {
        "history"
    } else {
        "active"
    };
    let status = f.status.map(Status::as_str).unwrap_or("");
    let q = f.search.unwrap_or("");
    let result=bind(db,concat!("SELECT state FROM crm_knowledge_revisions WHERE tenant=? AND revision_id>?",
        " AND (?='' OR article_id=?) AND (?='' OR locale=?) AND (?='' OR json_extract(state,'$.content.category')=?)",
        " AND (?='' OR EXISTS(SELECT 1 FROM json_each(state,'$.content.tags') WHERE value=?))",
        " AND (?='' OR status=?)",
        " AND (?='history' OR (?='active' AND status IN ('draft','in_review')) OR (status='published'",
        " AND (json_extract(state,'$.content.expires_at') IS NULL OR json_extract(state,'$.content.expires_at')>?)))",
        " AND (?='' OR instr(lower(json_extract(state,'$.content.title')||' '||json_extract(state,'$.content.summary')||' '||json_extract(state,'$.content.body')),lower(?))>0)",
        " ORDER BY revision_id LIMIT ?"),
        &[s(tenant),s(f.after),s(f.article),s(f.article),s(f.locale),s(f.locale),s(f.category),s(f.category),s(f.tag),s(f.tag),
          s(status),s(status),s(mode),s(mode),n(now()),s(q),s(q),n(i64::from(f.size)+1)])
        .map_err(|_|storage())?.all().await.map_err(|_|storage())?;
    let rows = result.results::<Row>().map_err(|_| storage())?;
    if !q.is_empty() {
        super::diagnostics::search_read(
            "SearchArticles",
            f.request_id,
            f.size,
            rows.len(),
            &result,
        );
    }
    rows.iter().map(|r| decode(&r.state)).collect()
}
