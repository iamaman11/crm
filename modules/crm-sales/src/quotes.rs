//! Deterministic, owner-side pricing of immutable Quote revisions.
//! Catalog resolution is an external typed capability; this module never reads
//! Catalog tables or looks up current prices when reproducing a revision.
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const QUOTE_QUANTITY_SCALE: i128 = 1_000_000;
pub const QUOTE_DISCOUNT_SCALE: i128 = 10_000;
pub const QUOTE_ROUNDING: &str = "HALF_UP_LINE_DISCOUNT_V1";
pub const QUOTE_CHARGE_ROUNDING: &str = "EXACT_MINOR_UNITS_V1";

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Quote input.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Quote state conflict.",
    )
}

/// Use the frozen workspace's authoritative ISO 4217 reference data.
pub fn quote_currency_precision(currency: &str) -> Result<u32, SdkError> {
    crm_core_contracts::CurrencyCode::try_new(currency)
        .map(|code| u32::from(code.exponent()))
        .map_err(|_| invalid("SALES_QUOTE_CURRENCY_UNSUPPORTED"))
}

fn present(value: &str) -> bool {
    !value.trim().is_empty()
}

fn minor(value: &str) -> Result<i64, SdkError> {
    let parsed = value
        .parse::<i64>()
        .map_err(|_| invalid("SALES_QUOTE_MONEY_INVALID"))?;
    if parsed < 0 || parsed.to_string() != value {
        return Err(invalid("SALES_QUOTE_MONEY_INVALID"));
    }
    Ok(parsed)
}

fn bounded(value: i128) -> Result<i64, SdkError> {
    i64::try_from(value).map_err(|_| invalid("SALES_QUOTE_MONEY_OVERFLOW"))
}

fn zero_minor() -> String {
    "0".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteConfigurationOptionSnapshot {
    pub group_id: String,
    pub group_label: String,
    pub option_id: String,
    pub option_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteConfigurationSnapshot {
    pub configuration_id: String,
    pub configuration_version_id: String,
    pub configuration_version_number: i64,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub family: String,
    pub category: String,
    pub selected_option_ids: Vec<String>,
    pub selected_bundle_ids: Vec<String>,
    pub selected_options: Vec<QuoteConfigurationOptionSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteChargeKind {
    Tax,
    Fee,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteChargeSourceKind {
    GovernedInput,
    SourceBackedResult,
}

/// Charge amounts are explicit integer minor units. No tax rate or rounding
/// assumption is inferred by Quote; source and evidence are mandatory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteCharge {
    pub charge_id: String,
    pub label: String,
    pub kind: QuoteChargeKind,
    pub amount_minor: String,
    pub currency_code: String,
    pub source_kind: QuoteChargeSourceKind,
    pub source_reference: String,
    pub source_version: i64,
    pub evidence_ref: String,
    pub rounding_policy: String,
}

impl QuoteCharge {
    pub fn exact_amount(&self, currency_code: &str) -> Result<i64, SdkError> {
        if !present(&self.charge_id)
            || self.charge_id != self.charge_id.trim()
            || self.charge_id.len() > 120
            || self.charge_id.contains('/')
            || self.charge_id.chars().any(char::is_control)
            || !present(&self.label)
            || self.label != self.label.trim()
            || self.label.len() > 240
            || self.label.chars().any(char::is_control)
            || self.currency_code != currency_code
            || self.source_version < 1
            || !present(&self.source_reference)
            || self.source_reference != self.source_reference.trim()
            || self.source_reference.len() > 240
            || self.source_reference.chars().any(char::is_control)
            || !present(&self.evidence_ref)
            || self.evidence_ref != self.evidence_ref.trim()
            || self.evidence_ref.len() > 500
            || self.evidence_ref.chars().any(char::is_control)
            || self.rounding_policy != QUOTE_CHARGE_ROUNDING
        {
            return Err(invalid("SALES_QUOTE_CHARGE_EVIDENCE_INVALID"));
        }
        quote_currency_precision(&self.currency_code)?;
        minor(&self.amount_minor)
    }
}

/// This evidence must be constructed by the owner adapter from typed
/// GetCatalogItem/GetPriceBook/ResolvePrice and ValidateCatalogConfiguration results,
/// never from caller prices or unverified configuration identifiers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuotePromotionSnapshot {
    pub source_reference: String,
    pub source_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuotePriceSnapshot {
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub catalog_item_version_number: i64,
    pub item_kind: String,
    pub item_name: String,
    pub unit: String,
    pub price_book_id: String,
    pub price_book_version_id: String,
    pub price_book_version_number: i64,
    pub price_entry_id: String,
    pub currency_code: String,
    pub quantity_micros: i64,
    pub unit_minor: String,
    pub resolved_total_minor: String,
    pub effective_at_unix_nanos: i64,
    pub effective_from_unix_nanos: i64,
    pub effective_to_unix_nanos: Option<i64>,
    pub customer_account_id: Option<String>,
    pub segment_id: Option<String>,
    pub channel_id: Option<String>,
    pub match_explanation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promotion: Option<QuotePromotionSnapshot>,
    #[serde(default)]
    pub configuration: Option<QuoteConfigurationSnapshot>,
}

impl QuotePriceSnapshot {
    pub fn exact_total(&self) -> Result<i64, SdkError> {
        if self.currency_code.len() != 3
            || !self.currency_code.bytes().all(|c| c.is_ascii_uppercase())
            || ![
                &self.catalog_item_id,
                &self.catalog_item_version_id,
                &self.item_name,
                &self.unit,
                &self.price_book_id,
                &self.price_book_version_id,
                &self.price_entry_id,
                &self.match_explanation,
            ]
            .iter()
            .all(|value| present(value))
            || !matches!(self.item_kind.as_str(), "product" | "service")
            || self.catalog_item_version_number < 1
            || self.price_book_version_number < 1
            || self.quantity_micros < 1
            || self.effective_from_unix_nanos < 0
            || self.effective_at_unix_nanos < self.effective_from_unix_nanos
            || self
                .effective_to_unix_nanos
                .is_some_and(|end| self.effective_at_unix_nanos >= end)
        {
            return Err(invalid("SALES_QUOTE_PRICE_SNAPSHOT_INVALID"));
        }
        if self.promotion.as_ref().is_some_and(|promotion| {
            !present(&promotion.source_reference)
                || promotion.source_reference != promotion.source_reference.trim()
                || promotion.source_reference.len() > 240
                || promotion.source_reference.chars().any(char::is_control)
                || promotion.source_version < 1
                || self.effective_to_unix_nanos.is_none()
        }) {
            return Err(invalid("SALES_QUOTE_PROMOTION_SNAPSHOT_INVALID"));
        }
        let product = i128::from(minor(&self.unit_minor)?) * i128::from(self.quantity_micros);
        // Catalog rejects fractional minor units; Quote must not reprice them.
        if product % QUOTE_QUANTITY_SCALE != 0 {
            return Err(invalid("SALES_QUOTE_PRICE_PRECISION"));
        }
        if let Some(configuration) = &self.configuration {
            let selected: BTreeSet<&str> = configuration
                .selected_option_ids
                .iter()
                .map(String::as_str)
                .collect();
            let mapped: BTreeSet<&str> = configuration
                .selected_options
                .iter()
                .map(|option| option.option_id.as_str())
                .collect();
            if !present(&configuration.configuration_id)
                || !present(&configuration.configuration_version_id)
                || configuration.configuration_version_number < 1
                || configuration.catalog_item_id != self.catalog_item_id
                || configuration.catalog_item_version_id != self.catalog_item_version_id
                || selected.len() != configuration.selected_option_ids.len()
                || mapped.len() != configuration.selected_options.len()
                || selected != mapped
                || configuration.selected_options.iter().any(|option| {
                    !present(&option.group_id)
                        || !present(&option.group_label)
                        || !present(&option.option_id)
                        || !present(&option.option_label)
                })
            {
                return Err(invalid("SALES_QUOTE_CONFIGURATION_SNAPSHOT_INVALID"));
            }
        }
        let gross = bounded(product / QUOTE_QUANTITY_SCALE)?;
        if gross != minor(&self.resolved_total_minor)? {
            return Err(conflict("SALES_QUOTE_PRICE_TOTAL_MISMATCH"));
        }
        Ok(gross)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteLine {
    pub price: QuotePriceSnapshot,
    pub discount_bps: u32,
    pub discount_minor: String,
    pub net_minor: String,
    #[serde(default)]
    pub charges: Vec<QuoteCharge>,
}

impl QuoteLine {
    pub fn calculate(price: QuotePriceSnapshot, discount_bps: u32) -> Result<Self, SdkError> {
        Self::calculate_with_charges(price, discount_bps, Vec::new())
    }

    pub fn calculate_with_charges(
        price: QuotePriceSnapshot,
        discount_bps: u32,
        charges: Vec<QuoteCharge>,
    ) -> Result<Self, SdkError> {
        if discount_bps > 10_000 || charges.len() > 100 {
            return Err(invalid("SALES_QUOTE_DISCOUNT_INVALID"));
        }
        let gross = price.exact_total()?;
        let discount = bounded(
            (i128::from(gross) * i128::from(discount_bps) + QUOTE_DISCOUNT_SCALE / 2)
                / QUOTE_DISCOUNT_SCALE,
        )?;
        let mut charge_ids = BTreeSet::new();
        let mut charge_total = 0i128;
        for charge in &charges {
            if !charge_ids.insert(charge.charge_id.as_str()) {
                return Err(invalid("SALES_QUOTE_CHARGE_DUPLICATE"));
            }
            charge_total += i128::from(charge.exact_amount(&price.currency_code)?);
            bounded(charge_total)?;
        }
        Ok(Self {
            price,
            discount_bps,
            discount_minor: discount.to_string(),
            net_minor: (gross - discount).to_string(),
            charges,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteApprovalPolicy {
    pub version: i64,
    pub review_above_bps: u32,
    pub maximum_discount_bps: u32,
}

/// Immutable, governed cost input selected by the original Catalog owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteCostSnapshot {
    pub catalog_item_version_id: String,
    pub unit: String,
    pub currency_code: String,
    pub unit_minor: String,
    pub source_reference: String,
    pub effective_from_unix_nanos: i64,
    pub effective_to_unix_nanos: Option<i64>,
}

impl QuoteCostSnapshot {
    fn total(&self, price: &QuotePriceSnapshot) -> Result<i64, SdkError> {
        if self.catalog_item_version_id != price.catalog_item_version_id
            || self.unit != price.unit
            || self.currency_code != price.currency_code
            || !present(&self.source_reference)
            || self.source_reference.trim() != self.source_reference
            || self.source_reference.len() > 240
            || self.source_reference.chars().any(char::is_control)
            || self.effective_from_unix_nanos < 0
            || price.effective_at_unix_nanos < self.effective_from_unix_nanos
            || self
                .effective_to_unix_nanos
                .is_some_and(|end| price.effective_at_unix_nanos >= end)
        {
            return Err(invalid("SALES_QUOTE_COST_SNAPSHOT_INVALID"));
        }
        let product = i128::from(minor(&self.unit_minor)?) * i128::from(price.quantity_micros);
        if product % QUOTE_QUANTITY_SCALE != 0 {
            return Err(invalid("SALES_QUOTE_COST_PRECISION"));
        }
        bounded(product / QUOTE_QUANTITY_SCALE)
    }
}

/// Minimum margin is governed by the selected published pricing context.
/// Absence means unconfigured, not a zero threshold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteMarginRule {
    pub price_book_version_id: String,
    pub price_book_version_number: i64,
    pub minimum_margin_bps: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarginAssessment {
    Compliant,
    BelowThreshold,
    UnknownCost,
    ZeroRevenue,
    NoRule,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteLineEconomics {
    pub cost: Option<QuoteCostSnapshot>,
    pub revenue_minor: String,
    pub cost_minor: Option<String>,
    pub gross_margin_minor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteEconomics {
    pub rule: QuoteMarginRule,
    pub lines: Vec<QuoteLineEconomics>,
    pub revenue_minor: String,
    pub cost_minor: Option<String>,
    pub gross_margin_minor: Option<String>,
    // Display only; approval compares the exact signed ratio, not this rounding.
    pub margin_percent: Option<String>,
    pub assessment: MarginAssessment,
}

fn display_margin_percent(margin: i64, revenue: i64) -> String {
    let numerator = i128::from(margin).abs() * 10_000;
    let denominator = i128::from(revenue);
    let rounded = (numerator + denominator / 2) / denominator;
    let sign = if margin < 0 && rounded != 0 { "-" } else { "" };
    format!("{sign}{}.{:02}", rounded / 100, rounded % 100)
}

impl QuoteEconomics {
    fn calculate(
        lines: &[QuoteLine],
        rule: QuoteMarginRule,
        costs: Vec<Option<QuoteCostSnapshot>>,
    ) -> Result<Self, SdkError> {
        if lines.len() != costs.len()
            || lines.is_empty()
            || rule.minimum_margin_bps.is_some_and(|bps| bps > 10_000)
        {
            return Err(invalid("SALES_QUOTE_MARGIN_RULE_INVALID"));
        }
        let mut revenue = 0i128;
        let mut total_cost = 0i128;
        let mut complete = true;
        let mut results = Vec::with_capacity(lines.len());
        for (line, cost) in lines.iter().zip(costs) {
            if line.price.price_book_version_id != rule.price_book_version_id
                || line.price.price_book_version_number != rule.price_book_version_number
            {
                return Err(invalid("SALES_QUOTE_MARGIN_RULE_LINEAGE"));
            }
            // Line net is after discount and BEFORE separate tax and fee charges.
            let line_revenue = minor(&line.net_minor)?;
            revenue += i128::from(line_revenue);
            let line_cost = cost
                .as_ref()
                .map(|pin| pin.total(&line.price))
                .transpose()?;
            if let Some(amount) = line_cost {
                total_cost += i128::from(amount);
                bounded(total_cost)?;
            } else {
                complete = false;
            }
            results.push(QuoteLineEconomics {
                cost,
                revenue_minor: line_revenue.to_string(),
                cost_minor: line_cost.map(|amount| amount.to_string()),
                gross_margin_minor: line_cost.map(|amount| (line_revenue - amount).to_string()),
            });
        }
        let revenue = bounded(revenue)?;
        let cost = bounded(total_cost)?;
        let margin = revenue - cost;
        let assessment = if !complete {
            MarginAssessment::UnknownCost
        } else if revenue == 0 {
            MarginAssessment::ZeroRevenue
        } else if let Some(threshold) = rule.minimum_margin_bps {
            if i128::from(margin) * 10_000 < i128::from(revenue) * i128::from(threshold) {
                MarginAssessment::BelowThreshold
            } else {
                MarginAssessment::Compliant
            }
        } else {
            MarginAssessment::NoRule
        };
        Ok(Self {
            rule,
            lines: results,
            revenue_minor: revenue.to_string(),
            cost_minor: complete.then(|| cost.to_string()),
            gross_margin_minor: complete.then(|| margin.to_string()),
            margin_percent: (complete && revenue > 0)
                .then(|| display_margin_percent(margin, revenue)),
            assessment,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteCalculation {
    pub currency_code: String,
    pub currency_precision: u32,
    pub rounding: String,
    pub taxes_included: bool,
    pub policy: QuoteApprovalPolicy,
    pub review_required: bool,
    pub gross_minor: String,
    pub discount_minor: String,
    pub net_minor: String,
    #[serde(default = "zero_minor")]
    pub charges_minor: String,
    #[serde(default = "zero_minor")]
    pub tax_minor: String,
    #[serde(default = "zero_minor")]
    pub fee_minor: String,
    pub lines: Vec<QuoteLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub economics: Option<QuoteEconomics>,
}

impl QuoteCalculation {
    pub fn calculate(
        policy: QuoteApprovalPolicy,
        inputs: Vec<(QuotePriceSnapshot, u32)>,
    ) -> Result<Self, SdkError> {
        if policy.version < 1
            || policy.maximum_discount_bps > 10_000
            || policy.review_above_bps > policy.maximum_discount_bps
            || inputs.is_empty()
            || inputs.len() > 100
        {
            return Err(invalid("SALES_QUOTE_POLICY_OR_LINES_INVALID"));
        }
        let detailed = inputs
            .into_iter()
            .map(|(price, bps)| (price, bps, Vec::new()))
            .collect();
        Self::calculate_with_charges(policy, detailed)
    }

    pub fn calculate_with_charges(
        policy: QuoteApprovalPolicy,
        inputs: Vec<(QuotePriceSnapshot, u32, Vec<QuoteCharge>)>,
    ) -> Result<Self, SdkError> {
        if inputs.is_empty() || inputs.len() > 100 {
            return Err(invalid("SALES_QUOTE_POLICY_OR_LINES_INVALID"));
        }
        let currency_precision = quote_currency_precision(&inputs[0].0.currency_code)?;
        Self::calculate_pinned(policy, inputs, currency_precision)
    }

    fn calculate_pinned(
        policy: QuoteApprovalPolicy,
        inputs: Vec<(QuotePriceSnapshot, u32, Vec<QuoteCharge>)>,
        currency_precision: u32,
    ) -> Result<Self, SdkError> {
        if policy.version < 1
            || policy.maximum_discount_bps > 10_000
            || policy.review_above_bps > policy.maximum_discount_bps
            || inputs.is_empty()
            || inputs.len() > 100
            || currency_precision > 4
        {
            return Err(invalid("SALES_QUOTE_POLICY_OR_LINES_INVALID"));
        }
        let first = &inputs[0].0;
        let authoritative_precision = quote_currency_precision(&first.currency_code)?;
        if currency_precision != authoritative_precision {
            return Err(invalid("SALES_QUOTE_CURRENCY_PRECISION_MISMATCH"));
        }
        let currency_code = first.currency_code.clone();
        let book_id = first.price_book_id.clone();
        let book_version = first.price_book_version_id.clone();
        let book_number = first.price_book_version_number;
        let effective_at = first.effective_at_unix_nanos;
        let account = first.customer_account_id.clone();
        let segment = first.segment_id.clone();
        let channel = first.channel_id.clone();
        let mut gross: i128 = 0;
        let mut discount: i128 = 0;
        let mut charges: i128 = 0;
        let mut taxes: i128 = 0;
        let mut fees: i128 = 0;
        let mut review_required = false;
        let mut lines = Vec::with_capacity(inputs.len());
        for (price, bps, line_charges) in inputs {
            if price.currency_code != currency_code
                || price.price_book_id != book_id
                || price.price_book_version_id != book_version
                || price.price_book_version_number != book_number
                || price.effective_at_unix_nanos != effective_at
                || price.customer_account_id != account
                || price.segment_id != segment
                || price.channel_id != channel
            {
                return Err(invalid("SALES_QUOTE_MIXED_PRICING_CONTEXT"));
            }
            if bps > policy.maximum_discount_bps {
                return Err(invalid("SALES_QUOTE_DISCOUNT_POLICY_LIMIT"));
            }
            let line = QuoteLine::calculate_with_charges(price, bps, line_charges)?;
            gross += i128::from(minor(&line.price.resolved_total_minor)?);
            discount += i128::from(minor(&line.discount_minor)?);
            for charge in &line.charges {
                let amount = i128::from(minor(&charge.amount_minor)?);
                charges += amount;
                match charge.kind {
                    QuoteChargeKind::Tax => taxes += amount,
                    QuoteChargeKind::Fee => fees += amount,
                }
            }
            bounded(charges)?;
            bounded(taxes)?;
            bounded(fees)?;
            review_required |= bps > policy.review_above_bps;
            lines.push(line);
        }
        Ok(Self {
            currency_code,
            currency_precision,
            rounding: QUOTE_ROUNDING.into(),
            taxes_included: taxes > 0,
            policy,
            review_required,
            gross_minor: bounded(gross)?.to_string(),
            discount_minor: bounded(discount)?.to_string(),
            net_minor: bounded(gross - discount + charges)?.to_string(),
            charges_minor: bounded(charges)?.to_string(),
            tax_minor: bounded(taxes)?.to_string(),
            fee_minor: bounded(fees)?.to_string(),
            lines,
            economics: None,
        })
    }

    /// Called only with the original owner's selected cost versions and rule.
    pub fn with_economics(
        mut self,
        rule: QuoteMarginRule,
        costs: Vec<Option<QuoteCostSnapshot>>,
    ) -> Result<Self, SdkError> {
        let economics = QuoteEconomics::calculate(&self.lines, rule, costs)?;
        self.review_required |= economics.assessment != MarginAssessment::Compliant;
        self.economics = Some(economics);
        Ok(self)
    }

    /// Reproduce a stored calculation using only its pinned snapshots.
    pub fn verify(&self) -> Result<(), SdkError> {
        let inputs = self
            .lines
            .iter()
            .map(|line| (line.price.clone(), line.discount_bps, line.charges.clone()))
            .collect();
        let mut rebuilt =
            Self::calculate_pinned(self.policy.clone(), inputs, self.currency_precision)?;
        if let Some(economics) = &self.economics {
            rebuilt = rebuilt.with_economics(
                economics.rule.clone(),
                economics
                    .lines
                    .iter()
                    .map(|line| line.cost.clone())
                    .collect(),
            )?;
        }
        if rebuilt != *self {
            return Err(conflict("SALES_QUOTE_CALCULATION_MISMATCH"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteStatus {
    Draft,
    Submitted,
    Approved,
    Rejected,
    Accepted,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteAcceptance {
    pub source: String,
    pub evidence_ref: String,
    pub occurred_at_unix_nanos: i64,
    pub recorded_by: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteRevision {
    pub quote_id: String,
    pub deal_id: String,
    pub revision: i64,
    pub author: String,
    pub expires_at_unix_nanos: i64,
    pub calculation: QuoteCalculation,
}

impl QuoteRevision {
    pub fn validate(&self, now: i64) -> Result<(), SdkError> {
        if self.revision < 1
            || !present(&self.quote_id)
            || !present(&self.deal_id)
            || !present(&self.author)
            || now < 0
            || self.expires_at_unix_nanos <= now
        {
            return Err(invalid("SALES_QUOTE_REVISION_INVALID"));
        }
        self.calculation.verify()
    }

    pub fn review(
        &self,
        status: QuoteStatus,
        reviewer: &str,
        human_admin: bool,
        rejection_reason: Option<&str>,
        now: i64,
    ) -> Result<QuoteStatus, SdkError> {
        if !human_admin
            || !present(reviewer)
            || reviewer.starts_with("service:")
            || reviewer == self.author
        {
            return Err(SdkError::new(
                "SALES_QUOTE_REVIEWER_DENIED",
                ErrorCategory::Authorization,
                false,
                "Independent human Admin required.",
            ));
        }
        if status != QuoteStatus::Submitted || now >= self.expires_at_unix_nanos {
            return Err(conflict("SALES_QUOTE_REVIEW_STATE_CONFLICT"));
        }
        self.calculation.verify()?;
        match rejection_reason {
            Some(reason) if present(reason) => Ok(QuoteStatus::Rejected),
            Some(_) => Err(invalid("SALES_QUOTE_REJECTION_REASON_REQUIRED")),
            None => Ok(QuoteStatus::Approved),
        }
    }

    pub fn accept(
        &self,
        status: QuoteStatus,
        evidence: &QuoteAcceptance,
        actor: &str,
        now: i64,
    ) -> Result<QuoteStatus, SdkError> {
        if status != QuoteStatus::Approved || now >= self.expires_at_unix_nanos {
            return Err(conflict("SALES_QUOTE_ACCEPT_STATE_CONFLICT"));
        }
        if !present(&evidence.source)
            || !present(&evidence.evidence_ref)
            || !present(actor)
            || evidence.recorded_by != actor
            || evidence.occurred_at_unix_nanos <= 0
            || evidence.occurred_at_unix_nanos > now
        {
            return Err(invalid("SALES_QUOTE_ACCEPTANCE_EVIDENCE_REQUIRED"));
        }
        self.calculation.verify()?;
        Ok(QuoteStatus::Accepted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn price(currency: &str, amount: i64) -> QuotePriceSnapshot {
        QuotePriceSnapshot {
            catalog_item_id: "item".into(),
            catalog_item_version_id: "item-v1".into(),
            catalog_item_version_number: 1,
            item_kind: "product".into(),
            item_name: "Product".into(),
            unit: "each".into(),
            price_book_id: "book".into(),
            price_book_version_id: "book-v1".into(),
            price_book_version_number: 1,
            price_entry_id: "entry".into(),
            currency_code: currency.into(),
            quantity_micros: 1_000_000,
            unit_minor: amount.to_string(),
            resolved_total_minor: amount.to_string(),
            effective_at_unix_nanos: 10,
            effective_from_unix_nanos: 1,
            effective_to_unix_nanos: None,
            customer_account_id: None,
            segment_id: None,
            channel_id: None,
            match_explanation: "exact".into(),
            promotion: None,
            configuration: None,
        }
    }

    fn policy() -> QuoteApprovalPolicy {
        QuoteApprovalPolicy {
            version: 1,
            review_above_bps: 500,
            maximum_discount_bps: 5_000,
        }
    }

    fn cost(amount: i64) -> QuoteCostSnapshot {
        QuoteCostSnapshot {
            catalog_item_version_id: "item-v1".into(),
            unit: "each".into(),
            currency_code: "USD".into(),
            unit_minor: amount.to_string(),
            source_reference: "cost-v1".into(),
            effective_from_unix_nanos: 1,
            effective_to_unix_nanos: None,
        }
    }

    fn margin_rule(threshold: Option<u32>) -> QuoteMarginRule {
        QuoteMarginRule {
            price_book_version_id: "book-v1".into(),
            price_book_version_number: 1,
            minimum_margin_bps: threshold,
        }
    }

    #[test]
    fn exact_margin_threshold_and_unknown_are_distinct() {
        for (price_minor, cost_minor, threshold, assessment, percent) in [
            (
                4,
                Some(3),
                Some(2500),
                MarginAssessment::Compliant,
                Some("25.00"),
            ),
            (
                4,
                Some(2),
                Some(2500),
                MarginAssessment::Compliant,
                Some("50.00"),
            ),
            (
                3,
                Some(2),
                Some(3334),
                MarginAssessment::BelowThreshold,
                Some("33.33"),
            ),
            (
                3,
                Some(2),
                Some(3333),
                MarginAssessment::Compliant,
                Some("33.33"),
            ),
            (
                2,
                Some(3),
                Some(0),
                MarginAssessment::BelowThreshold,
                Some("-50.00"),
            ),
            (
                1,
                Some(0),
                Some(10000),
                MarginAssessment::Compliant,
                Some("100.00"),
            ),
            (1, None, Some(0), MarginAssessment::UnknownCost, None),
            (0, Some(0), Some(0), MarginAssessment::ZeroRevenue, None),
            (1, Some(0), None, MarginAssessment::NoRule, Some("100.00")),
        ] {
            let calculation =
                QuoteCalculation::calculate(policy(), vec![(price("USD", price_minor), 0)])
                    .unwrap()
                    .with_economics(margin_rule(threshold), vec![cost_minor.map(cost)])
                    .unwrap();
            let economics = calculation.economics.as_ref().unwrap();
            assert_eq!(economics.assessment, assessment);
            assert_eq!(economics.margin_percent.as_deref(), percent);
            assert_eq!(economics.cost_minor.is_some(), cost_minor.is_some());
            assert_eq!(
                calculation.review_required,
                assessment != MarginAssessment::Compliant
            );
            calculation.verify().unwrap();
        }
    }

    #[test]
    fn cost_quantity_overflow_is_rejected() {
        let mut pin = price("USD", 2);
        pin.quantity_micros = 2_000_000;
        pin.resolved_total_minor = "4".into();
        assert!(
            QuoteCalculation::calculate(policy(), vec![(pin, 0)])
                .unwrap()
                .with_economics(margin_rule(Some(0)), vec![Some(cost(i64::MAX))])
                .is_err()
        );
    }

    #[test]
    fn margin_excludes_charges_and_verifies_immutable_evidence() {
        let mut calculation = QuoteCalculation::calculate_with_charges(
            policy(),
            vec![(
                price("USD", 5),
                1000,
                vec![
                    charge("tax", QuoteChargeKind::Tax, 8),
                    charge("fee", QuoteChargeKind::Fee, 2),
                ],
            )],
        )
        .unwrap()
        .with_economics(margin_rule(Some(2500)), vec![Some(cost(3))])
        .unwrap();
        let economics = calculation.economics.as_ref().unwrap();
        assert_eq!(calculation.net_minor, "14");
        assert_eq!(economics.revenue_minor, "4");
        assert_eq!(economics.gross_margin_minor.as_deref(), Some("1"));
        assert!(calculation.review_required);
        calculation.verify().unwrap();
        calculation.economics.as_mut().unwrap().revenue_minor = "14".into();
        assert!(calculation.verify().is_err());
        let mut wrong = cost(3);
        wrong.currency_code = "EUR".into();
        assert!(
            QuoteCalculation::calculate(policy(), vec![(price("USD", 5), 0)])
                .unwrap()
                .with_economics(margin_rule(Some(0)), vec![Some(wrong)])
                .is_err()
        );
        let mut fractional = price("USD", 2);
        fractional.quantity_micros = 500_000;
        fractional.resolved_total_minor = "1".into();
        assert!(
            QuoteCalculation::calculate(policy(), vec![(fractional, 0)])
                .unwrap()
                .with_economics(margin_rule(Some(0)), vec![Some(cost(1))])
                .is_err()
        );
    }

    #[test]
    fn exact_money_and_rounding() {
        for (currency, precision) in [("JPY", 0), ("EUR", 2), ("KWD", 3)] {
            let calculation =
                QuoteCalculation::calculate(policy(), vec![(price(currency, 5), 1_000)]).unwrap();
            assert_eq!(calculation.currency_precision, precision);
            assert_eq!(calculation.discount_minor, "1");
            assert_eq!(calculation.net_minor, "4");
            assert!(calculation.review_required);
            calculation.verify().unwrap();
        }
        let mut fractional = price("USD", 1);
        fractional.quantity_micros = 500_000;
        assert!(fractional.exact_total().is_err());
        assert!(QuoteCalculation::calculate(policy(), vec![(price("USD", 1), 5_001)]).is_err());
        assert!(
            QuoteCalculation::calculate(
                policy(),
                vec![(price("USD", i64::MAX), 0), (price("USD", 1), 0)]
            )
            .is_err()
        );
    }

    proptest::proptest! {
        #[test]
        fn pinned_calculation_is_exact_and_reproducible(
            amount in 0i64..=i64::MAX,
            bps in 0u32..=5_000,
            currency_index in 0usize..5,
        ) {
            let currency = ["JPY", "USD", "KWD", "CLF", "PLN"][currency_index];
            let input = vec![(price(currency, amount), bps)];
            let calculation = QuoteCalculation::calculate(policy(), input.clone()).unwrap();
            let repeated = QuoteCalculation::calculate(policy(), input).unwrap();
            let discount = calculation.discount_minor.parse::<i128>().unwrap();
            let net = calculation.net_minor.parse::<i128>().unwrap();
            let numerator = i128::from(amount) * i128::from(bps);
            proptest::prop_assert_eq!(discount, (numerator + 5_000) / 10_000);
            proptest::prop_assert_eq!(net + discount, i128::from(amount));
            proptest::prop_assert_eq!(calculation.review_required, bps > 500);
            calculation.verify().unwrap();
            proptest::prop_assert_eq!(calculation, repeated);
        }
    }

    #[test]
    fn version_and_calculation_evidence_are_checked() {
        let mut other = price("USD", 100);
        other.price_book_version_id = "book-v2".into();
        assert!(
            QuoteCalculation::calculate(policy(), vec![(price("USD", 100), 0), (other, 0)])
                .is_err()
        );
        let mut invalid_precision =
            QuoteCalculation::calculate(policy(), vec![(price("USD", 100), 0)]).unwrap();
        invalid_precision.currency_precision = 3;
        assert_eq!(
            invalid_precision.verify().unwrap_err().code,
            "SALES_QUOTE_CURRENCY_PRECISION_MISMATCH"
        );

        let mut calculation =
            QuoteCalculation::calculate(policy(), vec![(price("USD", 100), 500)]).unwrap();
        assert!(!calculation.review_required);
        calculation.net_minor = "99".into();
        assert!(calculation.verify().is_err());
    }

    #[test]
    fn internal_approval_is_not_customer_acceptance() {
        let revision = QuoteRevision {
            quote_id: "quote".into(),
            deal_id: "deal".into(),
            revision: 1,
            author: "author".into(),
            expires_at_unix_nanos: 100,
            calculation: QuoteCalculation::calculate(policy(), vec![(price("USD", 100), 0)])
                .unwrap(),
        };
        assert!(
            revision
                .review(QuoteStatus::Submitted, "author", true, None, 20)
                .is_err()
        );
        assert!(
            revision
                .review(QuoteStatus::Submitted, "viewer", false, None, 20)
                .is_err()
        );
        assert_eq!(
            revision
                .review(QuoteStatus::Submitted, "reviewer", true, None, 20)
                .unwrap(),
            QuoteStatus::Approved
        );
        let mut evidence = QuoteAcceptance {
            source: "email".into(),
            evidence_ref: String::new(),
            occurred_at_unix_nanos: 20,
            recorded_by: "reviewer".into(),
        };
        assert!(
            revision
                .accept(QuoteStatus::Approved, &evidence, "reviewer", 21)
                .is_err()
        );
        evidence.evidence_ref = "immutable-message-id".into();
        assert_eq!(
            revision
                .accept(QuoteStatus::Approved, &evidence, "reviewer", 21)
                .unwrap(),
            QuoteStatus::Accepted
        );
        assert!(
            revision
                .accept(QuoteStatus::Approved, &evidence, "reviewer", 100)
                .is_err()
        );
    }

    fn charge(id: &str, kind: QuoteChargeKind, amount: i64) -> QuoteCharge {
        QuoteCharge {
            charge_id: id.into(),
            label: format!("{id} charge"),
            kind,
            amount_minor: amount.to_string(),
            currency_code: "USD".into(),
            source_kind: QuoteChargeSourceKind::GovernedInput,
            source_reference: "approved-tax-policy-v1".into(),
            source_version: 1,
            evidence_ref: format!("evidence:{id}"),
            rounding_policy: QUOTE_CHARGE_ROUNDING.into(),
        }
    }

    #[test]
    fn exact_governed_tax_and_fee_charges_are_included_in_quote_total() {
        let calculation = QuoteCalculation::calculate_with_charges(
            policy(),
            vec![(
                price("USD", 100),
                1_000,
                vec![
                    charge("tax-1", QuoteChargeKind::Tax, 8),
                    charge("fee-1", QuoteChargeKind::Fee, 2),
                ],
            )],
        )
        .unwrap();
        assert_eq!(calculation.gross_minor, "100");
        assert_eq!(calculation.discount_minor, "10");
        assert_eq!(calculation.charges_minor, "10");
        assert_eq!(calculation.tax_minor, "8");
        assert_eq!(calculation.fee_minor, "2");
        assert_eq!(calculation.net_minor, "100");
        assert!(calculation.taxes_included);
        assert_eq!(calculation.lines[0].net_minor, "90");
        assert_eq!(calculation.lines[0].charges.len(), 2);
        calculation.verify().unwrap();
    }

    #[test]
    fn charge_math_rejects_missing_evidence_wrong_currency_rounding_and_duplicates() {
        let mut missing_evidence = charge("tax-1", QuoteChargeKind::Tax, 8);
        missing_evidence.evidence_ref.clear();
        assert!(
            QuoteLine::calculate_with_charges(price("USD", 100), 0, vec![missing_evidence])
                .is_err()
        );

        let mut wrong_currency = charge("tax-2", QuoteChargeKind::Tax, 8);
        wrong_currency.currency_code = "EUR".into();
        assert!(
            QuoteLine::calculate_with_charges(price("USD", 100), 0, vec![wrong_currency]).is_err()
        );

        let mut wrong_rounding = charge("fee-2", QuoteChargeKind::Fee, 2);
        wrong_rounding.rounding_policy = "HALF_UP_RATE_V1".into();
        assert!(
            QuoteLine::calculate_with_charges(price("USD", 100), 0, vec![wrong_rounding]).is_err()
        );

        let duplicate = charge("tax-3", QuoteChargeKind::Tax, 8);
        assert_eq!(
            QuoteLine::calculate_with_charges(
                price("USD", 100),
                0,
                vec![duplicate.clone(), duplicate]
            )
            .unwrap_err()
            .code,
            "SALES_QUOTE_CHARGE_DUPLICATE"
        );
    }

    #[test]
    fn configuration_snapshot_must_pin_the_exact_catalog_item_version() {
        let mut snapshot = price("USD", 100);
        snapshot.configuration = Some(QuoteConfigurationSnapshot {
            configuration_id: "config-1".into(),
            configuration_version_id: "config-v2".into(),
            configuration_version_number: 2,
            catalog_item_id: "item".into(),
            catalog_item_version_id: "item-v1".into(),
            family: "Hardware".into(),
            category: "Workstations".into(),
            selected_option_ids: vec!["cpu-x86".into()],
            selected_bundle_ids: vec![],
            selected_options: vec![QuoteConfigurationOptionSnapshot {
                group_id: "cpu".into(),
                group_label: "Processor".into(),
                option_id: "cpu-x86".into(),
                option_label: "x86".into(),
            }],
        });
        assert!(snapshot.exact_total().is_ok());
        snapshot
            .configuration
            .as_mut()
            .unwrap()
            .catalog_item_version_id = "item-v2".into();
        assert_eq!(
            snapshot.exact_total().unwrap_err().code,
            "SALES_QUOTE_CONFIGURATION_SNAPSHOT_INVALID"
        );
    }
}
