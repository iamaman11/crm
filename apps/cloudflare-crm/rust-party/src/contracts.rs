//! Contract-owned immutable event/receipt store. Order and Account reads use
//! their typed owners; no SQL reaches into another owner's tables.
use crate::{
    access::Actor,
    accounts, bind,
    d1_write::{self, Confirmation, Receipt, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    orders,
};
use crm_contracts::{
    Contract, Terms,
    service_terms::{
        RecordWarrantyEvidence, RegisterServiceInstance, RegisteredServiceInstance,
        ServiceScopeRequest, WarrantyEvidenceKind, instance_capacity,
    },
};
use crm_module_sdk::ErrorCategory;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "CONTRACTS_COMMIT_UNCONFIRMED";

pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}

pub(super) struct Saved {
    pub contract: Contract,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct SnapshotRow {
    snapshot: String,
}

#[derive(Deserialize)]
pub(super) struct EventRow {
    pub version: i64,
    pub action: String,
    pub actor: String,
    pub request_id: String,
    pub occurred_at: String,
    pub snapshot: String,
}

#[derive(Deserialize)]
struct EvidenceRow {
    version: i64,
    original_request_id: String,
}

fn text(v: &str) -> JsValue {
    JsValue::from_str(v)
}
fn number(v: i64) -> JsValue {
    text(&v.to_string())
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}
fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}
fn domain(error: crm_module_sdk::SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(error))
}
fn read_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::ReadFailed,
    }
}
fn decode_failed() -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::DecodeFailed,
    }
}
fn write_preparation_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::Rejected(Box::new(crm_module_sdk::SdkError::new(
        "CONTRACTS_WRITE_PREPARATION_FAILED",
        ErrorCategory::Unavailable,
        true,
        "The current write was not submitted.",
    )))
}

fn validate(ctx: &Context<'_>, id: &str) -> WriteResult<()> {
    if ctx.actor.role != "admin" {
        return Err(rejected(
            "CONTRACTS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if id.trim() != id
        || id.contains('/')
        || crm_module_sdk::RecordId::try_new(id.to_owned()).is_err()
        || !(8..=120).contains(&ctx.key.len())
    {
        return Err(invalid("CONTRACTS_MUTATION_INVALID"));
    }
    Ok(())
}

fn digest<T: Serialize>(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    action: &str,
    input: &T,
) -> WriteResult<String> {
    let bytes = serde_json::to_vec(&(ctx.actor.identity.as_str(), id, expected, action, input))
        .map_err(|_| decode_failed())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn decode(value: &str) -> Result<Contract> {
    serde_json::from_str(value).map_err(|e| worker::Error::RustError(e.to_string()))
}
async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db, "SELECT digest,state,original_request_id FROM crm_contract_receipts WHERE tenant=? AND key=?",
        &[text(&ctx.actor.tenant),text(ctx.key)])?.first(None).await
}
fn replay(receipt: Receipt, expected_digest: &str) -> WriteResult<Saved> {
    if receipt.digest != expected_digest {
        return Err(conflict("CONTRACTS_IDEMPOTENCY_CONFLICT"));
    }
    let contract = decode(&receipt.state).map_err(|_| decode_failed())?;
    Ok(Saved {
        contract,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(super) async fn get(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Contract>> {
    let row = bind(db, "SELECT snapshot FROM crm_contract_events WHERE tenant=? AND contract_id=? ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(id)])?.first::<SnapshotRow>(None).await?;
    row.map(|r| decode(&r.snapshot)).transpose()
}
pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(db, "SELECT version,original_request_id FROM crm_contract_receipts WHERE tenant=? AND contract_id=? AND key=?",
        &[text(tenant),text(id),text(key)])?.first::<EvidenceRow>(None).await
        .map(|r|r.map(|e|(e.version,e.original_request_id)))
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    account_id: Option<&str>,
    order_id: Option<&str>,
) -> Result<(Vec<Contract>, Option<String>)> {
    let (sql, args) = match (account_id, order_id) {
        (Some(account), Some(order)) => (
            "SELECT e.snapshot FROM crm_contract_events e WHERE e.tenant=? AND e.account_id=? AND e.contract_id=(SELECT p.contract_id FROM crm_contract_events p WHERE p.tenant=? AND p.order_id=? AND p.version=1) AND e.contract_id>? AND e.version=(SELECT MAX(p.version) FROM crm_contract_events p WHERE p.tenant=e.tenant AND p.contract_id=e.contract_id) ORDER BY e.contract_id LIMIT ?",
            vec![
                text(tenant),
                text(account),
                text(tenant),
                text(order),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
        (Some(account), None) => (
            "SELECT e.snapshot FROM crm_contract_events e WHERE e.tenant=? AND e.account_id=? AND e.contract_id>? AND e.version=(SELECT MAX(p.version) FROM crm_contract_events p WHERE p.tenant=e.tenant AND p.contract_id=e.contract_id) ORDER BY e.contract_id LIMIT ?",
            vec![
                text(tenant),
                text(account),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
        (None, Some(order)) => (
            "SELECT e.snapshot FROM crm_contract_events e WHERE e.tenant=? AND e.contract_id=(SELECT p.contract_id FROM crm_contract_events p WHERE p.tenant=? AND p.order_id=? AND p.version=1) AND e.contract_id>? AND e.version=(SELECT MAX(p.version) FROM crm_contract_events p WHERE p.tenant=e.tenant AND p.contract_id=e.contract_id) ORDER BY e.contract_id LIMIT ?",
            vec![
                text(tenant),
                text(tenant),
                text(order),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
        (None, None) => (
            "SELECT e.snapshot FROM crm_contract_events e WHERE e.tenant=? AND e.contract_id>? AND e.version=(SELECT MAX(p.version) FROM crm_contract_events p WHERE p.tenant=e.tenant AND p.contract_id=e.contract_id) ORDER BY e.contract_id LIMIT ?",
            vec![text(tenant), text(cursor), number((size + 1) as i64)],
        ),
    };
    let mut rows = bind(db, sql, &args)?
        .all()
        .await?
        .results::<SnapshotRow>()?;
    let more = rows.len() > size;
    if more {
        rows.pop();
    }
    let contracts = rows
        .into_iter()
        .map(|r| decode(&r.snapshot))
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        contracts.last().map(|c| c.contract_id.clone())
    } else {
        None
    };
    Ok((contracts, next))
}
pub(super) async fn history(
    db: &D1Database,
    tenant: &str,
    id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<EventRow>, Option<String>)> {
    let mut rows=bind(db,"SELECT version,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot FROM crm_contract_events WHERE tenant=? AND contract_id=? AND version>? ORDER BY version LIMIT ?",
        &[text(tenant),text(id),number(cursor),number((size+1) as i64)])?.all().await?.results::<EventRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.version.to_string())
    } else {
        None
    };
    Ok((rows, next))
}

async fn append(
    ctx: &Context<'_>,
    contract: Contract,
    expected: i64,
    action: &str,
    digest: &str,
) -> WriteResult<Saved> {
    let snapshot = serde_json::to_string(&contract).map_err(|_| decode_failed())?;
    let source = &contract.source;
    let account_id = source
        .account_id
        .as_deref()
        .ok_or_else(|| invalid("CONTRACTS_SOURCE_ACCOUNT_MISMATCH"))?;
    let write = bind(ctx.db,
        "INSERT INTO crm_contract_events(tenant,contract_id,version,order_id,order_version,account_id,quote_id,quote_revision,action,actor,request_id,occurred_at,snapshot,idempotency_key,idempotency_digest) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_contract_events WHERE tenant=? AND contract_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_contract_receipts WHERE tenant=? AND key=?) AND (CAST(? AS INTEGER)>0 OR NOT EXISTS(SELECT 1 FROM crm_contract_events WHERE tenant=? AND order_id=? AND version=1))",
        &[text(&ctx.actor.tenant),text(&contract.contract_id),number(contract.version),text(&source.order_id),number(source.version),
          text(account_id),text(&source.quote.quote.quote_id),number(source.quote.quote.revision),text(action),text(&ctx.actor.identity),text(ctx.request_id),
          number(contract.updated_at),text(&snapshot),text(ctx.key),text(digest),text(&ctx.actor.tenant),text(&contract.contract_id),
          number(expected),text(&ctx.actor.tenant),text(ctx.key),number(expected),text(&ctx.actor.tenant),text(&source.order_id)])
        .map_err(write_preparation_failed)?.run().await;
    match d1_write::confirm(
        write,
        prior(ctx),
        "CONTRACTS_VERSION_OR_LINEAGE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay(receipt, digest),
        Confirmation::Applied => {
            // Confirm immutable receipt, never read mutable latest as the result.
            let receipt = prior(ctx).await.map_err(read_failed)?.ok_or(
                MutationFailure::CommitUnconfirmed {
                    code: UNCONFIRMED,
                    reason: ReceiptUncertainty::NotFound,
                },
            )?;
            if receipt.digest != digest
                || receipt.state != snapshot
                || receipt.original_request_id.as_deref() != Some(ctx.request_id)
            {
                return Err(decode_failed());
            }
            Ok(Saved {
                contract,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}

pub(super) async fn validate_service_terms(
    ctx: &Context<'_>,
    terms: &crm_contracts::service_terms::ServiceTerms,
) -> WriteResult<()> {
    crate::support_sla::validate_service_terms(ctx.db, &ctx.actor.tenant, terms).await
}

async fn validate_contract_service_terms(ctx: &Context<'_>, value: &Contract) -> WriteResult<()> {
    use crm_contracts::service_terms::AgreedServiceTerms;
    let Some(terms) = &value.latest_terms().map_err(domain)?.service_terms else {
        return Ok(());
    };
    validate_service_terms(ctx, &terms.defaults).await?;
    for entry in &terms.lines {
        validate_service_terms(ctx, &entry.terms).await?;
        if let Some(reference) = &entry.agreed_plan {
            let plan = crate::contract_subscriptions::get_plan(
                ctx.db,
                &ctx.actor.tenant,
                &reference.plan_id,
                Some(reference.version),
            )
            .await
            .map_err(read_failed)?
            .ok_or_else(|| rejected("CONTRACTS_SERVICE_PLAN_NOT_FOUND", ErrorCategory::NotFound))?;
            let agreed = AgreedServiceTerms::from_plan(&entry.line, &plan).map_err(domain)?;
            validate_service_terms(ctx, &agreed.terms).await?;
        }
    }
    Ok(())
}

/// Service reads the original commercial aggregate using a signed tenant
/// and explicit account/line. Never infer a contract from an Account's first
/// result or accept client-calculated SLA durations.
pub(super) async fn resolve_service_scope(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    request: &crm_contracts::service_terms::ServiceScopeRequest,
    at: i64,
) -> WriteResult<crm_contracts::service_terms::ResolvedServiceScope> {
    use crm_contracts::service_terms::ResolvedServiceScope;
    request.validate().map_err(domain)?;
    let contract = get(db, tenant, &request.contract_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("CONTRACTS_SERVICE_SCOPE_NOT_FOUND", ErrorCategory::NotFound))?;
    if contract.source.account_id.as_deref() != Some(account_id) {
        return Err(rejected(
            "CONTRACTS_SERVICE_SCOPE_NOT_FOUND",
            ErrorCategory::NotFound,
        ));
    }
    if contract.version != request.contract_version {
        return Err(conflict("CONTRACTS_SERVICE_SCOPE_VERSION_CONFLICT"));
    }
    let reference = contract
        .terms_as_of(at)
        .and_then(|revision| revision.terms.service_terms.as_ref())
        .and_then(|terms| {
            terms
                .lines
                .iter()
                .find(|entry| entry.line.line_index == request.line_index)
        })
        .and_then(|entry| entry.agreed_plan.as_ref());
    let plan = match reference {
        Some(reference) => Some(
            crate::contract_subscriptions::get_plan(
                db,
                tenant,
                &reference.plan_id,
                Some(reference.version),
            )
            .await
            .map_err(read_failed)?
            .ok_or_else(|| rejected("CONTRACTS_SERVICE_PLAN_NOT_FOUND", ErrorCategory::NotFound))?,
        ),
        None => None,
    };
    let line =
        crm_contracts::service_terms::ServiceLine::from_contract(&contract, request.line_index)
            .map_err(domain)?;
    let catalog = crate::catalog::get_item_version(
        db,
        tenant,
        &line.catalog_item_id,
        &line.catalog_item_version_id,
    )
    .await
    .map_err(read_failed)?
    .ok_or_else(|| {
        rejected(
            "CONTRACTS_SERVICE_CATALOG_VERSION_NOT_FOUND",
            ErrorCategory::NotFound,
        )
    })?;
    let mut scope = ResolvedServiceScope::resolve(
        &contract,
        account_id,
        request,
        plan.as_ref(),
        Some(&catalog),
        at,
    )
    .map_err(domain)?;
    if let Some(reference) = &request.instance {
        let instance = get_instance(db, tenant, &reference.instance_id, None)
            .await
            .map_err(read_failed)?
            .ok_or_else(|| {
                rejected(
                    "CONTRACTS_SERVICE_INSTANCE_NOT_FOUND",
                    ErrorCategory::NotFound,
                )
            })?;
        scope.instance_warranty = Some(instance.bind_warranty(&scope, reference).map_err(domain)?);
    }
    Ok(scope)
}

pub(super) async fn create(
    ctx: &Context<'_>,
    id: &str,
    order_id: &str,
    order_version: i64,
    account_id: &str,
    terms: Terms,
    now: i64,
) -> WriteResult<Saved> {
    validate(ctx, id)?;
    let digest = digest(
        ctx,
        id,
        0,
        "create",
        &(order_id, order_version, account_id, &terms),
    )?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let source = orders::get(ctx.db, &ctx.actor.tenant, order_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("CONTRACTS_SOURCE_NOT_FOUND", ErrorCategory::NotFound))?;
    Contract::validate_source(&source, order_id, order_version, account_id).map_err(domain)?;
    let account = accounts::identity(ctx.db, &ctx.actor.tenant, account_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("CONTRACTS_ACCOUNT_NOT_FOUND", ErrorCategory::NotFound))?;
    if account.account_id != account_id
        || account.status != crm_customer_accounts::AccountStatus::Active
    {
        return Err(conflict("CONTRACTS_ACCOUNT_INACTIVE"));
    }
    let value =
        Contract::create(id, source, order_version, account_id, terms, now).map_err(domain)?;
    validate_contract_service_terms(ctx, &value).await?;
    append(ctx, value, 0, "create", &digest).await
}

pub(super) async fn mutate<T: Serialize, F>(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    action: &str,
    input: &T,
    apply: F,
) -> WriteResult<Saved>
where
    F: FnOnce(&mut Contract, i64) -> std::result::Result<(), crm_module_sdk::SdkError>,
{
    validate(ctx, id)?;
    if expected < 1 {
        return Err(invalid("CONTRACTS_VERSION_REQUIRED"));
    }
    let digest = digest(ctx, id, expected, action, input)?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let mut contract = get(ctx.db, &ctx.actor.tenant, id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("CONTRACTS_NOT_FOUND", ErrorCategory::NotFound))?;
    if contract.version != expected {
        return Err(conflict("CONTRACTS_VERSION_CONFLICT"));
    }
    if action == "execute" {
        let captured = &contract.source;
        let current = orders::get(ctx.db, &ctx.actor.tenant, &captured.order_id)
            .await
            .map_err(read_failed)?
            .ok_or_else(|| rejected("CONTRACTS_SOURCE_NOT_FOUND", ErrorCategory::NotFound))?;
        Contract::validate_source(
            &current,
            &captured.order_id,
            captured.version,
            captured.account_id.as_deref().unwrap_or_default(),
        )
        .map_err(domain)?;
    }
    apply(&mut contract, expected).map_err(domain)?;
    if matches!(action, "amend" | "execute") {
        validate_contract_service_terms(ctx, &contract).await?;
    }
    append(ctx, contract, expected, action, &digest).await
}

// The serviced-unit ledger is part of Contracts. It does not increment a
// commercial agreement's version when physical delivery facts are recorded.
const INSTANCE_UNCONFIRMED: &str = "CONTRACTS_SERVICE_INSTANCE_COMMIT_UNCONFIRMED";

pub(super) struct SavedInstance {
    pub instance: RegisteredServiceInstance,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

fn instance_decode(raw: &str) -> Result<RegisteredServiceInstance> {
    serde_json::from_str(raw).map_err(|e| worker::Error::RustError(e.to_string()))
}

pub(super) async fn get_instance(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: Option<i64>,
) -> Result<Option<RegisteredServiceInstance>> {
    let (sql, args) = match version {
        Some(version) => (
            "SELECT snapshot FROM crm_service_instance_events WHERE tenant=? AND instance_id=? AND version=?",
            vec![text(tenant), text(id), number(version)],
        ),
        None => (
            "SELECT snapshot FROM crm_service_instances_current WHERE tenant=? AND instance_id=?",
            vec![text(tenant), text(id)],
        ),
    };
    bind(db, sql, &args)?
        .first::<SnapshotRow>(None)
        .await?
        .map(|row| instance_decode(&row.snapshot))
        .transpose()
}

pub(super) async fn list_instances(
    db: &D1Database,
    tenant: &str,
    contract_id: &str,
    line_index: Option<u32>,
    cursor: &str,
    size: usize,
) -> Result<(Vec<RegisteredServiceInstance>, Option<String>)> {
    let (sql, args) = match line_index {
        Some(index) => (
            "SELECT snapshot FROM crm_service_instances_current WHERE tenant=? AND contract_id=? AND line_index=? AND instance_id>? ORDER BY instance_id LIMIT ?",
            vec![
                text(tenant),
                text(contract_id),
                number(i64::from(index)),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
        None => (
            "SELECT snapshot FROM crm_service_instances_current WHERE tenant=? AND contract_id=? AND instance_id>? ORDER BY instance_id LIMIT ?",
            vec![
                text(tenant),
                text(contract_id),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
    };
    let mut rows = bind(db, sql, &args)?
        .all()
        .await?
        .results::<SnapshotRow>()?;
    let more = rows.len() > size;
    if more {
        rows.pop();
    }
    let records = rows
        .into_iter()
        .map(|row| instance_decode(&row.snapshot))
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        records.last().map(|r| r.instance.instance_id.clone())
    } else {
        None
    };
    Ok((records, next))
}

pub(super) async fn instance_evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(db,"SELECT version,original_request_id FROM crm_service_instance_receipts WHERE tenant=? AND instance_id=? AND key=?",
        &[text(tenant),text(id),text(key)])?.first::<EvidenceRow>(None).await
        .map(|r|r.map(|e|(e.version,e.original_request_id)))
}

async fn instance_prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,"SELECT digest,state,original_request_id FROM crm_service_instance_receipts WHERE tenant=? AND key=?",
        &[text(&ctx.actor.tenant),text(ctx.key)])?.first(None).await
}

fn replay_instance(receipt: Receipt, fingerprint: &str) -> WriteResult<SavedInstance> {
    if receipt.digest != fingerprint {
        return Err(conflict("CONTRACTS_SERVICE_INSTANCE_IDEMPOTENCY_CONFLICT"));
    }
    Ok(SavedInstance {
        instance: instance_decode(&receipt.state).map_err(|_| decode_failed())?,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

async fn append_instance(
    ctx: &Context<'_>,
    value: RegisteredServiceInstance,
    expected: i64,
    action: &str,
    fingerprint: &str,
) -> WriteResult<SavedInstance> {
    let snapshot = serde_json::to_string(&value).map_err(|_| decode_failed())?;
    let i = &value.instance;
    let serial = i.serial.as_deref().map(text).unwrap_or(JsValue::NULL);
    let write=bind(ctx.db,
        "INSERT INTO crm_service_instance_events(tenant,instance_id,version,contract_id,registered_contract_version,contract_revision,account_id,line_index,serial,action,actor,request_id,occurred_at,snapshot,idempotency_key,idempotency_digest) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE COALESCE((SELECT MAX(version) FROM crm_service_instance_events WHERE tenant=?1 AND instance_id=?2),0)=CAST(?17 AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_service_instance_receipts WHERE tenant=?1 AND key=?15) AND (CAST(?17 AS INTEGER)>0 OR (SELECT MAX(version) FROM crm_contract_events WHERE tenant=?1 AND contract_id=?4)=CAST(?5 AS INTEGER))",
        &[text(&ctx.actor.tenant),text(&i.instance_id),number(value.version),text(&i.contract_id),number(value.registered_contract_version),number(i.contract_revision),text(&value.account_id),number(i64::from(i.line.line_index)),serial,text(action),text(&ctx.actor.identity),text(ctx.request_id),number(value.updated_at),text(&snapshot),text(ctx.key),text(fingerprint),number(expected)])
        .map_err(write_preparation_failed)?.run().await;
    match d1_write::confirm(
        write,
        instance_prior(ctx),
        "CONTRACTS_SERVICE_INSTANCE_VERSION_CONFLICT",
        INSTANCE_UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay_instance(receipt, fingerprint),
        Confirmation::Applied => {
            let receipt = instance_prior(ctx).await.map_err(read_failed)?.ok_or(
                MutationFailure::CommitUnconfirmed {
                    code: INSTANCE_UNCONFIRMED,
                    reason: ReceiptUncertainty::NotFound,
                },
            )?;
            if receipt.digest != fingerprint
                || receipt.state != snapshot
                || receipt.original_request_id.as_deref() != Some(ctx.request_id)
            {
                return Err(decode_failed());
            }
            Ok(SavedInstance {
                instance: value,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}

#[derive(Deserialize)]
struct InstanceCount {
    count: i64,
}

pub(super) async fn register_instance(
    ctx: &Context<'_>,
    input: &RegisterServiceInstance,
    at: i64,
) -> WriteResult<SavedInstance> {
    validate(ctx, &input.instance_id)?;
    let fingerprint = digest(ctx, &input.instance_id, 0, "register_instance", input)?;
    if let Some(receipt) = instance_prior(ctx).await.map_err(read_failed)? {
        return replay_instance(receipt, &fingerprint);
    }
    let tenant = &ctx.actor.tenant;
    let contract = get(ctx.db, tenant, &input.contract_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("CONTRACTS_NOT_FOUND", ErrorCategory::NotFound))?;
    let account = contract
        .source
        .account_id
        .as_deref()
        .ok_or_else(|| invalid("CONTRACTS_SOURCE_ACCOUNT_MISMATCH"))?;
    let request = ServiceScopeRequest {
        contract_id: input.contract_id.clone(),
        contract_version: input.contract_version,
        line_index: input.line_index,
        service_code: "warranty-registration".into(),
        instance: None,
    };
    let scope = resolve_service_scope(ctx.db, tenant, account, &request, at).await?;
    let record =
        RegisteredServiceInstance::register(&contract, &scope, input, at).map_err(domain)?;
    let capacity = instance_capacity(&contract, input.line_index).map_err(domain)?;
    let count=bind(ctx.db,"SELECT COUNT(*) AS count FROM crm_service_instance_events WHERE tenant=? AND contract_id=? AND line_index=? AND version=1",
        &[text(tenant),text(&input.contract_id),number(i64::from(input.line_index))])
        .map_err(read_failed)?.first::<InstanceCount>(None).await.map_err(read_failed)?
        .ok_or_else(decode_failed)?;
    if count.count >= capacity {
        return Err(conflict("CONTRACTS_SERVICE_INSTANCE_CAPACITY_EXCEEDED"));
    }
    if let Some(serial) = record.instance.serial.as_deref() {
        let count=bind(ctx.db,"SELECT COUNT(*) AS count FROM crm_service_instance_events WHERE tenant=? AND contract_id=? AND line_index=? AND serial=? AND version=1",
            &[text(tenant),text(&input.contract_id),number(i64::from(input.line_index)),text(serial)])
            .map_err(read_failed)?.first::<InstanceCount>(None).await.map_err(read_failed)?
            .ok_or_else(decode_failed)?;
        if count.count > 0 {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_SERIAL_EXISTS"));
        }
    }
    append_instance(ctx, record, 0, "register", &fingerprint).await
}

pub(super) async fn record_instance_evidence(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    input: &RecordWarrantyEvidence,
    at: i64,
) -> WriteResult<SavedInstance> {
    validate(ctx, id)?;
    let fingerprint = digest(ctx, id, expected, "record_instance_evidence", input)?;
    if let Some(receipt) = instance_prior(ctx).await.map_err(read_failed)? {
        return replay_instance(receipt, &fingerprint);
    }
    let mut value = get_instance(ctx.db, &ctx.actor.tenant, id, None)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| {
            rejected(
                "CONTRACTS_SERVICE_INSTANCE_NOT_FOUND",
                ErrorCategory::NotFound,
            )
        })?;
    value.record(expected, input, at).map_err(domain)?;
    let action = match input.kind {
        WarrantyEvidenceKind::Delivery => "delivery",
        WarrantyEvidenceKind::Installation => "installation",
        WarrantyEvidenceKind::Acceptance => "acceptance",
    };
    append_instance(ctx, value, expected, action, &fingerprint).await
}

pub(super) async fn extend_instance_warranty(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    contract_version: i64,
    reason: &str,
    at: i64,
) -> WriteResult<SavedInstance> {
    validate(ctx, id)?;
    let fingerprint = digest(
        ctx,
        id,
        expected,
        "extend_instance_warranty",
        &(contract_version, reason),
    )?;
    if let Some(receipt) = instance_prior(ctx).await.map_err(read_failed)? {
        return replay_instance(receipt, &fingerprint);
    }
    let tenant = &ctx.actor.tenant;
    let mut value = get_instance(ctx.db, tenant, id, None)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| {
            rejected(
                "CONTRACTS_SERVICE_INSTANCE_NOT_FOUND",
                ErrorCategory::NotFound,
            )
        })?;
    let request = ServiceScopeRequest {
        contract_id: value.instance.contract_id.clone(),
        contract_version,
        line_index: value.instance.line.line_index,
        service_code: "warranty-extension".into(),
        instance: None,
    };
    let scope = resolve_service_scope(ctx.db, tenant, &value.account_id, &request, at).await?;
    value
        .extend_warranty(expected, &scope, reason, at)
        .map_err(domain)?;
    append_instance(ctx, value, expected, "extend", &fingerprint).await
}
