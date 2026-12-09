//! Typed binary Connect projection for Contracts.
use super::*;
use crate::{contracts as owner, diagnostics, now_nanos};
use crm_contracts::{Contract, EffectiveState, Terms};
use proto::crm::contracts::v2 as wire;

#[derive(Clone)]
pub(super) struct ContractsV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for ContractsV2Service {
    const OWNER: &'static str = crm_contracts::MODULE_ID;
}
fn id(value: &str) -> std::result::Result<(), ConnectError> {
    if value.trim() != value
        || value.contains('/')
        || crm_module_sdk::RecordId::try_new(value.to_owned()).is_err()
    {
        return Err(ConnectError::invalid_argument("CONTRACTS_ID_INVALID"));
    }
    Ok(())
}
fn time(value: Option<&Timestamp>) -> std::result::Result<i64, ConnectError> {
    ContactPointV2Service::nanos(
        value.ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_TIME_REQUIRED"))?,
    )
}
fn instant(value: i64) -> Timestamp {
    ContactPointV2Service::timestamp(value)
}
fn page(input: Option<&core_v2::PageRequest>) -> std::result::Result<(&str, usize), ConnectError> {
    let size = input.map(|v| v.page_size).filter(|v| *v > 0).unwrap_or(25);
    if size > 100 {
        return Err(ConnectError::invalid_argument("page_size exceeds 100"));
    }
    Ok((
        input.map(|v| v.page_token.as_str()).unwrap_or_default(),
        size as usize,
    ))
}
fn page_info(next: Option<String>) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: next.unwrap_or_default(),
        ..Default::default()
    }
}
fn terms_input(value: Option<&wire::ContractTerms>) -> std::result::Result<Terms, ConnectError> {
    let value = value.ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_TERMS_REQUIRED"))?;
    Ok(Terms {
        effective_from: time(value.effective_from.as_option())?,
        expires_at: time(value.expires_at.as_option())?,
        terms: value.terms.clone(),
        obligations: value.obligations.clone(),
        renewal_reference: value.renewal_reference.clone(),
        service_terms: value
            .service_terms
            .as_option()
            .map(super::service_terms_wire::contract_input)
            .transpose()?,
    })
}
fn terms_wire(v: &Terms) -> wire::ContractTerms {
    wire::ContractTerms {
        effective_from: Some(instant(v.effective_from)).into(),
        expires_at: Some(instant(v.expires_at)).into(),
        terms: v.terms.clone(),
        obligations: v.obligations.clone(),
        renewal_reference: v.renewal_reference.clone(),
        service_terms: v
            .service_terms
            .as_ref()
            .map(super::service_terms_wire::contract_wire)
            .into(),
        ..Default::default()
    }
}
fn minor(value: &str) -> std::result::Result<i64, ConnectError> {
    value
        .parse()
        .map_err(|_| ConnectError::internal("CONTRACTS_MONEY_CORRUPT"))
}
fn contract_wire(value: &Contract, at: i64) -> std::result::Result<wire::Contract, ConnectError> {
    let order = &value.source;
    let quote = &order.quote;
    let calculation = &quote.quote.calculation;
    let lines = calculation
        .lines
        .iter()
        .map(|line| {
            let p = &line.price;
            Ok(wire::ContractSourceLine {
                catalog_item_id: p.catalog_item_id.clone(),
                catalog_item_version_id: p.catalog_item_version_id.clone(),
                item_name: p.item_name.clone(),
                price_book_version_id: p.price_book_version_id.clone(),
                quantity: crm_catalog::format_quantity(p.quantity_micros as u64),
                unit_minor: minor(&p.unit_minor)?,
                net_minor: minor(&line.net_minor)?,
                gross_minor: minor(&p.resolved_total_minor)?,
                price_entry_id: p.price_entry_id.clone(),
                promotion: p
                    .promotion
                    .as_ref()
                    .map(|value| wire::PromotionReference {
                        source_reference: value.source_reference.clone(),
                        source_version: value.source_version,
                        ..Default::default()
                    })
                    .into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    let source = wire::ContractSource {
        order_id: order.order_id.clone(),
        order_version: order.version,
        account_id: order.account_id.clone().unwrap_or_default(),
        quote_id: quote.quote.quote_id.clone(),
        quote_revision: quote.quote.revision,
        quote_accepted_event_version: quote.accepted_event_version,
        deal_id: quote.quote.deal_id.clone(),
        currency_code: calculation.currency_code.clone(),
        currency_precision: calculation.currency_precision,
        gross_minor: minor(&calculation.gross_minor)?,
        discount_minor: minor(&calculation.discount_minor)?,
        net_minor: minor(&calculation.net_minor)?,
        charges_minor: minor(&calculation.charges_minor)?,
        lines,
        accepted_quote_request_id: quote.accepted_request_id.clone(),
        ..Default::default()
    };
    let effective_state = match value.state_as_of(at) {
        EffectiveState::Draft => wire::ContractState::CONTRACT_STATE_DRAFT,
        EffectiveState::Scheduled => wire::ContractState::CONTRACT_STATE_SCHEDULED,
        EffectiveState::Active => wire::ContractState::CONTRACT_STATE_ACTIVE,
        EffectiveState::Expired => wire::ContractState::CONTRACT_STATE_EXPIRED,
        EffectiveState::Terminated => wire::ContractState::CONTRACT_STATE_TERMINATED,
    };
    Ok(wire::Contract {
        contract_id: value.contract_id.clone(),
        version: value.version,
        source: Some(source).into(),
        revisions: value
            .revisions
            .iter()
            .map(|r| wire::ContractRevision {
                version: r.version,
                terms: Some(terms_wire(&r.terms)).into(),
                reason: r.reason.clone(),
                renewed_from_revision: r.renewed_from_revision,
                ..Default::default()
            })
            .collect(),
        execution: value
            .execution
            .as_ref()
            .map(|e| wire::ContractExecution {
                manual_or_external_reference: e.reference.clone(),
                recorded_by: e.recorded_by.clone(),
                recorded_at: Some(instant(e.recorded_at)).into(),
                ..Default::default()
            })
            .into(),
        termination: value
            .termination
            .as_ref()
            .map(|t| wire::ContractTermination {
                effective_at: Some(instant(t.effective_at)).into(),
                reason: t.reason.clone(),
                ..Default::default()
            })
            .into(),
        effective_state: effective_state.into(),
        as_of: Some(instant(at)).into(),
        created_at: Some(instant(value.created_at)).into(),
        updated_at: Some(instant(value.updated_at)).into(),
        effective_revision: value.terms_as_of(at).map(|r| r.version),
        ..Default::default()
    })
}
fn saved(
    value: owner::Saved,
    request_id: &str,
) -> std::result::Result<(wire::Contract, core_v2::MutationReceipt), ConnectError> {
    let receipt = core_v2::MutationReceipt {
        request_id: request_id.into(),
        resource_version: value.contract.version,
        replayed: value.replayed,
        original_request_id: value.original_request_id,
        ..Default::default()
    };
    Ok((
        contract_wire(&value.contract, value.contract.updated_at)?,
        receipt,
    ))
}
impl ContractsV2Service {
    fn db(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> owner::Context<'a> {
        owner::Context {
            db,
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }
    fn write_error(
        &self,
        op: &'static str,
        e: crate::diagnostics::MutationFailure,
    ) -> ConnectError {
        diagnostics::mutation_error(op, &self.request_id, e)
    }
    async fn mutate<T: serde::Serialize, F>(
        &self,
        id_value: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        action: &str,
        input: &T,
        apply: F,
        operation: &'static str,
    ) -> std::result::Result<(wire::Contract, core_v2::MutationReceipt), ConnectError>
    where
        F: FnOnce(&mut Contract, i64) -> std::result::Result<(), crm_module_sdk::SdkError>,
    {
        id(id_value)?;
        let (key, expected) = wire_precondition(pre, false)?;
        let expected =
            expected.ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_VERSION_REQUIRED"))?;
        let db = self.db()?;
        let result = owner::mutate(
            &self.context(&db, &key),
            id_value,
            expected,
            action,
            input,
            apply,
        )
        .await
        .map_err(|e| self.write_error(operation, e))?;
        saved(result, &self.request_id)
    }
}
fn instance_wire(
    value: &crm_contracts::service_terms::RegisteredServiceInstance,
) -> wire::RegisteredServiceInstance {
    use crm_contracts::service_terms::WarrantyEvidence;
    let i = &value.instance;
    let evidence = |v: &WarrantyEvidence| wire::ServiceInstanceEvidence {
        occurred_at: Some(instant(v.occurred_at)).into(),
        recorded_at: Some(instant(v.recorded_at)).into(),
        reference: v.reference.clone(),
        ..Default::default()
    };
    wire::RegisteredServiceInstance {
        instance_id: i.instance_id.clone(),
        version: value.version,
        contract_id: i.contract_id.clone(),
        contract_revision: i.contract_revision,
        registered_contract_version: value.registered_contract_version,
        account_id: value.account_id.clone(),
        line: Some(wire::CommercialServiceLine {
            line_index: i.line.line_index,
            catalog_item_id: i.line.catalog_item_id.clone(),
            catalog_item_version_id: i.line.catalog_item_version_id.clone(),
            price_book_version_id: i.line.price_book_version_id.clone(),
            ..Default::default()
        })
        .into(),
        serial: i.serial.clone(),
        extensions: value
            .extensions
            .iter()
            .map(super::service_terms_wire::extension_wire)
            .collect(),
        delivery: i.evidence.delivery.as_ref().map(evidence).into(),
        installation: i.evidence.installation.as_ref().map(evidence).into(),
        acceptance: i.evidence.acceptance.as_ref().map(evidence).into(),
        warranty: value
            .warranty
            .as_ref()
            .map(super::service_terms_wire::warranty_wire)
            .into(),
        created_at: Some(instant(value.created_at)).into(),
        updated_at: Some(instant(value.updated_at)).into(),
        agreed_plan: value
            .agreed_plan
            .as_ref()
            .map(|plan| wire::AgreedServicePlanReference {
                plan_id: plan.plan_id.clone(),
                version: plan.version,
                ..Default::default()
            })
            .into(),
        ..Default::default()
    }
}
fn saved_instance(
    value: owner::SavedInstance,
    request_id: &str,
) -> (wire::RegisteredServiceInstance, core_v2::MutationReceipt) {
    (
        instance_wire(&value.instance),
        core_v2::MutationReceipt {
            request_id: request_id.into(),
            resource_version: value.instance.version,
            replayed: value.replayed,
            original_request_id: value.original_request_id,
            ..Default::default()
        },
    )
}
impl wire::ContractService for ContractsV2Service {
    #[worker::send]
    async fn extend_service_instance_warranty(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ExtendServiceInstanceWarrantyRequest>,
    ) -> ServiceResult<wire::ExtendServiceInstanceWarrantyResponse> {
        let input = req.to_owned_message();
        id(&input.instance_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected =
            expected.ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_VERSION_REQUIRED"))?;
        let db = self.db()?;
        let value = owner::extend_instance_warranty(
            &self.context(&db, &key),
            &input.instance_id,
            expected,
            input.contract_version,
            &input.reason,
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error("ExtendServiceInstanceWarranty", e))?;
        let (instance, receipt) = saved_instance(value, &self.request_id);
        RpcResponse::ok(wire::ExtendServiceInstanceWarrantyResponse {
            instance: Some(instance).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn register_service_instance(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RegisterServiceInstanceRequest>,
    ) -> ServiceResult<wire::RegisterServiceInstanceResponse> {
        let input = req.to_owned_message();
        id(&input.instance_id)?;
        id(&input.contract_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.db()?;
        let command = crm_contracts::service_terms::RegisterServiceInstance {
            instance_id: input.instance_id,
            contract_id: input.contract_id,
            contract_version: input.contract_version,
            line_index: input
                .line_index
                .ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_SERVICE_LINE_REQUIRED"))?,
            serial: input.serial,
        };
        let value = owner::register_instance(&self.context(&db, &key), &command, now_nanos())
            .await
            .map_err(|e| self.write_error("RegisterServiceInstance", e))?;
        let (instance, receipt) = saved_instance(value, &self.request_id);
        RpcResponse::ok(wire::RegisterServiceInstanceResponse {
            instance: Some(instance).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn record_service_instance_evidence(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordServiceInstanceEvidenceRequest>,
    ) -> ServiceResult<wire::RecordServiceInstanceEvidenceResponse> {
        use crm_contracts::service_terms::{RecordWarrantyEvidence, WarrantyEvidenceKind};
        use wire::ServiceEvidenceKind as Kind;
        let input = req.to_owned_message();
        id(&input.instance_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected =
            expected.ok_or_else(|| ConnectError::invalid_argument("CONTRACTS_VERSION_REQUIRED"))?;
        let kind = match input.kind {
            k if k == Kind::SERVICE_EVIDENCE_KIND_DELIVERY => WarrantyEvidenceKind::Delivery,
            k if k == Kind::SERVICE_EVIDENCE_KIND_INSTALLATION => {
                WarrantyEvidenceKind::Installation
            }
            k if k == Kind::SERVICE_EVIDENCE_KIND_ACCEPTANCE => WarrantyEvidenceKind::Acceptance,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "CONTRACTS_EVIDENCE_KIND_INVALID",
                ));
            }
        };
        let command = RecordWarrantyEvidence {
            kind,
            occurred_at: time(input.occurred_at.as_option())?,
            reference: input.reference,
        };
        let db = self.db()?;
        let value = owner::record_instance_evidence(
            &self.context(&db, &key),
            &input.instance_id,
            expected,
            &command,
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error("RecordServiceInstanceEvidence", e))?;
        let (instance, receipt) = saved_instance(value, &self.request_id);
        RpcResponse::ok(wire::RecordServiceInstanceEvidenceResponse {
            instance: Some(instance).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_service_instance(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetServiceInstanceRequest>,
    ) -> ServiceResult<wire::GetServiceInstanceResponse> {
        let input = req.to_owned_message();
        id(&input.instance_id)?;
        if input.version.is_some_and(|v| v <= 0) {
            return Err(ConnectError::invalid_argument("CONTRACTS_VERSION_REQUIRED"));
        }
        let db = self.db()?;
        let value = owner::get_instance(&db, &self.actor.tenant, &input.instance_id, input.version)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("CONTRACTS_SERVICE_INSTANCE_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::instance_evidence(&db, &self.actor.tenant, &input.instance_id, key)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                ),
            None => None,
        };
        RpcResponse::ok(wire::GetServiceInstanceResponse {
            instance: Some(instance_wire(&value)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_service_instances(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListServiceInstancesRequest>,
    ) -> ServiceResult<wire::ListServiceInstancesResponse> {
        let input = req.to_owned_message();
        id(&input.contract_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            id(cursor)?;
        }
        let db = self.db()?;
        if owner::get(&db, &self.actor.tenant, &input.contract_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .is_none()
        {
            return Err(ConnectError::not_found("CONTRACTS_NOT_FOUND"));
        }
        let (instances, next) = owner::list_instances(
            &db,
            &self.actor.tenant,
            &input.contract_id,
            input.line_index,
            cursor,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListServiceInstancesResponse {
            instances: instances.iter().map(instance_wire).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateContractRequest>,
    ) -> ServiceResult<wire::CreateContractResponse> {
        let input = req.to_owned_message();
        id(&input.contract_id)?;
        id(&input.order_id)?;
        id(&input.account_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.db()?;
        let value = owner::create(
            &self.context(&db, &key),
            &input.contract_id,
            &input.order_id,
            input.order_version,
            &input.account_id,
            terms_input(input.terms.as_option())?,
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error("CreateContract", e))?;
        let (contract, receipt) = saved(value, &self.request_id)?;
        RpcResponse::ok(wire::CreateContractResponse {
            contract: Some(contract).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn execute_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ExecuteContractRequest>,
    ) -> ServiceResult<wire::ExecuteContractResponse> {
        let input = req.to_owned_message();
        let reference = &input.manual_or_external_reference;
        let (contract, receipt) = self
            .mutate(
                &input.contract_id,
                input.precondition.as_option(),
                "execute",
                reference,
                |v, e| v.execute(e, reference, &self.actor.identity, now_nanos()),
                "ExecuteContract",
            )
            .await?;
        RpcResponse::ok(wire::ExecuteContractResponse {
            contract: Some(contract).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn amend_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AmendContractRequest>,
    ) -> ServiceResult<wire::AmendContractResponse> {
        let input = req.to_owned_message();
        let terms = terms_input(input.terms.as_option())?;
        let (contract, receipt) = if let Some(previous) = input.renew_from_revision {
            self.mutate(
                &input.contract_id,
                input.precondition.as_option(),
                "amend",
                &(&terms, &input.reason, previous),
                |v, e| v.renew(e, previous, terms.clone(), &input.reason, now_nanos()),
                "AmendContract",
            )
            .await?
        } else {
            self.mutate(
                &input.contract_id,
                input.precondition.as_option(),
                "amend",
                &(&terms, &input.reason),
                |v, e| v.amend(e, terms.clone(), &input.reason, now_nanos()),
                "AmendContract",
            )
            .await?
        };
        RpcResponse::ok(wire::AmendContractResponse {
            contract: Some(contract).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn terminate_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::TerminateContractRequest>,
    ) -> ServiceResult<wire::TerminateContractResponse> {
        let input = req.to_owned_message();
        let effective = time(input.effective_at.as_option())?;
        let (contract, receipt) = self
            .mutate(
                &input.contract_id,
                input.precondition.as_option(),
                "terminate",
                &(effective, &input.reason),
                |v, e| v.terminate(e, effective, &input.reason, now_nanos()),
                "TerminateContract",
            )
            .await?;
        RpcResponse::ok(wire::TerminateContractResponse {
            contract: Some(contract).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_contract(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetContractRequest>,
    ) -> ServiceResult<wire::GetContractResponse> {
        let input = req.to_owned_message();
        id(&input.contract_id)?;
        let db = self.db()?;
        let value = owner::get(&db, &self.actor.tenant, &input.contract_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("CONTRACTS_NOT_FOUND"))?;
        let at = input
            .as_of
            .as_option()
            .map(|v| time(Some(v)))
            .transpose()?
            .unwrap_or_else(now_nanos);
        if at < value.created_at {
            return Err(ConnectError::not_found("CONTRACTS_NOT_FOUND_AT_DATE"));
        }
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.actor.tenant, &input.contract_id, key)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                ),
            None => None,
        };
        RpcResponse::ok(wire::GetContractResponse {
            contract: Some(contract_wire(&value, at)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_contracts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListContractsRequest>,
    ) -> ServiceResult<wire::ListContractsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if let Some(account) = input.account_id.as_deref() {
            id(account)?;
        }
        if let Some(order) = input.order_id.as_deref() {
            id(order)?;
        }
        let (values, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            cursor,
            size,
            input.account_id.as_deref(),
            input.order_id.as_deref(),
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let at = now_nanos();
        let contracts = values
            .iter()
            .map(|v| contract_wire(v, at))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(wire::ListContractsResponse {
            contracts,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_contract_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListContractHistoryRequest>,
    ) -> ServiceResult<wire::ListContractHistoryResponse> {
        let input = req.to_owned_message();
        id(&input.contract_id)?;
        let db = self.db()?;
        if owner::get(&db, &self.actor.tenant, &input.contract_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .is_none()
        {
            return Err(ConnectError::not_found("CONTRACTS_NOT_FOUND"));
        }
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .map_err(|_| ConnectError::invalid_argument("CONTRACTS_PAGE_INVALID"))?
        };
        if cursor < 0 {
            return Err(ConnectError::invalid_argument("CONTRACTS_PAGE_INVALID"));
        }
        let (rows, next) =
            owner::history(&db, &self.actor.tenant, &input.contract_id, cursor, size)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let events = rows
            .into_iter()
            .map(|row| {
                let value: Contract = serde_json::from_str(&row.snapshot)
                    .map_err(|_| ConnectError::internal("CONTRACTS_SNAPSHOT_CORRUPT"))?;
                let at = row
                    .occurred_at
                    .parse::<i64>()
                    .map_err(|_| ConnectError::internal("CONTRACTS_TIME_CORRUPT"))?;
                Ok(wire::ContractEvent {
                    contract: Some(contract_wire(&value, at)?).into(),
                    action: row.action,
                    actor: row.actor,
                    request_id: row.request_id,
                    occurred_at: Some(instant(at)).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListContractHistoryResponse {
            events,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
}
