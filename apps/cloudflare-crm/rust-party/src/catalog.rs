//! Native D1 owner for the original crm.catalog domain.
//! Every read and mutation is tenant-scoped; the existing Account owner remains authoritative.
use crate::d1_write::{self, Confirmation, Receipt, WriteResult, rejected};
use crate::diagnostics::{MutationFailure, ReceiptUncertainty};
use crate::{access, accounts, bind, now_nanos};
use connectrpc::ConnectError;
use crm_catalog::{
    CatalogConfigurationVersion, CatalogItemKind, CatalogItemVersion, CatalogLifecycle,
    ConfigurationValidation, PriceBookVersion, PriceEntry, ResolvePriceRequest, ResolvedPrice,
    format_quantity, validate_no_overlap,
};
use crm_customer_accounts::AccountStatus;
use crm_module_sdk::{ErrorCategory, RecordId};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};

#[derive(Clone)]
pub(crate) struct CatalogV2Service {
    pub(crate) env: Arc<Env>,
    pub(crate) actor: access::Actor,
    pub(crate) request_id: String,
}

impl CatalogV2Service {
    pub(crate) fn d1(&self) -> Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("Catalog D1 unavailable"))
    }

    pub(crate) fn valid_id(raw: &str) -> Result<String, ConnectError> {
        if raw != raw.trim() || raw.contains('/') || RecordId::try_new(raw.to_owned()).is_err() {
            return Err(ConnectError::invalid_argument(
                "CATALOG_RESOURCE_ID_INVALID",
            ));
        }
        Ok(raw.to_owned())
    }
}

pub(crate) struct MutationOutcome<T> {
    pub(crate) value: T,
    pub(crate) replayed: bool,
    pub(crate) original_request_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ItemDraft {
    pub(crate) version_id: String,
    pub(crate) kind: CatalogItemKind,
    pub(crate) sku: String,
    pub(crate) name: String,
    pub(crate) description: String,
    pub(crate) category: String,
    pub(crate) family: String,
    pub(crate) unit: String,
    pub(crate) lifecycle: CatalogLifecycle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) service_terms: Option<crm_catalog::service_terms::ServiceTerms>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) cost_schedule: Option<crm_catalog::CatalogCostSchedule>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BookDraft {
    pub(crate) version_id: String,
    pub(crate) name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) minimum_margin_bps: Option<u32>,
}

#[derive(Deserialize)]
struct IdentityRow {
    version: i64,
    current_version_id: String,
    current_version_number: i64,
    published_version_id: Option<String>,
}

#[derive(Deserialize)]
struct ItemVersionRow {
    item_id: String,
    version_id: String,
    version_number: i64,
    kind: String,
    sku: String,
    name: String,
    description: String,
    category: String,
    family: String,
    unit: String,
    lifecycle: String,
    created_at_unix_nanos: String,
    published_at_unix_nanos: Option<String>,
    service_terms: Option<String>,
    cost_schedule: Option<String>,
}

#[derive(Deserialize)]
struct BookVersionRow {
    price_book_id: String,
    version_id: String,
    version_number: i64,
    name: String,
    created_at_unix_nanos: String,
    published_at_unix_nanos: Option<String>,
    minimum_margin_bps: Option<u32>,
}

#[derive(Deserialize)]
struct ConfigurationEventRow {
    snapshot: String,
}

#[derive(Deserialize)]
struct CurrentConfigurationVersionRow {
    current_version: i64,
}

#[derive(Deserialize)]
struct PriceEntryRow {
    id: String,
    price_book_id: String,
    price_book_version_id: String,
    catalog_item_id: String,
    catalog_item_version_id: String,
    currency_code: String,
    unit_amount_minor_units: String,
    quantity_min_micros: String,
    quantity_max_micros: Option<String>,
    effective_from_unix_nanos: String,
    effective_to_unix_nanos: Option<String>,
    customer_account_id: Option<String>,
    segment_id: Option<String>,
    channel_id: Option<String>,
    state: String,
}

#[derive(Deserialize)]
struct EvidenceRow {
    resource_id: String,
    state: String,
    original_request_id: Option<String>,
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}

fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}

fn storage_failure(_: worker::Error) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: "CATALOG_WRITE_UNCONFIRMED",
        reason: ReceiptUncertainty::StorageUnavailable,
    }
}

fn decode_failure() -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: "CATALOG_WRITE_UNCONFIRMED",
        reason: ReceiptUncertainty::DecodeFailed,
    }
}

fn hash_input<T: Serialize>(operation: &str, id: &str, input: &T) -> Result<String, worker::Error> {
    let bytes = serde_json::to_vec(&(operation, id, input))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn encode<T: Serialize>(value: &T) -> Result<String, worker::Error> {
    serde_json::to_string(value).map_err(|error| worker::Error::RustError(error.to_string()))
}

async fn prior(db: &D1Database, tenant: &str, key: &str) -> worker::Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_catalog_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}

trait CatalogResource {
    fn resource_id(&self) -> &str;
}
impl CatalogResource for CatalogItemVersion {
    fn resource_id(&self) -> &str {
        &self.item_id
    }
}
impl CatalogResource for PriceBookVersion {
    fn resource_id(&self) -> &str {
        &self.price_book_id
    }
}
impl CatalogResource for PriceEntry {
    fn resource_id(&self) -> &str {
        &self.price_entry_id
    }
}
impl CatalogResource for CatalogConfigurationVersion {
    fn resource_id(&self) -> &str {
        &self.configuration_id
    }
}

fn replay<T: DeserializeOwned + CatalogResource>(
    receipt: Receipt,
    digest: &str,
    expected_id: &str,
) -> WriteResult<MutationOutcome<T>> {
    if receipt.digest != digest {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    let value: T = serde_json::from_str(&receipt.state).map_err(|_| decode_failure())?;
    if value.resource_id() != expected_id {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    Ok(MutationOutcome {
        value,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

async fn reconcile_write_error<T: DeserializeOwned + CatalogResource>(
    db: &D1Database,
    tenant: &str,
    key: &str,
    digest: &str,
    expected_id: &str,
    write_error: worker::Error,
) -> WriteResult<MutationOutcome<T>> {
    match prior(db, tenant, key).await {
        Ok(Some(receipt)) => replay(receipt, digest, expected_id),
        Ok(None) => Err(sql_failure(write_error)),
        Err(lookup_error) => Err(storage_failure(lookup_error)),
    }
}

fn sql_failure(error: worker::Error) -> MutationFailure {
    let message = error.to_string();
    if message.contains("CATALOG_PRICE_ENTRY_OVERLAP") {
        return conflict("CATALOG_PRICE_ENTRY_OVERLAP");
    }
    if message.contains("CATALOG_PRICE_BOOK_EMPTY") {
        return conflict("CATALOG_PRICE_BOOK_EMPTY");
    }
    if message.contains("CATALOG_PRICE_BOOK_VERSION_NOT_DRAFT") {
        return conflict("CATALOG_PRICE_BOOK_VERSION_NOT_DRAFT");
    }
    if message.contains("CATALOG_ITEM_VERSION_NOT_PUBLISHED") {
        return conflict("CATALOG_ITEM_VERSION_NOT_PUBLISHED");
    }
    if message.contains("CATALOG_CUSTOMER_ACCOUNT_INACTIVE") {
        return conflict("CATALOG_CUSTOMER_ACCOUNT_INACTIVE");
    }
    if message.contains("CATALOG_ITEM_NOT_AVAILABLE") {
        return conflict("CATALOG_ITEM_NOT_AVAILABLE");
    }
    if message.contains("CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND") {
        return rejected(
            "CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND",
            ErrorCategory::NotFound,
        );
    }
    if message.contains("CATALOG_ITEM_VERSION_CONFLICT") {
        return conflict("CATALOG_ITEM_VERSION_CONFLICT");
    }
    if message.contains("CATALOG_PRICE_BOOK_VERSION_CONFLICT") {
        return conflict("CATALOG_PRICE_BOOK_VERSION_CONFLICT");
    }
    if message.contains(
        "UNIQUE constraint failed: crm_catalog_item_records.tenant, crm_catalog_item_records.sku",
    ) {
        return conflict("CATALOG_ITEM_SKU_CONFLICT");
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_item_versions.tenant, crm_catalog_item_versions.version_id") {
        return conflict("CATALOG_ITEM_VERSION_ID_CONFLICT");
    }
    if message.contains(
        "UNIQUE constraint failed: crm_catalog_item_records.tenant, crm_catalog_item_records.id",
    ) {
        return conflict("CATALOG_ITEM_ALREADY_EXISTS");
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_price_book_versions.tenant, crm_catalog_price_book_versions.version_id") {
        return conflict("CATALOG_PRICE_BOOK_VERSION_ID_CONFLICT");
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_price_book_records.tenant, crm_catalog_price_book_records.id") {
        return conflict("CATALOG_PRICE_BOOK_ALREADY_EXISTS");
    }
    if message.contains(
        "UNIQUE constraint failed: crm_catalog_price_entries.tenant, crm_catalog_price_entries.id",
    ) {
        return conflict("CATALOG_PRICE_ENTRY_ALREADY_EXISTS");
    }
    storage_failure(error)
}

fn kind_text(kind: CatalogItemKind) -> &'static str {
    match kind {
        CatalogItemKind::Product => "product",
        CatalogItemKind::Service => "service",
    }
}

fn lifecycle_text(lifecycle: CatalogLifecycle) -> &'static str {
    match lifecycle {
        CatalogLifecycle::Active => "active",
        CatalogLifecycle::Inactive => "inactive",
        CatalogLifecycle::Retired => "retired",
    }
}

fn item_from_row(row: ItemVersionRow) -> worker::Result<CatalogItemVersion> {
    let kind = match row.kind.as_str() {
        "product" => CatalogItemKind::Product,
        "service" => CatalogItemKind::Service,
        _ => return Err(worker::Error::RustError("CATALOG_ITEM_KIND_CORRUPT".into())),
    };
    let lifecycle = match row.lifecycle.as_str() {
        "active" => CatalogLifecycle::Active,
        "inactive" => CatalogLifecycle::Inactive,
        "retired" => CatalogLifecycle::Retired,
        _ => {
            return Err(worker::Error::RustError(
                "CATALOG_ITEM_LIFECYCLE_CORRUPT".into(),
            ));
        }
    };
    let created = row
        .created_at_unix_nanos
        .parse::<i64>()
        .map_err(|_| worker::Error::RustError("CATALOG_ITEM_TIME_CORRUPT".into()))?;
    let published = row
        .published_at_unix_nanos
        .map(|value| {
            value
                .parse::<i64>()
                .map_err(|_| worker::Error::RustError("CATALOG_ITEM_TIME_CORRUPT".into()))
        })
        .transpose()?;
    let item = CatalogItemVersion {
        item_id: row.item_id,
        version_id: row.version_id,
        version_number: row.version_number,
        kind,
        sku: row.sku,
        name: row.name,
        description: row.description,
        category: row.category,
        family: row.family,
        unit: row.unit,
        lifecycle,
        created_at_unix_nanos: created,
        published_at_unix_nanos: published,
        service_terms: row
            .service_terms
            .map(|raw| {
                serde_json::from_str(&raw)
                    .map_err(|error| worker::Error::RustError(error.to_string()))
            })
            .transpose()?,
        cost_schedule: row
            .cost_schedule
            .map(|raw| {
                serde_json::from_str(&raw)
                    .map_err(|_| worker::Error::RustError("CATALOG_COST_CORRUPT".into()))
            })
            .transpose()?,
    };
    item.validate_persisted()
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(item)
}

fn book_from_row(row: BookVersionRow) -> worker::Result<PriceBookVersion> {
    let created = row
        .created_at_unix_nanos
        .parse::<i64>()
        .map_err(|_| worker::Error::RustError("CATALOG_PRICE_BOOK_TIME_CORRUPT".into()))?;
    let published = row
        .published_at_unix_nanos
        .map(|value| {
            value
                .parse::<i64>()
                .map_err(|_| worker::Error::RustError("CATALOG_PRICE_BOOK_TIME_CORRUPT".into()))
        })
        .transpose()?;
    let book = PriceBookVersion {
        price_book_id: row.price_book_id,
        version_id: row.version_id,
        version_number: row.version_number,
        name: row.name,
        created_at_unix_nanos: created,
        published_at_unix_nanos: published,
        minimum_margin_bps: row.minimum_margin_bps,
    };
    book.validate_persisted()
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(book)
}

fn entry_from_row(row: PriceEntryRow) -> worker::Result<PriceEntry> {
    let amount = row
        .unit_amount_minor_units
        .parse::<i64>()
        .map_err(|_| worker::Error::RustError("CATALOG_PRICE_AMOUNT_CORRUPT".into()))?;
    let min = row
        .quantity_min_micros
        .parse::<u64>()
        .map_err(|_| worker::Error::RustError("CATALOG_PRICE_QUANTITY_CORRUPT".into()))?;
    let max = row
        .quantity_max_micros
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|_| worker::Error::RustError("CATALOG_PRICE_QUANTITY_CORRUPT".into()))
        })
        .transpose()?;
    let from = row
        .effective_from_unix_nanos
        .parse::<i64>()
        .map_err(|_| worker::Error::RustError("CATALOG_PRICE_TIME_CORRUPT".into()))?;
    let to = row
        .effective_to_unix_nanos
        .map(|value| {
            value
                .parse::<i64>()
                .map_err(|_| worker::Error::RustError("CATALOG_PRICE_TIME_CORRUPT".into()))
        })
        .transpose()?;
    let stored: PriceEntry = serde_json::from_str(&row.state)
        .map_err(|_| worker::Error::RustError("CATALOG_PRICE_ENTRY_STATE_CORRUPT".into()))?;
    PriceEntry::new(
        row.id,
        row.price_book_id,
        row.price_book_version_id,
        row.catalog_item_id,
        row.catalog_item_version_id,
        row.currency_code,
        amount,
        &format_quantity(min),
        max.map(format_quantity).as_deref(),
        from,
        to,
        row.customer_account_id,
        row.segment_id,
        row.channel_id,
    )
    .and_then(|entry| entry.with_promotion(stored.promotion))
    .map_err(|error| worker::Error::RustError(error.code))
}

async fn configuration_prior(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> worker::Result<Option<Receipt>> {
    bind(
        db,
        "SELECT idem_digest digest,snapshot state,request_id original_request_id FROM crm_catalog_configuration_events WHERE tenant=? AND idem_key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}

fn replay_configuration(
    receipt: Receipt,
    digest: &str,
    expected_id: &str,
) -> WriteResult<MutationOutcome<CatalogConfigurationVersion>> {
    if receipt.digest != digest {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    let value: CatalogConfigurationVersion =
        serde_json::from_str(&receipt.state).map_err(|_| decode_failure())?;
    if value.configuration_id != expected_id {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    value
        .validate_definition()
        .map_err(|error| rejected(error.code, error.category))?;
    Ok(MutationOutcome {
        value,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

async fn reconcile_configuration_write_error(
    db: &D1Database,
    tenant: &str,
    key: &str,
    digest: &str,
    expected_id: &str,
    error: worker::Error,
) -> WriteResult<MutationOutcome<CatalogConfigurationVersion>> {
    match configuration_prior(db, tenant, key).await {
        Ok(Some(receipt)) => replay_configuration(receipt, digest, expected_id),
        Ok(None) => Err(configuration_sql_failure(error)),
        Err(lookup_error) => Err(storage_failure(lookup_error)),
    }
}

fn configuration_sql_failure(error: worker::Error) -> MutationFailure {
    let message = error.to_string();
    for code in [
        "CATALOG_CONFIGURATION_VERSION_CONFLICT",
        "CATALOG_CONFIGURATION_ITEM_VERSION_NOT_PUBLISHED",
        "CATALOG_CONFIGURATION_PUBLISH_SOURCE_MISMATCH",
        "CATALOG_CONFIGURATION_ALREADY_PUBLISHED",
        "CATALOG_CONFIGURATION_NOT_CURRENT",
    ] {
        if message.contains(code) {
            return conflict(code);
        }
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_configuration_events.tenant, crm_catalog_configuration_events.idem_key") {
        return conflict("IDEMPOTENCY_CONFLICT");
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_configuration_events.tenant, crm_catalog_configuration_events.configuration_id, crm_catalog_configuration_events.version_number, crm_catalog_configuration_events.action") {
        return conflict("CATALOG_CONFIGURATION_VERSION_CONFLICT");
    }
    if message.contains("UNIQUE constraint failed: crm_catalog_configuration_events.tenant, crm_catalog_configuration_events.version_id, crm_catalog_configuration_events.action") {
        return conflict("CATALOG_CONFIGURATION_VERSION_ID_CONFLICT");
    }
    storage_failure(error)
}

fn configuration_from_row(
    row: ConfigurationEventRow,
) -> worker::Result<CatalogConfigurationVersion> {
    let value: CatalogConfigurationVersion = serde_json::from_str(&row.snapshot)
        .map_err(|_| worker::Error::RustError("CATALOG_CONFIGURATION_SNAPSHOT_CORRUPT".into()))?;
    value
        .validate_definition()
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(value)
}

pub(crate) async fn create_configuration(
    db: &D1Database,
    actor: &access::Actor,
    configuration: CatalogConfigurationVersion,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<CatalogConfigurationVersion>> {
    if !(8..=120).contains(&key.len()) || expected_version < 0 {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    configuration
        .validate_definition()
        .map_err(|error| rejected(error.code, error.category))?;
    if configuration.published_at_unix_nanos.is_some()
        || configuration.version_number != expected_version.saturating_add(1)
    {
        return Err(invalid("CATALOG_CONFIGURATION_VERSION_INVALID"));
    }
    // Creation time is generated by the server, not part of the caller's
    // mutation intent. Exclude it from the idempotency digest so a retry of
    // the same request replays the original receipt instead of conflicting
    // merely because now_nanos() advanced between attempts.
    let mut intent = configuration.clone();
    intent.created_at_unix_nanos = 0;
    let digest = hash_input(
        "create_configuration",
        &configuration.configuration_id,
        &(&intent, expected_version),
    )
    .map_err(storage_failure)?;
    if let Some(receipt) = configuration_prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay_configuration(receipt, &digest, &configuration.configuration_id);
    }
    let item = get_item_version(
        db,
        &actor.tenant,
        &configuration.item_id,
        &configuration.item_version_id,
    )
    .await
    .map_err(storage_failure)?
    .ok_or_else(|| rejected("CATALOG_ITEM_VERSION_NOT_FOUND", ErrorCategory::NotFound))?;
    if item.published_at_unix_nanos.is_none() {
        return Err(conflict("CATALOG_CONFIGURATION_ITEM_VERSION_NOT_PUBLISHED"));
    }
    if item.family != configuration.family || item.category != configuration.category {
        return Err(invalid(
            "CATALOG_CONFIGURATION_ITEM_CLASSIFICATION_MISMATCH",
        ));
    }
    let current = bind(
        db,
        "SELECT COALESCE(MAX(version_number),0) current_version FROM crm_catalog_configuration_events WHERE tenant=? AND configuration_id=? AND action='create'",
        &[JsValue::from_str(&actor.tenant),JsValue::from_str(&configuration.configuration_id)],
    ).map_err(storage_failure)?.first::<CurrentConfigurationVersionRow>(None)
        .await.map_err(storage_failure)?.map(|row| row.current_version).unwrap_or(0);
    if current != expected_version {
        return Err(conflict("CATALOG_CONFIGURATION_VERSION_CONFLICT"));
    }
    let snapshot = encode(&configuration).map_err(storage_failure)?;
    let write = bind(
        db,
        "INSERT INTO crm_catalog_configuration_events(tenant,configuration_id,version_id,version_number,item_id,item_version_id,action,snapshot,published_at_unix_nanos,idem_key,idem_digest,request_id,actor,occurred_at_unix_nanos) VALUES(?,?,?,?,?,?,'create',?,NULL,?,?,?,?,CAST(? AS INTEGER))",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&configuration.configuration_id),
            JsValue::from_str(&configuration.version_id),
            JsValue::from_str(&configuration.version_number.to_string()),
            JsValue::from_str(&configuration.item_id),
            JsValue::from_str(&configuration.item_version_id),
            JsValue::from_str(&snapshot),
            JsValue::from_str(key),
            JsValue::from_str(&digest),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&configuration.created_at_unix_nanos.to_string()),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_configuration_write_error(
                db,
                &actor.tenant,
                key,
                &digest,
                &configuration.configuration_id,
                error,
            )
            .await;
        }
    };
    match d1_write::confirm(
        write,
        configuration_prior(db, &actor.tenant, key),
        "CATALOG_CONFIGURATION_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: configuration,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => {
            replay_configuration(receipt, &digest, &configuration.configuration_id)
        }
    }
}

pub(crate) async fn publish_configuration(
    db: &D1Database,
    actor: &access::Actor,
    configuration_id: &str,
    version_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<CatalogConfigurationVersion>> {
    if !(8..=120).contains(&key.len()) || expected_version < 1 {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let digest = hash_input(
        "publish_configuration",
        configuration_id,
        &(version_id, expected_version),
    )
    .map_err(storage_failure)?;
    if let Some(receipt) = configuration_prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay_configuration(receipt, &digest, configuration_id);
    }
    let mut configuration =
        get_configuration(db, &actor.tenant, configuration_id, Some(version_id))
            .await
            .map_err(storage_failure)?
            .ok_or_else(|| rejected("CATALOG_CONFIGURATION_NOT_FOUND", ErrorCategory::NotFound))?;
    if configuration.version_number != expected_version {
        return Err(conflict("CATALOG_CONFIGURATION_VERSION_CONFLICT"));
    }
    if configuration.published_at_unix_nanos.is_some() {
        return Err(conflict("CATALOG_CONFIGURATION_ALREADY_PUBLISHED"));
    }
    configuration.published_at_unix_nanos = Some(now_nanos());
    configuration
        .validate_definition()
        .map_err(|error| rejected(error.code, error.category))?;
    let snapshot = encode(&configuration).map_err(storage_failure)?;
    let published_at = configuration.published_at_unix_nanos.unwrap_or_default();
    let write = bind(
        db,
        "INSERT INTO crm_catalog_configuration_events(tenant,configuration_id,version_id,version_number,item_id,item_version_id,action,snapshot,published_at_unix_nanos,idem_key,idem_digest,request_id,actor,occurred_at_unix_nanos) VALUES(?,?,?,?,?,?,'publish',?,CAST(? AS INTEGER),?,?,?,?,CAST(? AS INTEGER))",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(configuration_id),
            JsValue::from_str(version_id),
            JsValue::from_str(&configuration.version_number.to_string()),
            JsValue::from_str(&configuration.item_id),
            JsValue::from_str(&configuration.item_version_id),
            JsValue::from_str(&snapshot),
            JsValue::from_str(&published_at.to_string()),
            JsValue::from_str(key),
            JsValue::from_str(&digest),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&published_at.to_string()),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_configuration_write_error(
                db,
                &actor.tenant,
                key,
                &digest,
                configuration_id,
                error,
            )
            .await;
        }
    };
    match d1_write::confirm(
        write,
        configuration_prior(db, &actor.tenant, key),
        "CATALOG_CONFIGURATION_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: configuration,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay_configuration(receipt, &digest, configuration_id),
    }
}

pub(crate) async fn get_configuration(
    db: &D1Database,
    tenant: &str,
    configuration_id: &str,
    version_id: Option<&str>,
) -> worker::Result<Option<CatalogConfigurationVersion>> {
    let row = match version_id {
        Some(version_id) => bind(
            db,
            "SELECT snapshot FROM crm_catalog_configuration_events WHERE tenant=? AND configuration_id=? AND version_id=? ORDER BY CASE action WHEN 'publish' THEN 1 ELSE 0 END DESC LIMIT 1",
            &[JsValue::from_str(tenant),JsValue::from_str(configuration_id),JsValue::from_str(version_id)],
        )?.first::<ConfigurationEventRow>(None).await?,
        None => bind(
            db,
            "SELECT snapshot FROM crm_catalog_configuration_events WHERE tenant=? AND configuration_id=? ORDER BY version_number DESC,CASE action WHEN 'publish' THEN 1 ELSE 0 END DESC LIMIT 1",
            &[JsValue::from_str(tenant),JsValue::from_str(configuration_id)],
        )?.first::<ConfigurationEventRow>(None).await?,
    };
    row.map(configuration_from_row).transpose()
}

pub(crate) async fn get_published_configuration(
    db: &D1Database,
    tenant: &str,
    configuration_id: &str,
) -> worker::Result<Option<CatalogConfigurationVersion>> {
    bind(
        db,
        "SELECT snapshot FROM crm_catalog_configuration_events WHERE tenant=? AND configuration_id=? AND action='publish' ORDER BY version_number DESC LIMIT 1",
        &[JsValue::from_str(tenant),JsValue::from_str(configuration_id)],
    )?.first::<ConfigurationEventRow>(None).await?
        .map(configuration_from_row).transpose()
}

pub(crate) async fn list_configurations(
    db: &D1Database,
    tenant: &str,
    item_id: &str,
    after: &str,
    size: usize,
) -> worker::Result<(Vec<CatalogConfigurationVersion>, Option<String>)> {
    let rows = bind(
        db,
        "SELECT e.snapshot FROM crm_catalog_configuration_events e WHERE e.tenant=? AND e.item_id=? AND e.version_id>? AND e.action=CASE WHEN EXISTS(SELECT 1 FROM crm_catalog_configuration_events p WHERE p.tenant=e.tenant AND p.configuration_id=e.configuration_id AND p.version_number=e.version_number AND p.action='publish') THEN 'publish' ELSE 'create' END ORDER BY e.version_id LIMIT ?",
        &[JsValue::from_str(tenant),JsValue::from_str(item_id),JsValue::from_str(after),JsValue::from_f64((size+1) as f64)],
    )?.all().await?.results::<ConfigurationEventRow>()?;
    let has_more = rows.len() > size;
    let next = if has_more {
        rows.get(size - 1)
            .and_then(|row| serde_json::from_str::<CatalogConfigurationVersion>(&row.snapshot).ok())
            .map(|value| value.version_id)
    } else {
        None
    };
    let values = rows
        .into_iter()
        .take(size)
        .map(configuration_from_row)
        .collect::<worker::Result<Vec<_>>>()?;
    Ok((values, next))
}

pub(crate) async fn validate_configuration(
    db: &D1Database,
    tenant: &str,
    configuration_id: &str,
    version_id: &str,
    selected_option_ids: &[String],
    selected_bundle_ids: &[String],
) -> worker::Result<ConfigurationValidation> {
    let configuration = get_configuration(db, tenant, configuration_id, Some(version_id))
        .await?
        .ok_or_else(|| worker::Error::RustError("CATALOG_CONFIGURATION_NOT_FOUND".into()))?;
    Ok(configuration.validate_selection(selected_option_ids, selected_bundle_ids))
}

pub(crate) async fn get_item_version(
    db: &D1Database,
    tenant: &str,
    item_id: &str,
    version_id: &str,
) -> worker::Result<Option<CatalogItemVersion>> {
    bind(
        db,
        "SELECT item_id,version_id,version_number,kind,sku,name,description,category,family,unit,lifecycle,CAST(created_at_unix_nanos AS TEXT) created_at_unix_nanos,CASE WHEN published_at_unix_nanos IS NULL THEN NULL ELSE CAST(published_at_unix_nanos AS TEXT) END published_at_unix_nanos,service_terms,cost_schedule FROM crm_catalog_item_versions WHERE tenant=? AND item_id=? AND version_id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(item_id),JsValue::from_str(version_id)],
    )?
    .first::<ItemVersionRow>(None)
    .await?
    .map(item_from_row)
    .transpose()
}

async fn item_identity(
    db: &D1Database,
    tenant: &str,
    item_id: &str,
) -> worker::Result<Option<IdentityRow>> {
    bind(
        db,
        "SELECT version,current_version_id,current_version_number,published_version_id FROM crm_catalog_item_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(item_id)],
    )?
    .first::<IdentityRow>(None)
    .await
}

pub(crate) async fn get_item(
    db: &D1Database,
    tenant: &str,
    item_id: &str,
    version_id: Option<&str>,
) -> worker::Result<Option<CatalogItemVersion>> {
    let target = match version_id {
        Some(id) => id.to_owned(),
        None => match item_identity(db, tenant, item_id).await? {
            Some(identity) => identity.current_version_id,
            None => return Ok(None),
        },
    };
    get_item_version(db, tenant, item_id, &target).await
}

pub(crate) async fn list_items(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
    kind: Option<CatalogItemKind>,
    lifecycle: Option<CatalogLifecycle>,
    search: &str,
) -> worker::Result<(Vec<CatalogItemVersion>, Option<String>)> {
    let mut query = String::from(
        "SELECT v.item_id,v.version_id,v.version_number,v.kind,v.sku,v.name,v.description,v.category,v.family,v.unit,v.lifecycle,CAST(v.created_at_unix_nanos AS TEXT) created_at_unix_nanos,CASE WHEN v.published_at_unix_nanos IS NULL THEN NULL ELSE CAST(v.published_at_unix_nanos AS TEXT) END published_at_unix_nanos,v.service_terms,v.cost_schedule FROM crm_catalog_item_records r JOIN crm_catalog_item_versions v ON v.tenant=r.tenant AND v.item_id=r.id AND v.version_id=r.current_version_id WHERE r.tenant=? AND r.id>?",
    );
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if let Some(value) = kind {
        query.push_str(" AND v.kind=?");
        params.push(JsValue::from_str(kind_text(value)));
    }
    if let Some(value) = lifecycle {
        query.push_str(" AND v.lifecycle=?");
        params.push(JsValue::from_str(lifecycle_text(value)));
    }
    if !search.is_empty() {
        query.push_str(" AND (instr(v.sku,?)>0 OR instr(v.name,?)>0 OR instr(r.id,?)>0)");
        params.extend([
            JsValue::from_str(search),
            JsValue::from_str(search),
            JsValue::from_str(search),
        ]);
    }
    query.push_str(" ORDER BY r.id LIMIT ?");
    params.push(JsValue::from_f64((size + 1) as f64));
    let rows = bind(db, &query, &params)?
        .all()
        .await?
        .results::<ItemVersionRow>()?;
    let has_more = rows.len() > size;
    let next = if has_more {
        rows.get(size - 1).map(|row| row.item_id.clone())
    } else {
        None
    };
    let items = rows
        .into_iter()
        .take(size)
        .map(item_from_row)
        .collect::<worker::Result<Vec<_>>>()?;
    Ok((items, next))
}

pub(crate) async fn create_item(
    db: &D1Database,
    actor: &access::Actor,
    item: CatalogItemVersion,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<CatalogItemVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let intent = (
        &item.version_id,
        item.kind,
        &item.sku,
        &item.name,
        &item.description,
        &item.category,
        &item.family,
        &item.unit,
        item.lifecycle,
    );
    let digest = match (&item.service_terms, &item.cost_schedule) {
        (None, None) => hash_input("create_item", &item.item_id, &intent),
        (Some(terms), None) => hash_input("create_item", &item.item_id, &(intent, terms)),
        (terms, Some(schedule)) => {
            hash_input("create_item", &item.item_id, &(intent, terms, schedule))
        }
    }
    .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, &item.item_id);
    }
    item.validate_persisted()
        .map_err(|error| rejected(error.code, error.category))?;
    if let Some(terms) = &item.service_terms {
        crate::support_sla::validate_service_terms(db, &actor.tenant, terms).await?;
    }
    let state = encode(&item).map_err(storage_failure)?;
    let write = bind(
        db,
        "INSERT INTO crm_catalog_item_records(tenant,id,current_version_id,current_version_number,published_version_id,version,kind,sku,name,description,category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,state,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,1,NULL,1,?,?,?,?,?,?,?,?,CAST(? AS INTEGER),NULL,?,?,?,?,?)",
        &[
            JsValue::from_str(&actor.tenant),JsValue::from_str(&item.item_id),
            JsValue::from_str(&item.version_id),JsValue::from_str(kind_text(item.kind)),
            JsValue::from_str(&item.sku),JsValue::from_str(&item.name),
            JsValue::from_str(&item.description),JsValue::from_str(&item.category),
            JsValue::from_str(&item.family),JsValue::from_str(&item.unit),
            JsValue::from_str(lifecycle_text(item.lifecycle)),
            JsValue::from_str(&item.created_at_unix_nanos.to_string()),
            JsValue::from_str(&state),JsValue::from_str(key),JsValue::from_str(&digest),
            JsValue::from_str(request_id),JsValue::from_str(&actor.identity),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(db, &actor.tenant, key, &digest, &item.item_id, error)
                .await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_ITEM_CREATE_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: item,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, &item.item_id),
    }
}

pub(crate) async fn update_item(
    db: &D1Database,
    actor: &access::Actor,
    item_id: &str,
    draft: ItemDraft,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<CatalogItemVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let digest =
        hash_input("update_item", item_id, &(&draft, expected_version)).map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, item_id);
    }
    let identity = item_identity(db, &actor.tenant, item_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_ITEM_NOT_FOUND", ErrorCategory::NotFound))?;
    if identity.current_version_number != expected_version {
        return Err(conflict("CATALOG_ITEM_VERSION_CONFLICT"));
    }
    if identity.published_version_id.as_deref() != Some(identity.current_version_id.as_str()) {
        return Err(conflict("CATALOG_ITEM_DRAFT_EXISTS"));
    }
    let version_number = identity
        .current_version_number
        .checked_add(1)
        .ok_or_else(|| invalid("CATALOG_ITEM_VERSION_OVERFLOW"))?;
    let mut item = CatalogItemVersion::new(
        item_id.to_owned(),
        draft.version_id,
        version_number,
        draft.kind,
        draft.sku,
        draft.name,
        draft.description,
        draft.category,
        draft.family,
        draft.unit,
        draft.lifecycle,
        now_nanos(),
    )
    .map_err(|error| rejected(error.code, error.category))?;
    item.cost_schedule = match draft.cost_schedule {
        Some(schedule) => Some(schedule),
        None => {
            let previous =
                get_item_version(db, &actor.tenant, item_id, &identity.current_version_id)
                    .await
                    .map_err(storage_failure)?
                    .ok_or_else(|| {
                        rejected("CATALOG_ITEM_VERSION_NOT_FOUND", ErrorCategory::NotFound)
                    })?;
            if previous.unit == item.unit {
                previous.cost_schedule
            } else {
                None
            }
        }
    };
    // Omission by older clients preserves the previous version's defaults.
    // Explicit all-inherit terms remove the previous standard commitments.
    item.service_terms = match draft.service_terms {
        Some(terms) => Some(terms),
        None => {
            get_item_version(db, &actor.tenant, item_id, &identity.current_version_id)
                .await
                .map_err(storage_failure)?
                .ok_or_else(|| rejected("CATALOG_ITEM_VERSION_NOT_FOUND", ErrorCategory::NotFound))?
                .service_terms
        }
    };
    item.validate_persisted()
        .map_err(|error| rejected(error.code, error.category))?;
    if let Some(terms) = &item.service_terms {
        crate::support_sla::validate_service_terms(db, &actor.tenant, terms).await?;
    }
    let state = encode(&item).map_err(storage_failure)?;
    let write = bind(
        db,
        "UPDATE crm_catalog_item_records SET current_version_id=?,current_version_number=CAST(? AS INTEGER),version=version+1,kind=?,sku=?,name=?,description=?,category=?,family=?,unit=?,lifecycle=?,created_at_unix_nanos=CAST(? AS INTEGER),state=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND current_version_number=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&item.version_id),JsValue::from_str(&item.version_number.to_string()),
            JsValue::from_str(kind_text(item.kind)),JsValue::from_str(&item.sku),
            JsValue::from_str(&item.name),JsValue::from_str(&item.description),
            JsValue::from_str(&item.category),JsValue::from_str(&item.family),
            JsValue::from_str(&item.unit),JsValue::from_str(lifecycle_text(item.lifecycle)),
            JsValue::from_str(&item.created_at_unix_nanos.to_string()),JsValue::from_str(&state),
            JsValue::from_str(key),JsValue::from_str(&digest),JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),JsValue::from_str(&actor.tenant),
            JsValue::from_str(item_id),JsValue::from_str(&identity.version.to_string()),
            JsValue::from_str(&expected_version.to_string()),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(db, &actor.tenant, key, &digest, item_id, error).await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_ITEM_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: item,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, item_id),
    }
}

pub(crate) async fn publish_item(
    db: &D1Database,
    actor: &access::Actor,
    item_id: &str,
    version_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<CatalogItemVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let digest = hash_input("publish_item", item_id, &(version_id, expected_version))
        .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, item_id);
    }
    let identity = item_identity(db, &actor.tenant, item_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_ITEM_NOT_FOUND", ErrorCategory::NotFound))?;
    if identity.current_version_number != expected_version {
        return Err(conflict("CATALOG_ITEM_VERSION_CONFLICT"));
    }
    if identity.current_version_id != version_id
        || identity.published_version_id.as_deref() == Some(version_id)
    {
        return Err(conflict("CATALOG_ITEM_VERSION_NOT_PUBLISHABLE"));
    }
    let mut item = get_item_version(db, &actor.tenant, item_id, version_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_ITEM_VERSION_NOT_FOUND", ErrorCategory::NotFound))?;
    item.published_at_unix_nanos = Some(now_nanos());
    let state = encode(&item).map_err(storage_failure)?;
    let write = bind(
        db,
        "UPDATE crm_catalog_item_records SET published_version_id=?,published_at_unix_nanos=CAST(? AS INTEGER),version=version+1,state=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND current_version_number=CAST(? AS INTEGER) AND current_version_id=? AND (published_version_id IS NULL OR published_version_id<>?)",
        &[
            JsValue::from_str(version_id),JsValue::from_str(&item.published_at_unix_nanos.unwrap_or_default().to_string()),
            JsValue::from_str(&state),JsValue::from_str(key),JsValue::from_str(&digest),
            JsValue::from_str(request_id),JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),JsValue::from_str(item_id),
            JsValue::from_str(&identity.version.to_string()),JsValue::from_str(&expected_version.to_string()),
            JsValue::from_str(version_id),JsValue::from_str(version_id),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(db, &actor.tenant, key, &digest, item_id, error).await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_ITEM_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: item,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, item_id),
    }
}

async fn book_identity(
    db: &D1Database,
    tenant: &str,
    book_id: &str,
) -> worker::Result<Option<IdentityRow>> {
    bind(
        db,
        "SELECT version,current_version_id,current_version_number,published_version_id FROM crm_catalog_price_book_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(book_id)],
    )?
    .first::<IdentityRow>(None)
    .await
}

pub(crate) async fn get_book_version(
    db: &D1Database,
    tenant: &str,
    book_id: &str,
    version_id: &str,
) -> worker::Result<Option<PriceBookVersion>> {
    bind(
        db,
        "SELECT price_book_id,version_id,version_number,name,CAST(created_at_unix_nanos AS TEXT) created_at_unix_nanos,CASE WHEN published_at_unix_nanos IS NULL THEN NULL ELSE CAST(published_at_unix_nanos AS TEXT) END published_at_unix_nanos,minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant=? AND price_book_id=? AND version_id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(book_id),JsValue::from_str(version_id)],
    )?
    .first::<BookVersionRow>(None)
    .await?
    .map(book_from_row)
    .transpose()
}

pub(crate) async fn get_book(
    db: &D1Database,
    tenant: &str,
    book_id: &str,
    version_id: Option<&str>,
) -> worker::Result<Option<PriceBookVersion>> {
    let target = match version_id {
        Some(id) => id.to_owned(),
        None => match book_identity(db, tenant, book_id).await? {
            Some(identity) => identity.current_version_id,
            None => return Ok(None),
        },
    };
    get_book_version(db, tenant, book_id, &target).await
}

pub(crate) async fn list_books(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
    search: &str,
) -> worker::Result<(Vec<PriceBookVersion>, Option<String>)> {
    let mut query = String::from(
        "SELECT v.price_book_id,v.version_id,v.version_number,v.name,CAST(v.created_at_unix_nanos AS TEXT) created_at_unix_nanos,CASE WHEN v.published_at_unix_nanos IS NULL THEN NULL ELSE CAST(v.published_at_unix_nanos AS TEXT) END published_at_unix_nanos,v.minimum_margin_bps FROM crm_catalog_price_book_versions v WHERE v.tenant=? AND v.version_id>?",
    );
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if !search.is_empty() {
        query.push_str(" AND (instr(v.name,?)>0 OR instr(v.price_book_id,?)>0)");
        params.extend([JsValue::from_str(search), JsValue::from_str(search)]);
    }
    query.push_str(" ORDER BY v.version_id LIMIT ?");
    params.push(JsValue::from_f64((size + 1) as f64));
    let rows = bind(db, &query, &params)?
        .all()
        .await?
        .results::<BookVersionRow>()?;
    let has_more = rows.len() > size;
    let next = if has_more {
        rows.get(size - 1).map(|row| row.version_id.clone())
    } else {
        None
    };
    let books = rows
        .into_iter()
        .take(size)
        .map(book_from_row)
        .collect::<worker::Result<Vec<_>>>()?;
    Ok((books, next))
}

pub(crate) async fn create_book(
    db: &D1Database,
    actor: &access::Actor,
    book: PriceBookVersion,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<PriceBookVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let intent = (&book.version_id, &book.name);
    let digest = match book.minimum_margin_bps {
        None => hash_input("create_price_book", &book.price_book_id, &intent),
        Some(threshold) => hash_input(
            "create_price_book",
            &book.price_book_id,
            &(intent, threshold),
        ),
    }
    .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, &book.price_book_id);
    }
    book.validate_persisted()
        .map_err(|error| rejected(error.code, error.category))?;
    let state = encode(&book).map_err(storage_failure)?;
    let write=bind(
        db,
        "INSERT INTO crm_catalog_price_book_records(tenant,id,current_version_id,current_version_number,published_version_id,version,name,search_name,created_at_unix_nanos,published_at_unix_nanos,state,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,1,NULL,1,?,?,CAST(? AS INTEGER),NULL,?,?,?,?,?)",
        &[
            JsValue::from_str(&actor.tenant),JsValue::from_str(&book.price_book_id),
            JsValue::from_str(&book.version_id),JsValue::from_str(&book.name),
            JsValue::from_str(&book.name.to_lowercase()),
            JsValue::from_str(&book.created_at_unix_nanos.to_string()),
            JsValue::from_str(&state),JsValue::from_str(key),JsValue::from_str(&digest),
            JsValue::from_str(request_id),JsValue::from_str(&actor.identity),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(
                db,
                &actor.tenant,
                key,
                &digest,
                &book.price_book_id,
                error,
            )
            .await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_PRICE_BOOK_CREATE_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: book,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, &book.price_book_id),
    }
}

pub(crate) async fn create_book_version(
    db: &D1Database,
    actor: &access::Actor,
    book_id: &str,
    draft: BookDraft,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<PriceBookVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let digest = hash_input(
        "create_price_book_version",
        book_id,
        &(&draft, expected_version),
    )
    .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, book_id);
    }
    let identity = book_identity(db, &actor.tenant, book_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_PRICE_BOOK_NOT_FOUND", ErrorCategory::NotFound))?;
    if identity.current_version_number != expected_version {
        return Err(conflict("CATALOG_PRICE_BOOK_VERSION_CONFLICT"));
    }
    if identity.published_version_id.as_deref() != Some(identity.current_version_id.as_str()) {
        return Err(conflict("CATALOG_PRICE_BOOK_DRAFT_EXISTS"));
    }
    let version_number = identity
        .current_version_number
        .checked_add(1)
        .ok_or_else(|| invalid("CATALOG_PRICE_BOOK_VERSION_OVERFLOW"))?;
    let mut book = PriceBookVersion::new(
        book_id.to_owned(),
        draft.version_id,
        version_number,
        draft.name,
        now_nanos(),
    )
    .map_err(|error| rejected(error.code, error.category))?;
    book.minimum_margin_bps = match draft.minimum_margin_bps {
        Some(threshold) => Some(threshold),
        None => {
            get_book_version(db, &actor.tenant, book_id, &identity.current_version_id)
                .await
                .map_err(storage_failure)?
                .ok_or_else(|| {
                    rejected(
                        "CATALOG_PRICE_BOOK_VERSION_NOT_FOUND",
                        ErrorCategory::NotFound,
                    )
                })?
                .minimum_margin_bps
        }
    };
    book.validate_persisted()
        .map_err(|error| rejected(error.code, error.category))?;
    let state = encode(&book).map_err(storage_failure)?;
    let write=bind(
        db,
        "UPDATE crm_catalog_price_book_records SET current_version_id=?,current_version_number=CAST(? AS INTEGER),version=version+1,name=?,search_name=?,created_at_unix_nanos=CAST(? AS INTEGER),state=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND current_version_number=CAST(? AS INTEGER)",
        &[
            JsValue::from_str(&book.version_id),JsValue::from_str(&book.version_number.to_string()),
            JsValue::from_str(&book.name),JsValue::from_str(&book.name.to_lowercase()),
            JsValue::from_str(&book.created_at_unix_nanos.to_string()),JsValue::from_str(&state),
            JsValue::from_str(key),JsValue::from_str(&digest),JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),JsValue::from_str(&actor.tenant),
            JsValue::from_str(book_id),JsValue::from_str(&identity.version.to_string()),
            JsValue::from_str(&expected_version.to_string()),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(db, &actor.tenant, key, &digest, book_id, error).await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_PRICE_BOOK_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: book,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, book_id),
    }
}

pub(crate) async fn publish_book(
    db: &D1Database,
    actor: &access::Actor,
    book_id: &str,
    version_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<PriceBookVersion>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    let digest = hash_input(
        "publish_price_book",
        book_id,
        &(version_id, expected_version),
    )
    .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, book_id);
    }
    let identity = book_identity(db, &actor.tenant, book_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_PRICE_BOOK_NOT_FOUND", ErrorCategory::NotFound))?;
    if identity.current_version_number != expected_version {
        return Err(conflict("CATALOG_PRICE_BOOK_VERSION_CONFLICT"));
    }
    if identity.current_version_id != version_id
        || identity.published_version_id.as_deref() == Some(version_id)
    {
        return Err(conflict("CATALOG_PRICE_BOOK_VERSION_NOT_PUBLISHABLE"));
    }
    let mut book = get_book_version(db, &actor.tenant, book_id, version_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| {
            rejected(
                "CATALOG_PRICE_BOOK_VERSION_NOT_FOUND",
                ErrorCategory::NotFound,
            )
        })?;
    let entries=bind(
        db,
        "SELECT COUNT(*) AS count FROM crm_catalog_price_entries WHERE tenant=? AND price_book_id=? AND price_book_version_id=?",
        &[JsValue::from_str(&actor.tenant),JsValue::from_str(book_id),JsValue::from_str(version_id)],
    ).map_err(storage_failure)?.first::<CountRow>(None).await.map_err(storage_failure)?;
    if entries.map(|row| row.count).unwrap_or(0) == 0 {
        return Err(conflict("CATALOG_PRICE_BOOK_EMPTY"));
    }
    book.published_at_unix_nanos = Some(now_nanos());
    let state = encode(&book).map_err(storage_failure)?;
    let write=bind(
        db,
        "UPDATE crm_catalog_price_book_records SET published_version_id=?,published_at_unix_nanos=CAST(? AS INTEGER),version=version+1,state=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND current_version_number=CAST(? AS INTEGER) AND current_version_id=? AND (published_version_id IS NULL OR published_version_id<>?)",
        &[
            JsValue::from_str(version_id),JsValue::from_str(&book.published_at_unix_nanos.unwrap_or_default().to_string()),
            JsValue::from_str(&state),JsValue::from_str(key),JsValue::from_str(&digest),
            JsValue::from_str(request_id),JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),JsValue::from_str(book_id),
            JsValue::from_str(&identity.version.to_string()),JsValue::from_str(&expected_version.to_string()),
            JsValue::from_str(version_id),JsValue::from_str(version_id),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(db, &actor.tenant, key, &digest, book_id, error).await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_PRICE_BOOK_VERSION_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: book,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, book_id),
    }
}

#[derive(Deserialize)]
struct CountRow {
    count: i64,
}

async fn validate_account(
    db: &D1Database,
    actor: &access::Actor,
    account_id: &str,
) -> WriteResult<()> {
    match accounts::load(db, &actor.tenant, account_id)
        .await
        .map_err(storage_failure)?
    {
        Some(account) if account.status() == AccountStatus::Active => Ok(()),
        Some(_) => Err(conflict("CATALOG_CUSTOMER_ACCOUNT_INACTIVE")),
        None => Err(rejected(
            "CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND",
            ErrorCategory::NotFound,
        )),
    }
}

async fn existing_entries(
    db: &D1Database,
    tenant: &str,
    book_id: &str,
    book_version_id: &str,
    item_id: &str,
    item_version_id: &str,
) -> worker::Result<Vec<PriceEntry>> {
    let rows=bind(
        db,
        "SELECT id,price_book_id,price_book_version_id,catalog_item_id,catalog_item_version_id,currency_code,CAST(unit_amount_minor_units AS TEXT) unit_amount_minor_units,CAST(quantity_min_micros AS TEXT) quantity_min_micros,CASE WHEN quantity_max_micros IS NULL THEN NULL ELSE CAST(quantity_max_micros AS TEXT) END quantity_max_micros,CAST(effective_from_unix_nanos AS TEXT) effective_from_unix_nanos,CASE WHEN effective_to_unix_nanos IS NULL THEN NULL ELSE CAST(effective_to_unix_nanos AS TEXT) END effective_to_unix_nanos,customer_account_id,segment_id,channel_id,state FROM crm_catalog_price_entries WHERE tenant=? AND price_book_id=? AND price_book_version_id=? AND catalog_item_id=? AND catalog_item_version_id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(book_id),JsValue::from_str(book_version_id),JsValue::from_str(item_id),JsValue::from_str(item_version_id)],
    )?.all().await?.results::<PriceEntryRow>()?;
    rows.into_iter().map(entry_from_row).collect()
}

pub(crate) async fn export_price_entries(
    db: &D1Database,
    tenant: &str,
    book: &PriceBookVersion,
    after: &str,
    size: usize,
) -> worker::Result<(Vec<PriceEntry>, Option<String>)> {
    let mut rows=bind(
        db,
        "SELECT id,price_book_id,price_book_version_id,catalog_item_id,catalog_item_version_id,currency_code,CAST(unit_amount_minor_units AS TEXT) unit_amount_minor_units,CAST(quantity_min_micros AS TEXT) quantity_min_micros,CASE WHEN quantity_max_micros IS NULL THEN NULL ELSE CAST(quantity_max_micros AS TEXT) END quantity_max_micros,CAST(effective_from_unix_nanos AS TEXT) effective_from_unix_nanos,CASE WHEN effective_to_unix_nanos IS NULL THEN NULL ELSE CAST(effective_to_unix_nanos AS TEXT) END effective_to_unix_nanos,customer_account_id,segment_id,channel_id,state FROM crm_catalog_price_entries WHERE tenant=? AND price_book_id=? AND price_book_version_id=? AND id>? ORDER BY id LIMIT ?",
        &[JsValue::from_str(tenant),JsValue::from_str(&book.price_book_id),JsValue::from_str(&book.version_id),JsValue::from_str(after),JsValue::from_f64((size+1) as f64)],
    )?.all().await?.results::<PriceEntryRow>()?;
    let more = rows.len() > size;
    rows.truncate(size);
    let next = if more {
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    Ok((
        rows.into_iter()
            .map(entry_from_row)
            .collect::<worker::Result<Vec<_>>>()?,
        next,
    ))
}

pub(crate) async fn add_price_entry(
    db: &D1Database,
    actor: &access::Actor,
    entry: PriceEntry,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> WriteResult<MutationOutcome<PriceEntry>> {
    if !(8..=120).contains(&key.len()) {
        return Err(invalid("IDEMPOTENCY_KEY_REQUIRED"));
    }
    if expected_version <= 0 {
        return Err(invalid("CATALOG_PRICE_BOOK_VERSION_INVALID"));
    }
    let digest = hash_input(
        "add_price_entry",
        &entry.price_entry_id,
        &(&entry, expected_version),
    )
    .map_err(storage_failure)?;
    if let Some(receipt) = prior(db, &actor.tenant, key)
        .await
        .map_err(storage_failure)?
    {
        return replay(receipt, &digest, &entry.price_entry_id);
    }
    if let Some(account_id) = entry.customer_account_id.as_deref() {
        validate_account(db, actor, account_id).await?;
    }
    let book = get_book_version(
        db,
        &actor.tenant,
        &entry.price_book_id,
        &entry.price_book_version_id,
    )
    .await
    .map_err(storage_failure)?
    .ok_or_else(|| {
        rejected(
            "CATALOG_PRICE_BOOK_VERSION_NOT_FOUND",
            ErrorCategory::NotFound,
        )
    })?;
    if book.published_at_unix_nanos.is_some() {
        return Err(conflict("CATALOG_PRICE_BOOK_VERSION_NOT_DRAFT"));
    }
    let book_identity = book_identity(db, &actor.tenant, &entry.price_book_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_PRICE_BOOK_NOT_FOUND", ErrorCategory::NotFound))?;
    if book_identity.current_version_number != expected_version
        || book_identity.current_version_id != entry.price_book_version_id
    {
        return Err(conflict("CATALOG_PRICE_BOOK_VERSION_CONFLICT"));
    }
    let item = get_item_version(
        db,
        &actor.tenant,
        &entry.catalog_item_id,
        &entry.catalog_item_version_id,
    )
    .await
    .map_err(storage_failure)?
    .ok_or_else(|| rejected("CATALOG_ITEM_VERSION_NOT_FOUND", ErrorCategory::NotFound))?;
    if item.published_at_unix_nanos.is_none() {
        return Err(conflict("CATALOG_ITEM_VERSION_NOT_PUBLISHED"));
    }
    if item.lifecycle != CatalogLifecycle::Active {
        return Err(conflict("CATALOG_ITEM_NOT_AVAILABLE"));
    }
    let item_identity = item_identity(db, &actor.tenant, &entry.catalog_item_id)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| rejected("CATALOG_ITEM_NOT_FOUND", ErrorCategory::NotFound))?;
    let current_lifecycle = match item_identity.published_version_id {
        Some(ref published_id) => {
            get_item_version(db, &actor.tenant, &entry.catalog_item_id, published_id)
                .await
                .map_err(storage_failure)?
                .map(|current| current.lifecycle)
                .unwrap_or(CatalogLifecycle::Inactive)
        }
        None => CatalogLifecycle::Inactive,
    };
    if current_lifecycle != CatalogLifecycle::Active {
        return Err(conflict("CATALOG_ITEM_NOT_AVAILABLE"));
    }
    let existing = existing_entries(
        db,
        &actor.tenant,
        &entry.price_book_id,
        &entry.price_book_version_id,
        &entry.catalog_item_id,
        &entry.catalog_item_version_id,
    )
    .await
    .map_err(storage_failure)?;
    validate_no_overlap(&existing, &entry).map_err(|error| rejected(error.code, error.category))?;
    let state = encode(&entry).map_err(storage_failure)?;
    let max_quantity = entry.quantity_max_micros.map(|value| value.to_string());
    let effective_to = entry.effective_to_unix_nanos.map(|value| value.to_string());
    let write=bind(
        db,
        "INSERT INTO crm_catalog_price_entries(tenant,id,price_book_id,price_book_version_id,catalog_item_id,catalog_item_version_id,currency_code,unit_amount_minor_units,quantity_min_micros,quantity_max_micros,effective_from_unix_nanos,effective_to_unix_nanos,customer_account_id,segment_id,channel_id,state,idem_key,idem_digest,request_id,actor,created_at_unix_nanos) VALUES(?,?,?,?,?,?,?,CAST(? AS INTEGER),CAST(? AS INTEGER),CASE WHEN ? IS NULL THEN NULL ELSE CAST(? AS INTEGER) END,CAST(? AS INTEGER),CASE WHEN ? IS NULL THEN NULL ELSE CAST(? AS INTEGER) END,?,?,?,?,?,?,?, ?,CAST(? AS INTEGER))",
        &[
            JsValue::from_str(&actor.tenant),JsValue::from_str(&entry.price_entry_id),
            JsValue::from_str(&entry.price_book_id),JsValue::from_str(&entry.price_book_version_id),
            JsValue::from_str(&entry.catalog_item_id),JsValue::from_str(&entry.catalog_item_version_id),
            JsValue::from_str(&entry.currency_code),JsValue::from_str(&entry.unit_amount_minor_units.to_string()),
            JsValue::from_str(&entry.quantity_min_micros.to_string()),
            max_quantity.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            max_quantity.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            JsValue::from_str(&entry.effective_from_unix_nanos.to_string()),
            effective_to.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            effective_to.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            entry.customer_account_id.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            entry.segment_id.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            entry.channel_id.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
            JsValue::from_str(&state),JsValue::from_str(key),JsValue::from_str(&digest),
            JsValue::from_str(request_id),JsValue::from_str(&actor.identity),
            JsValue::from_str(&now_nanos().to_string()),
        ],
    ).map_err(storage_failure)?.run().await;
    let write = match write {
        Ok(result) => Ok(result),
        Err(error) => {
            return reconcile_write_error(
                db,
                &actor.tenant,
                key,
                &digest,
                &entry.price_entry_id,
                error,
            )
            .await;
        }
    };
    match d1_write::confirm(
        write,
        prior(db, &actor.tenant, key),
        "CATALOG_PRICE_ENTRY_CONFLICT",
        "CATALOG_WRITE_UNCONFIRMED",
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            value: entry,
            replayed: false,
            original_request_id: Some(request_id.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, &entry.price_entry_id),
    }
}

pub(crate) async fn resolve_price(
    db: &D1Database,
    actor: &access::Actor,
    request: &ResolvePriceRequest,
) -> worker::Result<ResolvedPrice> {
    if let Some(account_id) = request.customer_account_id.as_deref() {
        match accounts::load(db, &actor.tenant, account_id).await? {
            Some(account) if account.status() == AccountStatus::Active => {}
            Some(_) => {
                return Err(worker::Error::RustError(
                    "CATALOG_CUSTOMER_ACCOUNT_INACTIVE".into(),
                ));
            }
            None => {
                return Err(worker::Error::RustError(
                    "CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND".into(),
                ));
            }
        }
    }
    let book = get_book_version(
        db,
        &actor.tenant,
        &request.price_book_id,
        &request.price_book_version_id,
    )
    .await?
    .ok_or_else(|| worker::Error::RustError("CATALOG_PRICE_BOOK_VERSION_NOT_FOUND".into()))?;
    // The item ID is obtained from the exact version, not inferred from a name or current row.
    let item_id = item_id_for_version(db, &actor.tenant, &request.catalog_item_version_id)
        .await?
        .ok_or_else(|| worker::Error::RustError("CATALOG_ITEM_VERSION_NOT_FOUND".into()))?;
    let item = get_item_version(
        db,
        &actor.tenant,
        &item_id,
        &request.catalog_item_version_id,
    )
    .await?
    .ok_or_else(|| worker::Error::RustError("CATALOG_ITEM_VERSION_NOT_FOUND".into()))?;
    let identity = item_identity(db, &actor.tenant, &item.item_id)
        .await?
        .ok_or_else(|| worker::Error::RustError("CATALOG_ITEM_NOT_FOUND".into()))?;
    let current_lifecycle = match identity.published_version_id {
        Some(ref published_id) => get_item_version(db, &actor.tenant, &item.item_id, published_id)
            .await?
            .map(|published| published.lifecycle)
            .unwrap_or(CatalogLifecycle::Inactive),
        None => CatalogLifecycle::Inactive,
    };
    let entries = existing_entries(
        db,
        &actor.tenant,
        &request.price_book_id,
        &request.price_book_version_id,
        &item.item_id,
        &request.catalog_item_version_id,
    )
    .await?;
    crm_catalog::resolve_price(&book, &item, current_lifecycle, &entries, request)
        .map_err(|error| worker::Error::RustError(error.code))
}

async fn item_id_for_version(
    db: &D1Database,
    tenant: &str,
    version_id: &str,
) -> worker::Result<Option<String>> {
    #[derive(Deserialize)]
    struct Row {
        item_id: String,
    }
    Ok(bind(
        db,
        "SELECT item_id FROM crm_catalog_item_versions WHERE tenant=? AND version_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(version_id)],
    )?
    .first::<Row>(None)
    .await?
    .map(|row| row.item_id))
}

pub(crate) async fn commit_evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
    owner_type: &str,
    resource_id: &str,
) -> worker::Result<Option<(i64, String)>> {
    let row=bind(
        db,
        "SELECT resource_id,state,original_request_id FROM crm_catalog_receipts WHERE tenant=? AND key=? AND owner_type=?",
        &[JsValue::from_str(tenant),JsValue::from_str(key),JsValue::from_str(owner_type)],
    )?.first::<EvidenceRow>(None).await?;
    let Some(row) = row else { return Ok(None) };
    if row.resource_id != resource_id {
        return Ok(None);
    }
    let version =
        match owner_type {
            "item" => serde_json::from_str::<CatalogItemVersion>(&row.state)
                .map(|value| value.version_number),
            "price_book" => serde_json::from_str::<PriceBookVersion>(&row.state)
                .map(|value| value.version_number),
            "price_entry" => Ok(1),
            _ => return Ok(None),
        }
        .map_err(|_| worker::Error::RustError("CATALOG_RECEIPT_DECODE_FAILED".into()))?;
    Ok(row
        .original_request_id
        .map(|request_id| (version, request_id)))
}
