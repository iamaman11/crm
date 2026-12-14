//! Generated Connect projection of the original crm.sales Quote owner.
use super::*;
use crate::{diagnostics, sales_quotes as owner};
use crm_sales::quotes::{
    QuoteAcceptance, QuoteCalculation, QuoteCharge, QuoteChargeKind, QuoteChargeSourceKind,
    QuoteConfigurationSnapshot, QuoteStatus,
};
use proto::crm::sales::v2 as wire;

#[derive(Clone)]
pub(super) struct SalesQuoteV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}

impl OwnedService for SalesQuoteV2Service {
    const OWNER: &'static str = crm_sales::MODULE_ID;
}

fn id(raw: &str) -> std::result::Result<(), ConnectError> {
    if raw != raw.trim() || raw.contains('/') || crm_module_sdk::RecordId::try_new(raw).is_err() {
        return Err(ConnectError::invalid_argument("SALES_QUOTE_ID_INVALID"));
    }
    Ok(())
}

fn required_time(value: Option<&Timestamp>) -> std::result::Result<i64, ConnectError> {
    ContactPointV2Service::nanos(
        value.ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTE_TIME_REQUIRED"))?,
    )
}

fn parse_charge(value: &wire::QuoteChargeInput) -> std::result::Result<QuoteCharge, ConnectError> {
    let amount = value
        .amount
        .as_option()
        .ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTE_CHARGE_AMOUNT_REQUIRED"))?;
    let kind = if value.kind == wire::QuoteChargeKind::QUOTE_CHARGE_KIND_TAX {
        QuoteChargeKind::Tax
    } else if value.kind == wire::QuoteChargeKind::QUOTE_CHARGE_KIND_FEE {
        QuoteChargeKind::Fee
    } else {
        return Err(ConnectError::invalid_argument(
            "SALES_QUOTE_CHARGE_KIND_INVALID",
        ));
    };
    let source_kind = if value.source_kind
        == wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_GOVERNED_INPUT
    {
        QuoteChargeSourceKind::GovernedInput
    } else if value.source_kind
        == wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_SOURCE_BACKED_RESULT
    {
        QuoteChargeSourceKind::SourceBackedResult
    } else {
        return Err(ConnectError::invalid_argument(
            "SALES_QUOTE_CHARGE_SOURCE_KIND_INVALID",
        ));
    };
    Ok(QuoteCharge {
        charge_id: value.charge_id.clone(),
        label: value.label.clone(),
        kind,
        amount_minor: amount.minor_units.to_string(),
        currency_code: amount.currency_code.clone(),
        source_kind,
        source_reference: value.source_reference.clone(),
        source_version: value.source_version,
        evidence_ref: value.evidence_ref.clone(),
        rounding_policy: value.rounding_policy.clone(),
    })
}

fn parse_draft(
    draft: Option<&wire::QuoteDraft>,
) -> std::result::Result<owner::Draft, ConnectError> {
    let draft =
        draft.ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTE_DRAFT_REQUIRED"))?;
    Ok(owner::Draft {
        book_id: draft.price_book_id.clone(),
        book_version_id: draft.price_book_version_id.clone(),
        currency: draft.currency_code.clone(),
        expires_at: required_time(draft.expires_at.as_option())?,
        lines: draft
            .lines
            .iter()
            .map(|line| {
                Ok(owner::LineInput {
                    item_id: line.catalog_item_id.clone(),
                    item_version_id: line.catalog_item_version_id.clone(),
                    quantity: line.quantity.clone(),
                    discount_bps: line.discount_bps,
                    configuration_id: line.configuration_id.clone(),
                    configuration_version_id: line.configuration_version_id.clone(),
                    selected_option_ids: line.selected_option_ids.clone(),
                    selected_bundle_ids: line.selected_bundle_ids.clone(),
                    charges: line
                        .charges
                        .iter()
                        .map(parse_charge)
                        .collect::<std::result::Result<Vec<_>, _>>()?,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        segment_id: draft.segment_id.clone(),
        channel_id: draft.channel_id.clone(),
    })
}

fn status(value: QuoteStatus) -> wire::QuoteStatus {
    match value {
        QuoteStatus::Draft => wire::QuoteStatus::QUOTE_STATUS_DRAFT,
        QuoteStatus::Submitted => wire::QuoteStatus::QUOTE_STATUS_SUBMITTED,
        QuoteStatus::Approved => wire::QuoteStatus::QUOTE_STATUS_APPROVED,
        QuoteStatus::Rejected => wire::QuoteStatus::QUOTE_STATUS_REJECTED,
        QuoteStatus::Accepted => wire::QuoteStatus::QUOTE_STATUS_ACCEPTED,
        QuoteStatus::Expired => wire::QuoteStatus::QUOTE_STATUS_EXPIRED,
    }
}

fn money(value: &str, currency: &str) -> std::result::Result<core_v2::ExactMoney, ConnectError> {
    Ok(core_v2::ExactMoney {
        minor_units: value
            .parse()
            .map_err(|_| ConnectError::internal("SALES_QUOTE_MONEY_CORRUPT"))?,
        currency_code: currency.into(),
        ..Default::default()
    })
}

fn timestamp(value: i64) -> Timestamp {
    ContactPointV2Service::timestamp(value)
}

fn stored_time(value: &str) -> std::result::Result<Timestamp, ConnectError> {
    value
        .parse()
        .map(timestamp)
        .map_err(|_| ConnectError::internal("SALES_QUOTE_TIME_CORRUPT"))
}

pub(super) fn configuration_wire(
    value: &QuoteConfigurationSnapshot,
) -> wire::QuoteConfigurationSnapshot {
    wire::QuoteConfigurationSnapshot {
        configuration_id: value.configuration_id.clone(),
        configuration_version_id: value.configuration_version_id.clone(),
        configuration_version_number: value.configuration_version_number,
        catalog_item_id: value.catalog_item_id.clone(),
        catalog_item_version_id: value.catalog_item_version_id.clone(),
        family: value.family.clone(),
        category: value.category.clone(),
        selected_option_ids: value.selected_option_ids.clone(),
        selected_bundle_ids: value.selected_bundle_ids.clone(),
        selected_options: value
            .selected_options
            .iter()
            .map(|option| wire::QuoteConfigurationOptionSnapshot {
                group_id: option.group_id.clone(),
                group_label: option.group_label.clone(),
                option_id: option.option_id.clone(),
                option_label: option.option_label.clone(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

fn charge_wire(
    value: &QuoteCharge,
) -> std::result::Result<wire::QuoteChargeSnapshot, ConnectError> {
    Ok(wire::QuoteChargeSnapshot {
        charge_id: value.charge_id.clone(),
        label: value.label.clone(),
        kind: match value.kind {
            QuoteChargeKind::Tax => wire::QuoteChargeKind::QUOTE_CHARGE_KIND_TAX,
            QuoteChargeKind::Fee => wire::QuoteChargeKind::QUOTE_CHARGE_KIND_FEE,
        }
        .into(),
        amount: Some(money(&value.amount_minor, &value.currency_code)?).into(),
        source_kind: match value.source_kind {
            QuoteChargeSourceKind::GovernedInput => {
                wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_GOVERNED_INPUT
            }
            QuoteChargeSourceKind::SourceBackedResult => {
                wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_SOURCE_BACKED_RESULT
            }
        }
        .into(),
        source_reference: value.source_reference.clone(),
        source_version: value.source_version,
        evidence_ref: value.evidence_ref.clone(),
        rounding_policy: value.rounding_policy.clone(),
        ..Default::default()
    })
}

fn charge_total(charges: &[QuoteCharge]) -> std::result::Result<i64, ConnectError> {
    let total = charges.iter().try_fold(0i128, |total, charge| {
        let amount = charge
            .amount_minor
            .parse::<i64>()
            .map_err(|_| ConnectError::internal("SALES_QUOTE_CHARGE_SNAPSHOT_CORRUPT"))?;
        Ok::<i128, ConnectError>(total + i128::from(amount))
    })?;
    i64::try_from(total).map_err(|_| ConnectError::internal("SALES_QUOTE_CHARGE_TOTAL_OVERFLOW"))
}

fn line_revision_changes(
    before: &QuoteCalculation,
    after: &QuoteCalculation,
) -> std::result::Result<Vec<wire::QuoteLineRevisionChange>, ConnectError> {
    let mut changes = Vec::new();
    for index in 0..before.lines.len().max(after.lines.len()) {
        let old = before.lines.get(index);
        let new = after.lines.get(index);
        let old_configuration = old.and_then(|line| line.price.configuration.as_ref());
        let new_configuration = new.and_then(|line| line.price.configuration.as_ref());
        let old_charges = old.map(|line| line.charges.as_slice()).unwrap_or_default();
        let new_charges = new.map(|line| line.charges.as_slice()).unwrap_or_default();
        let configuration_changed = old_configuration != new_configuration;
        let old_economics = before
            .economics
            .as_ref()
            .and_then(|value| value.lines.get(index));
        let new_economics = after
            .economics
            .as_ref()
            .and_then(|value| value.lines.get(index));
        let economics_changed = old_economics != new_economics;
        if !configuration_changed && old_charges == new_charges && !economics_changed {
            continue;
        }
        let old_total = charge_total(old_charges)?;
        let new_total = charge_total(new_charges)?;
        let currency = after.currency_code.as_str();
        let charge_delta = if before.currency_code == after.currency_code {
            new_total
                .checked_sub(old_total)
                .map(|minor_units| core_v2::ExactMoney {
                    minor_units,
                    currency_code: currency.into(),
                    ..Default::default()
                })
        } else {
            None
        };
        changes.push(wire::QuoteLineRevisionChange {
            catalog_item_id: new
                .or(old)
                .map(|line| line.price.catalog_item_id.clone())
                .unwrap_or_default(),
            line_index: index as u32,
            configuration_changed,
            economics_changed,
            before_configuration: old_configuration.map(configuration_wire).into(),
            after_configuration: new_configuration.map(configuration_wire).into(),
            before_charges: old_charges
                .iter()
                .map(charge_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            after_charges: new_charges
                .iter()
                .map(charge_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            charge_delta: charge_delta.into(),
            ..Default::default()
        });
    }
    Ok(changes)
}

fn economics_delta(
    left: &QuoteCalculation,
    right: &QuoteCalculation,
    field: fn(&crm_sales::quotes::QuoteEconomics) -> &Option<String>,
) -> std::result::Result<Option<core_v2::ExactMoney>, ConnectError> {
    if left.currency_code != right.currency_code {
        return Ok(None);
    }
    let old = left
        .economics
        .as_ref()
        .and_then(|value| field(value).as_ref());
    let new = right
        .economics
        .as_ref()
        .and_then(|value| field(value).as_ref());
    match (old, new) {
        (Some(old), Some(new)) => {
            let old = money(old, &left.currency_code)?.minor_units;
            let new = money(new, &right.currency_code)?.minor_units;
            Ok(new.checked_sub(old).map(|minor_units| core_v2::ExactMoney {
                minor_units,
                currency_code: right.currency_code.clone(),
                ..Default::default()
            }))
        }
        _ => Ok(None),
    }
}

fn economics_wire(
    value: &crm_sales::quotes::QuoteEconomics,
    currency: &str,
) -> std::result::Result<wire::QuoteEconomics, ConnectError> {
    use crm_sales::quotes::MarginAssessment;
    let assessment = match value.assessment {
        MarginAssessment::Compliant => wire::MarginAssessment::MARGIN_ASSESSMENT_COMPLIANT,
        MarginAssessment::BelowThreshold => {
            wire::MarginAssessment::MARGIN_ASSESSMENT_BELOW_THRESHOLD
        }
        MarginAssessment::UnknownCost => wire::MarginAssessment::MARGIN_ASSESSMENT_UNKNOWN_COST,
        MarginAssessment::ZeroRevenue => wire::MarginAssessment::MARGIN_ASSESSMENT_ZERO_REVENUE,
        MarginAssessment::NoRule => wire::MarginAssessment::MARGIN_ASSESSMENT_NO_RULE,
    };
    let optional_money = |amount: &Option<String>| {
        amount
            .as_deref()
            .map(|raw| money(raw, currency))
            .transpose()
    };
    let lines = value
        .lines
        .iter()
        .map(|line| {
            let cost = line
                .cost
                .as_ref()
                .map(|pin| {
                    Ok::<_, ConnectError>(wire::QuoteCostSnapshot {
                        catalog_item_version_id: pin.catalog_item_version_id.clone(),
                        unit: pin.unit.clone(),
                        unit_amount: Some(money(&pin.unit_minor, &pin.currency_code)?).into(),
                        source_reference: pin.source_reference.clone(),
                        effective_from: Some(timestamp(pin.effective_from_unix_nanos)).into(),
                        effective_to: pin.effective_to_unix_nanos.map(timestamp).into(),
                        ..Default::default()
                    })
                })
                .transpose()?;
            Ok(wire::QuoteLineEconomics {
                cost: cost.into(),
                revenue_amount: Some(money(&line.revenue_minor, currency)?).into(),
                cost_amount: optional_money(&line.cost_minor)?.into(),
                gross_margin_amount: optional_money(&line.gross_margin_minor)?.into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    Ok(wire::QuoteEconomics {
        price_book_version_id: value.rule.price_book_version_id.clone(),
        price_book_version_number: value.rule.price_book_version_number,
        minimum_margin_bps: value.rule.minimum_margin_bps,
        lines,
        revenue_amount: Some(money(&value.revenue_minor, currency)?).into(),
        cost_amount: optional_money(&value.cost_minor)?.into(),
        gross_margin_amount: optional_money(&value.gross_margin_minor)?.into(),
        margin_percent: value.margin_percent.clone(),
        assessment: assessment.into(),
        ..Default::default()
    })
}

fn calculation(
    value: QuoteCalculation,
) -> std::result::Result<wire::QuoteCalculation, ConnectError> {
    let currency = &value.currency_code;
    let discount_review_required = value
        .lines
        .iter()
        .any(|line| line.discount_bps > value.policy.review_above_bps);
    let lines = value
        .lines
        .into_iter()
        .map(|line| {
            let p = line.price;
            let charge_amount = charge_total(&line.charges)?;
            let total_amount = line
                .net_minor
                .parse::<i64>()
                .map_err(|_| ConnectError::internal("SALES_QUOTE_MONEY_CORRUPT"))?
                .checked_add(charge_amount)
                .ok_or_else(|| ConnectError::internal("SALES_QUOTE_MONEY_OVERFLOW"))?;
            let configuration = p.configuration.as_ref().map(configuration_wire);
            let charges = line
                .charges
                .iter()
                .map(charge_wire)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
            Ok(wire::QuoteLineSnapshot {
                catalog_item_id: p.catalog_item_id,
                catalog_item_version_id: p.catalog_item_version_id,
                catalog_item_version_number: p.catalog_item_version_number,
                item_kind: p.item_kind,
                item_name: p.item_name,
                unit: p.unit,
                price_book_id: p.price_book_id,
                price_book_version_id: p.price_book_version_id,
                price_book_version_number: p.price_book_version_number,
                price_entry_id: p.price_entry_id,
                quantity: crm_catalog::format_quantity(p.quantity_micros as u64),
                unit_amount: Some(money(&p.unit_minor, currency)?).into(),
                gross_amount: Some(money(&p.resolved_total_minor, currency)?).into(),
                discount_bps: line.discount_bps,
                discount_amount: Some(money(&line.discount_minor, currency)?).into(),
                net_amount: Some(money(&line.net_minor, currency)?).into(),
                effective_at: Some(timestamp(p.effective_at_unix_nanos)).into(),
                effective_from: Some(timestamp(p.effective_from_unix_nanos)).into(),
                effective_to: p.effective_to_unix_nanos.map(timestamp).into(),
                customer_account_id: p.customer_account_id,
                segment_id: p.segment_id,
                channel_id: p.channel_id,
                match_explanation: p.match_explanation,
                promotion: p
                    .promotion
                    .map(|value| proto::crm::contracts::v2::PromotionReference {
                        source_reference: value.source_reference,
                        source_version: value.source_version,
                        ..Default::default()
                    })
                    .into(),
                configuration: configuration.into(),
                charges,
                charge_amount: Some(money(&charge_amount.to_string(), currency)?).into(),
                total_amount: Some(money(&total_amount.to_string(), currency)?).into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    Ok(wire::QuoteCalculation {
        currency_code: value.currency_code.clone(),
        currency_precision: value.currency_precision,
        rounding: value.rounding,
        taxes_included: value.taxes_included,
        approval_policy_version: value.policy.version,
        review_above_bps: value.policy.review_above_bps,
        maximum_discount_bps: value.policy.maximum_discount_bps,
        review_required: value.review_required,
        discount_review_required,
        gross_amount: Some(money(&value.gross_minor, currency)?).into(),
        discount_amount: Some(money(&value.discount_minor, currency)?).into(),
        net_amount: Some(money(&value.net_minor, currency)?).into(),
        charges_amount: Some(money(&value.charges_minor, currency)?).into(),
        tax_amount: Some(money(&value.tax_minor, currency)?).into(),
        fee_amount: Some(money(&value.fee_minor, currency)?).into(),
        economics: value
            .economics
            .as_ref()
            .map(|economics| economics_wire(economics, currency))
            .transpose()?
            .into(),
        lines,
        ..Default::default()
    })
}

fn quote_wire(
    event: &owner::Event,
    actor: &access::Actor,
    current: bool,
) -> std::result::Result<wire::Quote, ConnectError> {
    quote_wire_at(event, actor, current, crate::now_nanos())
}

fn quote_wire_at(
    event: &owner::Event,
    actor: &access::Actor,
    current: bool,
    now: i64,
) -> std::result::Result<wire::Quote, ConnectError> {
    let snapshot = event
        .revision_snapshot()
        .map_err(|_| ConnectError::internal("SALES_QUOTE_SNAPSHOT_CORRUPT"))?;
    let acceptance = event
        .acceptance_evidence
        .as_deref()
        .map(serde_json::from_str::<QuoteAcceptance>)
        .transpose()
        .map_err(|_| ConnectError::internal("SALES_QUOTE_ACCEPTANCE_CORRUPT"))?
        .map(|evidence| wire::QuoteAcceptanceEvidence {
            source: evidence.source,
            evidence_ref: evidence.evidence_ref,
            occurred_at: Some(timestamp(evidence.occurred_at_unix_nanos)).into(),
            recorded_by: evidence.recorded_by,
            ..Default::default()
        });
    let writable = owner::can_mutate(actor);
    let active = snapshot.expires_at_unix_nanos > now;
    let effective_status = if current
        && !active
        && matches!(
            event.status,
            QuoteStatus::Draft | QuoteStatus::Submitted | QuoteStatus::Approved
        ) {
        QuoteStatus::Expired
    } else {
        event.status
    };
    let live = current && writable && active;
    let review = current && owner::can_review_at(actor, event, now);
    Ok(wire::Quote {
        quote_id: event.quote_id.clone(),
        deal_id: event.deal_id.clone(),
        version: event.version,
        revision: event.revision,
        status: status(event.status).into(),
        effective_status: status(effective_status).into(),
        author: event.author.clone(),
        expires_at: Some(timestamp(snapshot.expires_at_unix_nanos)).into(),
        calculation: Some(calculation(snapshot.calculation)?).into(),
        rejection_reason: event.rejection_reason.clone(),
        acceptance: acceptance.into(),
        source_quote_id: event.source_quote_id.clone(),
        source_revision: event.source_revision,
        automation_review_rule_id: if current {
            event.automation_review_rule_id.clone()
        } else {
            None
        },
        actions: Some(wire::QuoteActions {
            revise: current && writable,
            clone: writable,
            submit: live && event.status == QuoteStatus::Draft,
            approve: review,
            reject: review,
            accept: live && event.status == QuoteStatus::Approved,
            expire: current
                && writable
                && !active
                && matches!(
                    event.status,
                    QuoteStatus::Draft | QuoteStatus::Submitted | QuoteStatus::Approved
                ),
            ..Default::default()
        })
        .into(),
        ..Default::default()
    })
}

fn page(input: Option<&core_v2::PageRequest>) -> std::result::Result<(&str, usize), ConnectError> {
    let size = input
        .map(|p| p.page_size)
        .filter(|size| *size > 0)
        .unwrap_or(25);
    if size > 100 {
        return Err(ConnectError::invalid_argument("page_size exceeds 100"));
    }
    Ok((
        input.map(|p| p.page_token.as_str()).unwrap_or_default(),
        size as usize,
    ))
}

fn page_info(next: Option<String>) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: next.unwrap_or_default(),
        ..Default::default()
    }
}

impl SalesQuoteV2Service {
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }

    fn read_error(&self, error: worker::Error) -> ConnectError {
        diagnostics::read_error(&self.request_id, &error)
    }

    async fn load(
        &self,
        quote_id: &str,
        revision: Option<i64>,
    ) -> std::result::Result<owner::Event, ConnectError> {
        id(quote_id)?;
        if revision.is_some_and(|value| value < 1) {
            return Err(ConnectError::invalid_argument(
                "SALES_QUOTE_REVISION_INVALID",
            ));
        }
        owner::get(&self.d1()?, &self.actor.tenant, quote_id, revision)
            .await
            .map_err(|error| self.read_error(error))?
            .ok_or_else(|| ConnectError::not_found("SALES_QUOTE_NOT_FOUND"))
    }

    async fn write(
        &self,
        quote_id: &str,
        precondition: Option<&core_v2::MutationPrecondition>,
        create: bool,
        command: owner::Command,
        operation: &'static str,
    ) -> std::result::Result<(wire::Quote, core_v2::MutationReceipt), ConnectError> {
        id(quote_id)?;
        let (key, expected) = wire_precondition(precondition, create)?;
        let db = self.d1()?;
        let context = owner::Context {
            db: &db,
            actor: &self.actor,
            key: &key,
            request_id: &self.request_id,
        };
        let saved = owner::mutate(&context, quote_id, expected, command)
            .await
            .map_err(|failure| diagnostics::mutation_error(operation, &self.request_id, failure))?;
        let quote = quote_wire(&saved.event, &self.actor, !saved.replayed)?;
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            Some(&saved.event.request_id),
            saved.event.version,
            saved.replayed,
            None,
        );
        Ok((quote, receipt))
    }
}

fn grant_action(
    value: buffa::EnumValue<wire::QuoteGrantAction>,
) -> std::result::Result<crm_sales::quote_grants::QuoteGrantAction, ConnectError> {
    use crm_sales::quote_grants::QuoteGrantAction as Action;
    match value {
        buffa::EnumValue::Known(wire::QuoteGrantAction::QUOTE_GRANT_ACTION_VIEW_QUOTE) => {
            Ok(Action::ViewQuote)
        }
        buffa::EnumValue::Known(wire::QuoteGrantAction::QUOTE_GRANT_ACTION_ACCEPT_QUOTE) => {
            Ok(Action::AcceptQuote)
        }
        _ => Err(ConnectError::invalid_argument(
            "SALES_QUOTE_GRANT_ACTION_INVALID",
        )),
    }
}

fn grant_wire(value: &crm_sales::quote_grants::QuoteGrant) -> wire::QuoteGrant {
    use crm_sales::quote_grants::QuoteGrantAction as Action;
    wire::QuoteGrant {
        grant_id: value.grant_id.clone(),
        quote_id: value.quote_id.clone(),
        quote_revision: value.quote_revision,
        quote_version: value.quote_version,
        subject: value.subject.clone(),
        member_version: value.member_version,
        action: match value.action {
            Action::ViewQuote => wire::QuoteGrantAction::QUOTE_GRANT_ACTION_VIEW_QUOTE,
            Action::AcceptQuote => wire::QuoteGrantAction::QUOTE_GRANT_ACTION_ACCEPT_QUOTE,
        }
        .into(),
        expires_at: Some(timestamp(value.expires_at_unix_nanos)).into(),
        issued_by: value.issued_by.clone(),
        issued_at: Some(timestamp(value.issued_at_unix_nanos)).into(),
        version: value.version,
        revoked_by: value.revoked_by.clone(),
        revoked_at: value.revoked_at_unix_nanos.map(timestamp).into(),
        ..Default::default()
    }
}

impl wire::QuoteService for SalesQuoteV2Service {
    #[worker::send]
    async fn get_buyer_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetBuyerQuoteRequest>,
    ) -> ServiceResult<wire::GetBuyerQuoteResponse> {
        let input = req.to_owned_message();
        id(&input.grant_id)?;
        let row = owner::grants::buyer_quote(
            &self.d1()?,
            &self.actor,
            &input.grant_id,
            input.expected_grant_version,
            crate::now_nanos(),
        )
        .await
        .map_err(|error| self.read_error(error))?
        .ok_or_else(|| ConnectError::permission_denied("SALES_BUYER_GRANT_DENIED"))?;
        let grant = row.grant().map_err(|error| self.read_error(error))?;
        let event = &row.event;
        let revision = event
            .revision_snapshot()
            .map_err(|error| self.read_error(error))?;
        let expires_at = timestamp(grant.expires_at_unix_nanos);
        let outcome = if event.status == QuoteStatus::Accepted {
            wire::BuyerQuoteOutcome::BUYER_QUOTE_OUTCOME_ACCEPTED
        } else if row.decline_request_id.is_some() {
            wire::BuyerQuoteOutcome::BUYER_QUOTE_OUTCOME_DECLINED
        } else {
            wire::BuyerQuoteOutcome::BUYER_QUOTE_OUTCOME_UNSPECIFIED
        };
        let evidence = receipt_key(input.receipt_idempotency_key.as_deref())?.and_then(|key| {
            if event.status == QuoteStatus::Accepted && row.accepted_key == key {
                Some((event.version, event.request_id.clone()))
            } else if row.decline_key.as_deref() == Some(key)
                && row.decline_grant_id.as_deref() == Some(grant.grant_id.as_str())
            {
                row.decline_request_id
                    .clone()
                    .map(|request| (grant.quote_version + 1, request))
            } else {
                None
            }
        });
        let value = calculation(revision.calculation)?;
        let lines = value
            .lines
            .into_iter()
            .map(|line| wire::BuyerQuoteLine {
                name: line.item_name,
                unit: line.unit,
                quantity: line.quantity,
                unit_amount: line.unit_amount,
                discount_amount: line.discount_amount,
                total_amount: line.total_amount,
                options: line
                    .configuration
                    .as_option()
                    .map(|configuration| {
                        configuration
                            .selected_options
                            .iter()
                            .map(|option| {
                                format!("{}: {}", option.group_label, option.option_label)
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                charges: line
                    .charges
                    .into_iter()
                    .map(|charge| wire::BuyerQuoteCharge {
                        label: charge.label,
                        amount: charge.amount,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .collect();
        RpcResponse::ok(wire::GetBuyerQuoteResponse {
            quote: Some(wire::BuyerQuote {
                quote_id: event.quote_id.clone(),
                quote_version: grant.quote_version,
                quote_revision: event.revision,
                expires_at: Some(expires_at).into(),
                lines,
                gross_amount: value.gross_amount,
                discount_amount: value.discount_amount,
                total_amount: value.net_amount,
                currency_precision: value.currency_precision,
                taxes_included: value.taxes_included,
                terms_sha256: row.terms_hash(),
                can_decide: row.can_decide(&grant),
                outcome: outcome.into(),
                ..Default::default()
            })
            .into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn decide_buyer_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::DecideBuyerQuoteRequest>,
    ) -> ServiceResult<wire::DecideBuyerQuoteResponse> {
        let input = req.to_owned_message();
        id(&input.grant_id)?;
        let accept = match input.outcome {
            buffa::EnumValue::Known(wire::BuyerQuoteOutcome::BUYER_QUOTE_OUTCOME_ACCEPTED) => true,
            buffa::EnumValue::Known(wire::BuyerQuoteOutcome::BUYER_QUOTE_OUTCOME_DECLINED) => false,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_BUYER_OUTCOME_INVALID",
                ));
            }
        };
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = owner::Context {
            db: &db,
            actor: &self.actor,
            key: &key,
            request_id: &self.request_id,
        };
        let saved = owner::grants::decide(
            &ctx,
            expected,
            owner::grants::BuyerDecision {
                grant_id: input.grant_id,
                grant_version: input.expected_grant_version,
                revision: input.quote_revision,
                terms_sha256: input.terms_sha256,
                accept,
            },
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("DecideBuyerQuote", &self.request_id, failure)
        })?;
        RpcResponse::ok(wire::DecideBuyerQuoteResponse {
            outcome: input.outcome,
            receipt: Some(diagnostics::receipt(
                "DecideBuyerQuote",
                &self.request_id,
                Some(&saved.original_request_id),
                saved.version,
                saved.replayed,
                None,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn issue_quote_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::IssueQuoteGrantRequest>,
    ) -> ServiceResult<wire::IssueQuoteGrantResponse> {
        let input = req.to_owned_message();
        id(&input.grant_id)?;
        id(&input.quote_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.d1()?;
        let ctx = owner::Context {
            db: &db,
            actor: &self.actor,
            key: &key,
            request_id: &self.request_id,
        };
        let issue = crm_sales::quote_grants::QuoteGrantIssue {
            quote_revision: input.quote_revision,
            quote_version: input.quote_version,
            subject: input.subject.clone(),
            action: grant_action(input.action)?,
            expires_at_unix_nanos: required_time(input.expires_at.as_option())?,
        };
        let command = if input.external_recipient {
            owner::grants::Command::IssueExternal(issue)
        } else {
            owner::grants::Command::Issue(issue)
        };
        let saved =
            owner::grants::mutate(&ctx, &input.grant_id, &input.quote_id, expected, command)
                .await
                .map_err(|failure| {
                    diagnostics::mutation_error("IssueQuoteGrant", &self.request_id, failure)
                })?;
        let receipt = diagnostics::receipt(
            "IssueQuoteGrant",
            &self.request_id,
            Some(&saved.original_request_id),
            saved.grant.version,
            saved.replayed,
            None,
        );
        RpcResponse::ok(wire::IssueQuoteGrantResponse {
            grant: Some(grant_wire(&saved.grant)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revoke_quote_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RevokeQuoteGrantRequest>,
    ) -> ServiceResult<wire::RevokeQuoteGrantResponse> {
        let input = req.to_owned_message();
        id(&input.grant_id)?;
        id(&input.quote_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = owner::Context {
            db: &db,
            actor: &self.actor,
            key: &key,
            request_id: &self.request_id,
        };
        let saved = owner::grants::mutate(
            &ctx,
            &input.grant_id,
            &input.quote_id,
            expected,
            owner::grants::Command::Revoke,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("RevokeQuoteGrant", &self.request_id, failure)
        })?;
        let receipt = diagnostics::receipt(
            "RevokeQuoteGrant",
            &self.request_id,
            Some(&saved.original_request_id),
            saved.grant.version,
            saved.replayed,
            None,
        );
        RpcResponse::ok(wire::RevokeQuoteGrantResponse {
            grant: Some(grant_wire(&saved.grant)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_quote_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetQuoteGrantRequest>,
    ) -> ServiceResult<wire::GetQuoteGrantResponse> {
        let input = req.to_owned_message();
        id(&input.grant_id)?;
        let db = self.d1()?;
        let (grant, effective) =
            owner::grants::current(&db, &self.actor.tenant, &input.grant_id, crate::now_nanos())
                .await
                .map_err(|error| self.read_error(error))?
                .ok_or_else(|| ConnectError::not_found("SALES_QUOTE_GRANT_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::grants::evidence(&db, &self.actor.tenant, &input.grant_id, key)
                .await
                .map_err(|error| self.read_error(error))?,
            None => None,
        };
        RpcResponse::ok(wire::GetQuoteGrantResponse {
            grant: Some(wire::QuoteGrant {
                effective: Some(effective),
                ..grant_wire(&grant)
            })
            .into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_quote_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListQuoteGrantsRequest>,
    ) -> ServiceResult<wire::ListQuoteGrantsResponse> {
        let input = req.to_owned_message();
        id(&input.quote_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            id(cursor)?;
        }
        self.load(&input.quote_id, None).await?;
        let (grants, next) = owner::grants::list(
            &self.d1()?,
            &self.actor.tenant,
            &input.quote_id,
            cursor,
            size,
        )
        .await
        .map_err(|error| self.read_error(error))?;
        RpcResponse::ok(wire::ListQuoteGrantsResponse {
            grants: grants
                .iter()
                .map(|(grant, effective)| wire::QuoteGrant {
                    effective: Some(*effective),
                    ..grant_wire(grant)
                })
                .collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn check_quote_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CheckQuoteGrantRequest>,
    ) -> ServiceResult<wire::CheckQuoteGrantResponse> {
        let input = req.to_owned_message();
        id(&input.quote_id)?;
        id(&input.grant_id)?;
        if input.expected_grant_version < 1 {
            return Err(ConnectError::invalid_argument(
                "SALES_QUOTE_GRANT_VERSION_INVALID",
            ));
        }
        let grant = owner::grants::check(
            &self.d1()?,
            &self.actor,
            &input.quote_id,
            &input.grant_id,
            input.expected_grant_version,
            grant_action(input.action)?,
            crate::now_nanos(),
        )
        .await
        .map_err(|error| self.read_error(error))?
        .ok_or_else(|| ConnectError::permission_denied("SALES_QUOTE_GRANT_DENIED"))?;
        RpcResponse::ok(wire::CheckQuoteGrantResponse {
            grant: Some(wire::QuoteGrant {
                effective: Some(true),
                ..grant_wire(&grant)
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateQuoteRequest>,
    ) -> ServiceResult<wire::CreateQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Create {
            deal_id: input.deal_id.clone(),
            draft: parse_draft(input.draft.as_option())?,
        };
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                true,
                command,
                "CreateQuote",
            )
            .await?;
        RpcResponse::ok(wire::CreateQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revise_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ReviseQuoteRequest>,
    ) -> ServiceResult<wire::ReviseQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Revise(parse_draft(input.draft.as_option())?);
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "ReviseQuote",
            )
            .await?;
        RpcResponse::ok(wire::ReviseQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn clone_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CloneQuoteRequest>,
    ) -> ServiceResult<wire::CloneQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Clone {
            source_quote_id: input.source_quote_id.clone(),
            source_revision: input.source_revision,
            expires_at: required_time(input.expires_at.as_option())?,
        };
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                true,
                command,
                "CloneQuote",
            )
            .await?;
        RpcResponse::ok(wire::CloneQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn submit_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SubmitQuoteRequest>,
    ) -> ServiceResult<wire::SubmitQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Submit;
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "SubmitQuote",
            )
            .await?;
        RpcResponse::ok(wire::SubmitQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn approve_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ApproveQuoteRequest>,
    ) -> ServiceResult<wire::ApproveQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Approve;
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "ApproveQuote",
            )
            .await?;
        RpcResponse::ok(wire::ApproveQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn reject_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RejectQuoteRequest>,
    ) -> ServiceResult<wire::RejectQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Reject(input.reason.clone());
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "RejectQuote",
            )
            .await?;
        RpcResponse::ok(wire::RejectQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_customer_acceptance(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCustomerAcceptanceRequest>,
    ) -> ServiceResult<wire::RecordCustomerAcceptanceResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Accept {
            source: input.source.clone(),
            evidence_ref: input.evidence_ref.clone(),
            occurred_at: required_time(input.occurred_at.as_option())?,
        };
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "RecordCustomerAcceptance",
            )
            .await?;
        RpcResponse::ok(wire::RecordCustomerAcceptanceResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn expire_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ExpireQuoteRequest>,
    ) -> ServiceResult<wire::ExpireQuoteResponse> {
        let input = req.to_owned_message();
        let command = owner::Command::Expire;
        let (quote, receipt) = self
            .write(
                &input.quote_id,
                input.precondition.as_option(),
                false,
                command,
                "ExpireQuote",
            )
            .await?;
        RpcResponse::ok(wire::ExpireQuoteResponse {
            quote: Some(quote).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_quote(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetQuoteRequest>,
    ) -> ServiceResult<wire::GetQuoteResponse> {
        let input = req.to_owned_message();
        let event = self.load(&input.quote_id, input.revision).await?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&self.d1()?, &self.actor.tenant, &input.quote_id, key)
                .await
                .map_err(|error| self.read_error(error))?,
            None => None,
        };
        let mut quote = quote_wire(&event, &self.actor, input.revision.is_none())?;
        quote.buyer_declined = owner::grants::declined(
            &self.d1()?,
            &self.actor.tenant,
            &event.quote_id,
            event.revision,
        )
        .await
        .map_err(|error| self.read_error(error))?;
        if quote.buyer_declined
            && let Some(mut actions) = quote.actions.as_option().cloned()
        {
            actions.accept = false;
            quote.actions = Some(actions).into();
        }
        RpcResponse::ok(wire::GetQuoteResponse {
            quote: Some(quote).into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            can_mutate: owner::can_mutate(&self.actor),
            can_review: input.revision.is_none() && owner::can_review(&self.actor, &event),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_quotes(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListQuotesRequest>,
    ) -> ServiceResult<wire::ListQuotesResponse> {
        let input = req.to_owned_message();
        let deal_id = if input.all_deals {
            if !input.deal_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "SALES_QUOTE_QUEUE_SCOPE_INVALID",
                ));
            }
            if !owner::can_mutate(&self.actor) {
                return Err(ConnectError::permission_denied("SALES_QUOTE_QUEUE_DENIED"));
            }
            None
        } else {
            id(&input.deal_id)?;
            Some(input.deal_id.as_str())
        };
        let status = input
            .status
            .map(|value| match value {
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_DRAFT) => {
                    Ok(QuoteStatus::Draft)
                }
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_SUBMITTED) => {
                    Ok(QuoteStatus::Submitted)
                }
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_APPROVED) => {
                    Ok(QuoteStatus::Approved)
                }
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_REJECTED) => {
                    Ok(QuoteStatus::Rejected)
                }
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_ACCEPTED) => {
                    Ok(QuoteStatus::Accepted)
                }
                buffa::EnumValue::Known(wire::QuoteStatus::QUOTE_STATUS_EXPIRED) => {
                    Ok(QuoteStatus::Expired)
                }
                _ => Err(ConnectError::invalid_argument(
                    "SALES_QUOTE_QUEUE_STATUS_INVALID",
                )),
            })
            .transpose()?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            id(cursor)?;
        }
        if input.reviewable_only
            && (!input.all_deals || self.actor.identity.starts_with("service:"))
        {
            return Err(ConnectError::invalid_argument(
                "SALES_QUOTE_REVIEW_QUEUE_SCOPE_INVALID",
            ));
        }
        let now = crate::now_nanos();
        let (events, next) = owner::list(
            &self.d1()?,
            &self.actor.tenant,
            owner::QuoteListQuery {
                deal_id,
                status,
                reviewer: input
                    .reviewable_only
                    .then_some(self.actor.identity.as_str()),
                now,
                cursor,
                size,
            },
        )
        .await
        .map_err(|error| self.read_error(error))?;
        let quotes = events
            .iter()
            .map(|event| quote_wire_at(event, &self.actor, true, now))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(wire::ListQuotesResponse {
            quotes,
            page_info: Some(page_info(next)).into(),
            can_mutate: owner::can_mutate(&self.actor),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_quote_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListQuoteHistoryRequest>,
    ) -> ServiceResult<wire::ListQuoteHistoryResponse> {
        let input = req.to_owned_message();
        id(&input.quote_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|value| *value >= 0)
                .ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTE_CURSOR_INVALID"))?
        };
        let (events, next) = owner::history(
            &self.d1()?,
            &self.actor.tenant,
            &input.quote_id,
            cursor,
            size,
        )
        .await
        .map_err(|error| self.read_error(error))?;
        let events = events
            .iter()
            .map(|event| {
                Ok(wire::QuoteEvent {
                    quote: Some(quote_wire(event, &self.actor, false)?).into(),
                    action: event.action.clone(),
                    actor: event.actor.clone(),
                    occurred_at: Some(stored_time(&event.occurred_at)?).into(),
                    request_id: event.request_id.clone(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListQuoteHistoryResponse {
            events,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn compare_quote_revisions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CompareQuoteRevisionsRequest>,
    ) -> ServiceResult<wire::CompareQuoteRevisionsResponse> {
        let input = req.to_owned_message();
        let before = self
            .load(&input.quote_id, Some(input.before_revision))
            .await?;
        let after = self
            .load(&input.quote_id, Some(input.after_revision))
            .await?;
        let left = before
            .revision_snapshot()
            .map_err(|error| self.read_error(error))?
            .calculation;
        let right = after
            .revision_snapshot()
            .map_err(|error| self.read_error(error))?
            .calculation;
        let line_changes = line_revision_changes(&left, &right)?;
        let currency_changed = left.currency_code != right.currency_code;
        let economics_changed = left.economics != right.economics;
        let cost_delta = economics_delta(&left, &right, |value| &value.cost_minor)?;
        let gross_margin_delta = economics_delta(&left, &right, |value| &value.gross_margin_minor)?;
        let net_delta = if currency_changed {
            None
        } else {
            let a = money(&left.net_minor, &left.currency_code)?.minor_units;
            let b = money(&right.net_minor, &right.currency_code)?.minor_units;
            b.checked_sub(a).map(|minor_units| core_v2::ExactMoney {
                minor_units,
                currency_code: left.currency_code,
                ..Default::default()
            })
        };
        RpcResponse::ok(wire::CompareQuoteRevisionsResponse {
            before: Some(quote_wire(&before, &self.actor, false)?).into(),
            after: Some(quote_wire(&after, &self.actor, false)?).into(),
            currency_changed,
            net_delta: net_delta.into(),
            line_changes,
            economics_changed,
            cost_delta: cost_delta.into(),
            gross_margin_delta: gross_margin_delta.into(),
            ..Default::default()
        })
    }
}
