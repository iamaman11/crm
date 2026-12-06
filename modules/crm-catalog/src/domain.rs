//! Deterministic catalog and price-book domain rules.
//! Money is integer minor units; quantity is a canonical decimal scaled to 10^-6.
//! Effective intervals and quantity tiers are half-open: [from,to) and [min,max).
use crm_core_contracts::CurrencyCode;
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

const QUANTITY_SCALE: u64 = 1_000_000;
const MAX_NAME_BYTES: usize = 240;
const MAX_TEXT_BYTES: usize = 4_000;

fn failure(code: &'static str, category: ErrorCategory, message: &'static str) -> SdkError {
    SdkError::new(code, category, false, message)
}

fn validate_id(value: &str, code: &'static str) -> Result<(), SdkError> {
    if value != value.trim() || value.contains('/') || RecordId::try_new(value.to_owned()).is_err()
    {
        return Err(failure(
            code,
            ErrorCategory::InvalidArgument,
            "A valid resource identifier is required.",
        ));
    }
    Ok(())
}

fn required_text(value: &str, maximum: usize, code: &'static str) -> Result<(), SdkError> {
    if value.trim().is_empty()
        || value != value.trim()
        || value.len() > maximum
        || value.chars().any(char::is_control)
    {
        return Err(failure(
            code,
            ErrorCategory::InvalidArgument,
            "The value is empty, padded or too long.",
        ));
    }
    Ok(())
}

fn optional_text(value: &str, maximum: usize, code: &'static str) -> Result<(), SdkError> {
    if value != value.trim() || value.len() > maximum || value.chars().any(char::is_control) {
        return Err(failure(
            code,
            ErrorCategory::InvalidArgument,
            "The value is padded or too long.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CatalogItemKind {
    Product,
    Service,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CatalogLifecycle {
    Active,
    Inactive,
    Retired,
}

/// Governed cost input for one currency and half-open validity interval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogCost {
    pub currency_code: String,
    pub unit_amount_minor_units: i64,
    pub source_reference: String,
    pub effective_from_unix_nanos: i64,
    pub effective_to_unix_nanos: Option<i64>,
}

impl CatalogCost {
    pub fn validate(&self) -> Result<(), SdkError> {
        CurrencyCode::try_new(self.currency_code.clone()).map_err(|_| {
            failure(
                "CATALOG_COST_CURRENCY_INVALID",
                ErrorCategory::InvalidArgument,
                "Unsupported cost currency.",
            )
        })?;
        required_text(&self.source_reference, 240, "CATALOG_COST_SOURCE_REQUIRED")?;
        if self.unit_amount_minor_units < 0
            || self.effective_from_unix_nanos < 0
            || self
                .effective_to_unix_nanos
                .is_some_and(|end| end <= self.effective_from_unix_nanos)
        {
            return Err(failure(
                "CATALOG_COST_INVALID",
                ErrorCategory::InvalidArgument,
                "Invalid cost or validity interval.",
            ));
        }
        Ok(())
    }

    pub fn effective_at(&self, currency: &str, at: i64) -> bool {
        self.currency_code == currency
            && at >= self.effective_from_unix_nanos
            && self.effective_to_unix_nanos.is_none_or(|end| at < end)
    }
}

/// A present empty schedule removes all known costs in a new item version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogCostSchedule {
    pub costs: Vec<CatalogCost>,
}

impl CatalogCostSchedule {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.costs.len() > 100 {
            return Err(failure(
                "CATALOG_COST_LIMIT",
                ErrorCategory::InvalidArgument,
                "Too many cost intervals.",
            ));
        }
        for (index, cost) in self.costs.iter().enumerate() {
            cost.validate()?;
            for other in &self.costs[..index] {
                if cost.currency_code == other.currency_code
                    && cost
                        .effective_to_unix_nanos
                        .is_none_or(|end| other.effective_from_unix_nanos < end)
                    && other
                        .effective_to_unix_nanos
                        .is_none_or(|end| cost.effective_from_unix_nanos < end)
                {
                    return Err(failure(
                        "CATALOG_COST_INTERVAL_OVERLAP",
                        ErrorCategory::InvalidArgument,
                        "Overlapping cost intervals in one currency.",
                    ));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogItemVersion {
    pub item_id: String,
    pub version_id: String,
    pub version_number: i64,
    pub kind: CatalogItemKind,
    pub sku: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub family: String,
    pub unit: String,
    pub lifecycle: CatalogLifecycle,
    pub created_at_unix_nanos: i64,
    pub published_at_unix_nanos: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_terms: Option<crate::service_terms::ServiceTerms>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_schedule: Option<CatalogCostSchedule>,
}

impl CatalogItemVersion {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        item_id: String,
        version_id: String,
        version_number: i64,
        kind: CatalogItemKind,
        sku: String,
        name: String,
        description: String,
        category: String,
        family: String,
        unit: String,
        lifecycle: CatalogLifecycle,
        created_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_id(&item_id, "CATALOG_ITEM_ID_INVALID")?;
        validate_id(&version_id, "CATALOG_ITEM_VERSION_ID_INVALID")?;
        required_text(&sku, 64, "CATALOG_ITEM_SKU_INVALID")?;
        required_text(&name, MAX_NAME_BYTES, "CATALOG_ITEM_NAME_INVALID")?;
        required_text(&unit, 40, "CATALOG_ITEM_UNIT_INVALID")?;
        optional_text(
            &description,
            MAX_TEXT_BYTES,
            "CATALOG_ITEM_DESCRIPTION_INVALID",
        )?;
        optional_text(&category, 120, "CATALOG_ITEM_CATEGORY_INVALID")?;
        optional_text(&family, 120, "CATALOG_ITEM_FAMILY_INVALID")?;
        if version_number < 1 || created_at_unix_nanos < 0 {
            return Err(failure(
                "CATALOG_ITEM_VERSION_INVALID",
                ErrorCategory::InvalidArgument,
                "Version and creation time must be positive.",
            ));
        }
        Ok(Self {
            item_id,
            version_id,
            version_number,
            kind,
            sku,
            name,
            description,
            category,
            family,
            unit,
            lifecycle,
            created_at_unix_nanos,
            published_at_unix_nanos: None,
            service_terms: None,
            cost_schedule: None,
        })
    }

    pub fn validate_persisted(&self) -> Result<(), SdkError> {
        let rebuilt = Self::new(
            self.item_id.clone(),
            self.version_id.clone(),
            self.version_number,
            self.kind,
            self.sku.clone(),
            self.name.clone(),
            self.description.clone(),
            self.category.clone(),
            self.family.clone(),
            self.unit.clone(),
            self.lifecycle,
            self.created_at_unix_nanos,
        )?;
        if self
            .published_at_unix_nanos
            .is_some_and(|at| at < self.created_at_unix_nanos)
        {
            return Err(failure(
                "CATALOG_ITEM_PERSISTED_TIME_INVALID",
                ErrorCategory::InvalidArgument,
                "Published time cannot precede creation time.",
            ));
        }
        if let Some(terms) = &self.service_terms {
            terms.validate()?;
        }
        if let Some(schedule) = &self.cost_schedule {
            schedule.validate()?;
        }
        let _ = rebuilt;
        Ok(())
    }

    /// The caller selects an exact published item version; no currency conversion.
    pub fn resolve_cost(&self, currency: &str, at: i64) -> Option<&CatalogCost> {
        if self.lifecycle != CatalogLifecycle::Active
            || self
                .published_at_unix_nanos
                .is_none_or(|published| at < published)
        {
            return None;
        }
        self.cost_schedule
            .as_ref()?
            .costs
            .iter()
            .find(|cost| cost.effective_at(currency, at))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PriceBookVersion {
    pub price_book_id: String,
    pub version_id: String,
    pub version_number: i64,
    pub name: String,
    pub created_at_unix_nanos: i64,
    pub published_at_unix_nanos: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub minimum_margin_bps: Option<u32>,
}

impl PriceBookVersion {
    pub fn new(
        price_book_id: String,
        version_id: String,
        version_number: i64,
        name: String,
        created_at_unix_nanos: i64,
    ) -> Result<Self, SdkError> {
        validate_id(&price_book_id, "CATALOG_PRICE_BOOK_ID_INVALID")?;
        validate_id(&version_id, "CATALOG_PRICE_BOOK_VERSION_ID_INVALID")?;
        required_text(&name, MAX_NAME_BYTES, "CATALOG_PRICE_BOOK_NAME_INVALID")?;
        if version_number < 1 || created_at_unix_nanos < 0 {
            return Err(failure(
                "CATALOG_PRICE_BOOK_VERSION_INVALID",
                ErrorCategory::InvalidArgument,
                "Version and creation time must be positive.",
            ));
        }
        Ok(Self {
            price_book_id,
            version_id,
            version_number,
            name,
            created_at_unix_nanos,
            published_at_unix_nanos: None,
            minimum_margin_bps: None,
        })
    }

    pub fn validate_persisted(&self) -> Result<(), SdkError> {
        Self::new(
            self.price_book_id.clone(),
            self.version_id.clone(),
            self.version_number,
            self.name.clone(),
            self.created_at_unix_nanos,
        )?;
        if self
            .published_at_unix_nanos
            .is_some_and(|at| at < self.created_at_unix_nanos)
        {
            return Err(failure(
                "CATALOG_PRICE_BOOK_PERSISTED_TIME_INVALID",
                ErrorCategory::InvalidArgument,
                "Published time cannot precede creation time.",
            ));
        }
        if self.minimum_margin_bps.is_some_and(|value| value > 10_000) {
            return Err(failure(
                "CATALOG_MINIMUM_MARGIN_INVALID",
                ErrorCategory::InvalidArgument,
                "Margin threshold must be between zero and 10000 basis points.",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PromotionReference {
    pub source_reference: String,
    pub source_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PriceEntry {
    pub price_entry_id: String,
    pub price_book_id: String,
    pub price_book_version_id: String,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub currency_code: String,
    pub unit_amount_minor_units: i64,
    pub quantity_min_micros: u64,
    pub quantity_max_micros: Option<u64>,
    pub effective_from_unix_nanos: i64,
    pub effective_to_unix_nanos: Option<i64>,
    pub customer_account_id: Option<String>,
    pub segment_id: Option<String>,
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub promotion: Option<PromotionReference>,
}

impl PriceEntry {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        price_entry_id: String,
        price_book_id: String,
        price_book_version_id: String,
        catalog_item_id: String,
        catalog_item_version_id: String,
        currency_code: String,
        unit_amount_minor_units: i64,
        quantity_min: &str,
        quantity_max: Option<&str>,
        effective_from_unix_nanos: i64,
        effective_to_unix_nanos: Option<i64>,
        customer_account_id: Option<String>,
        segment_id: Option<String>,
        channel_id: Option<String>,
    ) -> Result<Self, SdkError> {
        for (value, code) in [
            (price_entry_id.as_str(), "CATALOG_PRICE_ENTRY_ID_INVALID"),
            (price_book_id.as_str(), "CATALOG_PRICE_BOOK_ID_INVALID"),
            (
                price_book_version_id.as_str(),
                "CATALOG_PRICE_BOOK_VERSION_ID_INVALID",
            ),
            (catalog_item_id.as_str(), "CATALOG_ITEM_ID_INVALID"),
            (
                catalog_item_version_id.as_str(),
                "CATALOG_ITEM_VERSION_ID_INVALID",
            ),
        ] {
            validate_id(value, code)?;
        }
        CurrencyCode::try_new(currency_code.clone()).map_err(|_| {
            failure(
                "CATALOG_CURRENCY_INVALID",
                ErrorCategory::InvalidArgument,
                "Currency must be a current ISO 4217 code with a minor unit.",
            )
        })?;
        if unit_amount_minor_units < 0 {
            return Err(failure(
                "CATALOG_PRICE_NEGATIVE",
                ErrorCategory::InvalidArgument,
                "Unit price cannot be negative.",
            ));
        }
        let quantity_min_micros = parse_quantity(quantity_min)?;
        let quantity_max_micros = quantity_max.map(parse_quantity).transpose()?;
        if quantity_max_micros.is_some_and(|max| max <= quantity_min_micros) {
            return Err(failure(
                "CATALOG_QUANTITY_TIER_INVALID",
                ErrorCategory::InvalidArgument,
                "Quantity upper bound must be greater than its lower bound.",
            ));
        }
        if effective_from_unix_nanos < 0
            || effective_to_unix_nanos.is_some_and(|to| to <= effective_from_unix_nanos)
        {
            return Err(failure(
                "CATALOG_EFFECTIVE_INTERVAL_INVALID",
                ErrorCategory::InvalidArgument,
                "Effective interval must be a valid half-open UTC interval.",
            ));
        }
        for (value, code) in [
            (
                customer_account_id.as_deref(),
                "CATALOG_CUSTOMER_ACCOUNT_ID_INVALID",
            ),
            (segment_id.as_deref(), "CATALOG_SEGMENT_ID_INVALID"),
            (channel_id.as_deref(), "CATALOG_CHANNEL_ID_INVALID"),
        ] {
            if let Some(value) = value {
                validate_id(value, code)?;
            }
        }
        Ok(Self {
            price_entry_id,
            price_book_id,
            price_book_version_id,
            catalog_item_id,
            catalog_item_version_id,
            currency_code,
            unit_amount_minor_units,
            quantity_min_micros,
            quantity_max_micros,
            effective_from_unix_nanos,
            effective_to_unix_nanos,
            customer_account_id,
            segment_id,
            channel_id,
            promotion: None,
        })
    }

    pub fn with_promotion(
        mut self,
        promotion: Option<PromotionReference>,
    ) -> Result<Self, SdkError> {
        if let Some(value) = &promotion {
            required_text(
                &value.source_reference,
                MAX_NAME_BYTES,
                "CATALOG_PROMOTION_REFERENCE_INVALID",
            )?;
            if value.source_version < 1 || self.effective_to_unix_nanos.is_none() {
                return Err(failure(
                    "CATALOG_PROMOTION_REFERENCE_INVALID",
                    ErrorCategory::InvalidArgument,
                    "A promotion requires a positive source version and a finite effective interval.",
                ));
            }
        }
        self.promotion = promotion;
        Ok(self)
    }
}

/// Parse a canonical positive decimal quantity with at most six fractional digits.
/// No exponent, sign, whitespace, leading zero or redundant trailing zero is accepted.
pub fn parse_quantity(value: &str) -> Result<u64, SdkError> {
    if value.is_empty() || value != value.trim() {
        return Err(failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity must be a canonical positive decimal string.",
        ));
    }
    let (whole, fraction) = match value.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (value, None),
    };
    if whole.is_empty()
        || (whole.len() > 1 && whole.starts_with('0'))
        || !whole.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity must not contain a sign, exponent or leading zero.",
        ));
    }
    let fractional = match fraction {
        None => "",
        Some(part)
            if (1..=6).contains(&part.len())
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && !part.ends_with('0') =>
        {
            part
        }
        Some(_) => {
            return Err(failure(
                "CATALOG_QUANTITY_INVALID",
                ErrorCategory::InvalidArgument,
                "Quantity must use one to six canonical fractional digits.",
            ));
        }
    };
    let integer = whole.parse::<u64>().map_err(|_| {
        failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity is outside the supported range.",
        )
    })?;
    let base = integer.checked_mul(QUANTITY_SCALE).ok_or_else(|| {
        failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity is outside the supported range.",
        )
    })?;
    let fraction_value = if fractional.is_empty() {
        0
    } else {
        let parsed = fractional.parse::<u64>().map_err(|_| {
            failure(
                "CATALOG_QUANTITY_INVALID",
                ErrorCategory::InvalidArgument,
                "Quantity is invalid.",
            )
        })?;
        parsed
            .checked_mul(10_u64.pow((6 - fractional.len()) as u32))
            .ok_or_else(|| {
                failure(
                    "CATALOG_QUANTITY_INVALID",
                    ErrorCategory::InvalidArgument,
                    "Quantity is outside the supported range.",
                )
            })?
    };
    let result = base.checked_add(fraction_value).ok_or_else(|| {
        failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity is outside the supported range.",
        )
    })?;
    if result == 0 || result > i64::MAX as u64 {
        return Err(failure(
            "CATALOG_QUANTITY_INVALID",
            ErrorCategory::InvalidArgument,
            "Quantity must be positive and fit the exact D1 integer range.",
        ));
    }
    Ok(result)
}

pub fn format_quantity(value: u64) -> String {
    let whole = value / QUANTITY_SCALE;
    let fraction = value % QUANTITY_SCALE;
    if fraction == 0 {
        return whole.to_string();
    }
    let mut digits = format!("{fraction:06}");
    while digits.ends_with('0') {
        digits.pop();
    }
    format!("{whole}.{digits}")
}

/// Reject two-dimensional overlaps for the same exact book/item/customer/segment/channel tuple.
/// Currency is deliberately not part of the key: a second currency must not make an otherwise
/// ambiguous quantity/time rectangle valid.
pub fn validate_no_overlap(
    existing: &[PriceEntry],
    candidate: &PriceEntry,
) -> Result<(), SdkError> {
    let candidate_time_end = candidate.effective_to_unix_nanos.unwrap_or(i64::MAX);
    let candidate_quantity_end = candidate.quantity_max_micros.unwrap_or(u64::MAX);
    let overlaps = existing.iter().any(|entry| {
        if entry.price_book_id != candidate.price_book_id
            || entry.price_book_version_id != candidate.price_book_version_id
            || entry.catalog_item_id != candidate.catalog_item_id
            || entry.catalog_item_version_id != candidate.catalog_item_version_id
            || entry.customer_account_id != candidate.customer_account_id
            || entry.segment_id != candidate.segment_id
            || entry.channel_id != candidate.channel_id
        {
            return false;
        }
        let entry_time_end = entry.effective_to_unix_nanos.unwrap_or(i64::MAX);
        let entry_quantity_end = entry.quantity_max_micros.unwrap_or(u64::MAX);
        entry.effective_from_unix_nanos < candidate_time_end
            && candidate.effective_from_unix_nanos < entry_time_end
            && entry.quantity_min_micros < candidate_quantity_end
            && candidate.quantity_min_micros < entry_quantity_end
    });
    if overlaps {
        return Err(failure(
            "CATALOG_PRICE_ENTRY_OVERLAP",
            ErrorCategory::Conflict,
            "A price entry already covers an overlapping time and quantity range for this exact context.",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvePriceRequest {
    pub price_book_id: String,
    pub price_book_version_id: String,
    pub catalog_item_version_id: String,
    pub quantity: String,
    pub currency_code: String,
    pub effective_at_unix_nanos: i64,
    pub customer_account_id: Option<String>,
    pub segment_id: Option<String>,
    pub channel_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedPrice {
    pub price_book_id: String,
    pub price_book_version_id: String,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub price_entry_id: String,
    pub quantity: String,
    pub unit: String,
    pub currency_code: String,
    pub unit_amount_minor_units: i64,
    pub total_amount_minor_units: i64,
    pub effective_from_unix_nanos: i64,
    pub effective_to_unix_nanos: Option<i64>,
    pub match_explanation: String,
    pub promotion: Option<PromotionReference>,
}

pub fn resolve_price(
    book: &PriceBookVersion,
    item: &CatalogItemVersion,
    current_item_lifecycle: CatalogLifecycle,
    entries: &[PriceEntry],
    request: &ResolvePriceRequest,
) -> Result<ResolvedPrice, SdkError> {
    if book.price_book_id != request.price_book_id
        || book.version_id != request.price_book_version_id
        || book.published_at_unix_nanos.is_none()
    {
        return Err(failure(
            "CATALOG_PRICE_BOOK_VERSION_MISMATCH",
            ErrorCategory::Conflict,
            "The explicitly selected Price Book version is missing, unpublished or does not belong to the selected book.",
        ));
    }
    if item.version_id != request.catalog_item_version_id
        || item.published_at_unix_nanos.is_none()
        || current_item_lifecycle != CatalogLifecycle::Active
    {
        return Err(failure(
            "CATALOG_ITEM_VERSION_UNAVAILABLE",
            ErrorCategory::Conflict,
            "The exact item version is not published or the current item is unavailable for new selection.",
        ));
    }
    validate_id(&request.price_book_id, "CATALOG_PRICE_BOOK_ID_INVALID")?;
    validate_id(
        &request.price_book_version_id,
        "CATALOG_PRICE_BOOK_VERSION_ID_INVALID",
    )?;
    validate_id(
        &request.catalog_item_version_id,
        "CATALOG_ITEM_VERSION_ID_INVALID",
    )?;
    let quantity = parse_quantity(&request.quantity)?;
    CurrencyCode::try_new(request.currency_code.clone()).map_err(|_| {
        failure(
            "CATALOG_CURRENCY_INVALID",
            ErrorCategory::InvalidArgument,
            "Currency must be a current ISO 4217 code with a minor unit.",
        )
    })?;
    if request.effective_at_unix_nanos < 0 {
        return Err(failure(
            "CATALOG_EFFECTIVE_AT_INVALID",
            ErrorCategory::InvalidArgument,
            "Pricing instant must be a valid UTC timestamp.",
        ));
    }
    for (value, code) in [
        (
            request.customer_account_id.as_deref(),
            "CATALOG_CUSTOMER_ACCOUNT_ID_INVALID",
        ),
        (request.segment_id.as_deref(), "CATALOG_SEGMENT_ID_INVALID"),
        (request.channel_id.as_deref(), "CATALOG_CHANNEL_ID_INVALID"),
    ] {
        if let Some(value) = value {
            validate_id(value, code)?;
        }
    }
    let matches: Vec<_> = entries
        .iter()
        .filter(|entry| {
            entry.price_book_id == request.price_book_id
                && entry.price_book_version_id == request.price_book_version_id
                && entry.catalog_item_id == item.item_id
                && entry.catalog_item_version_id == request.catalog_item_version_id
                && entry.currency_code == request.currency_code
                && entry.customer_account_id == request.customer_account_id
                && entry.segment_id == request.segment_id
                && entry.channel_id == request.channel_id
                && entry.effective_from_unix_nanos <= request.effective_at_unix_nanos
                && entry
                    .effective_to_unix_nanos
                    .is_none_or(|to| request.effective_at_unix_nanos < to)
                && entry.quantity_min_micros <= quantity
                && entry.quantity_max_micros.is_none_or(|to| quantity < to)
        })
        .collect();
    if matches.is_empty() {
        return Err(failure(
            "CATALOG_PRICE_NOT_FOUND",
            ErrorCategory::NotFound,
            "No price entry matches the exact book, item, time, quantity and customer context.",
        ));
    }
    if matches.len() != 1 {
        return Err(failure(
            "CATALOG_PRICE_AMBIGUOUS",
            ErrorCategory::Conflict,
            "More than one price entry matches the exact request.",
        ));
    }
    let entry = matches[0];
    let product = i128::from(entry.unit_amount_minor_units)
        .checked_mul(i128::from(quantity))
        .ok_or_else(|| {
            failure(
                "CATALOG_PRICE_OVERFLOW",
                ErrorCategory::InvalidArgument,
                "Calculated price exceeds the supported exact range.",
            )
        })?;
    if product % i128::from(QUANTITY_SCALE) != 0 {
        return Err(failure(
            "CATALOG_PRICE_PRECISION",
            ErrorCategory::InvalidArgument,
            "The requested quantity would produce a fractional minor unit.",
        ));
    }
    let total = product / i128::from(QUANTITY_SCALE);
    let total_amount_minor_units = i64::try_from(total).map_err(|_| {
        failure(
            "CATALOG_PRICE_OVERFLOW",
            ErrorCategory::InvalidArgument,
            "Calculated price exceeds the supported exact range.",
        )
    })?;
    let explanation = format!(
        "Exact match: Price Book {} version {}; item {} version {}; unit {}; currency {}; quantity {}; customer {}; segment {}; channel {}; effective interval [{},{}).",
        book.price_book_id,
        book.version_number,
        item.item_id,
        item.version_number,
        item.unit,
        request.currency_code,
        format_quantity(quantity),
        request
            .customer_account_id
            .as_deref()
            .unwrap_or("not scoped"),
        request.segment_id.as_deref().unwrap_or("not scoped"),
        request.channel_id.as_deref().unwrap_or("not scoped"),
        entry.effective_from_unix_nanos,
        entry
            .effective_to_unix_nanos
            .map_or_else(|| "infinity".to_owned(), |value| value.to_string())
    );
    Ok(ResolvedPrice {
        price_book_id: book.price_book_id.clone(),
        price_book_version_id: book.version_id.clone(),
        catalog_item_id: item.item_id.clone(),
        catalog_item_version_id: item.version_id.clone(),
        price_entry_id: entry.price_entry_id.clone(),
        quantity: format_quantity(quantity),
        unit: item.unit.clone(),
        currency_code: entry.currency_code.clone(),
        unit_amount_minor_units: entry.unit_amount_minor_units,
        total_amount_minor_units,
        effective_from_unix_nanos: entry.effective_from_unix_nanos,
        effective_to_unix_nanos: entry.effective_to_unix_nanos,
        match_explanation: explanation,
        promotion: entry.promotion.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(lifecycle: CatalogLifecycle, published: bool) -> CatalogItemVersion {
        let mut item = CatalogItemVersion::new(
            "item-1".into(),
            "item-v1".into(),
            1,
            CatalogItemKind::Product,
            "SKU-1".into(),
            "Product one".into(),
            "Description".into(),
            "Hardware".into(),
            "Components".into(),
            "each".into(),
            lifecycle,
            10,
        )
        .unwrap();
        if published {
            item.published_at_unix_nanos = Some(20);
        }
        item
    }

    #[test]
    fn cost_intervals_currency_and_explicit_zero() {
        let mut value = item(CatalogLifecycle::Active, true);
        let zero = CatalogCost {
            currency_code: "USD".into(),
            unit_amount_minor_units: 0,
            source_reference: "cost-v1".into(),
            effective_from_unix_nanos: 20,
            effective_to_unix_nanos: Some(40),
        };
        let next = CatalogCost {
            unit_amount_minor_units: 5,
            effective_from_unix_nanos: 40,
            effective_to_unix_nanos: None,
            ..zero.clone()
        };
        let schedule = CatalogCostSchedule {
            costs: vec![zero.clone(), next.clone()],
        };
        schedule.validate().unwrap();
        let overlapping = CatalogCostSchedule {
            costs: vec![zero.clone(), zero.clone()],
        };
        assert_eq!(
            overlapping.validate().unwrap_err().code,
            "CATALOG_COST_INTERVAL_OVERLAP"
        );
        value.cost_schedule = Some(schedule);
        assert!(value.resolve_cost("USD", 19).is_none());
        assert_eq!(value.resolve_cost("USD", 20), Some(&zero));
        assert_eq!(value.resolve_cost("USD", 40), Some(&next));
        assert!(value.resolve_cost("EUR", 40).is_none());
        value.cost_schedule = Some(CatalogCostSchedule {
            costs: vec![zero.clone()],
        });
        assert!(value.resolve_cost("USD", 40).is_none());
        let mut negative = zero;
        negative.unit_amount_minor_units = -1;
        assert!(negative.validate().is_err());
    }

    fn book(published: bool) -> PriceBookVersion {
        let mut book =
            PriceBookVersion::new("book-1".into(), "book-v1".into(), 1, "Standard".into(), 10)
                .unwrap();
        if published {
            book.published_at_unix_nanos = Some(20);
        }
        book
    }

    fn entry(
        id: &str,
        amount: i64,
        min: &str,
        max: Option<&str>,
        from: i64,
        to: Option<i64>,
        account: Option<&str>,
        segment: Option<&str>,
        channel: Option<&str>,
    ) -> PriceEntry {
        PriceEntry::new(
            id.into(),
            "book-1".into(),
            "book-v1".into(),
            "item-1".into(),
            "item-v1".into(),
            "USD".into(),
            amount,
            min,
            max,
            from,
            to,
            account.map(str::to_owned),
            segment.map(str::to_owned),
            channel.map(str::to_owned),
        )
        .unwrap()
    }

    fn request(
        quantity: &str,
        at: i64,
        account: Option<&str>,
        segment: Option<&str>,
        channel: Option<&str>,
    ) -> ResolvePriceRequest {
        ResolvePriceRequest {
            price_book_id: "book-1".into(),
            price_book_version_id: "book-v1".into(),
            catalog_item_version_id: "item-v1".into(),
            quantity: quantity.into(),
            currency_code: "USD".into(),
            effective_at_unix_nanos: at,
            customer_account_id: account.map(str::to_owned),
            segment_id: segment.map(str::to_owned),
            channel_id: channel.map(str::to_owned),
        }
    }

    #[test]
    fn governed_promotion_is_bound_to_exact_effective_price() {
        let reference = PromotionReference {
            source_reference: "approved-campaign".into(),
            source_version: 7,
        };
        let open = entry("open", 90, "1", None, 100, None, None, None, None);
        assert!(open.with_promotion(Some(reference.clone())).is_err());
        let candidate = entry("promo", 90, "1", None, 100, Some(200), None, None, None);
        assert!(
            candidate
                .clone()
                .with_promotion(Some(PromotionReference {
                    source_version: 0,
                    ..reference.clone()
                }))
                .is_err()
        );
        let promotional = candidate.with_promotion(Some(reference.clone())).unwrap();
        let base = entry("base", 100, "1", None, 200, None, None, None, None);
        let entries = [promotional, base];
        let book = book(true);
        let item = item(CatalogLifecycle::Active, true);
        let selected = resolve_price(
            &book,
            &item,
            CatalogLifecycle::Active,
            &entries,
            &request("1", 199, None, None, None),
        )
        .unwrap();
        assert_eq!(selected.total_amount_minor_units, 90);
        assert_eq!(selected.promotion, Some(reference));
        let next = resolve_price(
            &book,
            &item,
            CatalogLifecycle::Active,
            &entries,
            &request("1", 200, None, None, None),
        )
        .unwrap();
        assert_eq!(next.total_amount_minor_units, 100);
        assert!(next.promotion.is_none());
    }

    #[test]
    fn quantity_is_canonical_and_exact() {
        assert_eq!(parse_quantity("1").unwrap(), 1_000_000);
        assert_eq!(parse_quantity("1.25").unwrap(), 1_250_000);
        assert_eq!(parse_quantity("0.000001").unwrap(), 1);
        assert_eq!(format_quantity(1_250_000), "1.25");
        assert_eq!(
            parse_quantity("9223372036854.775807").unwrap(),
            i64::MAX as u64
        );
        assert!(parse_quantity("9223372036854.775808").is_err());
        for invalid in [
            "",
            "0",
            "0.0",
            "01",
            "01.2",
            "1.0",
            "1.250",
            "1e2",
            " 1",
            "1 ",
            "+1",
            "-1",
            ".5",
            "1.",
            "1.0000001",
        ] {
            assert!(parse_quantity(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn resolves_only_exact_book_item_currency_time_quantity_and_context() {
        let entries = vec![
            entry(
                "entry-default",
                100,
                "1",
                Some("5"),
                100,
                Some(200),
                None,
                None,
                None,
            ),
            entry(
                "entry-enterprise",
                250,
                "1",
                None,
                100,
                Some(200),
                Some("account-1"),
                Some("enterprise"),
                Some("direct"),
            ),
            entry(
                "entry-future",
                400,
                "1",
                None,
                200,
                None,
                Some("account-1"),
                Some("enterprise"),
                Some("direct"),
            ),
        ];
        let result = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request(
                "1.5",
                150,
                Some("account-1"),
                Some("enterprise"),
                Some("direct"),
            ),
        )
        .unwrap();
        assert_eq!(result.price_entry_id, "entry-enterprise");
        assert_eq!(result.total_amount_minor_units, 375);
        assert!(result.match_explanation.contains("segment enterprise"));
        let future = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request(
                "1.5",
                200,
                Some("account-1"),
                Some("enterprise"),
                Some("direct"),
            ),
        )
        .unwrap();
        assert_eq!(future.price_entry_id, "entry-future");
        assert_eq!(future.total_amount_minor_units, 600);
        let no_fallback = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request("1.5", 150, None, Some("enterprise"), Some("direct")),
        );
        assert_eq!(no_fallback.unwrap_err().code, "CATALOG_PRICE_NOT_FOUND");
    }

    #[test]
    fn effective_and_quantity_boundaries_are_half_open() {
        let entries = vec![
            entry(
                "tier-one",
                100,
                "1",
                Some("5"),
                100,
                Some(200),
                None,
                None,
                None,
            ),
            entry("tier-two", 200, "5", None, 100, Some(200), None, None, None),
            entry("next-period", 300, "1", None, 200, None, None, None, None),
        ];
        let at_quantity_boundary = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request("5", 199, None, None, None),
        )
        .unwrap();
        assert_eq!(at_quantity_boundary.price_entry_id, "tier-two");
        let at_time_boundary = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request("1", 200, None, None, None),
        )
        .unwrap();
        assert_eq!(at_time_boundary.price_entry_id, "next-period");
    }

    #[test]
    fn overlapping_time_and_quantity_rectangles_are_rejected_but_adjacent_boundaries_are_allowed() {
        let existing = vec![entry(
            "first",
            100,
            "1",
            Some("5"),
            100,
            Some(200),
            None,
            None,
            None,
        )];
        let overlapping = entry(
            "overlap",
            200,
            "4",
            Some("6"),
            150,
            Some(250),
            None,
            None,
            None,
        );
        assert_eq!(
            validate_no_overlap(&existing, &overlapping)
                .unwrap_err()
                .code,
            "CATALOG_PRICE_ENTRY_OVERLAP"
        );
        let adjacent = entry("adjacent", 200, "5", None, 200, None, None, None, None);
        assert!(validate_no_overlap(&existing, &adjacent).is_ok());
    }

    #[test]
    fn rejects_invalid_currency_negative_price_and_unrepresentable_total() {
        assert!(
            PriceEntry::new(
                "e".into(),
                "b".into(),
                "bv".into(),
                "i".into(),
                "iv".into(),
                "XXX".into(),
                1,
                "1",
                None,
                0,
                None,
                None,
                None,
                None
            )
            .is_err()
        );
        assert!(
            PriceEntry::new(
                "e".into(),
                "b".into(),
                "bv".into(),
                "i".into(),
                "iv".into(),
                "USD".into(),
                -1,
                "1",
                None,
                0,
                None,
                None,
                None,
                None
            )
            .is_err()
        );
        let entries = vec![entry(
            "fractional",
            1,
            "0.000001",
            None,
            0,
            None,
            None,
            None,
            None,
        )];
        let result = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &entries,
            &request("0.000001", 0, None, None, None),
        );
        assert_eq!(result.unwrap_err().code, "CATALOG_PRICE_PRECISION");
    }

    #[test]
    fn ambiguous_matches_and_total_overflow_are_rejected() {
        let duplicate = vec![
            entry(
                "duplicate-a",
                100,
                "1",
                None,
                100,
                Some(200),
                None,
                None,
                None,
            ),
            entry(
                "duplicate-b",
                200,
                "1",
                None,
                100,
                Some(200),
                None,
                None,
                None,
            ),
        ];
        let ambiguous = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &duplicate,
            &request("1", 150, None, None, None),
        );
        assert_eq!(ambiguous.unwrap_err().code, "CATALOG_PRICE_AMBIGUOUS");

        let overflowing = vec![entry(
            "overflow",
            i64::MAX,
            "1",
            None,
            100,
            None,
            None,
            None,
            None,
        )];
        let total = resolve_price(
            &book(true),
            &item(CatalogLifecycle::Active, true),
            CatalogLifecycle::Active,
            &overflowing,
            &request("2", 150, None, None, None),
        );
        assert_eq!(total.unwrap_err().code, "CATALOG_PRICE_OVERFLOW");
    }

    #[test]
    fn overlapping_context_is_not_avoided_by_a_different_currency() {
        let existing = vec![entry(
            "usd",
            100,
            "1",
            Some("5"),
            100,
            Some(200),
            None,
            None,
            None,
        )];
        let mut eur = entry("eur", 100, "1", Some("5"), 100, Some(200), None, None, None);
        eur.currency_code = "EUR".into();
        assert_eq!(
            validate_no_overlap(&existing, &eur).unwrap_err().code,
            "CATALOG_PRICE_ENTRY_OVERLAP"
        );
    }

    #[test]
    fn published_price_book_time_is_immutable_and_ordered() {
        let mut value = book(true);
        value.published_at_unix_nanos = Some(5);
        assert_eq!(
            value.validate_persisted().unwrap_err().code,
            "CATALOG_PRICE_BOOK_PERSISTED_TIME_INVALID"
        );
    }

    #[test]
    fn exact_versions_and_current_lifecycle_are_required() {
        let entries = vec![entry("entry", 100, "1", None, 0, None, None, None, None)];
        assert_eq!(
            resolve_price(
                &book(false),
                &item(CatalogLifecycle::Active, true),
                CatalogLifecycle::Active,
                &entries,
                &request("1", 0, None, None, None)
            )
            .unwrap_err()
            .code,
            "CATALOG_PRICE_BOOK_VERSION_MISMATCH"
        );
        assert_eq!(
            resolve_price(
                &book(true),
                &item(CatalogLifecycle::Active, false),
                CatalogLifecycle::Active,
                &entries,
                &request("1", 0, None, None, None)
            )
            .unwrap_err()
            .code,
            "CATALOG_ITEM_VERSION_UNAVAILABLE"
        );
        assert_eq!(
            resolve_price(
                &book(true),
                &item(CatalogLifecycle::Retired, true),
                CatalogLifecycle::Retired,
                &entries,
                &request("1", 0, None, None, None)
            )
            .unwrap_err()
            .code,
            "CATALOG_ITEM_VERSION_UNAVAILABLE"
        );
    }
}
