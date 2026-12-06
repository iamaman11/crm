//! Generated Connect surface for the original crm.catalog owner.
//! This file is registered by the coordinator in the shared Connect router.
use super::*;
use crate::catalog::CatalogV2Service;
use crate::{catalog, diagnostics, now_nanos};
use crm_catalog::{
    CatalogConfigurationVersion, CatalogItemKind, CatalogItemVersion, CatalogLifecycle,
    ConfigurationBundle, ConfigurationOption, ConfigurationOptionGroup, ConfigurationRule,
    ConfigurationRuleKind, PriceBookVersion, PriceEntry, ResolvePriceRequest, format_quantity,
};

fn item_kind(
    value: buffa::EnumValue<catalog_wire::CatalogItemKind>,
) -> std::result::Result<CatalogItemKind, ConnectError> {
    if value == catalog_wire::CatalogItemKind::CATALOG_ITEM_KIND_PRODUCT {
        Ok(CatalogItemKind::Product)
    } else if value == catalog_wire::CatalogItemKind::CATALOG_ITEM_KIND_SERVICE {
        Ok(CatalogItemKind::Service)
    } else {
        Err(ConnectError::invalid_argument("CATALOG_ITEM_KIND_INVALID"))
    }
}

fn lifecycle(
    value: buffa::EnumValue<catalog_wire::CatalogLifecycle>,
) -> std::result::Result<CatalogLifecycle, ConnectError> {
    if value == catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_ACTIVE {
        Ok(CatalogLifecycle::Active)
    } else if value == catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_INACTIVE {
        Ok(CatalogLifecycle::Inactive)
    } else if value == catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_RETIRED {
        Ok(CatalogLifecycle::Retired)
    } else {
        Err(ConnectError::invalid_argument("CATALOG_LIFECYCLE_INVALID"))
    }
}

fn cost_input(
    value: &catalog_wire::CatalogCostSchedule,
) -> std::result::Result<crm_catalog::CatalogCostSchedule, ConnectError> {
    let costs = value
        .costs
        .iter()
        .map(|cost| {
            let amount = cost
                .unit_amount
                .as_option()
                .ok_or_else(|| ConnectError::invalid_argument("CATALOG_COST_AMOUNT_REQUIRED"))?;
            let from = cost
                .effective_from
                .as_option()
                .ok_or_else(|| ConnectError::invalid_argument("CATALOG_COST_FROM_REQUIRED"))?;
            Ok(crm_catalog::CatalogCost {
                currency_code: amount.currency_code.clone(),
                unit_amount_minor_units: amount.minor_units,
                source_reference: cost.source_reference.clone(),
                effective_from_unix_nanos: ContactPointV2Service::nanos(from)?,
                effective_to_unix_nanos: cost
                    .effective_to
                    .as_option()
                    .map(ContactPointV2Service::nanos)
                    .transpose()?,
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    let schedule = crm_catalog::CatalogCostSchedule { costs };
    schedule
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    Ok(schedule)
}

fn cost_wire(value: &crm_catalog::CatalogCostSchedule) -> catalog_wire::CatalogCostSchedule {
    catalog_wire::CatalogCostSchedule {
        costs: value
            .costs
            .iter()
            .map(|cost| catalog_wire::CatalogCost {
                unit_amount: Some(core_v2::ExactMoney {
                    minor_units: cost.unit_amount_minor_units,
                    currency_code: cost.currency_code.clone(),
                    ..Default::default()
                })
                .into(),
                source_reference: cost.source_reference.clone(),
                effective_from: Some(ContactPointV2Service::timestamp(
                    cost.effective_from_unix_nanos,
                ))
                .into(),
                effective_to: cost
                    .effective_to_unix_nanos
                    .map(ContactPointV2Service::timestamp)
                    .into(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

fn item_wire(value: &CatalogItemVersion) -> catalog_wire::CatalogItem {
    let kind = match value.kind {
        CatalogItemKind::Product => catalog_wire::CatalogItemKind::CATALOG_ITEM_KIND_PRODUCT,
        CatalogItemKind::Service => catalog_wire::CatalogItemKind::CATALOG_ITEM_KIND_SERVICE,
    };
    let lifecycle = match value.lifecycle {
        CatalogLifecycle::Active => catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_ACTIVE,
        CatalogLifecycle::Inactive => catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_INACTIVE,
        CatalogLifecycle::Retired => catalog_wire::CatalogLifecycle::CATALOG_LIFECYCLE_RETIRED,
    };
    catalog_wire::CatalogItem {
        item_id: value.item_id.clone(),
        version_id: value.version_id.clone(),
        version_number: value.version_number,
        kind: kind.into(),
        sku: value.sku.clone(),
        name: value.name.clone(),
        description: value.description.clone(),
        category: value.category.clone(),
        family: value.family.clone(),
        unit: value.unit.clone(),
        lifecycle: lifecycle.into(),
        cost_schedule: value.cost_schedule.as_ref().map(cost_wire).into(),
        service_terms: value
            .service_terms
            .as_ref()
            .map(super::service_terms_wire::terms_wire)
            .into(),
        created_at: Some(ContactPointV2Service::timestamp(
            value.created_at_unix_nanos,
        ))
        .into(),
        published_at: value
            .published_at_unix_nanos
            .map(ContactPointV2Service::timestamp)
            .into(),
        ..Default::default()
    }
}

fn book_wire(value: &PriceBookVersion) -> catalog_wire::PriceBook {
    catalog_wire::PriceBook {
        price_book_id: value.price_book_id.clone(),
        version_id: value.version_id.clone(),
        version_number: value.version_number,
        name: value.name.clone(),
        minimum_margin_bps: value.minimum_margin_bps,
        created_at: Some(ContactPointV2Service::timestamp(
            value.created_at_unix_nanos,
        ))
        .into(),
        published_at: value
            .published_at_unix_nanos
            .map(ContactPointV2Service::timestamp)
            .into(),
        ..Default::default()
    }
}

fn configuration_rule_kind(
    value: buffa::EnumValue<catalog_wire::ConfigurationRuleKind>,
) -> std::result::Result<ConfigurationRuleKind, ConnectError> {
    if value == catalog_wire::ConfigurationRuleKind::CONFIGURATION_RULE_KIND_REQUIRES {
        Ok(ConfigurationRuleKind::Requires)
    } else if value == catalog_wire::ConfigurationRuleKind::CONFIGURATION_RULE_KIND_EXCLUDES {
        Ok(ConfigurationRuleKind::Excludes)
    } else {
        Err(ConnectError::invalid_argument(
            "CATALOG_CONFIGURATION_RULE_KIND_INVALID",
        ))
    }
}

fn configuration_wire(value: &CatalogConfigurationVersion) -> catalog_wire::CatalogConfiguration {
    catalog_wire::CatalogConfiguration {
        configuration_id: value.configuration_id.clone(),
        version_id: value.version_id.clone(),
        version_number: value.version_number,
        item_id: value.item_id.clone(),
        item_version_id: value.item_version_id.clone(),
        family: value.family.clone(),
        category: value.category.clone(),
        option_groups: value
            .option_groups
            .iter()
            .map(|group| catalog_wire::ConfigurationOptionGroup {
                group_id: group.group_id.clone(),
                label: group.label.clone(),
                minimum_selections: group.minimum_selections,
                maximum_selections: group.maximum_selections,
                options: group
                    .options
                    .iter()
                    .map(|option| catalog_wire::ConfigurationOption {
                        option_id: option.option_id.clone(),
                        label: option.label.clone(),
                        required_option_ids: option.required_option_ids.clone(),
                        incompatible_option_ids: option.incompatible_option_ids.clone(),
                        compatibility_key: option.compatibility_key.clone(),
                        compatibility_value: option.compatibility_value.clone(),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .collect(),
        bundles: value
            .bundles
            .iter()
            .map(|bundle| catalog_wire::ConfigurationBundle {
                bundle_id: bundle.bundle_id.clone(),
                label: bundle.label.clone(),
                option_ids: bundle.option_ids.clone(),
                ..Default::default()
            })
            .collect(),
        rules: value
            .rules
            .iter()
            .map(|rule| catalog_wire::ConfigurationRule {
                rule_id: rule.rule_id.clone(),
                kind: match rule.kind {
                    ConfigurationRuleKind::Requires => {
                        catalog_wire::ConfigurationRuleKind::CONFIGURATION_RULE_KIND_REQUIRES
                    }
                    ConfigurationRuleKind::Excludes => {
                        catalog_wire::ConfigurationRuleKind::CONFIGURATION_RULE_KIND_EXCLUDES
                    }
                }
                .into(),
                when_option_id: rule.when_option_id.clone(),
                target_option_id: rule.target_option_id.clone(),
                explanation: rule.explanation.clone(),
                ..Default::default()
            })
            .collect(),
        created_at: Some(ContactPointV2Service::timestamp(
            value.created_at_unix_nanos,
        ))
        .into(),
        published_at: value
            .published_at_unix_nanos
            .map(ContactPointV2Service::timestamp)
            .into(),
        ..Default::default()
    }
}

fn configuration_validation_wire(
    value: &crm_catalog::ConfigurationValidation,
) -> catalog_wire::ConfigurationValidation {
    catalog_wire::ConfigurationValidation {
        valid: value.valid,
        conflicts: value
            .conflicts
            .iter()
            .map(|conflict| catalog_wire::ConfigurationConflict {
                code: conflict.code.clone(),
                explanation: conflict.explanation.clone(),
                option_ids: conflict.option_ids.clone(),
                ..Default::default()
            })
            .collect(),
        snapshot: value
            .snapshot
            .as_ref()
            .map(|snapshot| catalog_wire::ConfigurationSnapshot {
                configuration_id: snapshot.configuration_id.clone(),
                configuration_version_id: snapshot.configuration_version_id.clone(),
                configuration_version_number: snapshot.configuration_version_number,
                item_id: snapshot.item_id.clone(),
                item_version_id: snapshot.item_version_id.clone(),
                family: snapshot.family.clone(),
                category: snapshot.category.clone(),
                selected_option_ids: snapshot.selected_option_ids.clone(),
                selected_bundle_ids: snapshot.selected_bundle_ids.clone(),
                selected_options: snapshot
                    .selected_options
                    .iter()
                    .map(|option| catalog_wire::SelectedConfigurationOption {
                        group_id: option.group_id.clone(),
                        group_label: option.group_label.clone(),
                        option_id: option.option_id.clone(),
                        option_label: option.option_label.clone(),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .into(),
        ..Default::default()
    }
}

fn promotion_wire(
    value: &crm_catalog::PromotionReference,
) -> proto::crm::contracts::v2::PromotionReference {
    proto::crm::contracts::v2::PromotionReference {
        source_reference: value.source_reference.clone(),
        source_version: value.source_version,
        ..Default::default()
    }
}

fn entry_wire(value: &PriceEntry) -> catalog_wire::PriceEntry {
    catalog_wire::PriceEntry {
        price_entry_id: value.price_entry_id.clone(),
        price_book_id: value.price_book_id.clone(),
        price_book_version_id: value.price_book_version_id.clone(),
        catalog_item_id: value.catalog_item_id.clone(),
        catalog_item_version_id: value.catalog_item_version_id.clone(),
        unit_amount: Some(core_v2::ExactMoney {
            minor_units: value.unit_amount_minor_units,
            currency_code: value.currency_code.clone(),
            ..Default::default()
        })
        .into(),
        quantity_min: format_quantity(value.quantity_min_micros),
        quantity_max: value.quantity_max_micros.map(format_quantity),
        effective_from: Some(ContactPointV2Service::timestamp(
            value.effective_from_unix_nanos,
        ))
        .into(),
        effective_to: value
            .effective_to_unix_nanos
            .map(ContactPointV2Service::timestamp)
            .into(),
        customer_account_id: value.customer_account_id.clone(),
        segment_id: value.segment_id.clone(),
        channel_id: value.channel_id.clone(),
        promotion: value.promotion.as_ref().map(promotion_wire).into(),
        ..Default::default()
    }
}

fn mutation_receipt<T>(
    operation: &'static str,
    request_id: &str,
    version: i64,
    outcome: &catalog::MutationOutcome<T>,
) -> core_v2::MutationReceipt {
    diagnostics::receipt(
        operation,
        request_id,
        outcome.original_request_id.as_deref(),
        version,
        outcome.replayed,
        None,
    )
}

fn price_read_error(request_id: &str, error: worker::Error) -> ConnectError {
    let code = error.to_string();
    if code.contains("CATALOG_PRICE_NOT_FOUND")
        || code.contains("CATALOG_PRICE_BOOK_VERSION_NOT_FOUND")
        || code.contains("CATALOG_PRICE_BOOK_NOT_FOUND")
        || code.contains("CATALOG_ITEM_VERSION_NOT_FOUND")
        || code.contains("CATALOG_ITEM_NOT_FOUND")
        || code.contains("CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND")
    {
        ConnectError::not_found("CATALOG_PRICE_NOT_FOUND")
    } else if code.contains("CATALOG_CUSTOMER_ACCOUNT_INACTIVE") {
        ConnectError::aborted("CATALOG_CUSTOMER_ACCOUNT_INACTIVE")
    } else if code.contains("CATALOG_ITEM_VERSION_UNAVAILABLE") {
        ConnectError::aborted("CATALOG_ITEM_VERSION_UNAVAILABLE")
    } else if code.contains("CATALOG_PRICE_BOOK_VERSION_MISMATCH") {
        ConnectError::aborted("CATALOG_PRICE_BOOK_VERSION_MISMATCH")
    } else if code.contains("CATALOG_PRICE_AMBIGUOUS") {
        ConnectError::new(connectrpc::ErrorCode::Aborted, "CATALOG_PRICE_AMBIGUOUS")
    } else if code.contains("CATALOG_QUANTITY_INVALID") {
        ConnectError::invalid_argument("CATALOG_QUANTITY_INVALID")
    } else if code.contains("CATALOG_CURRENCY_INVALID") {
        ConnectError::invalid_argument("CATALOG_CURRENCY_INVALID")
    } else if code.contains("CATALOG_EFFECTIVE_AT_INVALID") {
        ConnectError::invalid_argument("CATALOG_EFFECTIVE_AT_INVALID")
    } else if code.contains("CATALOG_CUSTOMER_ACCOUNT_ID_INVALID") {
        ConnectError::invalid_argument("CATALOG_CUSTOMER_ACCOUNT_ID_INVALID")
    } else if code.contains("CATALOG_SEGMENT_ID_INVALID") {
        ConnectError::invalid_argument("CATALOG_SEGMENT_ID_INVALID")
    } else if code.contains("CATALOG_CHANNEL_ID_INVALID") {
        ConnectError::invalid_argument("CATALOG_CHANNEL_ID_INVALID")
    } else if code.contains("CATALOG_PRICE_PRECISION") {
        ConnectError::invalid_argument("CATALOG_PRICE_PRECISION")
    } else if code.contains("CATALOG_PRICE_OVERFLOW") {
        ConnectError::invalid_argument("CATALOG_PRICE_OVERFLOW")
    } else {
        diagnostics::read_error(request_id, &error)
    }
}

impl OwnedService for CatalogV2Service {
    const OWNER: &'static str = crm_catalog::MODULE_ID;
}

fn read_evidence(
    request_id: &str,
    evidence: Option<(i64, String)>,
) -> Option<core_v2::MutationCommitEvidence> {
    evidence.map(
        |(version, original_request_id)| core_v2::MutationCommitEvidence {
            request_id: request_id.to_owned(),
            original_request_id,
            resource_version: version,
            ..Default::default()
        },
    )
}

impl catalog_wire::CatalogService for catalog::CatalogV2Service {
    #[worker::send]
    async fn create_catalog_item(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::CreateCatalogItemRequest>,
    ) -> ServiceResult<catalog_wire::CreateCatalogItemResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let mut item = CatalogItemVersion::new(
            CatalogV2Service::valid_id(&input.item_id)?,
            CatalogV2Service::valid_id(&input.version_id)?,
            1,
            item_kind(input.kind)?,
            input.sku,
            input.name,
            input.description,
            input.category,
            input.family,
            input.unit,
            lifecycle(input.lifecycle)?,
            now_nanos(),
        )
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
        item.service_terms = input
            .service_terms
            .as_option()
            .map(super::service_terms_wire::terms_input)
            .transpose()?;
        item.cost_schedule = input
            .cost_schedule
            .as_option()
            .map(cost_input)
            .transpose()?;
        let saved = catalog::create_item(&self.d1()?, &self.actor, item, &key, &self.request_id)
            .await
            .map_err(|failure| {
                diagnostics::mutation_error("CreateCatalogItem", &self.request_id, failure)
            })?;
        RpcResponse::ok(catalog_wire::CreateCatalogItemResponse {
            item: Some(item_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "CreateCatalogItem",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_catalog_item(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::UpdateCatalogItemRequest>,
    ) -> ServiceResult<catalog_wire::UpdateCatalogItemResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let draft = catalog::ItemDraft {
            version_id: CatalogV2Service::valid_id(&input.version_id)?,
            kind: item_kind(input.kind)?,
            sku: input.sku,
            name: input.name,
            description: input.description,
            category: input.category,
            family: input.family,
            unit: input.unit,
            lifecycle: lifecycle(input.lifecycle)?,
            cost_schedule: input
                .cost_schedule
                .as_option()
                .map(cost_input)
                .transpose()?,
            service_terms: input
                .service_terms
                .as_option()
                .map(super::service_terms_wire::terms_input)
                .transpose()?,
        };
        let saved = catalog::update_item(
            &self.d1()?,
            &self.actor,
            &CatalogV2Service::valid_id(&input.item_id)?,
            draft,
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("UpdateCatalogItem", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::UpdateCatalogItemResponse {
            item: Some(item_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "UpdateCatalogItem",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_catalog_item(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::PublishCatalogItemRequest>,
    ) -> ServiceResult<catalog_wire::PublishCatalogItemResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = catalog::publish_item(
            &self.d1()?,
            &self.actor,
            &CatalogV2Service::valid_id(&input.item_id)?,
            &CatalogV2Service::valid_id(&input.version_id)?,
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("PublishCatalogItem", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::PublishCatalogItemResponse {
            item: Some(item_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "PublishCatalogItem",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_catalog_item(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::GetCatalogItemRequest>,
    ) -> ServiceResult<catalog_wire::GetCatalogItemResponse> {
        let input = req.to_owned_message();
        let id = CatalogV2Service::valid_id(&input.item_id)?;
        let version = input
            .version_id
            .as_deref()
            .map(CatalogV2Service::valid_id)
            .transpose()?;
        let item = catalog::get_item(&self.d1()?, &self.actor.tenant, &id, version.as_deref())
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("CATALOG_ITEM_NOT_FOUND"))?;
        let evidence_key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let evidence = match evidence_key {
            Some(key) => {
                catalog::commit_evidence(&self.d1()?, &self.actor.tenant, key, "item", &id)
                    .await
                    .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            }
            None => None,
        };
        RpcResponse::ok(catalog_wire::GetCatalogItemResponse {
            item: Some(item_wire(&item)).into(),
            confirmed_mutation: read_evidence(&self.request_id, evidence).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_catalog_items(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::ListCatalogItemsRequest>,
    ) -> ServiceResult<catalog_wire::ListCatalogItemsResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size as usize
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = if input.page.page_token.is_empty() {
            String::new()
        } else {
            CatalogV2Service::valid_id(&input.page.page_token)?
        };
        let kind = input.kind.map(item_kind).transpose()?;
        let lifecycle = input.lifecycle.map(lifecycle).transpose()?;
        let search = wire_search(&input.search)?;
        let (items, next) = catalog::list_items(
            &self.d1()?,
            &self.actor.tenant,
            &after,
            size,
            kind,
            lifecycle,
            search,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(catalog_wire::ListCatalogItemsResponse {
            items: items.iter().map(item_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            can_write: self.actor.role == "admin",
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_price_book(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::CreatePriceBookRequest>,
    ) -> ServiceResult<catalog_wire::CreatePriceBookResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let mut book = PriceBookVersion::new(
            CatalogV2Service::valid_id(&input.price_book_id)?,
            CatalogV2Service::valid_id(&input.version_id)?,
            1,
            input.name,
            now_nanos(),
        )
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
        book.minimum_margin_bps = input.minimum_margin_bps;
        let saved = catalog::create_book(&self.d1()?, &self.actor, book, &key, &self.request_id)
            .await
            .map_err(|failure| {
                diagnostics::mutation_error("CreatePriceBook", &self.request_id, failure)
            })?;
        RpcResponse::ok(catalog_wire::CreatePriceBookResponse {
            price_book: Some(book_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "CreatePriceBook",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_price_book_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::CreatePriceBookVersionRequest>,
    ) -> ServiceResult<catalog_wire::CreatePriceBookVersionResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = catalog::create_book_version(
            &self.d1()?,
            &self.actor,
            &CatalogV2Service::valid_id(&input.price_book_id)?,
            catalog::BookDraft {
                version_id: CatalogV2Service::valid_id(&input.version_id)?,
                name: input.name,
                minimum_margin_bps: input.minimum_margin_bps,
            },
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("CreatePriceBookVersion", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::CreatePriceBookVersionResponse {
            price_book: Some(book_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "CreatePriceBookVersion",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_price_book(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::PublishPriceBookRequest>,
    ) -> ServiceResult<catalog_wire::PublishPriceBookResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = catalog::publish_book(
            &self.d1()?,
            &self.actor,
            &CatalogV2Service::valid_id(&input.price_book_id)?,
            &CatalogV2Service::valid_id(&input.version_id)?,
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("PublishPriceBook", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::PublishPriceBookResponse {
            price_book: Some(book_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "PublishPriceBook",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_price_book(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::GetPriceBookRequest>,
    ) -> ServiceResult<catalog_wire::GetPriceBookResponse> {
        let input = req.to_owned_message();
        let id = CatalogV2Service::valid_id(&input.price_book_id)?;
        let version = input
            .version_id
            .as_deref()
            .map(CatalogV2Service::valid_id)
            .transpose()?;
        let book = catalog::get_book(&self.d1()?, &self.actor.tenant, &id, version.as_deref())
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("CATALOG_PRICE_BOOK_NOT_FOUND"))?;
        let evidence_key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let evidence = match evidence_key {
            Some(key) => {
                catalog::commit_evidence(&self.d1()?, &self.actor.tenant, key, "price_book", &id)
                    .await
                    .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            }
            None => None,
        };
        let (price_entries, price_entries_page_info) =
            if let Some(page) = input.price_entries_page.as_option() {
                if self.actor.role != "admin" {
                    return Err(ConnectError::permission_denied(
                        "CATALOG_PRICE_EXPORT_FORBIDDEN",
                    ));
                }
                if version.is_none() || book.published_at_unix_nanos.is_none() {
                    return Err(ConnectError::invalid_argument(
                        "CATALOG_PRICE_EXPORT_PUBLISHED_VERSION_REQUIRED",
                    ));
                }
                let size = if page.page_size == 0 {
                    25
                } else {
                    page.page_size as usize
                };
                if size > 100 {
                    return Err(ConnectError::invalid_argument("page_size exceeds 100"));
                }
                let after = if page.page_token.is_empty() {
                    String::new()
                } else {
                    CatalogV2Service::valid_id(&page.page_token)?
                };
                let (entries, next) =
                    catalog::export_price_entries(&self.d1()?, &self.actor.tenant, &book, &after, size)
                        .await
                        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
                (
                    entries.iter().map(entry_wire).collect(),
                    Some(core_v2::PageInfo {
                        next_page_token: next.unwrap_or_default(),
                        ..Default::default()
                    }),
                )
            } else {
                (Vec::new(), None)
            };
        RpcResponse::ok(catalog_wire::GetPriceBookResponse {
            price_book: Some(book_wire(&book)).into(),
            confirmed_mutation: read_evidence(&self.request_id, evidence).into(),
            price_entries,
            price_entries_page_info: price_entries_page_info.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_price_books(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::ListPriceBooksRequest>,
    ) -> ServiceResult<catalog_wire::ListPriceBooksResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size as usize
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = if input.page.page_token.is_empty() {
            String::new()
        } else {
            CatalogV2Service::valid_id(&input.page.page_token)?
        };
        let search = wire_search(&input.search)?;
        let (books, next) =
            catalog::list_books(&self.d1()?, &self.actor.tenant, &after, size, search)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(catalog_wire::ListPriceBooksResponse {
            price_books: books.iter().map(book_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            can_write: self.actor.role == "admin",
            ..Default::default()
        })
    }

    #[worker::send]
    async fn add_price_entry(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::AddPriceEntryRequest>,
    ) -> ServiceResult<catalog_wire::AddPriceEntryResponse> {
        let input = req.to_owned_message();
        let (key, expected_version) = wire_precondition(input.precondition.as_option(), false)?;
        let expected_version = expected_version
            .ok_or_else(|| ConnectError::invalid_argument("expected_version required"))?;
        let money = input
            .unit_amount
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("unit_amount required"))?;
        let from = input
            .effective_from
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("effective_from required"))?;
        let effective_from = ContactPointV2Service::nanos(from)?;
        let effective_to = input
            .effective_to
            .as_option()
            .map(ContactPointV2Service::nanos)
            .transpose()?;
        let entry = PriceEntry::new(
            CatalogV2Service::valid_id(&input.price_entry_id)?,
            CatalogV2Service::valid_id(&input.price_book_id)?,
            CatalogV2Service::valid_id(&input.price_book_version_id)?,
            CatalogV2Service::valid_id(&input.catalog_item_id)?,
            CatalogV2Service::valid_id(&input.catalog_item_version_id)?,
            money.currency_code.clone(),
            money.minor_units,
            &input.quantity_min,
            input.quantity_max.as_deref(),
            effective_from,
            effective_to,
            input.customer_account_id.clone(),
            input.segment_id.clone(),
            input.channel_id.clone(),
        )
        .and_then(|entry| {
            entry.with_promotion(input.promotion.as_option().map(|value| {
                crm_catalog::PromotionReference {
                    source_reference: value.source_reference.clone(),
                    source_version: value.source_version,
                }
            }))
        })
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let saved = catalog::add_price_entry(
            &self.d1()?,
            &self.actor,
            entry,
            expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("AddPriceEntry", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::AddPriceEntryResponse {
            price_entry: Some(entry_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "AddPriceEntry",
                &self.request_id,
                1,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn resolve_price(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::ResolvePriceRequest>,
    ) -> ServiceResult<catalog_wire::ResolvePriceResponse> {
        let input = req.to_owned_message();
        let effective_at = input
            .effective_at
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("effective_at required"))?;
        let request = ResolvePriceRequest {
            price_book_id: CatalogV2Service::valid_id(&input.price_book_id)?,
            price_book_version_id: CatalogV2Service::valid_id(&input.price_book_version_id)?,
            catalog_item_version_id: CatalogV2Service::valid_id(&input.catalog_item_version_id)?,
            quantity: input.quantity,
            currency_code: input.currency_code,
            effective_at_unix_nanos: ContactPointV2Service::nanos(effective_at)?,
            customer_account_id: input
                .customer_account_id
                .map(|value| CatalogV2Service::valid_id(&value))
                .transpose()?,
            segment_id: input
                .segment_id
                .map(|value| CatalogV2Service::valid_id(&value))
                .transpose()?,
            channel_id: input
                .channel_id
                .map(|value| CatalogV2Service::valid_id(&value))
                .transpose()?,
        };
        let price = catalog::resolve_price(&self.d1()?, &self.actor, &request)
            .await
            .map_err(|error| price_read_error(&self.request_id, error))?;
        RpcResponse::ok(catalog_wire::ResolvePriceResponse {
            price: Some(catalog_wire::ResolvedPrice {
                price_book_id: price.price_book_id,
                price_book_version_id: price.price_book_version_id,
                catalog_item_id: price.catalog_item_id,
                catalog_item_version_id: price.catalog_item_version_id,
                price_entry_id: price.price_entry_id,
                quantity: price.quantity,
                unit_amount: Some(core_v2::ExactMoney {
                    minor_units: price.unit_amount_minor_units,
                    currency_code: price.currency_code.clone(),
                    ..Default::default()
                })
                .into(),
                total_amount: Some(core_v2::ExactMoney {
                    minor_units: price.total_amount_minor_units,
                    currency_code: price.currency_code,
                    ..Default::default()
                })
                .into(),
                effective_from: Some(ContactPointV2Service::timestamp(
                    price.effective_from_unix_nanos,
                ))
                .into(),
                effective_to: price
                    .effective_to_unix_nanos
                    .map(ContactPointV2Service::timestamp)
                    .into(),
                match_explanation: price.match_explanation,
                unit: price.unit,
                promotion: price.promotion.as_ref().map(promotion_wire).into(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_catalog_configuration(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::CreateCatalogConfigurationRequest>,
    ) -> ServiceResult<catalog_wire::CreateCatalogConfigurationResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let create = pre.is_some_and(|value| value.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let expected_version = expected.unwrap_or(0);
        let version_number = expected_version.checked_add(1).ok_or_else(|| {
            ConnectError::invalid_argument("CATALOG_CONFIGURATION_VERSION_OVERFLOW")
        })?;
        let item_id = CatalogV2Service::valid_id(&input.item_id)?;
        let item_version_id = CatalogV2Service::valid_id(&input.item_version_id)?;
        let db = self.d1()?;
        let item = catalog::get_item_version(&db, &self.actor.tenant, &item_id, &item_version_id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("CATALOG_ITEM_VERSION_NOT_FOUND"))?;
        if item.published_at_unix_nanos.is_none() {
            return Err(ConnectError::aborted(
                "CATALOG_CONFIGURATION_ITEM_VERSION_NOT_PUBLISHED",
            ));
        }
        let groups = input
            .option_groups
            .into_iter()
            .map(|group| ConfigurationOptionGroup {
                group_id: group.group_id,
                label: group.label,
                minimum_selections: group.minimum_selections,
                maximum_selections: group.maximum_selections,
                options: group
                    .options
                    .into_iter()
                    .map(|option| ConfigurationOption {
                        option_id: option.option_id,
                        label: option.label,
                        required_option_ids: option.required_option_ids,
                        incompatible_option_ids: option.incompatible_option_ids,
                        compatibility_key: option.compatibility_key,
                        compatibility_value: option.compatibility_value,
                    })
                    .collect(),
            })
            .collect();
        let bundles = input
            .bundles
            .into_iter()
            .map(|bundle| ConfigurationBundle {
                bundle_id: bundle.bundle_id,
                label: bundle.label,
                option_ids: bundle.option_ids,
            })
            .collect();
        let rules = input
            .rules
            .into_iter()
            .map(|rule| {
                Ok(ConfigurationRule {
                    rule_id: rule.rule_id,
                    kind: configuration_rule_kind(rule.kind)?,
                    when_option_id: rule.when_option_id,
                    target_option_id: rule.target_option_id,
                    explanation: rule.explanation,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let configuration = CatalogConfigurationVersion::new(
            CatalogV2Service::valid_id(&input.configuration_id)?,
            CatalogV2Service::valid_id(&input.version_id)?,
            version_number,
            item.item_id,
            item.version_id,
            item.family,
            item.category,
            groups,
            bundles,
            rules,
            now_nanos(),
        )
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
        let saved = catalog::create_configuration(
            &db,
            &self.actor,
            configuration,
            expected_version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("CreateCatalogConfiguration", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::CreateCatalogConfigurationResponse {
            configuration: Some(configuration_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "CreateCatalogConfiguration",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_catalog_configuration(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::PublishCatalogConfigurationRequest>,
    ) -> ServiceResult<catalog_wire::PublishCatalogConfigurationResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = catalog::publish_configuration(
            &self.d1()?,
            &self.actor,
            &CatalogV2Service::valid_id(&input.configuration_id)?,
            &CatalogV2Service::valid_id(&input.version_id)?,
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("PublishCatalogConfiguration", &self.request_id, failure)
        })?;
        RpcResponse::ok(catalog_wire::PublishCatalogConfigurationResponse {
            configuration: Some(configuration_wire(&saved.value)).into(),
            receipt: Some(mutation_receipt(
                "PublishCatalogConfiguration",
                &self.request_id,
                saved.value.version_number,
                &saved,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_catalog_configuration(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::GetCatalogConfigurationRequest>,
    ) -> ServiceResult<catalog_wire::GetCatalogConfigurationResponse> {
        let input = req.to_owned_message();
        let configuration_id = CatalogV2Service::valid_id(&input.configuration_id)?;
        let version_id = input
            .version_id
            .as_deref()
            .map(CatalogV2Service::valid_id)
            .transpose()?;
        let configuration = catalog::get_configuration(
            &self.d1()?,
            &self.actor.tenant,
            &configuration_id,
            version_id.as_deref(),
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
        .ok_or_else(|| ConnectError::not_found("CATALOG_CONFIGURATION_NOT_FOUND"))?;
        RpcResponse::ok(catalog_wire::GetCatalogConfigurationResponse {
            configuration: Some(configuration_wire(&configuration)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_catalog_configurations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::ListCatalogConfigurationsRequest>,
    ) -> ServiceResult<catalog_wire::ListCatalogConfigurationsResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size as usize
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let item_id = CatalogV2Service::valid_id(&input.item_id)?;
        let after = if input.page.page_token.is_empty() {
            String::new()
        } else {
            CatalogV2Service::valid_id(&input.page.page_token)?
        };
        let (configurations, next) =
            catalog::list_configurations(&self.d1()?, &self.actor.tenant, &item_id, &after, size)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(catalog_wire::ListCatalogConfigurationsResponse {
            configurations: configurations.iter().map(configuration_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            can_write: self.actor.role == "admin",
            ..Default::default()
        })
    }

    #[worker::send]
    async fn validate_catalog_configuration(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, catalog_wire::ValidateCatalogConfigurationRequest>,
    ) -> ServiceResult<catalog_wire::ValidateCatalogConfigurationResponse> {
        let input = req.to_owned_message();
        let selection = input.selection.as_option();
        let option_ids = selection
            .map(|value| value.option_ids.clone())
            .unwrap_or_default();
        let bundle_ids = selection
            .map(|value| value.bundle_ids.clone())
            .unwrap_or_default();
        let validation = catalog::validate_configuration(
            &self.d1()?,
            &self.actor.tenant,
            &CatalogV2Service::valid_id(&input.configuration_id)?,
            &CatalogV2Service::valid_id(&input.version_id)?,
            &option_ids,
            &bundle_ids,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(catalog_wire::ValidateCatalogConfigurationResponse {
            validation: Some(configuration_validation_wire(&validation)).into(),
            ..Default::default()
        })
    }
}
