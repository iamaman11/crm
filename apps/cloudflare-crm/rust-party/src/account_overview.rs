//! Read-only multi-owner Account card composed by the ONE Worker.
//! This is not an Account business capability or a second authoritative state:
//! each original owner keeps its own codec/aggregate, and every D1 query is
//! constrained to the verified tenant. No other owner's table is modified.
use super::{accounts, bind};
use crm_customer_360_query_adapter::account_overview::{AccountOverview, Sources};
use crm_customer_accounts::AccountPartyRole;
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Deserialize)]
struct OverviewState {
    state: String,
}

/*
 * Read-only original Account view. Existing original owners retain all
 * validation and persisted codecs; this is only a tenant-scoped D1 projection.
 * No second aggregate, no mirrored tables and no computed consent grants.
 */
async fn overview_states(db: &D1Database, sql: &str, bindings: &[JsValue]) -> Result<Vec<String>> {
    // Fetch one extra row so a truncated card cannot masquerade as complete.
    let rows = bind(db, sql, bindings)?
        .all()
        .await?
        .results::<OverviewState>()?;
    Ok(rows.into_iter().map(|row| row.state).collect())
}
pub(super) async fn overview(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<AccountOverview>> {
    let Some(account) = accounts::load(db, tenant, id).await? else {
        return Ok(None);
    };
    let Some(primary) = account
        .party_associations()
        .iter()
        .find(|association| matches!(association.role(), AccountPartyRole::Primary))
    else {
        return Err(worker::Error::RustError(
            "CUSTOMER_ACCOUNTS_PRIMARY_PARTY_MISSING".into(),
        ));
    };
    let primary_id = primary.party().as_str();
    let Some(party) = super::parties::stored(db, tenant, primary_id).await? else {
        return Err(worker::Error::RustError(
            "CUSTOMER_ACCOUNTS_PRIMARY_PARTY_MISSING".into(),
        ));
    };
    let contact_states = overview_states(db,
        "SELECT state FROM crm_contact_point_records WHERE tenant=? AND party_id=? ORDER BY id LIMIT 101",
        &[JsValue::from_str(tenant), JsValue::from_str(primary_id)]).await?;
    let relationship_states = overview_states(db,
        "SELECT state FROM crm_party_relationship_records WHERE tenant=? AND (from_party=? OR to_party=?) ORDER BY id LIMIT 101",
        &[JsValue::from_str(tenant), JsValue::from_str(primary_id),
            JsValue::from_str(primary_id)]).await?;
    let deal_states = overview_states(db,
        "SELECT state FROM crm_sales_deal_records WHERE tenant=? AND account_id=? ORDER BY id LIMIT 101",
        &[JsValue::from_str(tenant), JsValue::from_str(id)]).await?;
    let task_states = overview_states(db,
        "SELECT state FROM crm_activity_task_records WHERE tenant=? AND account_id=? ORDER BY id LIMIT 101",
        &[JsValue::from_str(tenant), JsValue::from_str(id)]).await?;
    let contact_points = contact_states
        .iter()
        .map(|state| super::contact_points::decode(state))
        .collect::<Result<Vec<_>>>()?;
    let relationships = relationship_states
        .iter()
        .map(|state| super::party_relationships::decoded(state))
        .collect::<Result<Vec<_>>>()?;
    let deals = deal_states
        .iter()
        .map(|state| super::sales_deals::decode(state))
        .collect::<Result<Vec<_>>>()?;
    let tasks = task_states
        .iter()
        .map(|state| super::activity_tasks::decode(state).map(|task| (task, id.to_owned())))
        .collect::<Result<Vec<_>>>()?;
    AccountOverview::compose(Sources {
        account,
        primary_party: party,
        contact_points,
        relationships,
        deals,
        tasks,
    })
    .map(Some)
    .map_err(|e| worker::Error::RustError(e.code))
}

/// A chronological page of immutable original-owner event coordinates.
/// Use exact decimal timestamps and stable source/id/version tie breakers.
#[derive(Deserialize)]
pub(super) struct TimelineRow {
    pub(super) occurred_key: String,
    pub(super) source: String,
    pub(super) resource_id: String,
    pub(super) resource_version: i64,
    pub(super) action_code: String,
}

pub(super) async fn timeline(
    db: &D1Database,
    actor: &super::access::Actor,
    account_id: &str,
    after: &(String, String, String, i64),
    size: usize,
) -> Result<Vec<TimelineRow>> {
    // All four original read capabilities use the same signed Read policy.
    // Telegram visibility is an additional per-interaction owner predicate.
    // Filter account and visibility before global keyset/limit, not after.
    let interaction_access = super::activity_interactions::interaction_access().replace('?', "?3");
    let sql = format!(
        "WITH events AS (
          SELECT i.occurred_at_key AS occurred_key,'interaction' AS source,i.id AS resource_id,
           1 AS resource_version,'recorded' AS action_code
          FROM crm_activity_interactions i WHERE i.tenant=?1 AND i.account_id=?2 AND {interaction_access}
          UNION ALL
          SELECT printf('%020lld',e.occurred_at_unix_nanos),'deal',e.deal_id,e.deal_version,e.action
          FROM crm_sales_deal_events e JOIN crm_sales_deal_records d
           ON d.tenant=e.tenant AND d.id=e.deal_id
          WHERE d.tenant=?1 AND d.account_id=?2
          UNION ALL
          SELECT printf('%020lld',e.occurred_at*1000000000),'case',e.case_id,e.version,e.kind
          FROM crm_support_case_events e JOIN crm_support_cases c
           ON c.tenant=e.tenant AND c.id=e.case_id
          WHERE c.tenant=?1 AND c.account_id=?2
          UNION ALL
          SELECT printf('%020lld',p.occurred_at*1000000000),'project',p.id,p.version,
           CASE p.action WHEN 'create' THEN 'project_created'
            WHEN 'complete_milestone' THEN 'project_milestone_completed'
            ELSE 'project_completed' END
          FROM crm_projects_project_versions p
          WHERE p.tenant=?1 AND json_extract(p.state,'$.account_id')=?2
           AND (p.action IN ('create','complete_milestone')
            OR (p.action='transition' AND json_extract(p.state,'$.status')='completed'))
         )
         SELECT occurred_key,source,resource_id,resource_version,action_code FROM events
         WHERE (?4='' OR (occurred_key,source,resource_id,resource_version)<(?4,?5,?6,CAST(?7 AS INTEGER)))
         ORDER BY occurred_key DESC,source DESC,resource_id DESC,resource_version DESC LIMIT ?8"
    );
    bind(
        db,
        &sql,
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&after.0),
            JsValue::from_str(&after.1),
            JsValue::from_str(&after.2),
            JsValue::from_str(&after.3.to_string()),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<TimelineRow>()
}
