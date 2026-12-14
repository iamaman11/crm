//! Cloudflare native HTTP/D1 boundary for the ORIGINAL crm-sales Deal aggregate.
//! Stage progression, closing rules, money and version invariants belong to
//! crm-sales and crm-core-contracts, never the test pilot's crm_deals model.
pub(super) mod partner_registration;

use super::{
    bind,
    diagnostics::{MutationFailure, ReadFailureReason, ReceiptUncertainty},
    now_nanos, sales_leads,
};
use crm_core_contracts::{BasisPoints, CalendarDate, CurrencyCode, Money, Patch};
use crm_module_sdk::{ErrorCategory, RecordId, ResourceRef, SdkError};
use crm_sales::{
    AdvanceDealStage, CloseDeal, CreateDeal, Deal, DealOwner, DealStage, DealStatus,
    ForecastCategory, PipelineId, ProbabilityEstimate, ProbabilitySource, ReasonCode, ReopenDeal,
    SalesOwnerScope, StageId, UpdateDeal, decode_deal_state, encode_deal_state,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateInput {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) account_id: String,
    pub(super) pipeline_id: String,
    pub(super) stage_id: String,
    pub(super) probability_bps: Option<u16>,
    pub(super) forecast_category: ForecastCategory,
    // Minor units are exact integers. Floating point money is never accepted.
    pub(super) amount_minor_units: Option<i64>,
    pub(super) currency: Option<String>,
    pub(super) primary_contact_id: Option<String>,
    pub(super) expected_close_date: Option<DateInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) owner: Option<SalesOwnerScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) automatic_routing: Option<super::sales_routing::AutomaticRouting>,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DateInput {
    pub(super) year: i32,
    pub(super) month: u32,
    pub(super) day: u32,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum FieldChange<T> {
    Keep,
    Set(T),
    Clear,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum StatusInput {
    Open,
    Won,
    Lost,
}
impl From<StatusInput> for DealStatus {
    fn from(value: StatusInput) -> Self {
        match value {
            StatusInput::Open => Self::Open,
            StatusInput::Won => Self::Won,
            StatusInput::Lost => Self::Lost,
        }
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StageInput {
    pub(super) expected_version: i64,
    pub(super) pipeline_id: String,
    pub(super) stage_id: String,
    pub(super) status: StatusInput,
    pub(super) close_reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) transition_reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) transfer: Option<TransferInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) exit_checklist: Option<crm_sales::StageChecklistCompletion>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TransferInput {
    pub(super) source_catalog_version: i64,
    pub(super) target_catalog_version: i64,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CloseInput {
    pub(super) expected_version: i64,
    pub(super) outcome: StatusInput,
    pub(super) reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) classification: Option<crm_sales::DealCloseClassification>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) credit_selection: Option<crm_sales::CloseCreditSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) expected_credit_decision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) exit_checklist: Option<crm_sales::StageChecklistCompletion>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReopenInput {
    pub(super) expected_version: i64,
    pub(super) reason_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) owner: Option<SalesOwnerScope>,
}

// HTTP only edits the original Deal's business fields, never trusted ownership.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateInput {
    pub(super) expected_version: i64,
    pub(super) name: Option<String>,
    pub(super) clear_name: Option<bool>,
    pub(super) amount_minor_units: Option<i64>,
    pub(super) currency: Option<String>,
    pub(super) clear_amount: Option<bool>,
    pub(super) probability_bps: Option<u16>,
    pub(super) use_stage_probability: bool,
    pub(super) forecast_category: Option<ForecastCategory>,
    pub(super) primary_contact: FieldChange<String>,
    pub(super) expected_close_date: FieldChange<DateInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) owner: Option<SalesOwnerScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) team_distribution: Option<super::access_teams::DistributionScope>,
}
#[derive(Deserialize)]
struct Row {
    state: String,
}
#[derive(Deserialize)]
struct PagedRow {
    id: String,
    state: String,
}

// Read the canonical serialized Deal through its original owner, rather than
// coercing individual JSON values in SQLite or duplicating persistence rules.
#[derive(Deserialize)]
struct PipelineMoneyRow {
    as_of_nanos: String,
    state: String,
    stage_entered_at_nanos: Option<String>,
    has_overdue_linked_task: i64,
}
#[derive(Deserialize)]
struct Receipt {
    digest: String,
    state: String,
    original_request_id: Option<String>,
}

fn hash<T: Serialize>(operation: &str, id: &str, input: &T) -> Result<String> {
    let bytes = serde_json::to_vec(&json!([operation, id, input]))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn encode(deal: &Deal) -> Result<String> {
    String::from_utf8(encode_deal_state(deal).map_err(|e| worker::Error::RustError(e.code))?)
        .map_err(|e| worker::Error::RustError(e.to_string()))
}
pub(super) fn decode(data: &str) -> Result<Deal> {
    decode_deal_state(data.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
}
async fn prior(db: &D1Database, tenant: &str, k: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_sales_deal_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(k)],
    )?
    .first::<Receipt>(None)
    .await
}
// Read the existing immutable receipt; never infer a commit from the
// current Deal version and never disclose a receipt for another record.
pub(super) async fn confirmed_receipt(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> std::result::Result<Option<(String, i64)>, ReadFailureReason> {
    let Some(receipt) = prior(db, tenant, key).await? else {
        return Ok(None);
    };
    let Some(original) = receipt.original_request_id else {
        return Ok(None);
    };
    let deal = decode(&receipt.state).map_err(|_| ReadFailureReason::SalesStateDecodeFailed)?;
    if deal.deal_id().as_str() != id || original.is_empty() {
        return Ok(None);
    }
    Ok(Some((original, deal.version())))
}
pub(super) async fn load(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Deal>> {
    bind(
        db,
        "SELECT state FROM crm_sales_deal_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Row>(None)
    .await?
    .map(|row| decode(&row.state))
    .transpose()
}
pub(super) struct DealTiming {
    pub catalog_version: i64,
    pub target_duration_seconds: Option<u32>,
    pub sla_duration_seconds: Option<u32>,
    pub entered_at: Option<i64>,
    pub evaluated_at: i64,
    pub value: crm_sales::StageTiming,
}

#[derive(Deserialize)]
struct DealTimingRow {
    pipeline_state: Option<String>,
    entered_at: Option<String>,
    evaluated_at: String,
}

/// One statement captures current catalog, exact Deal version and original
/// stage entry. Ordinary edits/reopening do not create a new entry instant.
pub(super) async fn stage_timing(
    db: &D1Database,
    tenant: &str,
    deal: &Deal,
) -> Result<Option<DealTiming>> {
    if deal.status() != DealStatus::Open {
        return Ok(None);
    }
    let sql = "SELECT p.state AS pipeline_state,         (SELECT CAST(e.occurred_at_unix_nanos AS TEXT) FROM crm_sales_deal_events e          WHERE e.tenant=d.tenant AND e.deal_id=d.id AND e.action IN ('created','moved')          ORDER BY e.deal_version DESC LIMIT 1) AS entered_at,         CAST(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000 AS TEXT) AS evaluated_at         FROM crm_sales_deal_records d LEFT JOIN crm_sales_pipeline_records p           ON p.tenant=d.tenant AND p.id=json_extract(d.state,'$.stage.pipeline_id')         WHERE d.tenant=? AND d.id=? AND d.version=CAST(? AS INTEGER)";
    let row = bind(
        db,
        sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(deal.deal_id().as_str()),
            JsValue::from_str(&deal.version().to_string()),
        ],
    )?
    .first::<DealTimingRow>(None)
    .await?
    .ok_or_else(|| worker::Error::RustError("SALES_STAGE_TIMING_SNAPSHOT_CHANGED".into()))?;
    // A pre-catalog Deal remains readable. Missing catalog evidence cannot
    // be used to fabricate an SLA or make an unrelated read unavailable.
    let Some(state) = row.pipeline_state else {
        return Ok(None);
    };
    let pipeline = crm_sales::SalesPipeline::decode(state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    let Some(stage) = pipeline.stage(deal.stage().stage_id().as_str()) else {
        return Ok(None);
    };
    let Some(rules) = &stage.rules else {
        return Ok(None);
    };
    if rules.target_duration_seconds.is_none() && rules.sla_duration_seconds.is_none() {
        return Ok(None);
    }
    timing_from_snapshot(
        rules,
        pipeline.version,
        row.entered_at.as_deref(),
        &row.evaluated_at,
    )
    .map(Some)
}

fn timing_from_snapshot(
    rules: &crm_sales::StageRules,
    catalog_version: i64,
    entered: Option<&str>,
    evaluated: &str,
) -> Result<DealTiming> {
    let parse = |value: &str| {
        value
            .parse::<i64>()
            .map_err(|_| worker::Error::RustError("SALES_STAGE_TIMING_CLOCK_INVALID".into()))
    };
    let entered_at = entered.map(parse).transpose()?;
    let evaluated_at = parse(evaluated)?;
    let value = rules
        .timing(entered_at, evaluated_at)
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(DealTiming {
        catalog_version,
        target_duration_seconds: rules.target_duration_seconds,
        sla_duration_seconds: rules.sla_duration_seconds,
        entered_at,
        evaluated_at,
        value,
    })
}

#[derive(Deserialize)]
struct StagePageTimingRow {
    id: String,
    version: String,
    catalog_version: String,
    entered_at: Option<String>,
    evaluated_at: String,
}

/// One bounded owner-local read for the returned open cards, never N+1 RPCs.
/// Fence both the previously selected Deal versions and the rules revision.
pub(super) async fn stage_page_timing(
    db: &D1Database,
    tenant: &str,
    pipeline: &crm_sales::SalesPipeline,
    stage_id: &str,
    deals: &[Deal],
) -> Result<Vec<(String, DealTiming)>> {
    let stage = pipeline.stage(stage_id);
    let Some(rules) = stage.and_then(|stage| stage.rules.as_ref()) else {
        return Ok(Vec::new());
    };
    if rules.target_duration_seconds.is_none() && rules.sla_duration_seconds.is_none() {
        return Ok(Vec::new());
    }
    let mut expected = deals
        .iter()
        .filter(|deal| deal.status() == DealStatus::Open)
        .map(|deal| (deal.deal_id().as_str().to_owned(), deal.version()))
        .collect::<BTreeMap<_, _>>();
    if expected.is_empty() {
        return Ok(Vec::new());
    }
    let ids = serde_json::to_string(&expected.keys().collect::<Vec<_>>())
        .map_err(|_| worker::Error::RustError("SALES_STAGE_TIMING_PAGE_INVALID".into()))?;
    let sql = "SELECT d.id,CAST(d.version AS TEXT) version,CAST(p.version AS TEXT) catalog_version, \
        (SELECT CAST(e.occurred_at_unix_nanos AS TEXT) FROM crm_sales_deal_events e \
         WHERE e.tenant=d.tenant AND e.deal_id=d.id AND e.action IN ('created','moved') \
         ORDER BY e.deal_version DESC LIMIT 1) entered_at, \
        CAST(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000 AS TEXT) evaluated_at \
        FROM crm_sales_deal_records d JOIN crm_sales_pipeline_records p \
        ON p.tenant=d.tenant AND p.id=json_extract(d.state,'$.stage.pipeline_id') \
        WHERE d.tenant=? AND p.id=? AND json_extract(d.state,'$.stage.stage_id')=? \
        AND d.id IN (SELECT value FROM json_each(?)) ORDER BY d.id";
    let rows = bind(
        db,
        sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&pipeline.pipeline_id),
            JsValue::from_str(stage_id),
            JsValue::from_str(&ids),
        ],
    )?
    .all()
    .await?
    .results::<StagePageTimingRow>()?;
    let changed = || worker::Error::RustError("SALES_STAGE_TIMING_SNAPSHOT_CHANGED".into());
    let mut timings = Vec::with_capacity(rows.len());
    for row in rows {
        let version = expected.remove(&row.id).ok_or_else(changed)?;
        if row.version != version.to_string() || row.catalog_version != pipeline.version.to_string()
        {
            return Err(changed());
        }
        let timing = timing_from_snapshot(
            rules,
            pipeline.version,
            row.entered_at.as_deref(),
            &row.evaluated_at,
        )?;
        timings.push((row.id, timing));
    }
    if !expected.is_empty() {
        return Err(changed());
    }
    Ok(timings)
}

async fn account_exists(db: &D1Database, tenant: &str, id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT id FROM crm_account_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Value>(None)
    .await?
    .is_some())
}
fn typed_date(date: DateInput) -> std::result::Result<CalendarDate, &'static str> {
    let month = u8::try_from(date.month).map_err(|_| "CONTRACT_DATE_MONTH_INVALID")?;
    let day = u8::try_from(date.day).map_err(|_| "CONTRACT_DATE_DAY_INVALID")?;
    CalendarDate::try_new(date.year, month, day).map_err(|e| e.code)
}

// The contact endpoint is owned by a Party belonging to the selected Account.
// Read the two ORIGINAL aggregates with the same tenant, never trust a browser
// assertion or accept a foreign/inactive contact.
async fn valid_contact(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    contact_id: &str,
) -> Result<std::result::Result<ResourceRef, &'static str>> {
    let Ok(point_id) = crm_contact_points::ContactPointId::try_new(contact_id) else {
        return Ok(Err("SALES_PRIMARY_CONTACT_ID_INVALID"));
    };
    let Some(contact) = super::contact_points::load(db, tenant, point_id.as_str()).await? else {
        return Ok(Err("SALES_PRIMARY_CONTACT_NOT_FOUND"));
    };
    if contact.status() != crm_contact_points::ContactPointStatus::Active {
        return Ok(Err("SALES_PRIMARY_CONTACT_INACTIVE"));
    }
    let Some(account) = super::accounts::load(db, tenant, account_id).await? else {
        return Ok(Err("SALES_ACCOUNT_NOT_FOUND"));
    };
    if !account
        .party_associations()
        .iter()
        .any(|assoc| assoc.party().as_str() == contact.party_ref().as_str())
    {
        return Ok(Err("SALES_PRIMARY_CONTACT_ACCOUNT_MISMATCH"));
    }
    Ok(Ok(ResourceRef {
        resource_type: "crm.contact-points".into(),
        resource_id: point_id.as_str().into(),
        version: None,
    }))
}

fn stage(
    pipeline_id: String,
    stage_id: String,
    ordinal: u16,
) -> std::result::Result<DealStage, String> {
    let pipeline = PipelineId::try_new(pipeline_id).map_err(|e| e.code)?;
    let id = StageId::try_new(stage_id).map_err(|e| e.code)?;
    DealStage::try_new(pipeline, id, ordinal).map_err(|e| e.code)
}
// One D1 + ORIGINAL crm-sales mutation shared by both native HTTP and Connect.
// The caller handles transport-level decoding and error formatting only.
pub(super) struct SalesSaved {
    pub(super) deal: Deal,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
    pub(super) d1_statement_changes: Option<usize>,
}

fn rejected<T>(
    code: impl Into<String>,
    category: ErrorCategory,
) -> std::result::Result<T, MutationFailure> {
    let code = code.into();
    Err(MutationFailure::Rejected(Box::new(SdkError::new(
        code.clone(),
        category,
        false,
        code,
    ))))
}

fn rejected_sdk<T>(error: SdkError) -> std::result::Result<T, MutationFailure> {
    Err(MutationFailure::Rejected(Box::new(error)))
}

// The digest includes operation, record ID and typed input. Older receipts
// deliberately have no original_request_id rather than invented provenance.
fn replay(receipt: Receipt, digest: &str) -> std::result::Result<SalesSaved, MutationFailure> {
    if receipt.digest != digest {
        return rejected("IDEMPOTENCY_CONFLICT", ErrorCategory::Conflict);
    }
    let deal = decode(&receipt.state).map_err(|_| unconfirmed(ReceiptUncertainty::DecodeFailed))?;
    Ok(SalesSaved {
        deal,
        replayed: true,
        original_request_id: receipt.original_request_id,
        d1_statement_changes: None,
    })
}

fn acknowledged(deal: Deal, trace: &str, changes: usize) -> SalesSaved {
    SalesSaved {
        deal,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
        d1_statement_changes: Some(changes),
    }
}

// A successful transport is not sufficient; missing change metadata is not
// proof of a version conflict. This is raw D1 statement metadata, not
// a count of Deal records; trigger-related changes may be included.
fn changes(result: &worker::d1::D1Result) -> Option<usize> {
    if !result.success() {
        return None;
    }
    result.meta().ok().flatten()?.changes
}

fn unconfirmed(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: "SALES_COMMIT_UNCONFIRMED",
        reason,
    }
}

// Read back the exact receipt. Never repeat a mutation here. No receipt after
// an ambiguous SDK error does not establish that the write rolled back.
async fn reconcile(
    db: &D1Database,
    tenant: &str,
    key: &str,
    digest: &str,
    proven_no_change: bool,
) -> std::result::Result<SalesSaved, MutationFailure> {
    // Signed workerd-only fault injection. The production artifact never
    // contains this key or the deliberately missing test relation.
    #[cfg(feature = "native-ci")]
    if key == "r471-ci-receipt-read-fail" {
        let observed = db
            .prepare("SELECT digest,state,original_request_id FROM crm_ci_missing_receipt_table")
            .first::<Receipt>(None)
            .await;
        return classify_receipt(observed, digest, proven_no_change);
    }
    classify_receipt(prior(db, tenant, key).await, digest, proven_no_change)
}

fn classify_receipt(
    observed: Result<Option<Receipt>>,
    digest: &str,
    proven_no_change: bool,
) -> std::result::Result<SalesSaved, MutationFailure> {
    match observed {
        Ok(Some(receipt)) => replay(receipt, digest),
        Ok(None) if proven_no_change => {
            rejected("SALES_DEAL_VERSION_CONFLICT", ErrorCategory::Conflict)
        }
        Ok(None) => Err(unconfirmed(ReceiptUncertainty::NotFound)),
        Err(_) => Err(unconfirmed(ReceiptUncertainty::ReadFailed)),
    }
}

// Existing CI-only signed diagnostic endpoint exercises the exact production
// receipt query/classifier against the local D1 binding. It never writes.
#[cfg(feature = "native-ci")]
pub(super) async fn probe_receipt_read(
    db: &D1Database,
    tenant: &str,
    unused_key: &str,
) -> &'static str {
    match reconcile(db, tenant, unused_key, "", true).await {
        Err(MutationFailure::Rejected(error)) if error.category == ErrorCategory::Conflict => {
            "PROVEN_NO_CHANGE"
        }
        Err(MutationFailure::CommitUnconfirmed {
            reason: ReceiptUncertainty::ReadFailed,
            ..
        }) => "RECEIPT_READ_FAILED",
        _ => "UNEXPECTED",
    }
}

// Owner selection validates against the single Access authority; the same
// predicate is checked again in the original Deal write, at commit time.
pub(super) async fn eligible_owner(
    db: &D1Database,
    tenant: &str,
    owner: &SalesOwnerScope,
) -> Result<bool> {
    match owner {
        SalesOwnerScope::Actor(email) => {
            if super::access_members::email(email).ok().as_deref() != Some(email.as_str()) {
                return Ok(false);
            }
            super::access_members::valid_assignee(db, tenant, email).await
        }
        SalesOwnerScope::Team(id) => super::access_teams::eligible(db, tenant, id).await,
    }
}
pub(super) fn owner_guard(owner: Option<&SalesOwnerScope>) -> String {
    match owner {
        None => String::new(),
        Some(SalesOwnerScope::Actor(_)) => {
            " AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1)"
                .into()
        }
        Some(SalesOwnerScope::Team(_)) => format!(" AND {}", super::access_teams::ELIGIBLE),
    }
}
pub(super) fn owner_parameters(
    values: &mut Vec<JsValue>,
    tenant: &str,
    owner: Option<&SalesOwnerScope>,
) {
    if let Some(scope) = owner {
        let id = match scope {
            SalesOwnerScope::Actor(id) | SalesOwnerScope::Team(id) => id,
        };
        values.extend([JsValue::from_str(tenant), JsValue::from_str(id)]);
    }
}
// Filter list, stage totals and period analytics by the identical current
// owner dimension, before pagination or monetary aggregation.
fn append_owner_filter(
    query: &mut String,
    values: &mut Vec<JsValue>,
    owner: Option<&SalesOwnerScope>,
) {
    if let Some(owner) = owner {
        let id = match owner {
            SalesOwnerScope::Actor(id) => {
                query.push_str(" AND json_extract(state,'$.owner.actor_id')=?");
                id
            }
            SalesOwnerScope::Team(id) => {
                query.push_str(" AND json_extract(state,'$.owner.team_id')=?");
                id
            }
        };
        values.push(JsValue::from_str(id));
    }
}

// A concurrent identical automatic request can commit between the first
// receipt lookup and route resolution. Its receipt still wins over a new
// capacity/no-match/stale-preview error.
async fn routing_rejection(
    db: &D1Database,
    tenant: &str,
    key: &str,
    digest: &str,
    error: SdkError,
) -> std::result::Result<SalesSaved, MutationFailure> {
    match prior(db, tenant, key).await {
        Ok(Some(receipt)) => replay(receipt, digest),
        Ok(None) => rejected_sdk(error),
        Err(_) => Err(unconfirmed(ReceiptUncertainty::ReadFailed)),
    }
}

pub(super) async fn create_typed(
    input: CreateInput,
    k: &str,
    db: &D1Database,
    tenant: &str,
    actor: &str,
    trace: &str,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    let ctx = sales_leads::Context {
        db,
        tenant,
        actor,
        request_id: trace,
        key: k,
    };
    let digest = hash("create", &input.id, &input)?;
    create_with(&ctx, input, &digest, None).await
}

pub(super) async fn create_from_lead(
    ctx: &sales_leads::Context<'_>,
    input: CreateInput,
    conversion: sales_leads::ConversionInput<'_>,
) -> Result<super::d1_write::WriteResult<sales_leads::Saved>> {
    let digest = hash("convert_lead", conversion.id, &(conversion.version, &input))?;
    match create_with(ctx, input, &digest, Some(conversion)).await? {
        Ok(saved) => {
            let mut lead = sales_leads::converted(ctx, &digest, saved.replayed).await?;
            if let Ok(lead) = &mut lead {
                lead.d1_statement_changes = saved.d1_statement_changes;
            }
            Ok(lead)
        }
        Err(failure) => Ok(Err(failure)),
    }
}

async fn create_with(
    ctx: &sales_leads::Context<'_>,
    input: CreateInput,
    digest: &str,
    conversion: Option<sales_leads::ConversionInput<'_>>,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    let (db, tenant, actor, trace, k) = (ctx.db, ctx.tenant, ctx.actor, ctx.request_id, ctx.key);
    if !(8..=120).contains(&k.len()) {
        return Ok(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    match prior(db, tenant, k).await {
        Ok(Some(p)) => return Ok(replay(p, digest)),
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let id = match RecordId::try_new(&input.id) {
        Ok(x) => x,
        Err(_) => {
            return Ok(rejected(
                "SALES_DEAL_ID_INVALID",
                ErrorCategory::InvalidArgument,
            ));
        }
    };
    let account_id = match RecordId::try_new(&input.account_id) {
        Ok(x) => x,
        Err(_) => {
            return Ok(rejected(
                "SALES_ACCOUNT_ID_INVALID",
                ErrorCategory::InvalidArgument,
            ));
        }
    };
    if !account_exists(db, tenant, account_id.as_str()).await? {
        return Ok(rejected(
            "SALES_ACCOUNT_NOT_FOUND",
            ErrorCategory::InvalidArgument,
        ));
    }
    let conversion_guard = if let Some(conversion) = &conversion {
        match sales_leads::prepare_conversion(ctx, conversion, account_id.as_str()).await? {
            Ok(guard) => Some(guard),
            Err(error) => {
                return Ok(match prior(db, tenant, k).await {
                    Ok(Some(receipt)) => replay(receipt, digest),
                    Ok(None) => Err(error),
                    Err(_) => Err(unconfirmed(ReceiptUncertainty::ReadFailed)),
                });
            }
        }
    } else {
        None
    };
    if input.owner.is_some() && input.automatic_routing.is_some() {
        return Ok(rejected(
            "SALES_ROUTING_MANUAL_AUTO_CONFLICT",
            ErrorCategory::InvalidArgument,
        ));
    }
    let resolution = if let Some(auto) = &input.automatic_routing {
        let facts = crm_sales::SalesRoutingFacts {
            account_id: input.account_id.clone(),
            pipeline_id: input.pipeline_id.clone(),
            stage_id: input.stage_id.clone(),
            territory_id: auto.territory_id.clone(),
            currency_code: input.currency.clone(),
            amount_minor_units: input.amount_minor_units,
        };
        let resolved = match super::sales_routing::resolve(db, tenant, &facts).await? {
            Ok(value) => value,
            Err(error) => return Ok(routing_rejection(db, tenant, k, digest, error).await),
        };
        if auto
            .expected_decision
            .as_ref()
            .is_some_and(|expected| expected != &resolved.fingerprint)
        {
            let error = SdkError::new(
                "SALES_ROUTING_PREVIEW_STALE",
                ErrorCategory::Conflict,
                false,
                "Routing preview changed.",
            );
            return Ok(routing_rejection(db, tenant, k, digest, error).await);
        }
        Some(resolved)
    } else {
        None
    };
    let decision = if let Some(resolved) = &resolution {
        resolved.decision.clone()
    } else if let Some(selection) = &input.owner {
        if !eligible_owner(db, tenant, selection).await? {
            return Ok(rejected(
                "SALES_OWNER_NOT_ELIGIBLE",
                ErrorCategory::InvalidArgument,
            ));
        }
        crm_sales::SalesRoutingDecision::explicit(
            selection.clone(),
            crm_sales::SalesRoutingSource::Manual,
        )
    } else {
        crm_sales::SalesRoutingDecision::explicit(
            SalesOwnerScope::Actor(actor.to_owned()),
            crm_sales::SalesRoutingSource::Creator,
        )
    };
    let owner = match decision.selected_owner.domain_owner() {
        Ok(owner) => owner,
        Err(e) => return Ok(rejected_sdk(e)),
    };
    let guarded_owner = resolution
        .as_ref()
        .map(|r| &r.decision.selected_owner)
        .or(input.owner.as_ref());
    let Some((catalog_stage, pipeline_version)) =
        super::sales_pipelines::active_stage_with_version(
            db,
            tenant,
            &input.pipeline_id,
            &input.stage_id,
        )
        .await?
    else {
        return Ok(rejected(
            "SALES_STAGE_NOT_IN_CATALOG",
            ErrorCategory::InvalidArgument,
        ));
    };
    let stage = match stage(input.pipeline_id, input.stage_id, catalog_stage.ordinal) {
        Ok(x) => x,
        Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
    };
    let probability = match BasisPoints::try_new(
        input
            .probability_bps
            .unwrap_or(catalog_stage.probability_basis_points),
    ) {
        Ok(value) if input.probability_bps.is_some() => ProbabilityEstimate::Manual(value),
        Ok(value) => ProbabilityEstimate::StageDefault(value),
        Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
    };
    let amount = match (input.amount_minor_units, input.currency) {
        (None, None) => None,
        (Some(units), Some(currency)) => {
            let currency = match CurrencyCode::try_new(currency) {
                Ok(x) => x,
                Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
            };
            Some(Money::new(i128::from(units), currency))
        }
        _ => {
            return Ok(rejected(
                "SALES_AMOUNT_CURRENCY_PAIR_REQUIRED",
                ErrorCategory::InvalidArgument,
            ));
        }
    };
    let primary_contact = match input.primary_contact_id.as_ref() {
        None => None,
        Some(id) => match valid_contact(db, tenant, account_id.as_str(), id).await? {
            Ok(v) => Some(v),
            Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
        },
    };
    let expected_close_date = match input.expected_close_date {
        None => None,
        Some(date) => match typed_date(date) {
            Ok(v) => Some(v),
            Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
        },
    };
    let deal = match Deal::create_with_routing(
        CreateDeal {
            deal_id: id,
            name: input.name,
            owner,
            account: Some(ResourceRef {
                resource_type: "crm.customer-accounts".into(),
                resource_id: account_id.as_str().into(),
                version: None,
            }),
            primary_contact,
            stage,
            amount,
            expected_close_date,
            probability,
            forecast_category: input.forecast_category,
            occurred_at_unix_nanos: now_nanos(),
        },
        decision,
    ) {
        Ok(x) => x,
        Err(e) => return Ok(rejected_sdk(e)),
    };
    if let Err(error) = catalog_stage.check_entry(&deal, true) {
        return Ok(rejected_sdk(error));
    }
    let saved = encode(&deal)?;
    let mut sql = format!(
        "INSERT INTO crm_sales_deal_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor,source_lead_id) SELECT ?,?,?,?,?,?,?,?,?,? WHERE 1=1{}",
        owner_guard(guarded_owner)
    );
    let mut values = vec![
        JsValue::from_str(tenant),
        JsValue::from_str(deal.deal_id().as_str()),
        JsValue::from_str(account_id.as_str()),
        JsValue::from_str(&saved),
        JsValue::from_f64(deal.version() as f64),
        JsValue::from_str(k),
        JsValue::from_str(digest),
        JsValue::from_str(trace),
        JsValue::from_str(actor),
        conversion
            .as_ref()
            .map(|lead| JsValue::from_str(lead.id))
            .unwrap_or(JsValue::NULL),
    ];
    owner_parameters(&mut values, tenant, guarded_owner);
    if let Some(resolved) = &resolution {
        resolved.append_guard(&mut sql, &mut values, tenant);
    }
    if let Some((guard, conversion)) = conversion_guard.as_ref().zip(conversion.as_ref()) {
        guard.append(&mut sql, &mut values, ctx, conversion, account_id.as_str())?;
    }
    super::sales_pipelines::append_version_guard(
        &mut sql,
        &mut values,
        tenant,
        deal.stage().pipeline_id().as_str(),
        pipeline_version,
    );
    sql.push_str(" ON CONFLICT(tenant,id) DO NOTHING");
    let r = bind(db, &sql, &values)?.run().await;
    if let Some(count) = r.as_ref().ok().and_then(changes).filter(|count| *count > 0) {
        // Discard the genuine D1 write acknowledgement in isolated CI only.
        #[cfg(feature = "native-ci")]
        if matches!(k, "r471-ci-ack-lost" | "r471-ci-receipt-read-fail") {
            return Ok(reconcile(db, tenant, k, digest, false).await);
        }
        return Ok(Ok(acknowledged(deal, trace, count)));
    }
    if conversion.is_some() && r.as_ref().ok().and_then(changes) == Some(0) {
        return Ok(match prior(db, tenant, k).await {
            Ok(Some(receipt)) => replay(receipt, digest),
            Ok(None) => rejected("SALES_LEAD_CONVERSION_CONFLICT", ErrorCategory::Conflict),
            Err(_) => Err(unconfirmed(ReceiptUncertainty::ReadFailed)),
        });
    }
    if resolution.is_some() && r.as_ref().ok().and_then(changes) == Some(0) {
        return Ok(match prior(db, tenant, k).await {
            Ok(Some(receipt)) => replay(receipt, digest),
            Ok(None) => rejected("SALES_ROUTING_WRITE_CONFLICT", ErrorCategory::Conflict),
            Err(_) => Err(unconfirmed(ReceiptUncertainty::ReadFailed)),
        });
    }
    Ok(reconcile(
        db,
        tenant,
        k,
        digest,
        r.as_ref().ok().and_then(changes) == Some(0),
    )
    .await)
}
#[derive(Serialize)]
pub(super) struct ParticipantInput {
    pub expected_version: i64,
    pub email: String,
    pub role: Option<crm_sales::OpportunityTeamRole>,
}

pub(super) async fn active_participant(
    db: &D1Database,
    tenant: &str,
    deal: &Deal,
    actor: &str,
) -> Result<Option<crm_sales::OpportunityParticipant>> {
    if deal.opportunity_participant(actor).is_none() {
        return Ok(None);
    }
    let version = super::access_members::member_version(db, tenant, actor).await?;
    Ok(participant_at_version(deal, actor, version).cloned())
}

pub(super) fn participant_at_version<'a>(
    deal: &'a Deal,
    actor: &str,
    version: Option<i64>,
) -> Option<&'a crm_sales::OpportunityParticipant> {
    deal.opportunity_participant(actor)
        .filter(|grant| version == Some(grant.member_version))
}

// No global viewer role expansion. Authorization is checked before receipt
// replay, then the original CAS repeats the SAME grant/enrollment evidence.
async fn delegation(
    db: &D1Database,
    tenant: &str,
    id: &str,
    actor: &str,
    admin: bool,
    permission: crm_sales::OpportunityPermission,
) -> Result<std::result::Result<Option<crm_sales::OpportunityParticipant>, MutationFailure>> {
    if admin {
        return Ok(Ok(None));
    }
    let Some(deal) = load(db, tenant, id).await? else {
        return Ok(rejected(
            "SALES_DELEGATION_DENIED",
            ErrorCategory::Authorization,
        ));
    };
    let grant = active_participant(db, tenant, &deal, actor).await?;
    Ok(match grant {
        Some(grant) if grant.role.permits(permission) => Ok(Some(grant)),
        _ => rejected("SALES_DELEGATION_DENIED", ErrorCategory::Authorization),
    })
}

fn append_delegation_guard(
    sql: &mut String,
    values: &mut Vec<JsValue>,
    tenant: &str,
    grant: Option<&crm_sales::OpportunityParticipant>,
) {
    if let Some(grant) = grant {
        sql.push_str(" AND EXISTS (SELECT 1 FROM json_each(crm_sales_deal_records.state,'$.opportunity_team') g JOIN crm_users u ON u.tenant_id=? AND u.email=json_extract(g.value,'$.email') AND u.active=1 AND u.version=CAST(json_extract(g.value,'$.member_version') AS INTEGER) WHERE u.email=? AND u.version=CAST(? AS INTEGER) AND json_extract(g.value,'$.role')=?)");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&grant.email),
            JsValue::from_str(&grant.member_version.to_string()),
            JsValue::from_str(grant.role.as_str()),
        ]);
    }
}

/// The roster uses the original Deal CAS, immutable receipt, audit and
/// lifecycle trigger. A grant cannot race member deactivation or role change.
pub(super) async fn set_participant(
    input: ParticipantInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    actor: &str,
    trace: &str,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    let digest = hash("opportunity_participant", id, &input)?;
    match prior(db, tenant, key).await {
        Ok(Some(receipt)) => return Ok(replay(receipt, &digest)),
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let Some(mut deal) = load(db, tenant, id).await? else {
        return Ok(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    if super::access_members::email(&input.email).ok().as_deref() != Some(input.email.as_str()) {
        return Ok(rejected(
            "SALES_OPPORTUNITY_MEMBER_INVALID",
            ErrorCategory::InvalidArgument,
        ));
    }
    let participant = if let Some(role) = input.role {
        let Some(member_version) =
            super::access_members::member_version(db, tenant, &input.email).await?
        else {
            return Ok(rejected(
                "SALES_OPPORTUNITY_MEMBER_INELIGIBLE",
                ErrorCategory::InvalidArgument,
            ));
        };
        Some(crm_sales::OpportunityParticipant {
            email: input.email.clone(),
            role,
            member_version,
        })
    } else {
        None
    };
    if let Err(error) = deal.set_opportunity_participant(
        input.expected_version,
        &input.email,
        participant.clone(),
        now_nanos(),
    ) {
        return Ok(rejected_sdk(error));
    }
    let mut sql = String::from(
        "UPDATE crm_sales_deal_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,last_action='sales_deals.update' WHERE tenant=? AND id=? AND version=?",
    );
    let saved = encode(&deal)?;
    let mut values = vec![
        JsValue::from_str(&saved),
        JsValue::from_str(&deal.version().to_string()),
        JsValue::from_str(key),
        JsValue::from_str(&digest),
        JsValue::from_str(trace),
        JsValue::from_str(actor),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_str(&input.expected_version.to_string()),
    ];
    if let Some(grant) = participant {
        sql.push_str(" AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND version=CAST(? AS INTEGER))");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&grant.email),
            JsValue::from_str(&grant.member_version.to_string()),
        ]);
    }
    let result = bind(db, &sql, &values)?.run().await;
    let count = result.as_ref().ok().and_then(changes);
    if let Some(changed) = count.filter(|value| *value > 0) {
        return Ok(Ok(acknowledged(deal, trace, changed)));
    }
    Ok(reconcile(db, tenant, key, &digest, count == Some(0)).await)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BuyerInput {
    pub expected_version: i64,
    pub party_id: String,
    pub role: Option<crm_sales::DealBuyerRole>,
    pub relationship_id: Option<String>,
    pub relationship_version: Option<i64>,
}

fn invalid_buyer<T>() -> std::result::Result<T, MutationFailure> {
    rejected(
        "SALES_DEAL_BUYER_NOT_LINKED",
        ErrorCategory::InvalidArgument,
    )
}

/// Buyer roles use the original Deal CAS and its immutable receipts/audit.
/// Only the original Account and Party Relationship owners supply evidence.
pub(super) async fn set_buyer(
    input: BuyerInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    context: DealMutationContext<'_>,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    if !context.admin || context.actor.starts_with("service:") {
        return Ok(rejected(
            "SALES_DEAL_BUYER_ADMIN_REQUIRED",
            ErrorCategory::Authorization,
        ));
    }
    if !(8..=120).contains(&key.len()) {
        return Ok(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    let digest = hash("deal_buyer", id, &input)?;
    match prior(db, tenant, key).await {
        Ok(Some(receipt)) => return Ok(replay(receipt, &digest)),
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let Some(mut deal) = load(db, tenant, id).await? else {
        return Ok(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    let mut account_fence = None;
    let mut party_fence = None;
    let mut relationship_fence = None;
    let at = now_nanos();
    let buyer = if let Some(role) = input.role {
        let Some(account_ref) = deal.account() else {
            return Ok(rejected(
                "SALES_ACCOUNT_NOT_FOUND",
                ErrorCategory::InvalidArgument,
            ));
        };
        let Some(account) = super::accounts::load(db, tenant, &account_ref.resource_id).await?
        else {
            return Ok(rejected(
                "SALES_ACCOUNT_NOT_FOUND",
                ErrorCategory::InvalidArgument,
            ));
        };
        let Some((_, party_version)) =
            super::parties::stored_versioned(db, tenant, &input.party_id).await?
        else {
            return Ok(invalid_buyer());
        };
        if super::accounts::privacy_minimized(db, tenant, &account_ref.resource_id).await?
            || super::parties::privacy_minimized(db, tenant, &input.party_id).await?
        {
            return Ok(invalid_buyer());
        }
        let associated = |party: &str| {
            account
                .party_associations()
                .iter()
                .any(|assoc| assoc.party().as_str() == party)
        };
        match (&input.relationship_id, input.relationship_version) {
            (None, None) if associated(&input.party_id) => {}
            (Some(link), Some(version)) => {
                let Some(relation) = super::party_relationships::load(db, tenant, link).await?
                else {
                    return Ok(invalid_buyer());
                };
                let typ = relation.relationship_type();
                if relation.version() != version
                    || !associated(relation.from_party_ref().as_str())
                    || relation.to_party_ref().as_str() != input.party_id
                    || typ.code() != "buying_group"
                    || typ.from_role() != "account"
                    || typ.to_role() != "buyer"
                    || !relation.is_effective_at(at)
                    || super::party_relationships::privacy_minimized(db, tenant, link).await?
                {
                    return Ok(invalid_buyer());
                }
                relationship_fence = Some((link.clone(), version));
            }
            _ => {
                return Ok(invalid_buyer());
            }
        }
        account_fence = Some((account_ref.resource_id.clone(), account.version()));
        party_fence = Some(party_version);
        Some(crm_sales::DealBuyer {
            party_id: input.party_id.clone(),
            role,
            relationship_id: input.relationship_id.clone(),
            relationship_version: input.relationship_version,
        })
    } else {
        if input.relationship_id.is_some() || input.relationship_version.is_some() {
            return Ok(rejected(
                "SALES_DEAL_BUYER_REMOVAL_INVALID",
                ErrorCategory::InvalidArgument,
            ));
        }
        None
    };
    if let Err(error) = deal.set_buyer(input.expected_version, &input.party_id, buyer, at) {
        return Ok(rejected_sdk(error));
    }
    let mut sql = String::from(
        "UPDATE crm_sales_deal_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,last_action='sales_deals.update' WHERE tenant=? AND id=? AND version=?",
    );
    let saved = encode(&deal)?;
    let mut values = vec![
        JsValue::from_str(&saved),
        JsValue::from_str(&deal.version().to_string()),
        JsValue::from_str(key),
        JsValue::from_str(&digest),
        JsValue::from_str(context.trace),
        JsValue::from_str(context.actor),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_str(&input.expected_version.to_string()),
    ];
    // A grant can change after the signed Access check, before D1 commits.
    sql.push_str(" AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1)");
    values.extend([JsValue::from_str(tenant), JsValue::from_str(context.actor)]);
    if let Some((account_id, version)) = account_fence {
        sql.push_str(" AND EXISTS (SELECT 1 FROM crm_account_records a WHERE a.tenant=? AND a.id=? AND a.version=CAST(? AS INTEGER) AND NOT EXISTS (SELECT 1 FROM crm_privacy_account_minimizations p WHERE p.tenant=a.tenant AND p.account_id=a.id))");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&account_id),
            JsValue::from_str(&version.to_string()),
        ]);
    }
    if let Some(version) = party_fence {
        sql.push_str(" AND EXISTS (SELECT 1 FROM crm_party_records p WHERE p.tenant=? AND p.id=? AND p.version=CAST(? AS INTEGER) AND NOT EXISTS (SELECT 1 FROM crm_privacy_case_completions m WHERE m.tenant=p.tenant AND json_extract(m.party_state,'$.party_id')=p.id AND CAST(json_extract(m.party_state,'$.result_version') AS INTEGER)>0))");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&input.party_id),
            JsValue::from_str(&version.to_string()),
        ]);
    }
    if let Some((link, version)) = relationship_fence {
        sql.push_str(" AND EXISTS (SELECT 1 FROM crm_party_relationship_records r WHERE r.tenant=? AND r.id=? AND r.version=CAST(? AS INTEGER) AND NOT EXISTS (SELECT 1 FROM crm_privacy_relationship_minimizations m WHERE m.tenant=r.tenant AND m.relationship_id=r.id))");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&link),
            JsValue::from_str(&version.to_string()),
        ]);
    }
    let result = bind(db, &sql, &values)?.run().await;
    let count = result.as_ref().ok().and_then(changes);
    if let Some(changed) = count.filter(|value| *value > 0) {
        return Ok(Ok(acknowledged(deal, context.trace, changed)));
    }
    Ok(reconcile(db, tenant, key, &digest, count == Some(0)).await)
}

/// Request context from the verified Access identity, never the wire body.
pub(super) struct DealMutationContext<'a> {
    pub(super) actor: &'a str,
    pub(super) trace: &'a str,
    pub(super) admin: bool,
}

pub(super) async fn update_typed(
    input: UpdateInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    context: DealMutationContext<'_>,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    let DealMutationContext {
        actor,
        trace,
        admin,
    } = context;
    if !(8..=120).contains(&key.len()) {
        return Ok(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    let distribution = input.team_distribution.clone();
    let distribution_target = if let Some(scope) = distribution.as_ref() {
        let Some(SalesOwnerScope::Actor(target)) = input.owner.as_ref() else {
            return Ok(rejected(
                "SALES_DISTRIBUTION_OWNER_REQUIRED",
                ErrorCategory::InvalidArgument,
            ));
        };
        if input.name.is_some()
            || input.clear_name == Some(true)
            || input.amount_minor_units.is_some()
            || input.currency.is_some()
            || input.clear_amount == Some(true)
            || input.probability_bps.is_some()
            || input.use_stage_probability
            || input.forecast_category.is_some()
            || !matches!(&input.primary_contact, FieldChange::Keep)
            || !matches!(&input.expected_close_date, FieldChange::Keep)
        {
            return Ok(rejected(
                "SALES_DISTRIBUTION_OWNER_ONLY",
                ErrorCategory::Authorization,
            ));
        }
        if !super::access_teams::may_distribute(db, tenant, actor, scope, target).await? {
            return Ok(rejected(
                "SALES_DISTRIBUTION_DENIED",
                ErrorCategory::Authorization,
            ));
        }
        Some(target.clone())
    } else {
        None
    };
    if !admin && input.owner.is_some() && distribution.is_none() {
        return Ok(rejected(
            "SALES_DELEGATION_OWNER_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    let permission = if input.amount_minor_units.is_some()
        || input.currency.is_some()
        || input.clear_amount == Some(true)
        || input.probability_bps.is_some()
        || input.use_stage_probability
        || input.forecast_category.is_some()
    {
        crm_sales::OpportunityPermission::Commercial
    } else {
        crm_sales::OpportunityPermission::Edit
    };
    let grant = if distribution.is_some() {
        None
    } else {
        match delegation(db, tenant, id, actor, admin, permission).await? {
            Ok(grant) => grant,
            Err(error) => return Ok(Err(error)),
        }
    };
    let digest = if distribution.is_some() {
        hash("team_distribution", id, &(actor, &input))?
    } else if grant.is_some() {
        hash("update_delegated", id, &(actor, &input))?
    } else {
        hash("update", id, &input)?
    };
    match prior(db, tenant, key).await {
        Ok(Some(p)) => return Ok(replay(p, &digest)),
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let Some(mut deal) = load(db, tenant, id).await? else {
        return Ok(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    if let Some(scope) = distribution.as_ref()
        && (deal.status() != DealStatus::Open
            || !matches!(deal.owner(), DealOwner::Team(team) if team.as_str() == scope.team_id))
    {
        return Ok(rejected(
            "SALES_DISTRIBUTION_SOURCE_CHANGED",
            ErrorCategory::Authorization,
        ));
    }
    if input.clear_name == Some(true) && input.name.is_some() {
        return Ok(rejected(
            "SALES_NAME_UPDATE_CONFLICT",
            ErrorCategory::InvalidArgument,
        ));
    }
    let name = if input.clear_name == Some(true) {
        Patch::Clear
    } else {
        input.name.map_or(Patch::Keep, Patch::Set)
    };
    if input.clear_amount == Some(true)
        && (input.amount_minor_units.is_some() || input.currency.is_some())
    {
        return Ok(rejected(
            "SALES_AMOUNT_UPDATE_CONFLICT",
            ErrorCategory::InvalidArgument,
        ));
    }
    let amount = if input.clear_amount == Some(true) {
        Patch::Clear
    } else {
        match (input.amount_minor_units, input.currency) {
            (None, None) => Patch::Keep,
            (Some(units), Some(currency)) => {
                let currency = match CurrencyCode::try_new(currency) {
                    Ok(x) => x,
                    Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
                };
                Patch::Set(Money::new(i128::from(units), currency))
            }
            _ => {
                return Ok(rejected(
                    "SALES_AMOUNT_CURRENCY_PAIR_REQUIRED",
                    ErrorCategory::InvalidArgument,
                ));
            }
        }
    };
    if input.use_stage_probability && input.probability_bps.is_some() {
        return Ok(rejected(
            "SALES_PROBABILITY_SOURCE_CONFLICT",
            ErrorCategory::InvalidArgument,
        ));
    }
    let probability = if input.use_stage_probability {
        let Some(catalog_stage) = super::sales_pipelines::active_stage(
            db,
            tenant,
            deal.stage().pipeline_id().as_str(),
            deal.stage().stage_id().as_str(),
        )
        .await?
        else {
            return Ok(rejected(
                "SALES_STAGE_NOT_IN_CATALOG",
                ErrorCategory::InvalidArgument,
            ));
        };
        match BasisPoints::try_new(catalog_stage.probability_basis_points) {
            Ok(value) => Patch::Set(ProbabilityEstimate::StageDefault(value)),
            Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
        }
    } else {
        match input.probability_bps {
            Some(value) => match BasisPoints::try_new(value) {
                Ok(value) => Patch::Set(ProbabilityEstimate::Manual(value)),
                Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
            },
            None => Patch::Keep,
        }
    };
    let contact_patch = match input.primary_contact {
        FieldChange::Keep => Patch::Keep,
        FieldChange::Clear => Patch::Clear,
        FieldChange::Set(id) => {
            let Some(account) = deal.account() else {
                return Ok(rejected(
                    "SALES_ACCOUNT_NOT_FOUND",
                    ErrorCategory::InvalidArgument,
                ));
            };
            match valid_contact(db, tenant, &account.resource_id, &id).await? {
                Ok(v) => Patch::Set(v),
                Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
            }
        }
    };
    let date_patch = match input.expected_close_date {
        FieldChange::Keep => Patch::Keep,
        FieldChange::Clear => Patch::Clear,
        FieldChange::Set(date) => match typed_date(date) {
            Ok(v) => Patch::Set(v),
            Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
        },
    };
    let owner = if let Some(selection) = &input.owner {
        if !eligible_owner(db, tenant, selection).await? {
            return Ok(rejected(
                "SALES_OWNER_NOT_ELIGIBLE",
                ErrorCategory::InvalidArgument,
            ));
        }
        match selection.domain_owner() {
            Ok(owner) => Patch::Set(owner),
            Err(e) => return Ok(rejected_sdk(e)),
        }
    } else {
        Patch::Keep
    };
    if matches!(owner, Patch::Keep)
        && matches!(name, Patch::Keep)
        && matches!(amount, Patch::Keep)
        && matches!(probability, Patch::Keep)
        && matches!(contact_patch, Patch::Keep)
        && matches!(date_patch, Patch::Keep)
        && input.forecast_category.is_none()
    {
        return Ok(rejected(
            "SALES_EMPTY_UPDATE",
            ErrorCategory::InvalidArgument,
        ));
    }
    if let Err(e) = deal.apply_update(UpdateDeal {
        expected_version: input.expected_version,
        name,
        owner,
        account: Patch::Keep,
        primary_contact: contact_patch,
        amount,
        expected_close_date: date_patch,
        probability,
        forecast_category: input.forecast_category,
        occurred_at_unix_nanos: now_nanos(),
    }) {
        return Ok(rejected_sdk(e));
    }
    let saved = encode(&deal)?;
    let mut sql = format!(
        "UPDATE crm_sales_deal_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,last_action='sales_deals.update' WHERE tenant=? AND id=? AND version=?{}",
        owner_guard(input.owner.as_ref())
    );
    let mut values = vec![
        JsValue::from_str(&saved),
        JsValue::from_f64(deal.version() as f64),
        JsValue::from_str(key),
        JsValue::from_str(&digest),
        JsValue::from_str(trace),
        JsValue::from_str(actor),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_f64(input.expected_version as f64),
    ];
    owner_parameters(&mut values, tenant, input.owner.as_ref());
    if let (Some(scope), Some(target)) = (distribution.as_ref(), distribution_target.as_deref()) {
        super::access_teams::append_distribution_guard(
            &mut sql,
            &mut values,
            super::access_teams::DistributionOwner::Deal,
            tenant,
            actor,
            scope,
            target,
        );
    }
    append_delegation_guard(&mut sql, &mut values, tenant, grant.as_ref());
    let result = bind(db, &sql, &values)?.run().await;
    let count = result.as_ref().ok().and_then(changes);
    if let Some(changed) = count.filter(|value| *value > 0) {
        return Ok(Ok(acknowledged(deal, trace, changed)));
    }
    Ok(reconcile(db, tenant, key, &digest, count == Some(0)).await)
}
pub(super) struct LinkOutcome {
    pub(super) delivery_id: String,
    pub(super) applied: bool,
    pub(super) task_id: Option<String>,
}
pub(super) struct AdvanceSaved {
    pub(super) saved: SalesSaved,
    pub(super) link: Option<LinkOutcome>,
}
/// Atomically persists ONE domain stage advancement, its idempotency receipt
/// and an optional original Activities follow-up in the SAME D1 batch.
enum StageMutation {
    Move(StageInput),
    Close(CloseInput),
}
pub(super) async fn advance_typed(
    input: StageInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    context: DealMutationContext<'_>,
) -> Result<std::result::Result<AdvanceSaved, MutationFailure>> {
    stage_mutation(StageMutation::Move(input), key, db, tenant, id, context).await
}
// The only Automation entry into Sales stage mutation: an immutable admitted
// owner command. This is not a service-wide Sales administrator grant.
pub(super) async fn advance_automation_typed(
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    actor: &str,
    trace: &str,
) -> Result<std::result::Result<AdvanceSaved, MutationFailure>> {
    #[derive(Deserialize)]
    struct PinnedRow {
        intent_json: String,
    }
    #[derive(Deserialize)]
    struct PinnedIntent {
        resource_id: String,
        expected_resource_version: i64,
        advance_stage: crm_activities::automation::AdvanceStageAction,
    }
    if actor != "service:crm-automation" {
        return Ok(rejected(
            "AUTOMATION_ADVANCE_STAGE_SYSTEM_ADMISSION_REQUIRED",
            ErrorCategory::Authorization,
        ));
    }
    let pinned = bind(
        db,
        "SELECT intent_json FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=? AND action_kind='advance_stage' AND capability_version=2",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?.first::<PinnedRow>(None).await?;
    let Some(pinned) = pinned else {
        return Ok(rejected(
            "AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE",
            ErrorCategory::Authorization,
        ));
    };
    let pinned: PinnedIntent = serde_json::from_str(&pinned.intent_json)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    if pinned.resource_id != id || pinned.expected_resource_version < 1 {
        return Ok(rejected(
            "AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE",
            ErrorCategory::Authorization,
        ));
    }
    if let Err(error) = pinned.advance_stage.validate() {
        return Ok(rejected_sdk(error));
    }
    let advance = pinned.advance_stage;
    let input = StageInput {
        expected_version: pinned.expected_resource_version,
        pipeline_id: advance.pipeline_id,
        stage_id: advance.stage_id,
        status: StatusInput::Open,
        close_reason_code: None,
        transition_reason_code: advance.transition_reason_code,
        transfer: None,
        exit_checklist: (advance.exit_checklist_catalog_version > 0).then_some(
            crm_sales::StageChecklistCompletion {
                catalog_version: advance.exit_checklist_catalog_version,
                completed_item_ids: advance.completed_exit_item_ids,
            },
        ),
    };
    // A prior commit is reconciled from the original Sales digest, even
    // when the publication was revoked after the write. No second effect.
    let digest = hash("advance", id, &input)?;
    match prior(db, tenant, key).await {
        Ok(Some(receipt)) => {
            return Ok(replay(receipt, &digest).map(|saved| AdvanceSaved { saved, link: None }));
        }
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let admitted = bind(
        db,
        concat!(
            "SELECT a.seq FROM crm_activity_automation_action_intents i ",
            "JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq ",
            "JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq ",
            "AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count ",
            "WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='advance_stage' ",
            "AND a.status='pending' AND a.cancel_request_id IS NULL AND a.source_stale=0 ",
            "AND a.lease_request_id=? AND a.lease_actor=? AND a.lease_until_unix_millis>unixepoch('now')*1000 ",
            "AND d.request_id=a.lease_request_id AND d.actor=a.lease_actor ",
            "AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version) ",
            "AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)"
        ),
        &[JsValue::from_str(tenant), JsValue::from_str(key), JsValue::from_str(trace), JsValue::from_str(actor)],
    )?.first::<serde_json::Value>(None).await?.is_some();
    if !admitted {
        return Ok(rejected(
            "AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE",
            ErrorCategory::Authorization,
        ));
    }
    // The D1 trigger repeats exact live admission and authority checks in
    // the same Sales CAS transaction, including approval and payload.
    advance_typed(
        input,
        key,
        db,
        tenant,
        id,
        DealMutationContext {
            actor,
            trace,
            admin: true,
        },
    )
    .await
}

pub(super) async fn close_typed(
    input: CloseInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    context: DealMutationContext<'_>,
) -> Result<std::result::Result<AdvanceSaved, MutationFailure>> {
    stage_mutation(StageMutation::Close(input), key, db, tenant, id, context).await
}
// SQL supplies versioned credit context only; Sales chooses attribution.
/// Shared SQL projection of current eligible team evidence. Arguments are
/// static SQL expressions, never user-supplied values.
pub(super) fn credit_teams_sql(tenant: &str, kind: &str, id: &str) -> String {
    credit_teams_projection(tenant, kind, id, false)
}

/// Automatic attribution only distinguishes zero, one, and multiple eligible
/// teams. Two ordered rows suffice; explicit selection still sees all teams.
pub(super) fn credit_teams_projection(
    tenant: &str,
    kind: &str,
    id: &str,
    automatic_only: bool,
) -> String {
    let limit = if automatic_only { " LIMIT 2" } else { "" };
    format!(
        "SELECT COALESCE(json_group_array(json_object('id',id,'name',name,'version',version)),'[]') AS snapshot FROM (SELECT t.id,json_extract(t.state,'$.name') name,t.version FROM crm_access_teams t WHERE t.tenant={tenant} AND (({kind}='team' AND t.id={id}) OR ({kind}='actor' AND json_extract(t.state,'$.active')=1 AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=t.tenant AND u.email={id} AND u.active=1 AND u.email NOT LIKE 'service:%') AND EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') m WHERE m.value={id}))) ORDER BY t.id{limit})"
    )
}

#[derive(Deserialize)]
struct CreditSnapshot {
    snapshot: String,
}

struct CreditResolution {
    context: crm_sales::CloseCreditContext,
    teams: String,
    owner_kind: &'static str,
    owner_id: String,
    account_id: Option<String>,
    assignment_version: i64,
    territory: Option<(String, i64)>,
    pipeline_id: String,
    pipeline_version: i64,
}

impl CreditResolution {
    fn team_parameters(&self, tenant: &str) -> Vec<JsValue> {
        vec![
            JsValue::from_str(tenant),
            JsValue::from_str(self.owner_kind),
            JsValue::from_str(&self.owner_id),
            JsValue::from_str(self.owner_kind),
            JsValue::from_str(&self.owner_id),
            JsValue::from_str(&self.owner_id),
        ]
    }

    async fn load(db: &D1Database, tenant: &str, deal: &Deal) -> Result<Self> {
        use super::sales_territories::{Kind, Record, get};
        let (owner_kind, owner_id) = match deal.owner() {
            DealOwner::Actor(id) => ("actor", id.as_str().to_owned()),
            DealOwner::Team(id) => ("team", id.as_str().to_owned()),
        };
        let account_id = deal.account().map(|value| value.resource_id.clone());
        let pipeline_id = deal.stage().pipeline_id().as_str().to_owned();
        let pipeline = super::sales_pipelines::get(db, tenant, &pipeline_id).await?;
        let pipeline_version = pipeline.as_ref().map_or(0, |value| value.version);
        let assignment = if let Some(id) = &account_id {
            match get(db, tenant, Kind::Assignment, id).await? {
                Some(Record::Assignment(value)) => Some(value),
                None => None,
                _ => {
                    return Err(worker::Error::RustError(
                        "SALES_CREDIT_ASSIGNMENT_INVALID".into(),
                    ));
                }
            }
        } else {
            None
        };
        let assignment_version = assignment.as_ref().map_or(0, |value| value.version);
        let territory_id = assignment
            .as_ref()
            .filter(|value| !value.archived)
            .and_then(|value| value.territory_id.as_deref());
        let territory = if let Some(id) = territory_id {
            match get(db, tenant, Kind::Territory, id).await? {
                Some(Record::Territory(value)) if !value.archived => Some(value),
                _ => {
                    return Err(worker::Error::RustError(
                        "SALES_CREDIT_TERRITORY_INVALID".into(),
                    ));
                }
            }
        } else {
            None
        };
        let context = crm_sales::CloseCreditContext {
            teams: Vec::new(),
            territory: territory
                .as_ref()
                .map(|value| crm_sales::CommercialDimension {
                    id: value.territory_id.clone(),
                    name: value.name.clone(),
                    version: value.version,
                }),
            assignment_version: assignment
                .as_ref()
                .filter(|value| !value.archived)
                .map(|value| value.version),
            catalog_version: pipeline.as_ref().map(|value| value.version),
        };
        let mut resolution = Self {
            context,
            teams: String::new(),
            owner_kind,
            owner_id,
            account_id,
            assignment_version,
            territory: territory.map(|value| (value.territory_id, value.version)),
            pipeline_id,
            pipeline_version,
        };
        resolution.teams = bind(
            db,
            &credit_teams_sql("?", "?", "?"),
            &resolution.team_parameters(tenant),
        )?
        .first::<CreditSnapshot>(None)
        .await?
        .ok_or_else(|| worker::Error::RustError("SALES_CREDIT_SNAPSHOT_MISSING".into()))?
        .snapshot;
        resolution.context.teams = serde_json::from_str(&resolution.teams)
            .map_err(|error| worker::Error::RustError(error.to_string()))?;
        Ok(resolution)
    }

    async fn select(
        &mut self,
        db: &D1Database,
        tenant: &str,
        deal: &Deal,
        selection: &crm_sales::CloseCreditSelection,
    ) -> Result<std::result::Result<(), SdkError>> {
        use super::sales_territories::{Kind, Record, get};
        let explicit = if self.context.territory.is_none() {
            if let Some(id) = &selection.territory_id {
                match get(db, tenant, Kind::Territory, id).await? {
                    Some(Record::Territory(value)) if !value.archived => {
                        Some(crm_sales::CommercialDimension {
                            id: value.territory_id,
                            name: value.name,
                            version: value.version,
                        })
                    }
                    _ => None,
                }
            } else {
                None
            }
        } else {
            None
        };
        match self
            .context
            .clone()
            .select(deal.owner(), selection, explicit)
        {
            Ok(context) => {
                self.territory = context
                    .territory
                    .as_ref()
                    .map(|value| (value.id.clone(), value.version));
                self.context = context;
                Ok(Ok(()))
            }
            Err(error) => Ok(Err(error)),
        }
    }

    fn fingerprint(
        &self,
        tenant: &str,
        id: &str,
        deal: &Deal,
        selection: &crm_sales::CloseCreditSelection,
    ) -> Result<String> {
        hash(
            "commercial-credit-v1",
            id,
            &(
                tenant,
                deal.version(),
                self.owner_kind,
                &self.owner_id,
                &self.teams,
                &self.account_id,
                self.assignment_version,
                &self.territory,
                &self.pipeline_id,
                self.pipeline_version,
                selection,
            ),
        )
    }

    fn append_guard(&self, sql: &mut String, values: &mut Vec<JsValue>, tenant: &str) {
        sql.push_str(&format!(" AND ({})=?", credit_teams_sql("?", "?", "?")));
        values.extend(self.team_parameters(tenant));
        values.push(JsValue::from_str(&self.teams));
        if let Some(id) = &self.account_id {
            sql.push_str(" AND COALESCE((SELECT version FROM crm_sales_account_assignment_records WHERE tenant=? AND id=?),0)=?");
            values.extend([
                JsValue::from_str(tenant),
                JsValue::from_str(id),
                JsValue::from_f64(self.assignment_version as f64),
            ]);
        }
        if let Some((id, version)) = &self.territory {
            sql.push_str(" AND EXISTS (SELECT 1 FROM crm_sales_territory_records WHERE tenant=? AND id=? AND version=? AND json_extract(state,'$.archived')=0)");
            values.extend([
                JsValue::from_str(tenant),
                JsValue::from_str(id),
                JsValue::from_f64(*version as f64),
            ]);
        }
        sql.push_str(" AND COALESCE((SELECT version FROM crm_sales_pipeline_records WHERE tenant=? AND id=?),0)=?");
        values.extend([
            JsValue::from_str(tenant),
            JsValue::from_str(&self.pipeline_id),
            JsValue::from_f64(self.pipeline_version as f64),
        ]);
    }
}

pub(super) struct CloseCreditPreview {
    pub(super) teams: Vec<crm_sales::CommercialDimension>,
    pub(super) territory_assigned: bool,
    pub(super) fact: crm_sales::CommercialCloseFact,
    pub(super) fingerprint: String,
    pub(super) deal_version: i64,
}

pub(super) async fn preview_close_credit(
    db: &D1Database,
    tenant: &str,
    id: &str,
    expected_version: i64,
    selection: &crm_sales::CloseCreditSelection,
) -> Result<std::result::Result<CloseCreditPreview, SdkError>> {
    let Some(deal) = load(db, tenant, id).await? else {
        return Ok(Err(SdkError::new(
            "NOT_FOUND",
            ErrorCategory::NotFound,
            false,
            "Deal not found.",
        )));
    };
    if deal.version() != expected_version || deal.status() != DealStatus::Open {
        return Ok(Err(SdkError::new(
            "SALES_CLOSE_CREDIT_STALE",
            ErrorCategory::Conflict,
            false,
            "Deal changed; refresh the preview.",
        )));
    }
    let mut credit = CreditResolution::load(db, tenant, &deal).await?;
    let teams = credit.context.teams.clone();
    let territory_assigned = credit.context.territory.is_some();
    if let Err(error) = credit.select(db, tenant, &deal, selection).await? {
        return Ok(Err(error));
    }
    let fingerprint = credit.fingerprint(tenant, id, &deal, selection)?;
    // Only attribution dimensions leave this preview. It is not a stored
    // close event and does not assert any commercial outcome or timestamp.
    let fact =
        match crm_sales::CommercialCloseFact::capture(&deal, DealStatus::Won, 0, credit.context) {
            Ok(fact) => fact,
            Err(error) => return Ok(Err(error)),
        };
    Ok(Ok(CloseCreditPreview {
        teams,
        territory_assigned,
        fact,
        fingerprint,
        deal_version: deal.version(),
    }))
}

async fn stage_mutation(
    input: StageMutation,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    context: DealMutationContext<'_>,
) -> Result<std::result::Result<AdvanceSaved, MutationFailure>> {
    let DealMutationContext {
        actor,
        trace,
        admin,
    } = context;
    if !(8..=120).contains(&key.len()) {
        return Ok(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    // A cross-pipeline transfer changes the commercial work assignment
    // boundary. It is not implied by the scoped same-pipeline Advance grant.
    if matches!(&input, StageMutation::Move(value) if value.transfer.is_some()) && !admin {
        return Ok(rejected(
            "SALES_PIPELINE_TRANSFER_ADMIN_REQUIRED",
            ErrorCategory::Authorization,
        ));
    }
    // Moving a stage and closing a Deal are distinct delegated permissions.
    let permission = match &input {
        StageMutation::Move(_) => crm_sales::OpportunityPermission::Advance,
        StageMutation::Close(_) => crm_sales::OpportunityPermission::Close,
    };
    let grant = match delegation(db, tenant, id, actor, admin, permission).await? {
        Ok(grant) => grant,
        Err(error) => return Ok(Err(error)),
    };
    // Lead may close, but cannot turn the close into a manual attribution
    // operation. An absent or empty selection preserves automatic attribution.
    if let StageMutation::Close(value) = &input
        && grant.is_some()
        && value
            .credit_selection
            .as_ref()
            .is_some_and(|selection| selection != &crm_sales::CloseCreditSelection::default())
    {
        return Ok(rejected(
            "SALES_CLOSE_CREDIT_ADMIN_ONLY",
            ErrorCategory::Authorization,
        ));
    }
    // Preserve the historical administrator digest; delegated closes are
    // actor-scoped so one Lead cannot replay another Lead's receipt.
    let digest = match &input {
        StageMutation::Move(value) if grant.is_some() => {
            hash("advance_delegated", id, &(actor, value))?
        }
        StageMutation::Move(value) => hash("advance", id, value)?,
        StageMutation::Close(value) if grant.is_some() => {
            hash("close_delegated", id, &(actor, value))?
        }
        StageMutation::Close(value) => hash("close", id, value)?,
    };
    match prior(db, tenant, key).await {
        Ok(Some(p)) => {
            return Ok(replay(p, &digest).map(|saved| AdvanceSaved { saved, link: None }));
        }
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let Some(mut deal) = load(db, tenant, id).await? else {
        return Ok(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    let before = deal.clone();
    let credit = if let StageMutation::Close(value) = &input {
        if value.expected_version != deal.version() {
            return Ok(rejected("VERSION_CONFLICT", ErrorCategory::Conflict));
        }
        if value.credit_selection.is_some() && value.expected_credit_decision.is_none() {
            return Ok(rejected(
                "SALES_CLOSE_CREDIT_PREVIEW_REQUIRED",
                ErrorCategory::InvalidArgument,
            ));
        }
        let selection = value.credit_selection.clone().unwrap_or_default();
        let mut resolution = CreditResolution::load(db, tenant, &deal).await?;
        if let Err(error) = resolution.select(db, tenant, &deal, &selection).await? {
            return Ok(rejected_sdk(error));
        }
        if let Some(expected) = &value.expected_credit_decision
            && *expected != resolution.fingerprint(tenant, id, &deal, &selection)?
        {
            return Ok(rejected(
                "SALES_CLOSE_CREDIT_STALE",
                ErrorCategory::Conflict,
            ));
        }
        Some(resolution)
    } else {
        None
    };
    let expected_version = match &input {
        StageMutation::Move(value) => value.expected_version,
        StageMutation::Close(value) => value.expected_version,
    };
    let Some(pipeline) =
        super::sales_pipelines::get(db, tenant, deal.stage().pipeline_id().as_str())
            .await?
            .filter(|pipeline| !pipeline.archived)
    else {
        return Ok(rejected(
            "SALES_STAGE_NOT_IN_CATALOG",
            ErrorCategory::Conflict,
        ));
    };
    let Some(source_stage) = pipeline
        .stage(deal.stage().stage_id().as_str())
        .filter(|stage| !stage.archived)
    else {
        return Ok(rejected(
            "SALES_STAGE_NOT_IN_CATALOG",
            ErrorCategory::Conflict,
        ));
    };
    if let Err(error) = source_stage.check_exit(&deal, admin) {
        return Ok(rejected_sdk(error));
    }
    let completion = match &input {
        StageMutation::Move(value) => value.exit_checklist.as_ref(),
        StageMutation::Close(value) => value.exit_checklist.as_ref(),
    };
    let evidence = match source_stage.check_exit_checklist(pipeline.version, completion) {
        Ok(value) => value,
        Err(error) => return Ok(rejected_sdk(error)),
    };
    let evidence_json = evidence
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let mut transition_reason = None;
    let mut target_catalog = None;
    let outcome = match input {
        StageMutation::Move(value) => {
            if !matches!(value.status, StatusInput::Open) {
                return Ok(rejected(
                    "SALES_CLOSE_SEPARATE_ACTION_REQUIRED",
                    ErrorCategory::InvalidArgument,
                ));
            }
            let transfer = value.transfer;
            let destination = if let Some(transfer) = &transfer {
                if value.pipeline_id == pipeline.pipeline_id
                    || transfer.source_catalog_version < 1
                    || transfer.target_catalog_version < 1
                    || value.close_reason_code.is_some()
                {
                    return Ok(rejected(
                        "SALES_PIPELINE_TRANSFER_INPUT_INVALID",
                        ErrorCategory::InvalidArgument,
                    ));
                }
                if transfer.source_catalog_version != pipeline.version {
                    return Ok(rejected(
                        "SALES_PIPELINE_TRANSFER_CATALOG_STALE",
                        ErrorCategory::Conflict,
                    ));
                }
                let Some(destination) = super::sales_pipelines::get(db, tenant, &value.pipeline_id)
                    .await?
                    .filter(|destination| !destination.archived)
                else {
                    return Ok(rejected(
                        "SALES_PIPELINE_TRANSFER_TARGET_NOT_FOUND",
                        ErrorCategory::NotFound,
                    ));
                };
                if destination.version != transfer.target_catalog_version {
                    return Ok(rejected(
                        "SALES_PIPELINE_TRANSFER_CATALOG_STALE",
                        ErrorCategory::Conflict,
                    ));
                }
                Some(destination)
            } else {
                if value.pipeline_id != pipeline.pipeline_id {
                    return Ok(rejected(
                        "SALES_PIPELINE_CHANGE_FORBIDDEN",
                        ErrorCategory::InvalidArgument,
                    ));
                }
                None
            };
            let Some(catalog_stage) = destination
                .as_ref()
                .unwrap_or(&pipeline)
                .stage(&value.stage_id)
                .filter(|stage| !stage.archived)
            else {
                return Ok(rejected(
                    "SALES_STAGE_NOT_IN_CATALOG",
                    ErrorCategory::InvalidArgument,
                ));
            };
            if let Err(error) = catalog_stage.check_entry(&deal, admin) {
                return Ok(rejected_sdk(error));
            }
            let target = match stage(value.pipeline_id, value.stage_id, catalog_stage.ordinal) {
                Ok(x) => x,
                Err(code) => return Ok(rejected(code, ErrorCategory::InvalidArgument)),
            };
            let move_reason = match value
                .transition_reason_code
                .map(ReasonCode::try_new)
                .transpose()
            {
                Ok(value) => value,
                Err(error) => return Ok(rejected_sdk(error)),
            };
            let default_probability =
                match BasisPoints::try_new(catalog_stage.probability_basis_points) {
                    Ok(value) => value,
                    Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
                };
            if let Some(destination) = destination {
                if move_reason.is_none() {
                    return Ok(rejected(
                        "SALES_STAGE_TRANSITION_REASON_REQUIRED",
                        ErrorCategory::Conflict,
                    ));
                }
                transition_reason = move_reason;
                target_catalog = Some((destination.pipeline_id, destination.version));
                deal.transfer_stage(expected_version, target, default_probability, now_nanos())
            } else {
                let reason = match value.close_reason_code {
                    Some(code) => match ReasonCode::try_new(code) {
                        Ok(v) => Some(v),
                        Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
                    },
                    None => None,
                };
                let policy = pipeline.transition_policy(source_stage, catalog_stage);
                if target.ordinal() < source_stage.ordinal && !policy.allow_regression {
                    return Ok(rejected(
                        "SALES_STAGE_REGRESSION_FORBIDDEN",
                        ErrorCategory::Conflict,
                    ));
                }
                if let Err(error) = pipeline.check_transition_reason(
                    source_stage,
                    catalog_stage,
                    move_reason.as_ref(),
                ) {
                    return Ok(rejected_sdk(error));
                }
                transition_reason = move_reason;
                deal.advance_stage(AdvanceDealStage {
                    expected_version,
                    target_stage: target,
                    target_stage_probability: Some(default_probability),
                    target_status: DealStatus::Open,
                    close_reason_code: reason,
                    occurred_at_unix_nanos: now_nanos(),
                    policy,
                })
            }
        }
        StageMutation::Close(value) => {
            if matches!(value.outcome, StatusInput::Open) {
                return Ok(rejected(
                    "SALES_CLOSE_OUTCOME_REQUIRED",
                    ErrorCategory::InvalidArgument,
                ));
            }
            let reason_code = match ReasonCode::try_new(value.reason_code) {
                Ok(v) => v,
                Err(e) => return Ok(rejected_sdk(e)),
            };
            deal.close_classified(
                CloseDeal {
                    expected_version,
                    outcome: value.outcome.into(),
                    reason_code,
                    occurred_at_unix_nanos: now_nanos(),
                },
                credit
                    .as_ref()
                    .map_or_else(crm_sales::CloseCreditContext::default, |value| {
                        value.context.clone()
                    }),
                value.classification,
            )
        }
    };
    if let Err(e) = outcome {
        return Ok(rejected_sdk(e));
    }
    let saved = encode(&deal)?;
    let prepared = match super::sales_activities_link::prepare(
        &before,
        &deal,
        tenant,
        actor,
        trace,
        now_nanos(),
    )
    .await
    {
        Ok(x) => x,
        Err(e) => {
            return Ok(rejected_sdk(e));
        }
    };
    let mut update_sql = String::from(
        "UPDATE crm_sales_deal_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,last_action=?,last_reason_code=?,last_stage_checklist=? WHERE tenant=? AND id=? AND version=?",
    );
    let mut update_values = vec![
        JsValue::from_str(&saved),
        JsValue::from_f64(deal.version() as f64),
        JsValue::from_str(key),
        JsValue::from_str(&digest),
        JsValue::from_str(trace),
        JsValue::from_str(actor),
        JsValue::from_str("sales_deals.advance"),
        transition_reason
            .as_ref()
            .map_or(JsValue::NULL, |reason| JsValue::from_str(reason.as_str())),
        evidence_json
            .as_deref()
            .map_or(JsValue::NULL, JsValue::from_str),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_f64(expected_version as f64),
    ];
    if let Some(credit) = &credit {
        credit.append_guard(&mut update_sql, &mut update_values, tenant);
    }
    append_delegation_guard(&mut update_sql, &mut update_values, tenant, grant.as_ref());
    super::sales_pipelines::append_version_guard(
        &mut update_sql,
        &mut update_values,
        tenant,
        &pipeline.pipeline_id,
        pipeline.version,
    );
    if let Some((id, version)) = &target_catalog {
        super::sales_pipelines::append_version_guard(
            &mut update_sql,
            &mut update_values,
            tenant,
            id,
            *version,
        );
    }
    let update = bind(db, &update_sql, &update_values)?;
    let mut writes = vec![update];
    if let Some(task) = &prepared.task {
        let account_id = match deal.account() {
            Some(x) => &x.resource_id,
            None => {
                return Ok(rejected(
                    "SALES_LINK_ACCOUNT_REQUIRED",
                    ErrorCategory::InvalidArgument,
                ));
            }
        };
        let task_state = String::from_utf8(
            crm_activities::encode_task_state(task)
                .map_err(|e| worker::Error::RustError(e.code))?,
        )
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
        let task_stmt = bind(
            db,
            "INSERT INTO crm_activity_task_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?)",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(task.task_id().as_str()),
                JsValue::from_str(account_id),
                JsValue::from_str(&task_state),
                JsValue::from_f64(task.version() as f64),
                JsValue::from_str(&prepared.delivery_id),
                JsValue::from_str(&prepared.event_id),
                JsValue::from_str(trace),
                JsValue::from_str(actor),
            ],
        )?;
        writes.push(task_stmt);
    }
    let link_stmt = bind(
        db,
        "INSERT INTO crm_sales_link_delivery_records(tenant,delivery_id,event_id,deal_id,deal_version,task_id,disposition,state_json,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&prepared.delivery_id),
            JsValue::from_str(&prepared.event_id),
            JsValue::from_str(id),
            JsValue::from_f64(deal.version() as f64),
            prepared.task.as_ref().map_or(JsValue::NULL, |task| {
                JsValue::from_str(task.task_id().as_str())
            }),
            JsValue::from_str(if prepared.task.is_some() {
                "applied"
            } else {
                "ignored"
            }),
            JsValue::from_str(&prepared.state_json),
            JsValue::from_str(trace),
            JsValue::from_str(actor),
        ],
    )?;
    writes.push(link_stmt);
    let count = writes.len();
    let result = db.batch(writes).await;
    let changed = result
        .as_ref()
        .ok()
        .filter(|results| {
            results.len() == count && results.iter().all(worker::d1::D1Result::success)
        })
        .and_then(|results| results.first())
        .and_then(changes)
        .filter(|value| *value > 0);
    let Some(changed) = changed else {
        return Ok(reconcile(db, tenant, key, &digest, false)
            .await
            .map(|saved| AdvanceSaved { saved, link: None }));
    };
    let link = Some(LinkOutcome {
        delivery_id: prepared.delivery_id,
        applied: prepared.task.is_some(),
        task_id: prepared
            .task
            .as_ref()
            .map(|x| x.task_id().as_str().to_owned()),
    });
    Ok(Ok(AdvanceSaved {
        saved: acknowledged(deal, trace, changed),
        link,
    }))
}
/// Explicit reopening is one original Rust CAS, trigger-owned receipt,
/// attributed audit and immutable history event. Never emit a stage-change
/// follow-up on reopening a finished Deal.
pub(super) async fn reopen_typed(
    input: ReopenInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    id: &str,
    actor: &str,
    trace: &str,
) -> Result<std::result::Result<SalesSaved, MutationFailure>> {
    if !(8..=120).contains(&key.len()) {
        return Ok(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    let digest = hash("reopen", id, &input)?;
    match prior(db, tenant, key).await {
        Ok(Some(p)) => return Ok(replay(p, &digest)),
        Ok(None) => (),
        Err(_) => return Ok(Err(unconfirmed(ReceiptUncertainty::ReadFailed))),
    }
    let Some(mut deal) = load(db, tenant, id).await? else {
        return Ok(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    // Reopen only into a live, currently ranked catalog stage.
    // The D1 BEFORE UPDATE guard separately closes the catalog race.
    let Some((catalog_stage, pipeline_version)) =
        super::sales_pipelines::active_stage_with_version(
            db,
            tenant,
            deal.stage().pipeline_id().as_str(),
            deal.stage().stage_id().as_str(),
        )
        .await?
    else {
        return Ok(rejected(
            "SALES_REOPEN_INACTIVE_STAGE",
            ErrorCategory::Conflict,
        ));
    };
    if catalog_stage.ordinal != deal.stage().ordinal() {
        return Ok(rejected(
            "SALES_REOPEN_CATALOG_RANK_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    if let Err(error) = catalog_stage.check_entry(&deal, true) {
        return Ok(rejected_sdk(error));
    }
    let reason_code = match ReasonCode::try_new(&input.reason_code) {
        Ok(reason) => reason,
        Err(e) => return Ok(rejected(e.code, ErrorCategory::InvalidArgument)),
    };
    // Keep the original owner only if still eligible. The retained
    // signed technical creator is not an explicit human assignment.
    let current = match deal.owner() {
        DealOwner::Actor(id) => SalesOwnerScope::Actor(id.to_string()),
        DealOwner::Team(id) => SalesOwnerScope::Team(id.as_str().to_owned()),
    };
    let target = input.owner.as_ref().unwrap_or(&current);
    let eligible = match target {
        SalesOwnerScope::Actor(id) if input.owner.is_none() && id.starts_with("service:") => {
            super::access_members::valid_assignee(db, tenant, id).await?
        }
        _ => eligible_owner(db, tenant, target).await?,
    };
    if !eligible {
        return Ok(rejected(
            "SALES_REOPEN_OWNER_NOT_ELIGIBLE",
            ErrorCategory::Conflict,
        ));
    }
    let replacement = match input
        .owner
        .as_ref()
        .map(SalesOwnerScope::domain_owner)
        .transpose()
    {
        Ok(owner) => owner,
        Err(e) => return Ok(rejected_sdk(e)),
    };
    if let Err(e) = deal.reopen_with_owner(
        ReopenDeal {
            expected_version: input.expected_version,
            reason_code,
            occurred_at_unix_nanos: now_nanos(),
        },
        replacement,
    ) {
        return Ok(rejected_sdk(e));
    }
    let state = encode(&deal)?;
    let mut sql = format!(
        "UPDATE crm_sales_deal_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,last_action='sales_deals.update',last_reason_code=? WHERE tenant=? AND id=? AND version=?{}",
        owner_guard(Some(target))
    );
    let mut values = vec![
        JsValue::from_str(&state),
        JsValue::from_f64(deal.version() as f64),
        JsValue::from_str(key),
        JsValue::from_str(&digest),
        JsValue::from_str(trace),
        JsValue::from_str(actor),
        JsValue::from_str(&input.reason_code),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_f64(input.expected_version as f64),
    ];
    owner_parameters(&mut values, tenant, Some(target));
    super::sales_pipelines::append_version_guard(
        &mut sql,
        &mut values,
        tenant,
        deal.stage().pipeline_id().as_str(),
        pipeline_version,
    );
    let result = bind(db, &sql, &values)?.run().await;
    let count = result.as_ref().ok().and_then(changes);
    if let Some(changed) = count.filter(|value| *value > 0) {
        return Ok(Ok(acknowledged(deal, trace, changed)));
    }
    Ok(reconcile(db, tenant, key, &digest, count == Some(0)).await)
}

#[derive(Deserialize)]
pub(super) struct DealEventRow {
    pub(super) deal_version: i64,
    pub(super) action: String,
    pub(super) pipeline_id: String,
    pub(super) previous_stage_id: Option<String>,
    pub(super) previous_pipeline_id: Option<String>,
    pub(super) previous_catalog_version: Option<i64>,
    pub(super) completed_exit_checklist: Option<String>,
    pub(super) close_classification: Option<String>,
    pub(super) stage_id: String,
    pub(super) previous_status: Option<String>,
    pub(super) status: String,
    pub(super) reason_code: Option<String>,
    pub(super) actor: String,
    pub(super) request_id: String,
    pub(super) occurred_at_unix_nanos: String,
    pub(super) catalog_version: Option<i64>,
    pub(super) linked_task_id: Option<String>,
    pub(super) initial_routing: Option<String>,
    pub(super) commercial_close_fact: Option<String>,
    pub(super) opportunity_team_after: Option<String>,
}

/// A single tenant-scoped keyset stream backed by the D1 composite PK.
/// Related original Activity Task is joined at read time because link delivery
/// is inserted in the same atomic batch *after* the Deal update trigger.
pub(super) async fn list_events(
    db: &D1Database,
    tenant: &str,
    id: &str,
    before: i64,
    size: usize,
) -> Result<(Vec<DealEventRow>, Option<String>)> {
    let mut rows=bind(db,
        "SELECT e.deal_version,e.action,e.pipeline_id,e.previous_stage_id,e.previous_pipeline_id,e.previous_catalog_version,e.completed_exit_checklist,e.close_classification,e.stage_id,e.previous_status,e.status,e.reason_code,e.actor,e.request_id,CAST(e.occurred_at_unix_nanos AS TEXT) AS occurred_at_unix_nanos,e.catalog_version,l.task_id AS linked_task_id,e.initial_routing,e.commercial_close_fact,e.opportunity_team_after FROM crm_sales_deal_events e LEFT JOIN crm_sales_link_delivery_records l ON l.tenant=e.tenant AND l.deal_id=e.deal_id AND l.deal_version=e.deal_version WHERE e.tenant=? AND e.deal_id=? AND e.deal_version<CAST(? AS INTEGER) ORDER BY e.deal_version DESC LIMIT ?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_str(&before.to_string()),
            JsValue::from_f64((size+1) as f64),
        ],
    )?.all().await?.results::<DealEventRow>()?;
    let more = rows.len() > size;
    rows.truncate(size);
    let next = if more {
        rows.last().map(|e| e.deal_version.to_string())
    } else {
        None
    };
    Ok((rows, next))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PipelineStatusMetric {
    pub stage_id: String,
    pub status: DealStatus,
    pub deal_count: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PipelineCurrencyMetric {
    pub stage_id: String,
    pub status: DealStatus,
    pub currency_code: String,
    pub total_minor_units: i128,
    // Not rounded: the numerator / 10_000 is the weighted minor-unit amount.
    pub weighted_minor_units_times_basis_points: i128,
    pub amount_deal_count: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PipelineOperationalMetric {
    pub stage_id: String,
    pub status: DealStatus,
    pub overdue_expected_close_count: u64,
    pub due_next_30_days_count: u64,
    pub due_later_count: u64,
    pub no_expected_close_count: u64,
    pub known_stage_age_count: u64,
    pub total_stage_age_seconds: i128,
    pub overdue_linked_task_count: u64,
}
#[derive(Default)]
struct OperationalCounts {
    overdue: u64,
    due_soon: u64,
    due_later: u64,
    undated: u64,
    known_age: u64,
    age_seconds: i128,
    overdue_tasks: u64,
}
fn count_one(value: &mut u64) -> std::result::Result<(), ReadFailureReason> {
    *value = value
        .checked_add(1)
        .ok_or(ReadFailureReason::SalesMetricsCountOverflow)?;
    Ok(())
}
fn add_money(
    entry: &mut (i128, i128, u64),
    units: i128,
    weighted: i128,
) -> std::result::Result<(), ReadFailureReason> {
    entry.0 = entry
        .0
        .checked_add(units)
        .ok_or(ReadFailureReason::SalesMetricsMoneyOverflow)?;
    entry.1 = entry
        .1
        .checked_add(weighted)
        .ok_or(ReadFailureReason::SalesMetricsWeightOverflow)?;
    count_one(&mut entry.2)
}
#[derive(Clone, Copy)]
pub(super) struct AnalysisPeriod {
    start: CalendarDate,
    end: CalendarDate,
}

impl AnalysisPeriod {
    pub(super) fn new(start: DateInput, end: DateInput) -> std::result::Result<Self, &'static str> {
        let start = typed_date(start)?;
        let end = typed_date(end)?;
        if start > end {
            return Err("SALES_ANALYSIS_PERIOD_REVERSED");
        }
        Ok(Self { start, end })
    }

    pub(super) fn previous(self) -> std::result::Result<Self, &'static str> {
        let invalid = "SALES_ANALYSIS_PREVIOUS_PERIOD_INVALID";
        let days = i32::try_from(self.start.days_until(self.end) + 1).map_err(|_| invalid)?;
        Ok(Self {
            start: self.start.checked_add_days(-days).map_err(|_| invalid)?,
            end: self.start.checked_add_days(-1).map_err(|_| invalid)?,
        })
    }

    pub(super) fn dates(self) -> (CalendarDate, CalendarDate) {
        (self.start, self.end)
    }

    fn includes(self, date: CalendarDate) -> bool {
        self.start <= date && date <= self.end
    }
}

#[derive(Default)]
pub(super) struct ClosedOutcomeMetric {
    pub won_count: u64,
    pub lost_count: u64,
    pub unknown_close_count: u64,
}

impl ClosedOutcomeMetric {
    fn add_deal(
        &mut self,
        deal: &Deal,
        period: Option<AnalysisPeriod>,
    ) -> std::result::Result<(), ReadFailureReason> {
        match deal.close_outcome() {
            None => count_one(&mut self.unknown_close_count)?,
            Some(outcome) => {
                let date =
                    crm_core_contracts::UtcInstant::from_unix_nanos(outcome.closed_at_unix_nanos())
                        .utc_date();
                if period.is_none_or(|period| period.includes(date)) {
                    match deal.status() {
                        DealStatus::Won => count_one(&mut self.won_count)?,
                        DealStatus::Lost => count_one(&mut self.lost_count)?,
                        DealStatus::Open => unreachable!("closed outcome branch"),
                    }
                }
            }
        }
        Ok(())
    }

    fn merge(&mut self, other: &Self) -> std::result::Result<(), ReadFailureReason> {
        add_count(&mut self.won_count, other.won_count)?;
        add_count(&mut self.lost_count, other.lost_count)?;
        add_count(&mut self.unknown_close_count, other.unknown_close_count)
    }

    pub(super) fn denominator(&self) -> u64 {
        self.won_count + self.lost_count
    }

    pub(super) fn win_rate_basis_points(&self) -> Option<u32> {
        let denominator = self.denominator();
        (denominator > 0)
            .then(|| (u128::from(self.won_count) * 10_000 / u128::from(denominator)) as u32)
    }
}

pub(super) struct ForecastCategoryMetric {
    pub category: ForecastCategory,
    pub deal_count: u64,
    pub stage_default_count: u64,
    pub manual_count: u64,
}
pub(super) struct ForecastCurrencyMetric {
    pub category: ForecastCategory,
    pub currency_code: String,
    pub total_minor_units: i128,
    pub weighted_minor_units_times_basis_points: i128,
    pub amount_deal_count: u64,
}
#[derive(Default)]
struct ForecastTotals {
    categories: BTreeMap<ForecastCategory, (u64, u64, u64)>,
    money: BTreeMap<(ForecastCategory, String), (i128, i128, u64)>,
}

impl ForecastTotals {
    fn add(&mut self, deal: &Deal) -> std::result::Result<(), ReadFailureReason> {
        let counts = self.categories.entry(deal.forecast_category()).or_default();
        count_one(&mut counts.0)?;
        match deal.probability_source() {
            ProbabilitySource::StageDefault => count_one(&mut counts.1)?,
            ProbabilitySource::Manual => count_one(&mut counts.2)?,
        }
        if let Some(amount) = deal.amount() {
            let units = amount.minor_units();
            let weighted = units
                .checked_mul(i128::from(deal.probability().get()))
                .ok_or(ReadFailureReason::SalesMetricsWeightOverflow)?;
            let entry = self
                .money
                .entry((deal.forecast_category(), amount.currency().to_string()))
                .or_default();
            add_money(entry, units, weighted)?;
        }
        Ok(())
    }

    fn finish(self) -> (Vec<ForecastCategoryMetric>, Vec<ForecastCurrencyMetric>) {
        let categories = self
            .categories
            .into_iter()
            .map(
                |(category, (deal_count, stage_default_count, manual_count))| {
                    ForecastCategoryMetric {
                        category,
                        deal_count,
                        stage_default_count,
                        manual_count,
                    }
                },
            )
            .collect();
        let currencies = self
            .money
            .into_iter()
            .map(
                |((category, currency_code), (total, weighted, count))| ForecastCurrencyMetric {
                    category,
                    currency_code,
                    total_minor_units: total,
                    weighted_minor_units_times_basis_points: weighted,
                    amount_deal_count: count,
                },
            )
            .collect();
        (categories, currencies)
    }
}

pub(super) struct PipelineMetrics {
    pub total_deal_count: u64,
    pub statuses: Vec<PipelineStatusMetric>,
    pub currencies: Vec<PipelineCurrencyMetric>,
    pub operational: Vec<PipelineOperationalMetric>,
    pub forecast_categories: Vec<ForecastCategoryMetric>,
    pub forecast_currencies: Vec<ForecastCurrencyMetric>,
    pub undated_forecast_categories: Vec<ForecastCategoryMetric>,
    pub undated_forecast_currencies: Vec<ForecastCurrencyMetric>,
    pub closed_outcomes: Option<ClosedOutcomeMetric>,
    previous_closed_outcomes: Option<ClosedOutcomeMetric>,
    pub as_of_unix_seconds: i64,
}

// Shared SQL projection: original immutable stage clock, linked Task risk and
// exact Deal serialization are identical for stage metrics and the portfolio.
const METRIC_CLOCK: &str = r#"snapshot_clock AS MATERIALIZED (
           SELECT CAST(strftime('%s','now') AS INTEGER)*1000000000
                + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000 AS nanos
         )"#;
const METRIC_FIELDS: &str = r#"CAST(c.nanos AS TEXT) AS as_of_nanos,
           d.state AS state,
           (SELECT CAST(e.occurred_at_unix_nanos AS TEXT)
              FROM crm_sales_deal_events e
             WHERE e.tenant=d.tenant AND e.deal_id=d.id
               AND e.action IN ('created','moved')
             ORDER BY e.deal_version DESC LIMIT 1) AS stage_entered_at_nanos,
           COALESCE((SELECT MAX(CASE
                       WHEN json_type(t.state,'$.due_at_unix_nanos') IS NULL
                         OR json_type(t.state,'$.due_at_unix_nanos')='null' THEN 0
                       WHEN json_type(t.state,'$.due_at_unix_nanos')<>'integer' THEN 2
                       WHEN json_extract(t.state,'$.due_at_unix_nanos') < c.nanos THEN 1
                       ELSE 0 END)
                     FROM crm_sales_link_delivery_records l
                     JOIN crm_activity_task_records t
                       ON t.tenant=l.tenant AND t.id=l.task_id
                    WHERE l.tenant=d.tenant AND l.deal_id=d.id
                      AND json_extract(t.state,'$.status')='open'),0) AS has_overdue_linked_task"#;

// One indexed SELECT provides a single D1 read snapshot of Deals, Tasks
// and events. Stage/page cursors never participate, and monetary arithmetic
// remains exact in the original Rust owner.
pub(super) async fn pipeline_metrics(
    db: &D1Database,
    tenant: &str,
    pipeline_id: &str,
    status: Option<DealStatus>,
    account: Option<&str>,
    period: Option<AnalysisPeriod>,
    owner_filter: Option<&SalesOwnerScope>,
) -> std::result::Result<PipelineMetrics, ReadFailureReason> {
    let mut condition =
        String::from("d.tenant=? AND json_extract(d.state,'$.stage.pipeline_id')=?");
    let mut arguments = vec![JsValue::from_str(tenant), JsValue::from_str(pipeline_id)];
    if let Some(status) = status {
        condition.push_str(" AND json_extract(d.state,'$.status')=?");
        arguments.push(JsValue::from_str(match status {
            DealStatus::Open => "open",
            DealStatus::Won => "won",
            DealStatus::Lost => "lost",
        }));
    }
    if let Some(account) = account {
        condition.push_str(" AND d.account_id=?");
        arguments.push(JsValue::from_str(account));
    }
    append_owner_filter(&mut condition, &mut arguments, owner_filter);
    // Materialize the database clock once; correlated indexed event/task
    // lookups are evaluated inside the same read statement.
    let sql = format!(
        "WITH {METRIC_CLOCK} SELECT {METRIC_FIELDS} FROM snapshot_clock c CROSS JOIN crm_sales_deal_records d WHERE {condition}"
    );
    // Resource-limit errors fail the request; never emit a truncated summary.
    // Empty results have no persisted facts to date.
    let rows = bind(db, &sql, &arguments)?
        .all()
        .await?
        .results::<PipelineMoneyRow>()?;
    let as_of_nanos = match rows.first() {
        Some(row) => row
            .as_of_nanos
            .parse::<i64>()
            .map_err(|_| ReadFailureReason::SalesMetricsSnapshotTimeInvalid)?,
        None => now_nanos(),
    };
    aggregate_pipeline_metrics(&rows, as_of_nanos, status, period, None)
}

fn aggregate_pipeline_metrics(
    rows: &[PipelineMoneyRow],
    as_of_nanos: i64,
    status: Option<DealStatus>,
    period: Option<AnalysisPeriod>,
    previous: Option<AnalysisPeriod>,
) -> std::result::Result<PipelineMetrics, ReadFailureReason> {
    let as_of_text = as_of_nanos.to_string();
    let as_of = crm_core_contracts::UtcInstant::from_unix_nanos(as_of_nanos);
    let as_of_unix_seconds = as_of.proto_parts().0;
    let today = as_of.utc_date();
    let mut total_count = 0u64;
    let mut status_groups = BTreeMap::<(String, String), u64>::new();
    let mut money_groups = BTreeMap::<(String, String, String), (i128, i128, u64)>::new();
    let mut operational_groups = BTreeMap::<(String, String), OperationalCounts>::new();
    let mut forecast = ForecastTotals::default();
    let mut undated_forecast = ForecastTotals::default();
    let mut closed_outcomes = status.is_none().then(ClosedOutcomeMetric::default);
    let mut previous_closed_outcomes = previous.map(|_| ClosedOutcomeMetric::default());
    for row in rows {
        if row.as_of_nanos != as_of_text {
            return Err(ReadFailureReason::SalesMetricsSnapshotTimeInvalid);
        }
        let deal = decode(&row.state).map_err(|_| ReadFailureReason::SalesStateDecodeFailed)?;
        let stage_id = deal.stage().stage_id().as_str();
        let status = deal.status();
        let status_key = match status {
            DealStatus::Open => "open",
            DealStatus::Won => "won",
            DealStatus::Lost => "lost",
        };
        total_count = total_count
            .checked_add(1)
            .ok_or(ReadFailureReason::SalesMetricsCountOverflow)?;
        let status_group = status_groups
            .entry((stage_id.to_owned(), status_key.to_owned()))
            .or_default();
        *status_group = status_group
            .checked_add(1)
            .ok_or(ReadFailureReason::SalesMetricsCountOverflow)?;
        if status == DealStatus::Open {
            match deal.expected_close_date() {
                None => {
                    undated_forecast.add(&deal)?;
                    if period.is_none() {
                        forecast.add(&deal)?;
                    }
                }
                Some(date) => {
                    if period.is_none_or(|period| period.includes(date)) {
                        forecast.add(&deal)?;
                    }
                }
            }
            let group = operational_groups
                .entry((stage_id.to_owned(), status_key.to_owned()))
                .or_default();
            match deal.expected_close_date() {
                None => count_one(&mut group.undated)?,
                Some(date) => {
                    let delta = today.days_until(date);
                    if delta < 0 {
                        count_one(&mut group.overdue)?;
                    } else if delta <= 30 {
                        count_one(&mut group.due_soon)?;
                    } else {
                        count_one(&mut group.due_later)?;
                    }
                }
            }
            // Pre-0013 Deals can have no immutable entry event. Never
            // synthesize a historical timestamp from updated_at.
            if let Some(start) = &row.stage_entered_at_nanos {
                let started = start
                    .parse::<i64>()
                    .map_err(|_| ReadFailureReason::SalesMetricsStageTimeInvalid)?;
                if started <= 0 {
                    return Err(ReadFailureReason::SalesMetricsStageTimeInvalid);
                }
                // A Worker event may be ahead of the D1 clock; do not invent age.
                if started <= as_of_nanos {
                    count_one(&mut group.known_age)?;
                    group.age_seconds = group
                        .age_seconds
                        .checked_add(i128::from((as_of_nanos - started) / 1_000_000_000))
                        .ok_or(ReadFailureReason::SalesMetricsStageTimeOverflow)?;
                }
            }
            match row.has_overdue_linked_task {
                1 => count_one(&mut group.overdue_tasks)?,
                0 => (),
                _ => {
                    return Err(ReadFailureReason::SalesMetricsTaskFlagInvalid);
                }
            }
        } else if let Some(counts) = &mut closed_outcomes {
            counts.add_deal(&deal, period)?;
            if let Some(counts) = &mut previous_closed_outcomes {
                counts.add_deal(&deal, previous)?;
            }
        }
        if let Some(amount) = deal.amount() {
            let units = amount.minor_units();
            let weighted = units
                .checked_mul(i128::from(deal.probability().get()))
                .ok_or(ReadFailureReason::SalesMetricsWeightOverflow)?;
            let entry = money_groups
                .entry((
                    stage_id.to_owned(),
                    status_key.to_owned(),
                    amount.currency().to_string(),
                ))
                .or_default();
            add_money(entry, units, weighted)?;
        }
    }
    fn persisted_status(raw: &str) -> DealStatus {
        match raw {
            "open" => DealStatus::Open,
            "won" => DealStatus::Won,
            "lost" => DealStatus::Lost,
            _ => unreachable!("Validated during the original D1 row scan"),
        }
    }
    let (forecast_categories, forecast_currencies) = forecast.finish();
    let (undated_forecast_categories, undated_forecast_currencies) = undated_forecast.finish();
    Ok(PipelineMetrics {
        total_deal_count: total_count,
        statuses: status_groups
            .into_iter()
            .map(|((stage_id, kind), deal_count)| PipelineStatusMetric {
                stage_id,
                status: persisted_status(&kind),
                deal_count,
            })
            .collect(),
        currencies: money_groups
            .into_iter()
            .map(
                |(
                    (stage_id, kind, currency_code),
                    (total_minor_units, weighted_minor_units_times_basis_points, amount_deal_count),
                )| PipelineCurrencyMetric {
                    stage_id,
                    status: persisted_status(&kind),
                    currency_code,
                    total_minor_units,
                    weighted_minor_units_times_basis_points,
                    amount_deal_count,
                },
            )
            .collect(),
        operational: operational_groups
            .into_iter()
            .map(|((stage_id, kind), c)| PipelineOperationalMetric {
                stage_id,
                status: persisted_status(&kind),
                overdue_expected_close_count: c.overdue,
                due_next_30_days_count: c.due_soon,
                due_later_count: c.due_later,
                no_expected_close_count: c.undated,
                known_stage_age_count: c.known_age,
                total_stage_age_seconds: c.age_seconds,
                overdue_linked_task_count: c.overdue_tasks,
            })
            .collect(),
        forecast_categories,
        forecast_currencies,
        undated_forecast_categories,
        undated_forecast_currencies,
        closed_outcomes,
        previous_closed_outcomes,
        as_of_unix_seconds,
    })
}

fn add_count(total: &mut u64, count: u64) -> std::result::Result<(), ReadFailureReason> {
    *total = total
        .checked_add(count)
        .ok_or(ReadFailureReason::SalesMetricsCountOverflow)?;
    Ok(())
}

#[derive(Default)]
pub(super) struct PortfolioCounts {
    pub pipeline_count: u64,
    pub total_deal_count: u64,
    pub open_count: u64,
    pub won_count: u64,
    pub lost_count: u64,
    pub overdue_expected_close_count: u64,
    pub due_next_30_days_count: u64,
    pub no_expected_close_count: u64,
    pub overdue_linked_task_count: u64,
}

impl PortfolioCounts {
    fn from_metrics(metrics: &PipelineMetrics) -> std::result::Result<Self, ReadFailureReason> {
        let mut counts = Self {
            pipeline_count: 1,
            total_deal_count: metrics.total_deal_count,
            ..Default::default()
        };
        for row in &metrics.statuses {
            let target = match row.status {
                DealStatus::Open => &mut counts.open_count,
                DealStatus::Won => &mut counts.won_count,
                DealStatus::Lost => &mut counts.lost_count,
            };
            add_count(target, row.deal_count)?;
        }
        for row in &metrics.operational {
            add_count(
                &mut counts.overdue_expected_close_count,
                row.overdue_expected_close_count,
            )?;
            add_count(
                &mut counts.due_next_30_days_count,
                row.due_next_30_days_count,
            )?;
            add_count(
                &mut counts.no_expected_close_count,
                row.no_expected_close_count,
            )?;
            add_count(
                &mut counts.overdue_linked_task_count,
                row.overdue_linked_task_count,
            )?;
        }
        Ok(counts)
    }

    fn merge(&mut self, row: &Self) -> std::result::Result<(), ReadFailureReason> {
        add_count(&mut self.pipeline_count, row.pipeline_count)?;
        add_count(&mut self.total_deal_count, row.total_deal_count)?;
        add_count(&mut self.open_count, row.open_count)?;
        add_count(&mut self.won_count, row.won_count)?;
        add_count(&mut self.lost_count, row.lost_count)?;
        add_count(
            &mut self.overdue_expected_close_count,
            row.overdue_expected_close_count,
        )?;
        add_count(&mut self.due_next_30_days_count, row.due_next_30_days_count)?;
        add_count(
            &mut self.no_expected_close_count,
            row.no_expected_close_count,
        )?;
        add_count(
            &mut self.overdue_linked_task_count,
            row.overdue_linked_task_count,
        )
    }
}

pub(super) struct PortfolioStage {
    pub stage_id: String,
    pub stage_name: String,
    pub stage_archived: bool,
    pub status: DealStatus,
    pub deal_count: u64,
    pub overdue_expected_close_count: u64,
    pub due_next_30_days_count: u64,
    pub average_stage_age_days: Option<u64>,
}

pub(super) struct PortfolioPipeline {
    pub pipeline: crm_sales::SalesPipeline,
    pub counts: PortfolioCounts,
    pub stages: Vec<PortfolioStage>,
}

pub(super) type PortfolioCurrencyTotals = BTreeMap<String, (i128, i128, u64)>;

pub(super) struct PortfolioMetrics {
    pub as_of_unix_seconds: i64,
    pub counts: PortfolioCounts,
    pub pipelines: Vec<PortfolioPipeline>,
    pub forecast_categories: BTreeMap<ForecastCategory, (u64, u64)>,
    pub forecast_currencies: PortfolioCurrencyTotals,
    pub undated_forecast_currencies: PortfolioCurrencyTotals,
    pub closed_outcomes: ClosedOutcomeMetric,
    pub previous_closed_outcomes: Option<ClosedOutcomeMetric>,
}

impl PortfolioMetrics {
    fn add(
        &mut self,
        pipeline: crm_sales::SalesPipeline,
        metrics: PipelineMetrics,
    ) -> std::result::Result<(), ReadFailureReason> {
        let counts = PortfolioCounts::from_metrics(&metrics)?;
        self.counts.merge(&counts)?;
        if let Some(outcomes) = &metrics.closed_outcomes {
            self.closed_outcomes.merge(outcomes)?;
        }
        if let Some(outcomes) = &metrics.previous_closed_outcomes
            && let Some(total) = &mut self.previous_closed_outcomes
        {
            total.merge(outcomes)?;
        }
        for row in &metrics.forecast_categories {
            add_count(
                &mut self.forecast_categories.entry(row.category).or_default().0,
                row.deal_count,
            )?;
        }
        for row in &metrics.undated_forecast_categories {
            add_count(
                &mut self.forecast_categories.entry(row.category).or_default().1,
                row.deal_count,
            )?;
        }
        for (rows, totals) in [
            (&metrics.forecast_currencies, &mut self.forecast_currencies),
            (
                &metrics.undated_forecast_currencies,
                &mut self.undated_forecast_currencies,
            ),
        ] {
            for row in rows {
                if row.category == ForecastCategory::Omitted {
                    continue;
                }
                let total = totals.entry(row.currency_code.clone()).or_default();
                total.0 = total
                    .0
                    .checked_add(row.total_minor_units)
                    .ok_or(ReadFailureReason::SalesMetricsMoneyOverflow)?;
                total.1 = total
                    .1
                    .checked_add(row.weighted_minor_units_times_basis_points)
                    .ok_or(ReadFailureReason::SalesMetricsWeightOverflow)?;
                add_count(&mut total.2, row.amount_deal_count)?;
            }
        }
        let mut stages = Vec::new();
        // Catalog order and names come from the same D1 snapshot as the facts.
        for stage in &pipeline.stages {
            for status in [DealStatus::Open, DealStatus::Won, DealStatus::Lost] {
                let Some(row) = metrics
                    .statuses
                    .iter()
                    .find(|row| row.stage_id == stage.stage_id && row.status == status)
                else {
                    continue;
                };
                let op = metrics
                    .operational
                    .iter()
                    .find(|row| row.stage_id == stage.stage_id && row.status == status);
                let average_stage_age_days = op
                    .filter(|row| row.known_stage_age_count > 0)
                    .map(|row| {
                        u64::try_from(
                            row.total_stage_age_seconds
                                / i128::from(row.known_stage_age_count)
                                / 86_400,
                        )
                        .map_err(|_| ReadFailureReason::SalesMetricsStageTimeOverflow)
                    })
                    .transpose()?;
                stages.push(PortfolioStage {
                    stage_id: stage.stage_id.clone(),
                    stage_name: stage.name.clone(),
                    stage_archived: stage.archived,
                    status,
                    deal_count: row.deal_count,
                    overdue_expected_close_count: op
                        .map_or(0, |row| row.overdue_expected_close_count),
                    due_next_30_days_count: op.map_or(0, |row| row.due_next_30_days_count),
                    average_stage_age_days,
                });
            }
        }
        if stages.len() != metrics.statuses.len() {
            return Err(ReadFailureReason::SalesStateDecodeFailed);
        }
        self.pipelines.push(PortfolioPipeline {
            pipeline,
            counts,
            stages,
        });
        Ok(())
    }
}

#[derive(Deserialize)]
struct PortfolioSnapshotRow {
    as_of_nanos: String,
    state: Option<String>,
    stage_entered_at_nanos: Option<String>,
    has_overdue_linked_task: i64,
    pipeline_id: Option<String>,
    pipeline_state: Option<String>,
}

/// One tenant-scoped statement captures catalog membership (including empty
/// pipelines), current Deals, immutable stage entries, linked Tasks and clock.
/// The previous close-date window is evaluated from these same Deal states.
pub(super) async fn portfolio_metrics(
    db: &D1Database,
    tenant: &str,
    pipeline_id: Option<&str>,
    include_archived: bool,
    period: Option<AnalysisPeriod>,
    previous: Option<AnalysisPeriod>,
    owner_filter: Option<&SalesOwnerScope>,
) -> std::result::Result<Option<PortfolioMetrics>, ReadFailureReason> {
    let id = pipeline_id.map_or(JsValue::NULL, JsValue::from_str);
    let mut arguments = vec![
        JsValue::from_str(tenant),
        id.clone(),
        id,
        JsValue::from_str(tenant),
        JsValue::from_f64(if include_archived { 1.0 } else { 0.0 }),
    ];
    let mut condition = String::from(
        "d.tenant=? AND json_extract(d.state,'$.stage.pipeline_id') IN (SELECT id FROM eligible WHERE ? OR json_extract(state,'$.archived')=0)",
    );
    append_owner_filter(&mut condition, &mut arguments, owner_filter);
    let sql = format!(
        r#"WITH {METRIC_CLOCK},
        eligible AS MATERIALIZED (
            SELECT id,state FROM crm_sales_pipeline_records WHERE tenant=? AND (? IS NULL OR id=?)
        ),
        selected_deals AS (
            SELECT d.tenant,d.id,d.state FROM crm_sales_deal_records d WHERE {condition}
        )
        SELECT CAST(c.nanos AS TEXT) AS as_of_nanos,NULL AS state,
            NULL AS stage_entered_at_nanos,0 AS has_overdue_linked_task,
            p.id AS pipeline_id,p.state AS pipeline_state
        FROM snapshot_clock c LEFT JOIN eligible p ON 1
        UNION ALL
        SELECT {METRIC_FIELDS},json_extract(d.state,'$.stage.pipeline_id') AS pipeline_id,
            NULL AS pipeline_state
        FROM snapshot_clock c CROSS JOIN selected_deals d"#
    );
    let rows = bind(db, &sql, &arguments)?
        .all()
        .await?
        .results::<PortfolioSnapshotRow>()?;
    let as_of_nanos = rows
        .first()
        .ok_or(ReadFailureReason::SalesMetricsSnapshotTimeInvalid)?
        .as_of_nanos
        .parse::<i64>()
        .map_err(|_| ReadFailureReason::SalesMetricsSnapshotTimeInvalid)?;
    let as_of_text = as_of_nanos.to_string();
    let mut catalog = BTreeMap::new();
    let mut groups = BTreeMap::<String, Vec<PipelineMoneyRow>>::new();
    for row in rows {
        if row.as_of_nanos != as_of_text {
            return Err(ReadFailureReason::SalesMetricsSnapshotTimeInvalid);
        }
        let Some(id) = row.pipeline_id else {
            continue;
        };
        if let Some(state) = row.pipeline_state {
            let pipeline = crm_sales::SalesPipeline::decode(state.as_bytes())
                .map_err(|_| ReadFailureReason::SalesStateDecodeFailed)?;
            if pipeline.pipeline_id != id || catalog.insert(id, pipeline).is_some() {
                return Err(ReadFailureReason::SalesStateDecodeFailed);
            }
        } else {
            groups.entry(id).or_default().push(PipelineMoneyRow {
                as_of_nanos: row.as_of_nanos,
                state: row.state.ok_or(ReadFailureReason::SalesStateDecodeFailed)?,
                stage_entered_at_nanos: row.stage_entered_at_nanos,
                has_overdue_linked_task: row.has_overdue_linked_task,
            });
        }
    }
    if pipeline_id.is_some() && catalog.is_empty() {
        return Ok(None);
    }
    let mut result = PortfolioMetrics {
        as_of_unix_seconds: crm_core_contracts::UtcInstant::from_unix_nanos(as_of_nanos)
            .proto_parts()
            .0,
        counts: PortfolioCounts::default(),
        pipelines: Vec::new(),
        forecast_categories: [
            ForecastCategory::Pipeline,
            ForecastCategory::BestCase,
            ForecastCategory::Commit,
            ForecastCategory::Omitted,
        ]
        .into_iter()
        .map(|category| (category, (0, 0)))
        .collect(),
        forecast_currencies: BTreeMap::new(),
        undated_forecast_currencies: BTreeMap::new(),
        closed_outcomes: ClosedOutcomeMetric::default(),
        previous_closed_outcomes: previous.map(|_| ClosedOutcomeMetric::default()),
    };
    for (id, pipeline) in catalog {
        if pipeline.archived && !include_archived {
            continue;
        }
        let rows = groups.remove(&id).unwrap_or_default();
        let metrics = aggregate_pipeline_metrics(&rows, as_of_nanos, None, period, previous)?;
        result.add(pipeline, metrics)?;
    }
    if !groups.is_empty() {
        return Err(ReadFailureReason::SalesStateDecodeFailed);
    }
    Ok(Some(result))
}

/// Both count and currency sums refer to the full tenant/pipeline/stage filter,
/// never the current page. Totals accumulate exactly in Rust because SQLite
/// SUM(int64) can overflow and SUM(REAL) silently loses minor-unit precision.
pub(super) struct StageCurrencyTotal {
    pub currency_code: String,
    pub total_minor_units: i128,
    pub amount_deal_count: u64,
}

/// Every column has an independent keyset cursor.
pub(super) struct StageListQuery<'a> {
    pub pipeline_id: &'a str,
    pub stage_id: &'a str,
    pub after: &'a str,
    pub limit: usize,
    pub status: Option<DealStatus>,
    pub account: Option<&'a str>,
    pub owner_filter: Option<&'a SalesOwnerScope>,
}
pub(super) async fn list_stage_page(
    db: &D1Database,
    tenant: &str,
    query: StageListQuery<'_>,
) -> std::result::Result<(Vec<Deal>, Option<String>, u64, Vec<StageCurrencyTotal>), ReadFailureReason>
{
    let StageListQuery {
        pipeline_id,
        stage_id,
        after,
        limit,
        status,
        account,
        owner_filter,
    } = query;
    let mut condition = String::from(
        "tenant=? AND json_extract(state,'$.stage.pipeline_id')=? AND json_extract(state,'$.stage.stage_id')=?",
    );
    let mut arguments = vec![
        JsValue::from_str(tenant),
        JsValue::from_str(pipeline_id),
        JsValue::from_str(stage_id),
    ];
    if let Some(status) = status {
        condition.push_str(" AND json_extract(state,'$.status')=?");
        arguments.push(JsValue::from_str(match status {
            DealStatus::Open => "open",
            DealStatus::Won => "won",
            DealStatus::Lost => "lost",
        }));
    }
    if let Some(account) = account {
        condition.push_str(" AND account_id=?");
        arguments.push(JsValue::from_str(account));
    }
    append_owner_filter(&mut condition, &mut arguments, owner_filter);
    // One indexed snapshot supplies counts, exact totals and the requested
    // keyset page. The cursor limits returned cards, not the summary facts.
    // There is no second read that can observe another committed Deal state.
    let sql = format!("SELECT id,state FROM crm_sales_deal_records WHERE {condition} ORDER BY id");
    let rows = bind(db, &sql, &arguments)?
        .all()
        .await?
        .results::<PagedRow>()?;
    let total = u64::try_from(rows.len()).map_err(|_| ReadFailureReason::SalesBoardCountInvalid)?;
    let mut summary = BTreeMap::<String, (i128, u64)>::new();
    let mut page = Vec::with_capacity(limit + 1);
    for row in &rows {
        let deal = decode(&row.state).map_err(|_| ReadFailureReason::SalesStateDecodeFailed)?;
        if let Some(amount) = deal.amount() {
            let entry = summary
                .entry(amount.currency().to_string())
                .or_insert((0, 0));
            entry.0 = entry
                .0
                .checked_add(amount.minor_units())
                .ok_or(ReadFailureReason::SalesBoardAmountOverflow)?;
            entry.1 = entry
                .1
                .checked_add(1)
                .ok_or(ReadFailureReason::SalesBoardAmountCountOverflow)?;
        }
        if row.id.as_str() > after && page.len() <= limit {
            page.push((row.id.clone(), deal));
        }
    }
    let currency_totals = summary
        .into_iter()
        .map(
            |(currency_code, (total_minor_units, amount_deal_count))| StageCurrencyTotal {
                currency_code,
                total_minor_units,
                amount_deal_count,
            },
        )
        .collect();
    let more = page.len() > limit;
    page.truncate(limit);
    let next = if more {
        page.last().map(|(id, _)| id.clone())
    } else {
        None
    };
    let deals = page.into_iter().map(|(_, deal)| deal).collect();
    Ok((deals, next, total, currency_totals))
}

// One typed owner-local list query, parallel to StageListQuery above.
// Grouping the filters keeps the Rust API readable as Sales grows.
pub(super) struct DealListQuery<'a> {
    pub after: &'a str,
    pub limit: usize,
    pub pipeline: Option<&'a str>,
    pub status: Option<DealStatus>,
    pub account: Option<&'a str>,
    pub owner_filter: Option<&'a SalesOwnerScope>,
    pub search: &'a str,
}
pub(super) async fn list_page_typed(
    db: &D1Database,
    tenant: &str,
    query: DealListQuery<'_>,
) -> Result<(Vec<Deal>, Option<String>)> {
    let DealListQuery {
        after,
        limit,
        pipeline,
        status,
        account,
        search,
        owner_filter,
    } = query;
    let mut args = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    let mut sql =
        String::from("SELECT id,state FROM crm_sales_deal_records WHERE tenant=? AND id>?");
    if let Some(pipeline) = pipeline {
        sql.push_str(" AND json_extract(state,'$.stage.pipeline_id')=?");
        args.push(JsValue::from_str(pipeline));
    }
    if let Some(status) = status {
        sql.push_str(" AND json_extract(state,'$.status')=?");
        args.push(JsValue::from_str(match status {
            DealStatus::Open => "open",
            DealStatus::Won => "won",
            DealStatus::Lost => "lost",
        }));
    }
    if let Some(account) = account {
        sql.push_str(" AND account_id=?");
        args.push(JsValue::from_str(account));
    }
    append_owner_filter(&mut sql, &mut args, owner_filter);
    // Literal substring matching (including %, _, and quotes) is performed
    // BEFORE keyset pagination. SQL params protect both name and ID search.
    // The original Deal state remains the sole owner of the name.
    if !search.is_empty() {
        sql.push_str(" AND (instr(json_extract(state,'$.name'),?)>0 OR instr(id,?)>0)");
        args.push(JsValue::from_str(search));
        args.push(JsValue::from_str(search));
    }
    sql.push_str(" ORDER BY id LIMIT ?");
    args.push(JsValue::from_f64((limit + 1) as f64));
    let mut rows = bind(db, &sql, &args)?.all().await?.results::<PagedRow>()?;
    let more = rows.len() > limit;
    rows.truncate(limit);
    let next = if more {
        rows.last().map(|x| x.id.clone())
    } else {
        None
    };
    let deals = rows
        .iter()
        .map(|x| decode(&x.state))
        .collect::<Result<Vec<_>>>()?;
    Ok((deals, next))
}
