//! Commercial-document D1 boundary. Source facts come from the original typed
//! owners. A single append commits the snapshot, receipt and audit together.
use super::{access, accounts, bind, contracts, d1_write, now_nanos, orders, sales_quotes};
use connectrpc::ConnectError;
use crm_activities::automation::{ChangeDocumentAction, TaskActionKind};
use crm_documents::{Document, Facts, Kind, Line, PartyDetails, SourceRef, Status, Template};
use crm_sales::quotes::{QuoteCalculation, QuoteStatus};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

pub(super) mod circulation;

type Result<T> = std::result::Result<T, ConnectError>;

fn invalid(code: &'static str) -> ConnectError {
    ConnectError::invalid_argument(code)
}
fn conflict(code: &'static str) -> ConnectError {
    ConnectError::new(connectrpc::ErrorCode::Aborted, code)
}
fn missing() -> ConnectError {
    ConnectError::not_found("DOCUMENT_NOT_FOUND")
}
fn storage() -> ConnectError {
    ConnectError::unavailable("DOCUMENT_D1_UNAVAILABLE")
}
fn text(v: &str) -> JsValue {
    JsValue::from_str(v)
}
fn number(v: i64) -> JsValue {
    text(&v.to_string())
}
fn optional(v: Option<&str>) -> JsValue {
    v.map(text).unwrap_or(JsValue::NULL)
}
fn now() -> i64 {
    now_nanos() / 1_000_000
}
fn decode<T: DeserializeOwned>(state: &str) -> Result<T> {
    serde_json::from_str(state).map_err(|_| storage())
}
fn encode<T: Serialize>(state: &T) -> Result<String> {
    serde_json::to_string(state).map_err(|_| storage())
}
fn hash<T: Serialize>(input: &T) -> Result<String> {
    let bytes = serde_json::to_vec(input).map_err(|_| storage())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn id(value: &str) -> Result<()> {
    if !crm_documents::valid_id(value) {
        return Err(invalid("DOCUMENT_ID_INVALID"));
    }
    Ok(())
}
fn optional_id(value: &str) -> Result<()> {
    if value.is_empty() {
        return Ok(());
    }
    id(value)
}
fn version(value: i64) -> Result<()> {
    if value <= 0 {
        return Err(invalid("DOCUMENT_VERSION_INVALID"));
    }
    Ok(())
}
pub(super) fn page_size(size: u32) -> Result<u32> {
    match size {
        0 => Ok(10),
        1..=25 => Ok(size),
        _ => Err(invalid("DOCUMENT_PAGE_SIZE_INVALID")),
    }
}
pub(super) fn history_cursor(value: &str) -> Result<i64> {
    if value.is_empty() {
        return Ok(0);
    }
    value
        .parse::<i64>()
        .ok()
        .filter(|v| *v > 0)
        .ok_or_else(|| invalid("DOCUMENT_CURSOR_INVALID"))
}

pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub actor: &'a access::Actor,
    pub key: &'a str,
    pub trace: &'a str,
}
impl Context<'_> {
    async fn admin(&self) -> Result<i64> {
        #[derive(Deserialize)]
        struct Active {
            version: String,
        }
        if self.actor.role != "admin" {
            return Err(ConnectError::permission_denied("DOCUMENT_ADMIN_REQUIRED"));
        }
        if !(8..=120).contains(&self.key.len()) {
            return Err(invalid("DOCUMENT_IDEMPOTENCY_KEY_INVALID"));
        }
        let active = bind(
            self.db,
            "SELECT CAST(version AS TEXT) version FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1",
            &[text(&self.actor.tenant), text(&self.actor.identity)],
        )
        .map_err(|_| storage())?
        .first::<Active>(None)
        .await
        .map_err(|_| storage())?;
        active
            .ok_or_else(|| ConnectError::permission_denied("DOCUMENT_ADMIN_REQUIRED"))?
            .version
            .parse::<i64>()
            .ok()
            .filter(|version| *version > 0)
            .ok_or_else(storage)
    }
}

// Internal commit identity, separate from the signed Access principal.
// None membership is reserved for an admitted original Workflow effect.
struct MutationContext<'a> {
    db: &'a D1Database,
    tenant: &'a str,
    actor: &'a str,
    key: &'a str,
    trace: &'a str,
    member_version: Option<i64>,
}
impl Context<'_> {
    fn mutation(&self, version: i64) -> MutationContext<'_> {
        MutationContext {
            db: self.db,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
            key: self.key,
            trace: self.trace,
            member_version: Some(version),
        }
    }
}

#[derive(Deserialize)]
struct Row {
    state: String,
}
#[derive(Deserialize)]
struct Receipt {
    digest: String,
    state: String,
    resource_type: String,
    resource_id: String,
    resource_version: i64,
    original_request_id: String,
}
pub(super) struct Saved<T> {
    pub value: T,
    pub version: i64,
    pub replayed: bool,
    pub original_request_id: String,
}
async fn receipt(db: &D1Database, tenant: &str, key: &str) -> worker::Result<Option<Receipt>> {
    bind(db, "SELECT digest,state,resource_type,resource_id,resource_version,original_request_id FROM crm_document_receipts WHERE tenant=? AND key=?",
        &[text(tenant),text(key)])?.first(None).await
}
fn replay<T: DeserializeOwned>(r: Receipt, digest: &str, resource_type: &str) -> Result<Saved<T>> {
    if r.digest != digest || r.resource_type != resource_type {
        return Err(conflict("DOCUMENT_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        value: decode(&r.state)?,
        version: r.resource_version,
        replayed: true,
        original_request_id: r.original_request_id,
    })
}
async fn prior<T: DeserializeOwned>(
    ctx: &MutationContext<'_>,
    digest: &str,
    resource_type: &str,
) -> Result<Option<Saved<T>>> {
    receipt(ctx.db, ctx.tenant, ctx.key)
        .await
        .map_err(|_| storage())?
        .map(|r| replay(r, digest, resource_type))
        .transpose()
}
async fn finish<T: DeserializeOwned + PartialEq>(
    ctx: &MutationContext<'_>,
    digest: &str,
    resource_type: &str,
    expected: T,
    write: worker::Result<worker::D1Result>,
) -> Result<Saved<T>> {
    match d1_write::confirm(
        write,
        receipt(ctx.db, ctx.tenant, ctx.key),
        "DOCUMENT_VERSION_OR_SOURCE_CONFLICT",
        "DOCUMENT_COMMIT_UNCONFIRMED",
    )
    .await
    .map_err(|e| super::diagnostics::mutation_error("documents.mutate", ctx.trace, e))?
    {
        d1_write::Confirmation::Replayed(r) => replay(r, digest, resource_type),
        d1_write::Confirmation::Applied => {
            let r = d1_write::require_receipt(
                receipt(ctx.db, ctx.tenant, ctx.key),
                "DOCUMENT_COMMIT_UNCONFIRMED",
            )
            .await
            .map_err(|e| e.connect("documents.mutate", ctx.trace))?;
            let mut saved = replay(r, digest, resource_type)?;
            if saved.value != expected || saved.original_request_id != ctx.trace {
                return Err(storage());
            }
            saved.replayed = false;
            Ok(saved)
        }
    }
}

pub(super) async fn publish(
    ctx: &Context<'_>,
    template: Template,
    expected: Option<i64>,
) -> Result<Saved<Template>> {
    let actor_version = ctx.admin().await?;
    let mutation = ctx.mutation(actor_version);
    template.validate().map_err(invalid)?;
    let previous = expected.unwrap_or(0);
    if previous == 0 && template.archived {
        return Err(invalid("DOCUMENT_TEMPLATE_ARCHIVE_NEW"));
    }
    if previous.checked_add(1) != Some(template.revision) {
        return Err(invalid("DOCUMENT_TEMPLATE_VERSION_INVALID"));
    }
    let digest = hash(&("publish", &ctx.actor.identity, expected, &template))?;
    if let Some(saved) = prior(&mutation, &digest, "template").await? {
        return Ok(saved);
    }
    let state = encode(&template)?;
    let write = bind(ctx.db, concat!(
        "INSERT INTO crm_document_templates(tenant,template_id,revision,kind,state,actor,request_id,idem_key,idem_digest,created_at_ms)",
        " SELECT ?,?,?,?,?,?,?,?,?,? WHERE CAST(? AS INTEGER)=COALESCE((SELECT MAX(revision) FROM crm_document_templates WHERE tenant=? AND template_id=?),0)",
        " AND NOT EXISTS(SELECT 1 FROM crm_document_receipts WHERE tenant=? AND key=?)",
        " AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin' AND version=CAST(? AS INTEGER))",
        " AND NOT EXISTS(SELECT 1 FROM crm_document_templates WHERE tenant=? AND template_id=? AND kind<>?)"),
        &[text(&ctx.actor.tenant),text(&template.id),number(template.revision),text(template.kind.as_str()),text(&state),
        text(&ctx.actor.identity),text(ctx.trace),text(ctx.key),text(&digest),number(now()),
        number(previous),text(&ctx.actor.tenant),text(&template.id),text(&ctx.actor.tenant),text(ctx.key),
        text(&ctx.actor.tenant),text(&ctx.actor.identity),number(actor_version),text(&ctx.actor.tenant),text(&template.id),text(template.kind.as_str())])
        .map_err(|_| storage())?.run().await;
    finish(&mutation, &digest, "template", template, write).await
}
async fn template(db: &D1Database, tenant: &str, template_id: &str, rev: i64) -> Result<Template> {
    id(template_id)?;
    version(rev)?;
    let r = bind(db, "SELECT state FROM crm_document_templates WHERE tenant=? AND template_id=? AND revision=CAST(? AS INTEGER)",
        &[text(tenant),text(template_id),number(rev)])
        .map_err(|_| storage())?.first::<Row>(None).await.map_err(|_| storage())?.ok_or_else(missing)?;
    decode(&r.state)
}
pub(super) async fn get_template(
    db: &D1Database,
    tenant: &str,
    template_id: &str,
    revision: Option<i64>,
) -> Result<Template> {
    id(template_id)?;
    if let Some(rev) = revision {
        return template(db, tenant, template_id, rev).await;
    }
    let row = bind(db, "SELECT state FROM crm_document_templates WHERE tenant=? AND template_id=? ORDER BY revision DESC LIMIT 1",
        &[text(tenant),text(template_id)])
        .map_err(|_| storage())?.first::<Row>(None).await.map_err(|_| storage())?.ok_or_else(missing)?;
    decode(&row.state)
}
pub(super) async fn template_evidence(
    db: &D1Database,
    tenant: &str,
    template_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    Ok(receipt(db, tenant, key)
        .await
        .map_err(|_| storage())?
        .filter(|r| r.resource_type == "template" && r.resource_id == template_id)
        .map(|r| (r.resource_version, r.original_request_id)))
}
pub(super) async fn templates(
    db: &D1Database,
    tenant: &str,
    kind: Option<Kind>,
    cursor: &str,
    size: u32,
    latest_only: bool,
) -> Result<Vec<Template>> {
    page_size(size)?;
    if !cursor.is_empty() {
        let (key, rev) = cursor
            .split_once('/')
            .ok_or_else(|| invalid("DOCUMENT_CURSOR_INVALID"))?;
        id(key)?;
        if rev.len() != 20 || rev.parse::<i64>().ok().is_none_or(|r| r <= 0) {
            return Err(invalid("DOCUMENT_CURSOR_INVALID"));
        }
    }
    let filter = kind.map(Kind::as_str).unwrap_or("");
    let rows = bind(
        db,
        concat!(
            "SELECT t.state FROM crm_document_templates t WHERE t.tenant=? AND (?='' OR t.kind=?)",
            " AND (?='0' OR NOT EXISTS(SELECT 1 FROM crm_document_templates n WHERE n.tenant=t.tenant AND n.template_id=t.template_id AND n.revision>t.revision))",
            " AND template_id||'/'||printf('%020d',revision)>?",
            " ORDER BY template_id||'/'||printf('%020d',revision) LIMIT CAST(? AS INTEGER)"
        ),
        &[
            text(tenant),
            text(filter),
            text(filter),
            text(if latest_only { "1" } else { "0" }),
            text(cursor),
            number(i64::from(size) + 1),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Row>()
    .map_err(|_| storage())?;
    rows.into_iter().map(|r| decode(&r.state)).collect()
}

fn minor(v: &str) -> Result<i64> {
    v.parse().map_err(|_| storage())
}
fn quantity(micros: i64) -> String {
    let whole = micros / 1_000_000;
    let rest = micros % 1_000_000;
    if rest == 0 {
        whole.to_string()
    } else {
        format!("{whole}.{rest:06}")
            .trim_end_matches('0')
            .to_owned()
    }
}
fn projection(
    source: SourceRef,
    buyer: PartyDetails,
    calculation: QuoteCalculation,
    terms: String,
) -> Result<Facts> {
    calculation.verify().map_err(|_| storage())?;
    let mut lines = Vec::with_capacity(calculation.lines.len());
    for line in &calculation.lines {
        let gross = line.price.exact_total().map_err(|_| storage())?;
        let charges = line.charges.iter().try_fold(0_i64, |sum, c| {
            let amount = c
                .exact_amount(&calculation.currency_code)
                .map_err(|_| storage())?;
            sum.checked_add(amount).ok_or_else(storage)
        })?;
        let net = minor(&line.net_minor)?;
        let mut details = Vec::new();
        if let Some(configuration) = &line.price.configuration {
            for option in &configuration.selected_options {
                details.push(format!("{}: {}", option.group_label, option.option_label));
            }
            if !configuration.selected_bundle_ids.is_empty() {
                details.push(format!(
                    "Комплектация: {}",
                    configuration.selected_bundle_ids.join(", ")
                ));
            }
        }
        for charge in &line.charges {
            let category = match charge.kind {
                crm_sales::quotes::QuoteChargeKind::Tax => "Налог",
                crm_sales::quotes::QuoteChargeKind::Fee => "Сбор",
            };
            details.push(format!(
                "{category}: {} — {} {}",
                charge.label,
                crm_documents::format_minor(
                    charge
                        .exact_amount(&calculation.currency_code)
                        .map_err(|_| storage())?,
                    calculation.currency_precision
                ),
                calculation.currency_code
            ));
        }
        lines.push(Line {
            details: details.join("\n"),
            name: format!("{} ({})", line.price.item_name, line.price.unit),
            quantity: quantity(line.price.quantity_micros),
            unit_minor: minor(&line.price.unit_minor)?,
            gross_minor: gross,
            discount_minor: minor(&line.discount_minor)?,
            charges_minor: charges,
            total_minor: net.checked_add(charges).ok_or_else(storage)?,
        });
    }
    Ok(Facts {
        source,
        buyer,
        currency: calculation.currency_code,
        precision: calculation.currency_precision,
        gross_minor: minor(&calculation.gross_minor)?,
        discount_minor: minor(&calculation.discount_minor)?,
        charges_minor: minor(&calculation.charges_minor)?,
        total_minor: minor(&calculation.net_minor)?,
        lines,
        source_terms: terms,
    })
}

// Use the current owner event, pin its version, and never trust caller money
// or a caller-selected account. Source CAS is repeated in the D1 guard.
async fn source(
    db: &D1Database,
    tenant: &str,
    kind: Kind,
    reference: SourceRef,
    mut buyer: PartyDetails,
) -> Result<Facts> {
    id(&reference.id)?;
    id(&reference.account_id)?;
    version(reference.version)?;
    if reference.kind != kind.source_kind() {
        return Err(invalid("DOCUMENT_SOURCE_KIND_INVALID"));
    }
    let (calculation, account_id, terms) = match kind {
        Kind::Proposal => {
            let row = sales_quotes::get(db, tenant, &reference.id, None)
                .await
                .map_err(|_| storage())?
                .ok_or_else(missing)?;
            if row.version != reference.version
                || !matches!(row.status, QuoteStatus::Approved | QuoteStatus::Accepted)
            {
                return Err(conflict("DOCUMENT_QUOTE_NOT_ELIGIBLE"));
            }
            let quote = row.revision_snapshot().map_err(|_| storage())?;
            if row.status != QuoteStatus::Accepted && quote.expires_at_unix_nanos <= now_nanos() {
                return Err(conflict("DOCUMENT_QUOTE_EXPIRED"));
            }
            let account_id = quote
                .calculation
                .lines
                .first()
                .and_then(|l| l.price.customer_account_id.clone());
            let terms = format!(
                "Предложение {}, редакция {}. Срок действия: {} (UTC).",
                quote.quote_id,
                quote.revision,
                crm_documents::utc_date(quote.expires_at_unix_nanos)
            );
            (quote.calculation, account_id, terms)
        }
        Kind::Order | Kind::PaymentRequest | Kind::FulfillmentAct => {
            let order = orders::get(db, tenant, &reference.id)
                .await
                .map_err(|_| storage())?
                .ok_or_else(missing)?;
            if order.version != reference.version
                || !matches!(
                    order.status,
                    crm_orders::OrderStatus::Confirmed | crm_orders::OrderStatus::Fulfilled
                )
            {
                return Err(conflict("DOCUMENT_ORDER_NOT_ELIGIBLE"));
            }
            order.quote.validate().map_err(|_| storage())?;
            let terms = format!(
                "Заказ {}, версия {}.{}{}",
                order.order_id,
                order.version,
                order
                    .customer_reference
                    .as_deref()
                    .map(|v| format!(" Номер заказа клиента: {v}."))
                    .unwrap_or_default(),
                order
                    .requested_delivery_at_unix_nanos
                    .map(|v| format!(
                        " Запрошенная дата поставки: {} (UTC).",
                        crm_documents::utc_date(v)
                    ))
                    .unwrap_or_default()
            );
            let terms = if kind == Kind::FulfillmentAct {
                use crm_orders::{OperationKind, OperationOutcome, OperationStatus, OrderStatus};
                if order.status != OrderStatus::Fulfilled {
                    return Err(conflict("DOCUMENT_FULFILLMENT_REQUIRED"));
                }
                let op = order
                    .operations
                    .iter()
                    .rev()
                    .find(|o| {
                        o.kind == OperationKind::Fulfillment
                            && o.status == OperationStatus::Acknowledged
                            && o.outcome == Some(OperationOutcome::Accepted)
                    })
                    .ok_or_else(|| conflict("DOCUMENT_FULFILLMENT_REQUIRED"))?;
                let at = op.outcome_at_unix_nanos.ok_or_else(storage)?;
                let origin = op.outcome_source.as_deref().ok_or_else(storage)?;
                let evidence = op.outcome_reference.as_deref().ok_or_else(storage)?;
                format!(
                    "{terms}\nИсполнение зарегистрировано в CRM оператором: {} (UTC). Операция: {}. Источник (указан оператором): {}. Подтверждение (указано оператором): {}. CRM не проверяет внешний источник и не подтверждает независимую приёмку покупателем.",
                    crm_documents::utc_date(at),
                    op.operation_id,
                    origin,
                    evidence
                )
            } else {
                terms
            };
            (order.quote.quote.calculation, order.account_id, terms)
        }
        Kind::Contract | Kind::ContractAddendum => {
            let contract = contracts::get(db, tenant, &reference.id)
                .await
                .map_err(|_| storage())?
                .ok_or_else(missing)?;
            if contract.version != reference.version || contract.termination.is_some() {
                return Err(conflict("DOCUMENT_CONTRACT_NOT_ELIGIBLE"));
            }
            contract.source.quote.validate().map_err(|_| storage())?;
            let t = contract.latest_terms().map_err(|_| storage())?;
            let terms = format!(
                "Договор {}, версия {}. Действует с {} по {} (UTC).\n{}\n{}",
                contract.contract_id,
                contract.version,
                crm_documents::utc_date(t.effective_from),
                crm_documents::utc_date(t.expires_at),
                t.terms,
                t.obligations.join("\n")
            );
            let terms = match &t.renewal_reference {
                Some(value) => format!("{terms}\nПродление: {value}"),
                None => terms,
            };
            let terms = if kind == Kind::ContractAddendum {
                if contract.execution.is_none() || contract.revisions.len() < 2 {
                    return Err(conflict("DOCUMENT_AMENDMENT_REQUIRED"));
                }
                let latest = contract.revisions.last().ok_or_else(storage)?;
                if latest.version != contract.version {
                    return Err(conflict("DOCUMENT_AMENDMENT_REQUIRED"));
                }
                let previous = &contract.revisions[contract.revisions.len() - 2];
                format!(
                    "Изменение условий договора {}, редакция {} → {}. Причина: {}.\nПредыдущие условия ({}–{} UTC):\n{}\n{}\n{}\nНовые условия:\n{terms}",
                    contract.contract_id,
                    previous.version,
                    latest.version,
                    latest.reason,
                    crm_documents::utc_date(previous.terms.effective_from),
                    crm_documents::utc_date(previous.terms.expires_at),
                    previous.terms.terms,
                    previous.terms.obligations.join("\n"),
                    previous.terms.renewal_reference.as_deref().unwrap_or("")
                )
            } else {
                terms
            };
            (
                contract.source.quote.quote.calculation,
                contract.source.account_id,
                terms,
            )
        }
    };
    if account_id.as_deref() != Some(reference.account_id.as_str())
        || calculation
            .lines
            .iter()
            .any(|l| l.price.customer_account_id.as_deref() != Some(reference.account_id.as_str()))
    {
        return Err(missing());
    }
    let account = accounts::load(db, tenant, &reference.account_id)
        .await
        .map_err(|_| storage())?
        .ok_or_else(missing)?;
    if account.status() != crm_customer_accounts::AccountStatus::Active {
        return Err(conflict("DOCUMENT_ACCOUNT_INACTIVE"));
    }
    if !buyer.name.is_empty() && buyer.name != account.name() {
        return Err(conflict("DOCUMENT_BUYER_NAME_MISMATCH"));
    }
    buyer.name = account.name().to_owned();
    projection(reference, buyer, calculation, terms)
}

pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    rev: Option<i64>,
) -> Result<Document> {
    id(document_id)?;
    if let Some(v) = rev {
        version(v)?;
    }
    let row = bind(db, "SELECT state FROM crm_document_events WHERE tenant=? AND document_id=? AND (CAST(? AS INTEGER)=0 OR version=CAST(? AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(document_id),number(rev.unwrap_or(0)),number(rev.unwrap_or(0))])
        .map_err(|_| storage())?.first::<Row>(None).await.map_err(|_| storage())?.ok_or_else(missing)?;
    decode(&row.state)
}
pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    Ok(receipt(db, tenant, key)
        .await
        .map_err(|_| storage())?
        .filter(|r| r.resource_type == "document" && r.resource_id == document_id)
        .map(|r| (r.resource_version, r.original_request_id)))
}

#[derive(Serialize)]
pub(super) struct Create {
    pub id: String,
    pub template_id: String,
    pub template_revision: i64,
    pub source: SourceRef,
    pub buyer: PartyDetails,
    pub note: String,
    pub replaces_id: Option<String>,
}
pub(super) async fn create(ctx: &Context<'_>, input: Create) -> Result<Saved<Document>> {
    let actor_version = ctx.admin().await?;
    let mutation = ctx.mutation(actor_version);
    let digest = hash(&("create", &ctx.actor.identity, &input))?;
    if let Some(saved) = prior(&mutation, &digest, "document").await? {
        return Ok(saved);
    }
    let draft = prepare_create(ctx.db, &ctx.actor.tenant, input).await?;
    append(&mutation, draft, 0, "create", &digest).await
}

// The original owner resolves and validates a draft without persisting it.
// Workflow publication/preview can reuse this exact preparation.
async fn prepare_create(db: &D1Database, tenant: &str, input: Create) -> Result<Document> {
    let template = template(db, tenant, &input.template_id, input.template_revision).await?;
    prepare_draft(db, tenant, input, template).await
}

async fn prepare_draft(
    db: &D1Database,
    tenant: &str,
    input: Create,
    template: Template,
) -> Result<Document> {
    let facts = source(db, tenant, template.kind, input.source, input.buyer).await?;
    let draft = Document::draft(input.id, template, facts, input.note, input.replaces_id)
        .map_err(invalid)?;
    if let Some(replaces_id) = &draft.replaces_id {
        let old = get(db, tenant, replaces_id, None).await?;
        if old.status != Status::Void
            || old.template.kind != draft.template.kind
            || old.facts.source.id != draft.facts.source.id
            || old.facts.source.account_id != draft.facts.source.account_id
        {
            return Err(conflict("DOCUMENT_REPLACEMENT_INVALID"));
        }
    }
    Ok(draft)
}

async fn automation_draft(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    target: &crm_activities::automation::CreateDocumentAction,
) -> Result<Document> {
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let template = template(db, tenant, &target.template_id, target.template_revision).await?;
    let latest = get_template(db, tenant, &target.template_id, None).await?;
    if latest.archived {
        return Err(conflict("DOCUMENT_TEMPLATE_ARCHIVED"));
    }
    let input = Create {
        id: document_id.to_owned(),
        template_id: target.template_id.clone(),
        template_revision: target.template_revision,
        source: SourceRef {
            kind: template.kind.source_kind(),
            id: target.source_id.clone(),
            version: target.source_version,
            account_id: target.account_id.clone(),
        },
        buyer: PartyDetails {
            name: String::new(),
            address: String::new(),
            registration: String::new(),
            payment_details: String::new(),
        },
        note: String::new(),
        replaces_id: None,
    };
    prepare_draft(db, tenant, input, template).await
}

pub(super) async fn validate_automation_target(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::CreateDocumentAction,
) -> Result<()> {
    automation_draft(db, tenant, "automation-preview", target).await?;
    Ok(())
}

fn workflow_denied() -> ConnectError {
    ConnectError::permission_denied("DOCUMENT_AUTOMATION_NOT_ADMITTED")
}

fn workflow_context<'a>(
    db: &'a D1Database,
    tenant: &'a str,
    key: &'a str,
    trace: &'a str,
) -> MutationContext<'a> {
    MutationContext {
        db,
        tenant,
        actor: super::activity_automation::AUTOMATION_ACTOR,
        key,
        trace,
        member_version: None,
    }
}

async fn workflow_intent<T: DeserializeOwned>(
    ctx: &MutationContext<'_>,
    kind: &str,
) -> Result<T> {
    #[derive(Deserialize)]
    struct Pinned {
        intent_json: String,
    }
    let pinned = bind(
        ctx.db,
        "SELECT intent_json FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=? AND action_kind=? AND capability_version=2",
        &[text(ctx.tenant), text(ctx.key), text(kind)],
    )
    .map_err(|_| storage())?
    .first::<Pinned>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(workflow_denied)?;
    decode(&pinned.intent_json)
}

async fn require_workflow_admission(ctx: &MutationContext<'_>, kind: &str) -> Result<()> {
    #[derive(Deserialize)]
    struct Admission {
        admitted: i32,
    }
    let row = bind(
        ctx.db,
        "SELECT 1 admitted FROM crm_activity_automation_live_owner_admission WHERE tenant=? AND effect_key=? AND actor=? AND request_id=? AND action_kind=? AND source_schedule_millis>0",
        &[text(ctx.tenant), text(ctx.key), text(ctx.actor), text(ctx.trace), text(kind)],
    )
    .map_err(|_| storage())?
    .first::<Admission>(None)
    .await
    .map_err(|_| storage())?;
    if row.is_none_or(|value| value.admitted != 1) {
        return Err(workflow_denied());
    }
    Ok(())
}

pub(super) async fn create_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<Saved<Document>> {
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        create_document: crm_activities::automation::CreateDocumentAction,
    }
    let ctx = workflow_context(db, tenant, key, trace);
    let intent: Intent = workflow_intent(&ctx, "create_document").await?;
    let target = intent.create_document;
    if intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != target.account_id
    {
        return Err(workflow_denied());
    }
    let digest = hash(&("workflow_create", &target))?;
    if let Some(saved) = prior(&ctx, &digest, "document").await? {
        return Ok(saved);
    }
    require_workflow_admission(&ctx, "create_document").await?;
    let draft = automation_draft(db, tenant, key, &target).await?;
    append(&ctx, draft, 0, "create", &digest).await
}

#[derive(Serialize)]
pub(super) enum Change {
    Edit {
        note: String,
        source_version: Option<i64>,
        template_id: Option<String>,
        template_revision: Option<i64>,
        buyer: Option<PartyDetails>,
    },
    Issue,
    Void(String),
    Cancel(String),
}
pub(super) async fn change(
    ctx: &Context<'_>,
    document_id: &str,
    expected: i64,
    action: Change,
) -> Result<Saved<Document>> {
    let actor_version = ctx.admin().await?;
    let mutation = ctx.mutation(actor_version);
    id(document_id)?;
    version(expected)?;
    // Preserve the digest of already committed note-only edits from 0065.
    let digest = match &action {
        Change::Edit {
            note,
            source_version: None,
            template_id: None,
            template_revision: None,
            buyer: None,
        } => hash(&(
            &ctx.actor.identity,
            document_id,
            expected,
            serde_json::json!({"Edit": note}),
        ))?,
        _ => hash(&(&ctx.actor.identity, document_id, expected, &action))?,
    };
    if let Some(saved) = prior(&mutation, &digest, "document").await? {
        return Ok(saved);
    }
    let current = get(ctx.db, &ctx.actor.tenant, document_id, None).await?;
    if current.version != expected {
        return Err(conflict("DOCUMENT_VERSION_CONFLICT"));
    }
    let (next, label) = prepare_change(ctx.db, &ctx.actor.tenant, current, action).await?;
    append(&mutation, next, expected, label, &digest).await
}

async fn prepare_change(
    db: &D1Database,
    tenant: &str,
    current: Document,
    action: Change,
) -> Result<(Document, &'static str)> {
    let next = match action {
        Change::Edit {
            note,
            source_version,
            template_id,
            template_revision,
            buyer,
        } => {
            if current.status != Status::Draft {
                return Err(invalid("DOCUMENT_IMMUTABLE"));
            }
            let template = match (template_id, template_revision) {
                (None, None) => current.template.clone(),
                (Some(id), Some(revision)) => {
                    template(db, tenant, &id, revision).await?
                }
                _ => return Err(invalid("DOCUMENT_TEMPLATE_VERSION_REQUIRED")),
            };
            let mut reference = current.facts.source.clone();
            if let Some(version) = source_version {
                reference.version = version;
            }
            let buyer = buyer.unwrap_or_else(|| current.facts.buyer.clone());
            let facts = source(db, tenant, template.kind, reference, buyer).await?;
            (
                current.revise(template, facts, note).map_err(invalid)?,
                "edit",
            )
        }
        Change::Void(reason) => (current.void(reason).map_err(invalid)?, "void"),
        Change::Cancel(reason) => (current.cancel(reason).map_err(invalid)?, "cancel"),
        Change::Issue => {
            if current.status != Status::Draft {
                return Err(invalid("DOCUMENT_ISSUE_DENIED"));
            }
            // Validate current owner version and state. Do not replace the
            // original draft's captured buyer/template/price information.
            source(
                db,
                tenant,
                current.template.kind,
                current.facts.source.clone(),
                current.facts.buyer.clone(),
            )
            .await?;
            // A changed customer name or commercial source requires a new
            // draft; never silently replace the reviewed document facts.
            #[derive(Deserialize)]
            struct Count {
                maximum: i64,
            }
            let maximum = bind(db,"SELECT COALESCE(MAX(sequence),0) maximum FROM crm_document_events WHERE tenant=? AND action='issue'",
                &[text(tenant)]).map_err(|_| storage())?.first::<Count>(None).await.map_err(|_| storage())?.ok_or_else(storage)?.maximum;
            let seq = maximum
                .checked_add(1)
                .ok_or_else(|| conflict("DOCUMENT_SEQUENCE_OVERFLOW"))?;
            (current.issue(seq, now()).map_err(invalid)?, "issue")
        }
    };
    Ok(next)
}
fn automation_change(
    kind: TaskActionKind,
    reason: &str,
) -> Result<(&'static str, Change)> {
    match kind {
        TaskActionKind::IssueDocument => Ok(("issue_document", Change::Issue)),
        TaskActionKind::CancelDocumentDraft => {
            Ok(("cancel_document_draft", Change::Cancel(reason.to_owned())))
        }
        TaskActionKind::VoidDocument => Ok(("void_document", Change::Void(reason.to_owned()))),
        _ => Err(invalid("DOCUMENT_AUTOMATION_CHANGE_INVALID")),
    }
}

async fn original_document_for_change(
    db: &D1Database,
    tenant: &str,
    kind: TaskActionKind,
    target: &ChangeDocumentAction,
) -> Result<Document> {
    target
        .validate(kind)
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let current = get(db, tenant, &target.document_id, None).await?;
    if current.version != target.document_version
        || current.facts.source.account_id != target.account_id
    {
        return Err(conflict("DOCUMENT_AUTOMATION_TARGET_CHANGED"));
    }
    // Both the receipt and immutable event must identify the exact current
    // revision. Compensation never applies to a later edited/reissued state.
    #[derive(Deserialize)]
    struct Original {
        action: String,
        state: String,
    }
    let original = bind(
        db,
        "SELECT e.action,e.state FROM crm_document_receipts r JOIN crm_document_events e ON e.tenant=r.tenant AND e.document_id=r.resource_id AND e.version=r.resource_version AND e.request_id=r.original_request_id AND e.idem_key=r.key AND e.idem_digest=r.digest AND e.state=r.state WHERE r.tenant=? AND r.key=? AND r.resource_type='document' AND r.resource_id=? AND r.resource_version=CAST(? AS INTEGER)",
        &[text(tenant),text(&target.original_receipt_key),text(&target.document_id),number(target.document_version)],
    )
    .map_err(|_| storage())?
    .first::<Original>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(|| conflict("DOCUMENT_AUTOMATION_ORIGINAL_RECEIPT_REQUIRED"))?;
    let compatible = match kind {
        TaskActionKind::IssueDocument => {
            current.status == Status::Draft && matches!(original.action.as_str(), "create" | "edit")
        }
        TaskActionKind::CancelDocumentDraft => {
            current.status == Status::Draft && original.action == "create"
        }
        TaskActionKind::VoidDocument => {
            current.status == Status::Issued && original.action == "issue"
        }
        _ => false,
    };
    if !compatible || decode::<Document>(&original.state)? != current {
        return Err(conflict("DOCUMENT_AUTOMATION_ORIGINAL_ACTION_CHANGED"));
    }
    Ok(current)
}

pub(super) async fn validate_automation_change(
    db: &D1Database,
    tenant: &str,
    kind: TaskActionKind,
    target: &ChangeDocumentAction,
) -> Result<()> {
    let current = original_document_for_change(db, tenant, kind, target).await?;
    let (_, action) = automation_change(kind, &target.reason)?;
    prepare_change(db, tenant, current, action).await?;
    Ok(())
}

pub(super) async fn change_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
    kind: TaskActionKind,
) -> Result<Saved<Document>> {
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        change_document: ChangeDocumentAction,
    }
    let ctx = workflow_context(db, tenant, key, trace);
    let (kind_name, _) = automation_change(kind, "")?;
    let intent: Intent = workflow_intent(&ctx, kind_name).await?;
    let target = intent.change_document;
    target
        .validate(kind)
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    if intent.resource_id != target.document_id
        || intent.resource_id == key
        || intent.expected_resource_version != target.document_version
        || intent.account_id != target.account_id
    {
        return Err(workflow_denied());
    }
    let digest = hash(&("workflow_change", kind, &target))?;
    if let Some(saved) = prior(&ctx, &digest, "document").await? {
        return Ok(saved);
    }
    require_workflow_admission(&ctx, kind_name).await?;
    let current = original_document_for_change(db, tenant, kind, &target).await?;
    let (_, action) = automation_change(kind, &target.reason)?;
    let (next, label) = prepare_change(db, tenant, current, action).await?;
    append(&ctx, next, target.document_version, label, &digest).await
}

async fn append(
    ctx: &MutationContext<'_>,
    next: Document,
    expected: i64,
    action: &str,
    digest: &str,
) -> Result<Saved<Document>> {
    if matches!(action, "create" | "edit" | "issue") {
        let latest = get_template(ctx.db, ctx.tenant, &next.template.id, None).await?;
        if next.template.archived || latest.archived {
            return Err(conflict("DOCUMENT_TEMPLATE_ARCHIVED"));
        }
    }
    let state = encode(&next)?;
    // Bound serialized snapshots below D1's row limit even after HTML escaping.
    if state.len() > 750_000 {
        return Err(invalid("DOCUMENT_SNAPSHOT_TOO_LARGE"));
    }
    let tenant = ctx.tenant;
    let sequence = next.sequence.map(number).unwrap_or(JsValue::NULL);
    let write = bind(ctx.db,concat!(
        "INSERT INTO crm_document_events(tenant,document_id,version,kind,status,account_id,source_id,source_version,template_id,template_revision,action,sequence,number,replaces_id,state,actor,request_id,idem_key,idem_digest,created_at_ms)",
        " SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE CAST(? AS INTEGER)=COALESCE((SELECT MAX(version) FROM crm_document_events WHERE tenant=? AND document_id=?),0)",
        " AND NOT EXISTS(SELECT 1 FROM crm_document_receipts WHERE tenant=? AND key=?)",
        " AND (EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin' AND version=CAST(? AS INTEGER) AND email<>'service:crm-automation')",
        " OR EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission l WHERE l.tenant=? AND l.effect_key=? AND l.actor=? AND l.request_id=? AND l.action_kind IN ('create_document','issue_document','cancel_document_draft','void_document') AND l.source_schedule_millis>0))",
        " AND (? NOT IN ('create','edit','issue') OR (EXISTS(SELECT 1 FROM crm_document_current_sources WHERE tenant=? AND source_kind=? AND source_id=? AND source_version=CAST(? AS INTEGER) AND account_id=?)",
        " AND EXISTS(SELECT 1 FROM crm_account_records WHERE tenant=? AND id=? AND json_extract(state,'$.status')='active' AND json_extract(state,'$.name')=?)))",
        " AND (? NOT IN ('create','edit','issue') OR COALESCE((SELECT json_extract(t.state,'$.archived') FROM crm_document_templates t WHERE t.tenant=? AND t.template_id=? ORDER BY t.revision DESC LIMIT 1),0)=0)",
        " AND (?<>'issue' OR COALESCE((SELECT document_id FROM crm_document_heads WHERE tenant=? AND kind=? AND source_id=? AND status='void'",
        " AND (? IN ('payment_request','fulfillment_act') OR source_version=CAST(? AS INTEGER)) ORDER BY sequence DESC LIMIT 1),?) IS ?)",
        " AND (?<>'issue' OR (CAST(? AS INTEGER)=COALESCE((SELECT MAX(sequence) FROM crm_document_events WHERE tenant=? AND action='issue'),0)+1",
        " AND NOT EXISTS(SELECT 1 FROM crm_document_heads WHERE tenant=? AND kind=? AND source_id=? AND status='issued' AND (? IN ('payment_request','fulfillment_act') OR source_version=CAST(? AS INTEGER)))))",
        " AND (?<>'create' OR ? IS NULL OR NOT EXISTS(SELECT 1 FROM crm_document_heads WHERE tenant=? AND replaces_id=? AND status<>'cancelled'))"),
        &[text(tenant),text(&next.id),number(next.version),text(next.template.kind.as_str()),text(next.status.as_str()),
        text(&next.facts.source.account_id),text(&next.facts.source.id),number(next.facts.source.version),text(&next.template.id),number(next.template.revision),
        text(action),sequence.clone(),optional(next.number.as_deref()),optional(next.replaces_id.as_deref()),text(&state),
        text(ctx.actor),text(ctx.trace),text(ctx.key),text(digest),number(now()),number(expected),text(tenant),text(&next.id),
        text(tenant),text(ctx.key),text(tenant),text(ctx.actor),ctx.member_version.map_or(JsValue::NULL,number),
        text(tenant),text(ctx.key),text(ctx.actor),text(ctx.trace),
        text(action),text(tenant),text(next.facts.source.kind.as_str()),text(&next.facts.source.id),number(next.facts.source.version),text(&next.facts.source.account_id),
        text(tenant),text(&next.facts.source.account_id),text(&next.facts.buyer.name),
        text(action),text(tenant),text(&next.template.id),
        text(action),text(tenant),text(next.template.kind.as_str()),text(&next.facts.source.id),text(next.template.kind.as_str()),number(next.facts.source.version),
        optional(next.replaces_id.as_deref()),optional(next.replaces_id.as_deref()),
        text(action),sequence,text(tenant),text(tenant),
        text(next.template.kind.as_str()),text(&next.facts.source.id),text(next.template.kind.as_str()),number(next.facts.source.version),
        text(action),optional(next.replaces_id.as_deref()),text(tenant),optional(next.replaces_id.as_deref())])
        .map_err(|_| storage())?.run().await;
    finish(ctx, digest, "document", next, write).await
}
pub(super) struct Filter<'a> {
    pub account: &'a str,
    pub attachment_deal: Option<&'a str>,
    pub kind: Option<Kind>,
    pub status: Option<Status>,
    pub source: &'a str,
    pub number_query: &'a str,
    pub discovery_query: &'a str,
    pub request_id: &'a str,
    pub issued_from: Option<i64>,
    pub issued_until: Option<i64>,
    pub newest_first: bool,
    pub replaces_document_id: &'a str,
    pub exclude_cancelled: bool,
    pub cursor: &'a str,
    pub size: u32,
}
pub(super) fn document_cursor(doc: &Document, newest_first: bool) -> String {
    if newest_first {
        format!("{:020}/{}", doc.issued_at_ms.unwrap_or(0), doc.id)
    } else {
        doc.id.clone()
    }
}
pub(super) async fn list(db: &D1Database, tenant: &str, f: Filter<'_>) -> Result<Vec<Document>> {
    optional_id(f.account)?;
    if let Some(deal) = f.attachment_deal {
        id(f.account)?;
        optional_id(deal)?;
    }
    optional_id(f.source)?;
    optional_id(f.replaces_document_id)?;
    page_size(f.size)?;
    if f.number_query.len() > 80 || f.number_query.chars().any(char::is_control) {
        return Err(invalid("DOCUMENT_NUMBER_QUERY_INVALID"));
    }
    if f.discovery_query.chars().count() > 200 || f.discovery_query.chars().any(char::is_control) {
        return Err(invalid("DOCUMENT_DISCOVERY_QUERY_INVALID"));
    }
    if f.issued_from.is_some_and(|v| v <= 0)
        || f.issued_until.is_some_and(|v| v <= 0)
        || matches!((f.issued_from, f.issued_until), (Some(a), Some(b)) if a >= b)
    {
        return Err(invalid("DOCUMENT_ISSUE_DATE_RANGE_INVALID"));
    }
    let (cursor_date, cursor_id) = if f.newest_first {
        if f.cursor.is_empty() {
            (i64::MAX, "")
        } else {
            let (date, key) = f
                .cursor
                .split_once('/')
                .ok_or_else(|| invalid("DOCUMENT_CURSOR_INVALID"))?;
            id(key)?;
            let date_value = date
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0 && date.len() == 20)
                .ok_or_else(|| invalid("DOCUMENT_CURSOR_INVALID"))?;
            (date_value, key)
        }
    } else {
        optional_id(f.cursor)?;
        (0, f.cursor)
    };
    let kind = f.kind.map(Kind::as_str).unwrap_or("");
    let status = f.status.map(Status::as_str).unwrap_or("");
    let sort = if f.newest_first { "1" } else { "0" };
    let result = bind(db,concat!(
        "SELECT state FROM (SELECT h.*, COALESCE(CAST(json_extract(h.state,'$.issued_at_ms') AS INTEGER),0) issue_ms FROM crm_document_heads h WHERE tenant=?) d",
        " WHERE ((?='0' AND document_id>?) OR (?='1' AND (issue_ms<CAST(? AS INTEGER) OR (issue_ms=CAST(? AS INTEGER) AND document_id>?))))",
        " AND (?='' OR account_id=?) AND (?='' OR kind=?) AND (?='' OR status=?) AND (?='' OR source_id=?)",
        " AND (?='0' OR (status='issued' AND EXISTS(SELECT 1 FROM crm_activity_document_sources a WHERE a.tenant=d.tenant AND a.account_id=d.account_id AND a.document_id=d.document_id AND a.version=d.version AND (?='' OR a.deal_id=?)) AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=d.tenant AND p.document_id=d.document_id AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=CAST(? AS INTEGER)))))",
        " AND (?='' OR replaces_id=?) AND (?='0' OR status<>'cancelled')",
        " AND (?='' OR instr(lower(COALESCE(number,'')),lower(?))>0)",
        " AND (?='' OR instr(lower(COALESCE(number,'')),lower(?))>0 OR instr(lower(document_id),lower(?))>0 OR instr(lower(json_extract(state,'$.template.title')),lower(?))>0 OR (status IN ('issued','void') AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=d.tenant AND p.document_id=d.document_id AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=CAST(? AS INTEGER))) AND instr(lower(COALESCE(json_extract(state,'$.issued_html'),'')),lower(?))>0))",
        " AND (CAST(? AS INTEGER)=0 OR issue_ms>=CAST(? AS INTEGER)) AND (CAST(? AS INTEGER)=0 OR (issue_ms>0 AND issue_ms<CAST(? AS INTEGER)))",
        " ORDER BY CASE WHEN ?='1' THEN issue_ms ELSE 0 END DESC, document_id LIMIT CAST(? AS INTEGER)"),
        &[text(tenant),text(sort),text(cursor_id),text(sort),number(cursor_date),number(cursor_date),text(cursor_id),
        text(f.account),text(f.account),text(kind),text(kind),text(status),text(status),text(f.source),text(f.source),
        text(if f.attachment_deal.is_some() {"1"} else {"0"}),text(f.attachment_deal.unwrap_or("")),text(f.attachment_deal.unwrap_or("")),number(now()),
        text(f.replaces_document_id),text(f.replaces_document_id),text(if f.exclude_cancelled {"1"} else {"0"}),text(f.number_query),text(f.number_query),text(f.discovery_query),text(f.discovery_query),text(f.discovery_query),text(f.discovery_query),number(now()),text(f.discovery_query),number(f.issued_from.unwrap_or(0)),number(f.issued_from.unwrap_or(0)),
        number(f.issued_until.unwrap_or(0)),number(f.issued_until.unwrap_or(0)),text(sort),number(i64::from(f.size)+1)])
        .map_err(|_| storage())?.all().await.map_err(|_| storage())?;
    let rows = result.results::<Row>().map_err(|_| storage())?;
    if !f.discovery_query.is_empty() {
        super::diagnostics::search_read("ListDocuments", f.request_id, f.size, rows.len(), &result);
    }
    rows.into_iter().map(|r| decode(&r.state)).collect()
}
#[derive(Deserialize)]
pub(super) struct HistoryRow {
    pub state: String,
    pub action: String,
    pub actor: String,
    pub request_id: String,
    pub created_at_ms: i64,
    pub version: i64,
}
pub(super) async fn history(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    cursor: i64,
    size: u32,
) -> Result<Vec<HistoryRow>> {
    id(document_id)?;
    page_size(size)?;
    bind(db, "SELECT state,action,actor,request_id,created_at_ms,version FROM crm_document_events WHERE tenant=? AND document_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT CAST(? AS INTEGER)",
        &[text(tenant),text(document_id),number(cursor),number(i64::from(size)+1)])
        .map_err(|_| storage())?.all().await.map_err(|_| storage())?.results::<HistoryRow>().map_err(|_| storage())
}
pub(super) fn history_document(row: &HistoryRow) -> Result<Document> {
    decode(&row.state)
}
pub(super) struct Download {
    pub filename: String,
    pub content: Vec<u8>,
    pub digest: String,
    pub current_status: Status,
}
pub(super) async fn download(
    db: &D1Database,
    tenant: &str,
    document_id: &str,
    version: i64,
) -> Result<Download> {
    id(document_id)?;
    self::version(version)?;
    #[derive(Deserialize)]
    struct Artifact {
        state: String,
        current_status: Status,
    }
    let row = bind(db, "SELECT d.state,h.status current_status FROM crm_document_events d JOIN crm_document_heads h ON h.tenant=d.tenant AND h.document_id=d.document_id WHERE d.tenant=? AND d.document_id=? AND d.version=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=d.tenant AND p.document_id=d.document_id AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=CAST(? AS INTEGER)))",
        &[text(tenant),text(document_id),number(version),number(now())])
        .map_err(|_| storage())?.first::<Artifact>(None).await.map_err(|_| storage())?.ok_or_else(missing)?;
    file_from_document(decode(&row.state)?, row.current_status)
}

/// Resolve only issued immutable artifacts belonging to the exact original
/// Account and, when selected, Deal. The same relation fences Interaction
/// creation at commit; download retains the original artifact policy owner.
pub(super) async fn interaction_attachment(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    deal_id: Option<&str>,
    document_id: &str,
    revision: i64,
) -> Result<Download> {
    id(document_id)?;
    version(revision)?;
    let found = bind(
        db,
        "SELECT document_id FROM crm_activity_document_sources WHERE tenant=? AND account_id=? AND document_id=? AND version=CAST(? AS INTEGER) AND (? IS NULL OR deal_id=?)",
        &[
            text(tenant),
            text(account_id),
            text(document_id),
            number(revision),
            optional(deal_id),
            optional(deal_id),
        ],
    )
    .map_err(|_| storage())?
    .first::<String>(Some("document_id"))
    .await
    .map_err(|_| storage())?;
    if found.is_none() {
        return Err(missing());
    }
    download(db, tenant, document_id, revision).await
}

fn file_from_document(doc: Document, current_status: Status) -> Result<Download> {
    if doc.status == Status::Cancelled {
        return Err(invalid("DOCUMENT_CANCELLED_NO_EXPORT"));
    }
    let html = if doc.status == Status::Draft {
        doc.render()
    } else {
        doc.issued_html.clone().ok_or_else(storage)?
    };
    // Draft previews are explicitly marked, and voided historical originals
    // retain exact bytes with current status returned separately.
    let content = html.into_bytes();
    let digest = format!("{:x}", Sha256::digest(&content));
    Ok(Download {
        filename: format!(
            "{}.html",
            doc.number.unwrap_or_else(|| format!("draft-{}", doc.id))
        ),
        content,
        digest,
        current_status,
    })
}
