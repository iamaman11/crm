//! Original Sales campaign editions, pinned to retained source versions.
use super::{
    access::Actor, bind, marketing_segments, now_nanos, party_relationships, sales_cadences,
};
use connectrpc::ConnectError;
use crm_sales::campaign::{Budget, CampaignDefinition, CampaignVersion, EditionRef};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;
type Result<T> = std::result::Result<T, ConnectError>;
fn storage() -> ConnectError {
    ConnectError::unavailable("SALES_CAMPAIGN_STORAGE_UNAVAILABLE")
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_CAMPAIGN_INPUT_INVALID")
}
fn conflict() -> ConnectError {
    ConnectError::aborted("SALES_CAMPAIGN_VERSION_CONFLICT")
}
fn missing() -> ConnectError {
    ConnectError::not_found("SALES_CAMPAIGN_NOT_FOUND")
}
fn j(v: &str) -> JsValue {
    JsValue::from_str(v)
}
fn n(v: i64) -> JsValue {
    j(&v.to_string())
}
fn opt(v: Option<&str>) -> JsValue {
    v.map_or(JsValue::NULL, j)
}
fn id(v: &str) -> Result<()> {
    crm_module_sdk::RecordId::try_new(v).map_err(|_| invalid())?;
    if v != v.trim() || v.contains(['/', '\\', '%', ':']) || v.chars().any(char::is_control) {
        return Err(invalid());
    }
    Ok(())
}
fn hash<T: Serialize>(v: &T) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(v).map_err(|_| invalid())?)
    ))
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}
fn admin(actor: &Actor) -> Result<()> {
    if actor.role != "admin" || actor.identity.starts_with("service:") {
        return Err(ConnectError::permission_denied(
            "SALES_CAMPAIGN_WRITE_REQUIRED",
        ));
    }
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct Saved {
    pub campaign_id: String,
    pub version: String,
    pub request_id: String,
    command_digest: String,
}
impl Saved {
    pub fn resource_version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| storage())
    }
    fn check(self, d: &str) -> Result<Self> {
        if self.command_digest == d {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Saved>> {
    bind(db,"SELECT campaign_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_sales_marketing_campaigns WHERE tenant=? AND idem_key=?",&[j(tenant),j(key)]).map_err(|_|storage())?.first::<Saved>(None).await.map_err(|_|storage())
}
#[derive(Deserialize)]
struct Row {
    state: String,
}
impl Row {
    fn decode(self) -> Result<CampaignVersion> {
        let v: CampaignVersion = serde_json::from_str(&self.state).map_err(|_| storage())?;
        v.validate().map_err(|_| storage())?;
        Ok(v)
    }
}
pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    campaign_id: &str,
    version: Option<i64>,
) -> Result<Option<CampaignVersion>> {
    id(campaign_id)?;
    if version.is_some_and(|v| v <= 0) {
        return Err(invalid());
    }
    bind(db,"SELECT state FROM crm_sales_marketing_campaigns WHERE tenant=?1 AND campaign_id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1",&[j(tenant),j(campaign_id),version.map_or(JsValue::NULL,n)]).map_err(|_|storage())?.first::<Row>(None).await.map_err(|_|storage())?.map(Row::decode).transpose()
}
pub(super) async fn publish(
    db: &D1Database,
    op: Mutation<'_>,
    expected: Option<i64>,
    definition: CampaignDefinition,
) -> Result<Saved> {
    admin(op.actor)?;
    let definition = definition
        .canonical()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    id(&definition.campaign_id)?;
    let tenant = &op.actor.tenant;
    let d = hash(&(&op.actor.identity, expected, &definition))?;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    let old = get(db, tenant, &definition.campaign_id, None).await?;
    if old.as_ref().map(|v| v.version) != expected {
        return Err(conflict());
    }
    if let Some(parent) = &definition.parent_id
        && get(db, tenant, parent, None).await?.is_none()
    {
        return Err(missing());
    }
    let segment = marketing_segments::get(
        db,
        tenant,
        &definition.segment.id,
        Some(definition.segment.version),
    )
    .await?
    .ok_or_else(missing)?;
    for journey in [&definition.journey, &definition.control_journey]
        .into_iter()
        .flatten()
    {
        if sales_cadences::get(db, tenant, &journey.id, Some(journey.version))
            .await?
            .is_none()
        {
            return Err(missing());
        }
    }
    let value = CampaignVersion::publish(definition, old.as_ref(), expected, &segment)
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let state = serde_json::to_string(&value).map_err(|_| storage())?;
    let v = &value.definition;
    let write=bind(db,"INSERT INTO crm_sales_marketing_campaigns(tenant,campaign_id,version,parent_id,segment_id,segment_version,journey_id,journey_version,control_journey_id,control_journey_version,state,budget_currency,budget_minor,actor_identity,request_id,idem_key,command_digest) SELECT ?,?,CAST(? AS INTEGER),?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,?,CAST(? AS INTEGER),?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=?),0)=CAST(? AS INTEGER)",
        &[j(tenant),j(&v.campaign_id),n(value.version),opt(v.parent_id.as_deref()),j(&v.segment.id),n(v.segment.version),opt(v.journey.as_ref().map(|r|r.id.as_str())),v.journey.as_ref().map_or(JsValue::NULL,|r|n(r.version)),opt(v.control_journey.as_ref().map(|r|r.id.as_str())),v.control_journey.as_ref().map_or(JsValue::NULL,|r|n(r.version)),j(&state),j(&v.budget.currency),n(v.budget.minor_units),j(&op.actor.identity),j(op.request_id),j(op.key),j(&d),j(tenant),j(&v.campaign_id),n(expected.unwrap_or(0))]).map_err(|_|storage())?.run().await;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "SALES_CAMPAIGN_PUBLISH_UNCONFIRMED",
        ))
    }
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    campaign: Option<&str>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<CampaignVersion>, String)> {
    if !(1..=100).contains(&size) || cursor.len() > 180 {
        return Err(invalid());
    }
    let (sql, values) = if let Some(campaign) = campaign {
        id(campaign)?;
        let after = if cursor.is_empty() {
            0
        } else {
            cursor.parse::<i64>().map_err(|_| invalid())?
        };
        if after < 0 {
            return Err(invalid());
        }
        (
            "SELECT state FROM crm_sales_marketing_campaigns WHERE tenant=? AND campaign_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT ?",
            vec![
                j(tenant),
                j(campaign),
                n(after),
                JsValue::from_f64(f64::from(size + 1)),
            ],
        )
    } else {
        (
            "SELECT state FROM crm_sales_marketing_campaign_current WHERE tenant=? AND campaign_id>? ORDER BY campaign_id LIMIT ?",
            vec![j(tenant), j(cursor), JsValue::from_f64(f64::from(size + 1))],
        )
    };
    let mut values = bind(db, sql, &values)
        .map_err(|_| storage())?
        .all()
        .await
        .map_err(|_| storage())?
        .results::<Row>()
        .map_err(|_| storage())?
        .into_iter()
        .map(Row::decode)
        .collect::<Result<Vec<_>>>()?;
    let more = values.len() > size as usize;
    values.truncate(size as usize);
    let next = if more {
        values
            .last()
            .map(|v| {
                if campaign.is_some() {
                    v.version.to_string()
                } else {
                    v.definition.campaign_id.clone()
                }
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((values, next))
}

#[derive(Serialize)]
pub(super) struct CostInput {
    pub campaign_id: String,
    pub source_system: String,
    pub source_record_id: String,
    pub amount: Budget,
    pub observed_at: i64,
    pub expected: Option<i64>,
    pub correction_reason: String,
}
#[derive(Deserialize)]
pub(super) struct Cost {
    pub campaign_id: String,
    pub campaign_version: String,
    pub source_system: String,
    pub source_record_id: String,
    pub currency: String,
    pub minor_units: String,
    pub observed_at: String,
    pub actor_identity: String,
    pub request_id: String,
    revision: String,
    pub correction_reason: String,
    command_digest: String,
}
const COST: &str = "campaign_id,CAST(campaign_version AS TEXT) campaign_version,source_system,source_record_id,currency,CAST(minor_units AS TEXT) minor_units,CAST(observed_at AS TEXT) observed_at,actor_identity,request_id,CAST(revision AS TEXT) revision,correction_reason,command_digest";
impl Cost {
    pub fn amount(&self) -> Result<i64> {
        self.minor_units.parse().map_err(|_| storage())
    }
    pub fn observed_at(&self) -> Result<i64> {
        self.observed_at.parse().map_err(|_| storage())
    }
    pub fn campaign_version(&self) -> Result<i64> {
        self.campaign_version.parse().map_err(|_| storage())
    }
    pub fn revision(&self) -> Result<i64> {
        self.revision.parse().map_err(|_| storage())
    }
    fn check(self, d: &str) -> Result<Self> {
        if self.command_digest == d {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn get_cost(
    db: &D1Database,
    tenant: &str,
    source: &str,
    record: &str,
    revision: Option<i64>,
) -> Result<Cost> {
    id(source)?;
    id(record)?;
    if revision.is_some_and(|v| v <= 0) {
        return Err(invalid());
    }
    bind(db,&format!("SELECT {COST} FROM crm_sales_campaign_costs WHERE tenant=?1 AND source_system=?2 AND source_record_id=?3 AND (?4 IS NULL OR revision=CAST(?4 AS INTEGER)) ORDER BY revision DESC LIMIT 1"),&[j(tenant),j(source),j(record),revision.map_or(JsValue::NULL,n)]).map_err(|_|storage())?.first::<Cost>(None).await.map_err(|_|storage())?.ok_or_else(missing)
}
pub(super) async fn cost_receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Cost>> {
    bind(
        db,
        &format!("SELECT {COST} FROM crm_sales_campaign_costs WHERE tenant=? AND idem_key=?"),
        &[j(tenant), j(key)],
    )
    .map_err(|_| storage())?
    .first::<Cost>(None)
    .await
    .map_err(|_| storage())
}
pub(super) async fn record_cost(
    db: &D1Database,
    op: Mutation<'_>,
    input: CostInput,
) -> Result<Cost> {
    admin(op.actor)?;
    for v in [
        &input.campaign_id,
        &input.source_system,
        &input.source_record_id,
    ] {
        id(v)?;
    }
    if input.observed_at <= 0 || input.observed_at > now_nanos() {
        return Err(invalid());
    }
    input
        .amount
        .validate()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let tenant = &op.actor.tenant;
    let d = hash(&(&op.actor.identity, &input))?;
    if let Some(saved) = cost_receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    let (campaign_version, revision) = if let Some(expected) = input.expected {
        if expected <= 0
            || input.correction_reason.is_empty()
            || input.correction_reason.trim() != input.correction_reason
            || input.correction_reason.chars().count() > 240
            || input.correction_reason.chars().any(char::is_control)
        {
            return Err(invalid());
        }
        let current = get_cost(
            db,
            tenant,
            &input.source_system,
            &input.source_record_id,
            None,
        )
        .await?;
        if current.revision()? != expected
            || current.campaign_id != input.campaign_id
            || current.currency != input.amount.currency
            || current.observed_at()? != input.observed_at
        {
            return Err(conflict());
        }
        (
            current.campaign_version()?,
            expected.checked_add(1).ok_or_else(conflict)?,
        )
    } else {
        if !input.correction_reason.is_empty() {
            return Err(invalid());
        }
        let campaign = get(db, tenant, &input.campaign_id, None)
            .await?
            .ok_or_else(missing)?;
        (campaign.version, 1)
    };
    let write=bind(db,"INSERT INTO crm_sales_campaign_costs(tenant,campaign_id,campaign_version,source_system,source_record_id,currency,minor_units,observed_at,actor_identity,request_id,idem_key,command_digest,revision,correction_reason) SELECT ?,?,CAST(? AS INTEGER),?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,?,?,CAST(? AS INTEGER),? WHERE COALESCE((SELECT MAX(revision) FROM crm_sales_campaign_costs WHERE tenant=? AND source_system=? AND source_record_id=?),0)=CAST(? AS INTEGER)",
        &[j(tenant),j(&input.campaign_id),n(campaign_version),j(&input.source_system),j(&input.source_record_id),j(&input.amount.currency),n(input.amount.minor_units),n(input.observed_at),j(&op.actor.identity),j(op.request_id),j(op.key),j(&d),n(revision),j(&input.correction_reason),j(tenant),j(&input.source_system),j(&input.source_record_id),n(input.expected.unwrap_or(0))]).map_err(|_|storage())?.run().await;
    if let Some(saved) = cost_receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable("SALES_CAMPAIGN_COST_UNCONFIRMED"))
    }
}
// Both monetary projections use the same current hierarchy of distinct IDs.
const CAMPAIGN_TREE: &str = "WITH RECURSIVE tree(id) AS (SELECT campaign_id FROM crm_sales_marketing_campaign_current WHERE tenant=?1 AND campaign_id=?2 UNION SELECT c.campaign_id FROM crm_sales_marketing_campaign_current c JOIN tree t ON c.parent_id=t.id WHERE c.tenant=?1)";

pub(super) struct CostScope<'a> {
    pub campaign: &'a str,
    pub include_descendants: bool,
    pub currency: Option<&'a str>,
}

pub(super) async fn list_costs(
    db: &D1Database,
    tenant: &str,
    scope: CostScope<'_>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<Cost>, String)> {
    let CostScope {
        campaign,
        include_descendants,
        currency,
    } = scope;
    id(campaign)?;
    if let Some(currency) = currency {
        Budget {
            currency: currency.to_owned(),
            minor_units: 0,
        }
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    }
    if include_descendants {
        get(db, tenant, campaign, None).await?.ok_or_else(missing)?;
    }
    if !(1..=100).contains(&size) || cursor.len() > 370 {
        return Err(invalid());
    }
    let (source, record) = if cursor.is_empty() {
        ("", "")
    } else {
        cursor.split_once(':').ok_or_else(invalid)?
    };
    if !cursor.is_empty() {
        id(source)?;
        id(record)?;
    }
    let query = format!(
        "{CAMPAIGN_TREE} SELECT {COST} FROM crm_sales_campaign_current_costs
         WHERE tenant=?1 AND (campaign_id=?2 OR (?3=1 AND campaign_id IN (SELECT id FROM tree)))
         AND (?4 IS NULL OR currency=?4)
         AND (source_system>?5 OR (source_system=?5 AND source_record_id>?6))
         ORDER BY source_system,source_record_id LIMIT ?7"
    );
    let mut values = bind(
        db,
        &query,
        &[
            j(tenant),
            j(campaign),
            JsValue::from_f64(if include_descendants { 1.0 } else { 0.0 }),
            opt(currency),
            j(source),
            j(record),
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Cost>()
    .map_err(|_| storage())?;
    let more = values.len() > size as usize;
    values.truncate(size as usize);
    let next = if more {
        values
            .last()
            .map(|v| format!("{}:{}", v.source_system, v.source_record_id))
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((values, next))
}
#[derive(Deserialize)]
pub(super) struct Total {
    pub currency_code: String,
    pub planned_minor_units: String,
    pub observed_minor_units: Option<String>,
    pub campaigns_with_budget: u32,
    pub campaigns_with_observation: u32,
    pub campaign_count: u32,
}
pub(super) async fn totals(db: &D1Database, tenant: &str, campaign: &str) -> Result<Vec<Total>> {
    id(campaign)?;
    // Aggregate distinct descendant IDs and current budgets before joining
    // cost facts: never multiply a budget by its number of recorded costs.
    let values=bind(db,&format!("{CAMPAIGN_TREE}, plans AS (SELECT c.budget_currency currency,SUM(c.budget_minor) amount,COUNT(*) n FROM crm_sales_marketing_campaign_current c JOIN tree t ON t.id=c.campaign_id WHERE c.tenant=?1 GROUP BY c.budget_currency), actuals AS (SELECT c.currency,SUM(c.minor_units) amount,COUNT(DISTINCT c.campaign_id) n FROM crm_sales_campaign_current_costs c JOIN tree t ON t.id=c.campaign_id WHERE c.tenant=?1 GROUP BY c.currency), currencies AS (SELECT currency FROM plans UNION SELECT currency FROM actuals) SELECT k.currency currency_code,CAST(COALESCE(p.amount,0) AS TEXT) planned_minor_units,CAST(a.amount AS TEXT) observed_minor_units,COALESCE(p.n,0) campaigns_with_budget,COALESCE(a.n,0) campaigns_with_observation,(SELECT COUNT(*) FROM tree) campaign_count FROM currencies k LEFT JOIN plans p ON p.currency=k.currency LEFT JOIN actuals a ON a.currency=k.currency ORDER BY k.currency"),&[j(tenant),j(campaign)]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<Total>().map_err(|_|storage())?;
    if values.is_empty() {
        return Err(missing());
    }
    Ok(values)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum EventKind {
    Registered,
    Attended,
}
impl EventKind {
    fn code(self) -> &'static str {
        match self {
            Self::Registered => "registered",
            Self::Attended => "attended",
        }
    }
}
#[derive(Serialize)]
pub(super) struct EventInput {
    pub campaign_id: String,
    pub event_id: String,
    pub party_id: String,
    pub account_id: String,
    pub kind: EventKind,
    pub source_system: String,
    pub source_record_id: String,
    pub occurred_at: i64,
    pub buying_group_relationship: Option<EditionRef>,
}
#[derive(Deserialize)]
pub(super) struct EventFact {
    pub campaign_id: String,
    pub campaign_version: String,
    pub event_id: String,
    pub party_id: String,
    pub account_id: String,
    pub kind: String,
    pub source_system: String,
    pub source_record_id: String,
    pub occurred_at: String,
    pub buying_group_id: Option<String>,
    pub buying_group_version: Option<String>,
    pub actor_identity: String,
    pub request_id: String,
    idem_key: String,
    command_digest: String,
}
const EVENT: &str = "campaign_id,CAST(campaign_version AS TEXT) campaign_version,event_id,party_id,account_id,kind,source_system,source_record_id,CAST(occurred_at AS TEXT) occurred_at,buying_group_id,CAST(buying_group_version AS TEXT) buying_group_version,actor_identity,request_id,idem_key,command_digest";
impl EventFact {
    pub fn campaign_version(&self) -> Result<i64> {
        self.campaign_version.parse().map_err(|_| storage())
    }
    pub fn occurred_at(&self) -> Result<i64> {
        self.occurred_at.parse().map_err(|_| storage())
    }
    pub fn confirms(&self, key: &str) -> bool {
        self.idem_key == key
    }
    fn check(self, d: &str) -> Result<Self> {
        if self.command_digest == d {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn get_event(
    db: &D1Database,
    tenant: &str,
    source: &str,
    record: &str,
) -> Result<EventFact> {
    id(source)?;
    id(record)?;
    bind(db,&format!("SELECT {EVENT} FROM crm_sales_campaign_events WHERE tenant=? AND source_system=? AND source_record_id=?"),&[j(tenant),j(source),j(record)]).map_err(|_|storage())?.first::<EventFact>(None).await.map_err(|_|storage())?.ok_or_else(missing)
}
async fn event_receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<EventFact>> {
    bind(
        db,
        &format!("SELECT {EVENT} FROM crm_sales_campaign_events WHERE tenant=? AND idem_key=?"),
        &[j(tenant), j(key)],
    )
    .map_err(|_| storage())?
    .first::<EventFact>(None)
    .await
    .map_err(|_| storage())
}
pub(super) async fn record_event(
    db: &D1Database,
    op: Mutation<'_>,
    input: EventInput,
) -> Result<EventFact> {
    admin(op.actor)?;
    for v in [
        &input.campaign_id,
        &input.event_id,
        &input.party_id,
        &input.account_id,
        &input.source_system,
        &input.source_record_id,
    ] {
        id(v)?;
    }
    if input.occurred_at <= 0 || input.occurred_at > now_nanos() {
        return Err(invalid());
    }
    let tenant = &op.actor.tenant;
    let d = hash(&(&op.actor.identity, &input))?;
    if let Some(saved) = event_receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    let campaign = get(db, tenant, &input.campaign_id, None)
        .await?
        .ok_or_else(missing)?;
    let member = campaign
        .members
        .iter()
        .find(|m| m.source.account_id == input.account_id)
        .ok_or_else(invalid)?;
    if let Some(link) = &input.buying_group_relationship {
        link.validate().map_err(|_| invalid())?;
        let relation = party_relationships::load(db, tenant, &link.id)
            .await
            .map_err(|_| storage())?
            .ok_or_else(invalid)?;
        let typ = relation.relationship_type();
        if relation.version() != link.version
            || relation.from_party_ref().as_str() != member.source.party_id
            || relation.to_party_ref().as_str() != input.party_id
            || typ.code() != "buying_group"
            || typ.from_role() != "account"
            || typ.to_role() != "buyer"
            || !relation.is_effective_at(input.occurred_at)
            || !relation.is_effective_at(now_nanos())
            || party_relationships::privacy_minimized(db, tenant, &link.id)
                .await
                .map_err(|_| storage())?
        {
            return Err(invalid());
        }
    } else if member.source.party_id != input.party_id {
        return Err(invalid());
    }
    if input.kind == EventKind::Attended {
        let registration=bind(db,"SELECT CAST(occurred_at AS TEXT) occurred_at FROM crm_sales_campaign_events WHERE tenant=? AND campaign_id=? AND event_id=? AND party_id=? AND account_id=? AND kind='registered'",
            &[j(tenant),j(&input.campaign_id),j(&input.event_id),j(&input.party_id),j(&input.account_id)]).map_err(|_|storage())?.first::<String>(Some("occurred_at")).await.map_err(|_|storage())?;
        if registration
            .as_deref()
            .and_then(|v| v.parse::<i64>().ok())
            .is_none_or(|t| t > input.occurred_at)
        {
            return Err(conflict());
        }
    }
    let write=bind(db,"INSERT INTO crm_sales_campaign_events(tenant,campaign_id,campaign_version,event_id,party_id,account_id,kind,source_system,source_record_id,occurred_at,actor_identity,request_id,idem_key,command_digest,buying_group_id,buying_group_version) VALUES(?,?,CAST(? AS INTEGER),?,?,?,?,?,?,CAST(? AS INTEGER),?,?,?,?,?,CAST(? AS INTEGER)) ON CONFLICT DO NOTHING",
        &[j(tenant),j(&input.campaign_id),n(campaign.version),j(&input.event_id),j(&input.party_id),j(&input.account_id),j(input.kind.code()),j(&input.source_system),j(&input.source_record_id),n(input.occurred_at),j(&op.actor.identity),j(op.request_id),j(op.key),j(&d),opt(input.buying_group_relationship.as_ref().map(|r|r.id.as_str())),input.buying_group_relationship.as_ref().map_or(JsValue::NULL,|r|n(r.version))]).map_err(|_|storage())?.run().await;
    if let Some(saved) = event_receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "SALES_CAMPAIGN_EVENT_UNCONFIRMED",
        ))
    }
}
#[derive(Clone, Deserialize)]
pub(super) struct Lineage {
    pub fact_id: String,
    pub campaign_id: String,
    pub campaign_version: String,
    pub party_id: String,
    pub account_id: String,
    pub kind: String,
    pub occurred_at: String,
    pub source_system: String,
    pub source_record_id: String,
    pub request_id: String,
    pub enrollment_id: Option<String>,
    pub task_id: Option<String>,
    pub deal_id: Option<String>,
    pub buying_group_id: Option<String>,
    pub buying_group_version: Option<String>,
    pub won_close_version: Option<String>,
    pub won_close_current: Option<i64>,
    pub won_close_fact: Option<String>,
}
impl Lineage {
    pub fn campaign_version(&self) -> Result<i64> {
        self.campaign_version.parse().map_err(|_| storage())
    }
    pub fn occurred_at(&self) -> Result<i64> {
        self.occurred_at.parse().map_err(|_| storage())
    }
    pub fn won_version(&self) -> Result<Option<i64>> {
        self.won_close_version
            .as_ref()
            .map(|value| value.parse().map_err(|_| storage()))
            .transpose()
    }
    pub fn won_amount(&self) -> Result<Option<Budget>> {
        let Some(raw) = &self.won_close_fact else {
            return Ok(None);
        };
        let fact: crm_sales::CommercialCloseFact =
            serde_json::from_str(raw).map_err(|_| storage())?;
        fact.validate().map_err(|_| storage())?;
        if self.won_version()? != Some(fact.close_version)
            || fact.outcome != crm_sales::DealStatus::Won
            || fact.account_id.as_deref() != Some(self.account_id.as_str())
            || fact.closed_at_unix_nanos != self.occurred_at()?
        {
            return Err(storage());
        }
        fact.amount
            .map(|amount| {
                Ok(Budget {
                    currency: amount.currency_code,
                    minor_units: amount.minor_units.parse().map_err(|_| storage())?,
                })
            })
            .transpose()
    }
}
pub(super) enum CurrentWonFilter<'a> {
    All,
    Currency(&'a str),
    UnknownAmount,
}

pub(super) struct LineageScope<'a> {
    pub campaign: &'a str,
    pub party: Option<&'a str>,
    pub version: Option<i64>,
    pub cohort: Option<&'a str>,
    pub kind: Option<&'a str>,
    pub current_won: Option<CurrentWonFilter<'a>>,
}

pub(super) async fn lineage(
    db: &D1Database,
    tenant: &str,
    scope: LineageScope<'_>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<Lineage>, String)> {
    let LineageScope {
        campaign,
        party,
        version,
        cohort,
        kind,
        current_won,
    } = scope;
    id(campaign)?;
    if cohort.is_some() && version.is_none() {
        return Err(invalid());
    }
    if current_won.is_some()
        && (version.is_none() || cohort.is_none() || kind.is_some_and(|k| k != "deal_won"))
    {
        return Err(invalid());
    }
    let current_only = current_won.is_some();
    let (currency, unknown_only) = match current_won {
        Some(CurrentWonFilter::Currency(currency)) => {
            Budget {
                currency: currency.to_owned(),
                minor_units: 0,
            }
            .validate()
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
            (Some(currency), false)
        }
        Some(CurrentWonFilter::UnknownAmount) => (None, true),
        Some(CurrentWonFilter::All) | None => (None, false),
    };
    if let Some(version) = version {
        if version <= 0 {
            return Err(invalid());
        }
        get(db, tenant, campaign, Some(version))
            .await?
            .ok_or_else(missing)?;
    }
    if let Some(party) = party {
        id(party)?;
    }
    if !(1..=100).contains(&size) || cursor.len() > 512 {
        return Err(invalid());
    }
    let (at, fact) = if cursor.is_empty() {
        (0, "")
    } else {
        let (at, fact) = cursor.split_once(':').ok_or_else(invalid)?;
        let at = at.parse::<i64>().map_err(|_| invalid())?;
        if at <= 0 || fact.is_empty() || fact.chars().any(char::is_control) {
            return Err(invalid());
        }
        (at, fact)
    };
    // The cohort predicate is the same immutable account assignment used
    // by cohort_summary; buying-group contacts retain their own Party facts.
    let query = format!(
        "SELECT {LINEAGE_FIELDS} FROM crm_sales_campaign_lineage l
         WHERE l.tenant=?1 AND l.campaign_id=?2
         AND (?3 IS NULL OR l.party_id=?3)
         AND (?4 IS NULL OR l.campaign_version=CAST(?4 AS INTEGER))
         AND (?5 IS NULL OR EXISTS(
           SELECT 1 FROM crm_sales_marketing_campaigns c,json_each(c.state,'$.members') m
           WHERE c.tenant=l.tenant AND c.campaign_id=l.campaign_id AND c.version=l.campaign_version
           AND json_extract(m.value,'$.source.account_id')=l.account_id
           AND json_extract(m.value,'$.cohort')=?5))
         AND (?6 IS NULL OR l.kind=?6)
         AND (?10=0 OR (l.kind='deal_won' AND l.won_close_current=1
           AND (?11 IS NULL OR (json_extract(l.won_close_fact,'$.amount.currency_code')=?11
             AND json_extract(l.won_close_fact,'$.amount.minor_units') IS NOT NULL))
           AND (?12=0 OR (json_extract(l.won_close_fact,'$.amount.currency_code') IS NULL
             OR json_extract(l.won_close_fact,'$.amount.minor_units') IS NULL))))
         AND (l.occurred_at>CAST(?7 AS INTEGER) OR (l.occurred_at=CAST(?7 AS INTEGER) AND l.fact_id>?8))
         ORDER BY l.occurred_at,l.fact_id LIMIT ?9"
    );
    let mut values = bind(
        db,
        &query,
        &[
            j(tenant),
            j(campaign),
            opt(party),
            version.map_or(JsValue::NULL, n),
            opt(cohort),
            opt(kind),
            n(at),
            j(fact),
            JsValue::from_f64(f64::from(size + 1)),
            JsValue::from_f64(if current_only { 1.0 } else { 0.0 }),
            opt(currency),
            JsValue::from_f64(if unknown_only { 1.0 } else { 0.0 }),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Lineage>()
    .map_err(|_| storage())?;
    let more = values.len() > size as usize;
    values.truncate(size as usize);
    let next = if more {
        values
            .last()
            .map(|v| format!("{}:{}", v.occurred_at, v.fact_id))
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((values, next))
}

// Read exact-edition cohort membership, then count distinct original account
// facts. Repeated tasks, events and deal close/reopen do not inflate accounts.
#[derive(Deserialize)]
pub(super) struct CohortSummary {
    pub cohort: String,
    pub accounts: u32,
    pub registered_accounts: u32,
    pub attended_accounts: u32,
    pub enrolled_accounts: u32,
    pub task_prepared_accounts: u32,
    pub linked_won_accounts: u32,
    pub current_linked_won_deals: u32,
    pub current_linked_won_unknown_amount_deals: u32,
    pub current_linked_won_values_json: String,
}
pub(super) async fn cohort_summary(
    db: &D1Database,
    tenant: &str,
    campaign: &str,
    version: i64,
) -> Result<Vec<CohortSummary>> {
    get(db, tenant, campaign, Some(version))
        .await?
        .ok_or_else(missing)?;
    bind(db, "WITH groups(cohort) AS (VALUES('control'),('treatment'),('suppressed')),
      members AS (SELECT json_extract(m.value,'$.cohort') cohort,json_extract(m.value,'$.source.account_id') account_id,json_extract(m.value,'$.source.party_id') party_id
       FROM crm_sales_marketing_campaigns c,json_each(c.state,'$.members') m WHERE c.tenant=?1 AND c.campaign_id=?2 AND c.version=CAST(?3 AS INTEGER)),
      facts AS (SELECT account_id,kind,deal_id,won_close_version,won_close_current,won_close_fact FROM crm_sales_campaign_lineage WHERE tenant=?1 AND campaign_id=?2 AND campaign_version=CAST(?3 AS INTEGER)),
      current_wins AS (SELECT DISTINCT m.cohort,f.deal_id,f.won_close_version,
       json_extract(f.won_close_fact,'$.amount.currency_code') currency,
       json_extract(f.won_close_fact,'$.amount.minor_units') minor_units
       FROM members m JOIN facts f ON f.account_id=m.account_id
       WHERE f.kind='deal_won' AND f.won_close_current=1),
      money AS (SELECT cohort,currency,SUM(CAST(minor_units AS INTEGER)) amount
       FROM current_wins WHERE currency IS NOT NULL AND minor_units IS NOT NULL GROUP BY cohort,currency)
      SELECT g.cohort,COUNT(DISTINCT m.account_id) accounts,
       COUNT(DISTINCT CASE WHEN f.kind='registered' THEN m.account_id END) registered_accounts,
       COUNT(DISTINCT CASE WHEN f.kind='attended' THEN m.account_id END) attended_accounts,
       COUNT(DISTINCT CASE WHEN f.kind='enrolled' THEN m.account_id END) enrolled_accounts,
       COUNT(DISTINCT CASE WHEN f.kind='task_prepared' THEN m.account_id END) task_prepared_accounts,
       COUNT(DISTINCT CASE WHEN f.kind='deal_won' THEN m.account_id END) linked_won_accounts,
       (SELECT COUNT(*) FROM current_wins w WHERE w.cohort=g.cohort) current_linked_won_deals,
       (SELECT COUNT(*) FROM current_wins w WHERE w.cohort=g.cohort AND (w.currency IS NULL OR w.minor_units IS NULL)) current_linked_won_unknown_amount_deals,
       (SELECT json_group_array(json_object('currency_code',currency,'minor_units',CAST(amount AS TEXT)))
        FROM (SELECT currency,amount FROM money WHERE cohort=g.cohort ORDER BY currency)) current_linked_won_values_json
      FROM groups g LEFT JOIN members m ON m.cohort=g.cohort LEFT JOIN facts f ON f.account_id=m.account_id
      GROUP BY g.cohort ORDER BY CASE g.cohort WHEN 'control' THEN 0 WHEN 'treatment' THEN 1 ELSE 2 END",
      &[j(tenant),j(campaign),n(version)]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<CohortSummary>().map_err(|_|storage())
}

pub(super) struct Attribution {
    pub won: Lineage,
    pub first: Option<Lineage>,
    pub last: Option<Lineage>,
    pub count: u32,
}
const LINEAGE_FIELDS: &str = "fact_id,campaign_id,CAST(campaign_version AS TEXT) campaign_version,party_id,account_id,kind,CAST(occurred_at AS TEXT) occurred_at,source_system,source_record_id,request_id,enrollment_id,task_id,deal_id,buying_group_id,CAST(buying_group_version AS TEXT) buying_group_version,CAST(won_close_version AS TEXT) won_close_version,won_close_current,won_close_fact";
pub(super) async fn deal_attribution(
    db: &D1Database,
    tenant: &str,
    campaign: &str,
    won_fact: &str,
) -> Result<Attribution> {
    id(campaign)?;
    if !won_fact.starts_with("deal:")
        || won_fact.len() > 512
        || won_fact.chars().any(char::is_control)
    {
        return Err(invalid());
    }
    let won=bind(db,&format!("SELECT {LINEAGE_FIELDS} FROM crm_sales_campaign_lineage WHERE tenant=? AND campaign_id=? AND fact_id=? AND kind='deal_won'"),
        &[j(tenant),j(campaign),j(won_fact)]).map_err(|_|storage())?.first::<Lineage>(None).await.map_err(|_|storage())?.ok_or_else(missing)?;
    let at = won.occurred_at()?;
    // One SQL read snapshot chooses both ends and count. Historical source
    // facts can arrive late; result reflects currently recorded observations.
    let values = [j(tenant), j(&won.party_id), j(&won.account_id), n(at)];
    let query = format!(
        "WITH touches AS (SELECT *,ROW_NUMBER() OVER(ORDER BY occurred_at,CASE kind WHEN 'registered' THEN 0 ELSE 1 END,fact_id,campaign_id) first_position,ROW_NUMBER() OVER(ORDER BY occurred_at DESC,CASE kind WHEN 'registered' THEN 0 ELSE 1 END DESC,fact_id DESC,campaign_id DESC) last_position,COUNT(*) OVER() touch_count FROM crm_sales_campaign_lineage WHERE tenant=? AND party_id=? AND account_id=? AND occurred_at<=CAST(? AS INTEGER) AND kind IN ('registered','attended')) SELECT {LINEAGE_FIELDS},first_position,last_position,touch_count FROM touches WHERE first_position=1 OR last_position=1 ORDER BY first_position"
    );
    #[derive(Deserialize)]
    struct Boundary {
        #[serde(flatten)]
        fact: Lineage,
        first_position: u32,
        last_position: u32,
        touch_count: u32,
    }
    let rows = bind(db, &query, &values)
        .map_err(|_| storage())?
        .all()
        .await
        .map_err(|_| storage())?
        .results::<Boundary>()
        .map_err(|_| storage())?;
    let count = rows.first().map_or(0, |row| row.touch_count);
    let mut first = None;
    let mut last = None;
    for row in rows {
        if row.first_position == 1 && row.last_position == 1 {
            first = Some(row.fact.clone());
            last = Some(row.fact);
        } else if row.first_position == 1 {
            first = Some(row.fact);
        } else {
            last = Some(row.fact);
        }
    }
    Ok(Attribution {
        won,
        first,
        last,
        count,
    })
}

#[derive(Serialize)]
pub(super) struct AdObservationInput {
    pub campaign_id: String,
    pub campaign_version: i64,
    pub account_ref: String,
    pub provider_campaign_ref: String,
    pub source_system: String,
    pub source_record_id: String,
    pub observed_at: i64,
    pub effective_status: &'static str,
    pub daily_limit: Option<i64>,
    pub total_limit: Option<i64>,
    pub currency: String,
}
#[derive(Deserialize)]
pub(super) struct AdObservation {
    pub campaign_id: String,
    pub campaign_version: String,
    pub account_ref: String,
    pub provider_campaign_ref: String,
    pub source_system: String,
    pub source_record_id: String,
    pub observed_at: String,
    pub effective_status: String,
    pub daily_limit: Option<String>,
    pub total_limit: Option<String>,
    pub currency: String,
    pub actor_identity: String,
    pub request_id: String,
    pub status_matches: Option<i32>,
    pub daily_limit_matches: Option<i32>,
    pub total_limit_matches: Option<i32>,
    command_digest: String,
}
const AD_OBSERVATION: &str = "campaign_id,CAST(campaign_version AS TEXT) campaign_version,account_ref,provider_campaign_ref,source_system,source_record_id,CAST(observed_at AS TEXT) observed_at,effective_status,CAST(daily_limit AS TEXT) daily_limit,CAST(total_limit AS TEXT) total_limit,currency,actor_identity,request_id,status_matches,daily_limit_matches,total_limit_matches,command_digest";
pub(super) async fn ad_observation_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<AdObservation>> {
    bind(db,&format!("SELECT {AD_OBSERVATION} FROM crm_sales_ad_observation_comparison WHERE tenant=? AND idem_key=?"),&[j(tenant),j(key)]).map_err(|_|storage())?.first(None).await.map_err(|_|storage())
}
pub(super) async fn record_ad_observation(
    db: &D1Database,
    op: Mutation<'_>,
    input: AdObservationInput,
) -> Result<AdObservation> {
    admin(op.actor)?;
    for v in [
        &input.campaign_id,
        &input.account_ref,
        &input.provider_campaign_ref,
        &input.source_system,
        &input.source_record_id,
    ] {
        id(v)?;
    }
    if input.campaign_version <= 0
        || input.observed_at <= 0
        || input.observed_at > now_nanos()
        || input.daily_limit.is_some_and(|v| v < 0)
        || input.total_limit.is_some_and(|v| v < 0)
    {
        return Err(invalid());
    }
    let tenant = &op.actor.tenant;
    let digest = hash(&(&op.actor.identity, &input))?;
    let check = |saved: AdObservation| {
        if saved.command_digest == digest {
            Ok(saved)
        } else {
            Err(conflict())
        }
    };
    if let Some(saved) = ad_observation_receipt(db, tenant, op.key).await? {
        return check(saved);
    }
    let campaign = get(db, tenant, &input.campaign_id, Some(input.campaign_version))
        .await?
        .ok_or_else(missing)?;
    let plan = campaign.definition.ad_plan.ok_or_else(invalid)?;
    if plan.account_ref != input.account_ref
        || campaign.definition.budget.currency != input.currency
    {
        return Err(invalid());
    }
    let write=bind(db,"INSERT INTO crm_sales_ad_observations(tenant,campaign_id,campaign_version,account_ref,provider_campaign_ref,source_system,source_record_id,observed_at,effective_status,daily_limit,total_limit,currency,actor_identity,request_id,idem_key,command_digest) VALUES(?,?,CAST(? AS INTEGER),?,?,?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,?,?,?) ON CONFLICT DO NOTHING",
        &[j(tenant),j(&input.campaign_id),n(input.campaign_version),j(&input.account_ref),j(&input.provider_campaign_ref),j(&input.source_system),j(&input.source_record_id),n(input.observed_at),j(input.effective_status),input.daily_limit.map_or(JsValue::NULL,n),input.total_limit.map_or(JsValue::NULL,n),j(&input.currency),j(&op.actor.identity),j(op.request_id),j(op.key),j(&digest)]).map_err(|_|storage())?.run().await;
    if let Some(saved) = ad_observation_receipt(db, tenant, op.key).await? {
        return check(saved);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "SALES_AD_OBSERVATION_UNCONFIRMED",
        ))
    }
}
pub(super) async fn list_ad_observations(
    db: &D1Database,
    tenant: &str,
    campaign: &str,
    version: i64,
    cursor: &str,
    size: u32,
) -> Result<(Vec<AdObservation>, String)> {
    let v = get(db, tenant, campaign, Some(version))
        .await?
        .ok_or_else(missing)?;
    if v.definition.ad_plan.is_none() || !(1..=100).contains(&size) || cursor.len() > 512 {
        return Err(invalid());
    }
    let (at, source, record) = if cursor.is_empty() {
        (i64::MAX, "", "")
    } else {
        let (at, rest) = cursor.split_once(':').ok_or_else(invalid)?;
        let (source, record) = rest.split_once(':').ok_or_else(invalid)?;
        id(source)?;
        id(record)?;
        (at.parse::<i64>().map_err(|_| invalid())?, source, record)
    };
    let mut values=bind(db,&format!("SELECT {AD_OBSERVATION} FROM crm_sales_ad_observation_comparison WHERE tenant=?1 AND campaign_id=?2 AND campaign_version=CAST(?3 AS INTEGER) AND (observed_at<CAST(?4 AS INTEGER) OR (observed_at=CAST(?4 AS INTEGER) AND (source_system>?5 OR (source_system=?5 AND source_record_id>?6)))) ORDER BY observed_at DESC,source_system,source_record_id LIMIT ?7"),
        &[j(tenant),j(campaign),n(version),n(at),j(source),j(record),JsValue::from_f64(f64::from(size+1))]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<AdObservation>().map_err(|_|storage())?;
    let more = values.len() > size as usize;
    values.truncate(size as usize);
    let next = if more {
        values
            .last()
            .map(|v| {
                format!(
                    "{}:{}:{}",
                    v.observed_at, v.source_system, v.source_record_id
                )
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((values, next))
}
