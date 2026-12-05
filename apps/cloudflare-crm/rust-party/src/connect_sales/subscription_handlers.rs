//! Binary Connect projection of the original Contracts subscription owner.
use super::*;
use crate::{contract_subscriptions as owner, contracts::Context, diagnostics, now_nanos};
use crm_contracts::subscriptions::{
    EntitlementDecision, EntitlementRule, Subscription, SubscriptionPeriod,
    SubscriptionPlanRevision, SubscriptionState,
};
use proto::crm::contracts::v2 as wire;

type RpcResult<T> = std::result::Result<T, ConnectError>;

#[derive(Clone)]
pub(super) struct SubscriptionsV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}

impl OwnedService for SubscriptionsV2Service {
    const OWNER: &'static str = crm_contracts::MODULE_ID;
}

fn id(value: &str) -> RpcResult<()> {
    if value.trim() != value
        || value.contains('/')
        || crm_module_sdk::RecordId::try_new(value.to_owned()).is_err()
    {
        return Err(ConnectError::invalid_argument("SUBSCRIPTION_ID_INVALID"));
    }
    Ok(())
}

fn time(value: Option<&Timestamp>) -> RpcResult<i64> {
    ContactPointV2Service::nanos(
        value.ok_or_else(|| ConnectError::invalid_argument("SUBSCRIPTION_TIME_REQUIRED"))?,
    )
}

fn instant(value: i64) -> Timestamp {
    ContactPointV2Service::timestamp(value)
}

fn page(input: Option<&core_v2::PageRequest>) -> RpcResult<(&str, usize)> {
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

fn period_input(value: Option<&wire::SubscriptionPeriod>) -> RpcResult<SubscriptionPeriod> {
    let value =
        value.ok_or_else(|| ConnectError::invalid_argument("SUBSCRIPTION_PERIOD_REQUIRED"))?;
    Ok(SubscriptionPeriod {
        start: time(value.start.as_option())?,
        end: time(value.end.as_option())?,
    })
}

fn period_wire(value: SubscriptionPeriod) -> wire::SubscriptionPeriod {
    wire::SubscriptionPeriod {
        start: Some(instant(value.start)).into(),
        end: Some(instant(value.end)).into(),
        ..Default::default()
    }
}

fn plan_input(value: &wire::SubscriptionPlanRevision) -> RpcResult<SubscriptionPlanRevision> {
    Ok(SubscriptionPlanRevision {
        plan_id: value.plan_id.clone(),
        version: value.version,
        label: value.label.clone(),
        catalog_item_id: value.catalog_item_id.clone(),
        catalog_item_version_id: value.catalog_item_version_id.clone(),
        price_book_version_id: value.price_book_version_id.clone(),
        grants: value
            .grants
            .iter()
            .map(|g| EntitlementRule {
                code: g.code.clone(),
                unit: g.unit.clone(),
                limit: g.limit,
            })
            .collect(),
        service_terms: value
            .service_terms
            .as_option()
            .map(super::service_terms_wire::terms_input)
            .transpose()?,
    })
}

fn plan_wire(value: &SubscriptionPlanRevision) -> wire::SubscriptionPlanRevision {
    wire::SubscriptionPlanRevision {
        plan_id: value.plan_id.clone(),
        version: value.version,
        label: value.label.clone(),
        catalog_item_id: value.catalog_item_id.clone(),
        catalog_item_version_id: value.catalog_item_version_id.clone(),
        price_book_version_id: value.price_book_version_id.clone(),
        grants: value
            .grants
            .iter()
            .map(|g| wire::EntitlementRule {
                code: g.code.clone(),
                unit: g.unit.clone(),
                limit: g.limit,
                ..Default::default()
            })
            .collect(),
        service_terms: value
            .service_terms
            .as_ref()
            .map(super::service_terms_wire::terms_wire)
            .into(),
        ..Default::default()
    }
}

fn integer(value: &str) -> RpcResult<i64> {
    value
        .parse()
        .map_err(|_| ConnectError::internal("SUBSCRIPTION_SNAPSHOT_CORRUPT"))
}

pub(super) fn subscription_wire(value: &Subscription) -> RpcResult<wire::Subscription> {
    let s = &value.source;
    let source = wire::SubscriptionSource {
        contract_id: s.contract_id.clone(),
        contract_version: s.contract_version,
        contract_revision: s.contract_revision,
        account_id: s.account_id.clone(),
        order_id: s.order_id.clone(),
        order_version: s.order_version,
        quote_id: s.quote_id.clone(),
        quote_revision: s.quote_revision,
        line_index: s.line_index,
        catalog_item_id: s.catalog_item_id.clone(),
        catalog_item_version_id: s.catalog_item_version_id.clone(),
        price_book_version_id: s.price_book_version_id.clone(),
        currency_code: s.currency_code.clone(),
        currency_precision: s.currency_precision,
        quantity_micros: integer(&s.quantity_micros)?,
        unit_minor: integer(&s.unit_minor)?,
        net_minor: integer(&s.net_minor)?,
        gross_minor: integer(&s.gross_minor)?,
        ..Default::default()
    };
    let state = match value.state {
        SubscriptionState::Draft => wire::SubscriptionState::SUBSCRIPTION_STATE_DRAFT,
        SubscriptionState::Active => wire::SubscriptionState::SUBSCRIPTION_STATE_ACTIVE,
        SubscriptionState::Suspended => wire::SubscriptionState::SUBSCRIPTION_STATE_SUSPENDED,
        SubscriptionState::Terminated => wire::SubscriptionState::SUBSCRIPTION_STATE_TERMINATED,
    };
    Ok(wire::Subscription {
        subscription_id: value.subscription_id.clone(),
        version: value.version,
        source: Some(source).into(),
        plan: Some(plan_wire(&value.plan)).into(),
        period: Some(period_wire(value.period)).into(),
        state: state.into(),
        balances: value
            .balances
            .iter()
            .map(|(code, balance)| wire::SubscriptionUsageBalance {
                grant_code: code.clone(),
                unit: balance.unit.clone(),
                used: balance.used,
                ..Default::default()
            })
            .collect(),
        created_at: Some(instant(value.created_at)).into(),
        updated_at: Some(instant(value.updated_at)).into(),
        ..Default::default()
    })
}

fn receipt<T>(value: &owner::Saved<T>, version: i64, request_id: &str) -> core_v2::MutationReceipt {
    core_v2::MutationReceipt {
        request_id: request_id.into(),
        resource_version: version,
        replayed: value.replayed,
        original_request_id: value.original_request_id.clone(),
        ..Default::default()
    }
}

fn evidence(value: owner::EvidenceRow, request_id: &str) -> core_v2::MutationCommitEvidence {
    core_v2::MutationCommitEvidence {
        request_id: request_id.into(),
        resource_version: value.version,
        original_request_id: value.original_request_id,
        ..Default::default()
    }
}

impl SubscriptionsV2Service {
    fn db(&self) -> RpcResult<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }

    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> Context<'a> {
        Context {
            db,
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }

    fn read_error(&self, error: worker::Error) -> ConnectError {
        diagnostics::read_error(&self.request_id, &error)
    }

    fn write_error(
        &self,
        operation: &'static str,
        error: crate::diagnostics::MutationFailure,
    ) -> ConnectError {
        diagnostics::mutation_error(operation, &self.request_id, error)
    }

    fn saved(
        &self,
        value: owner::Saved<Subscription>,
    ) -> RpcResult<(wire::Subscription, core_v2::MutationReceipt)> {
        let receipt = receipt(&value, value.value.version, &self.request_id);
        Ok((subscription_wire(&value.value)?, receipt))
    }

    async fn mutate(
        &self,
        resource: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        command: owner::Command,
        operation: &'static str,
    ) -> RpcResult<(wire::Subscription, core_v2::MutationReceipt)> {
        id(resource)?;
        let (key, expected) = wire_precondition(pre, false)?;
        let expected = expected
            .ok_or_else(|| ConnectError::invalid_argument("SUBSCRIPTION_VERSION_REQUIRED"))?;
        let db = self.db()?;
        let value = owner::mutate(
            &self.context(&db, &key),
            resource,
            expected,
            &command,
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error(operation, e))?;
        self.saved(value)
    }
}

impl wire::SubscriptionService for SubscriptionsV2Service {
    #[worker::send]
    async fn publish_subscription_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishSubscriptionPlanRequest>,
    ) -> ServiceResult<wire::PublishSubscriptionPlanResponse> {
        let input = req.to_owned_message();
        let plan = plan_input(
            input
                .plan
                .as_option()
                .ok_or_else(|| ConnectError::invalid_argument("SUBSCRIPTION_PLAN_REQUIRED"))?,
        )?;
        id(&plan.plan_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), plan.version == 1)?;
        let db = self.db()?;
        let value = owner::publish_plan(
            &self.context(&db, &key),
            plan,
            expected.unwrap_or(0),
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error("PublishSubscriptionPlan", e))?;
        let receipt = receipt(&value, value.value.version, &self.request_id);
        RpcResponse::ok(wire::PublishSubscriptionPlanResponse {
            plan: Some(plan_wire(&value.value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_subscription_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetSubscriptionPlanRequest>,
    ) -> ServiceResult<wire::GetSubscriptionPlanResponse> {
        let input = req.to_owned_message();
        id(&input.plan_id)?;
        if input.version.is_some_and(|v| v <= 0) {
            return Err(ConnectError::invalid_argument(
                "SUBSCRIPTION_PLAN_VERSION_INVALID",
            ));
        }
        let db = self.db()?;
        let value = owner::get_plan(&db, &self.actor.tenant, &input.plan_id, input.version)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUBSCRIPTION_PLAN_NOT_FOUND"))?;
        let confirmed = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::plan_evidence(&db, &self.actor.tenant, &input.plan_id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(|row| evidence(row, &self.request_id)),
            None => None,
        };
        RpcResponse::ok(wire::GetSubscriptionPlanResponse {
            plan: Some(plan_wire(&value)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_subscription_plans(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSubscriptionPlansRequest>,
    ) -> ServiceResult<wire::ListSubscriptionPlansResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let (values, next) = owner::list_plans(&self.db()?, &self.actor.tenant, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListSubscriptionPlansResponse {
            plans: values.iter().map(plan_wire).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_subscription(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateSubscriptionRequest>,
    ) -> ServiceResult<wire::CreateSubscriptionResponse> {
        let input = req.to_owned_message();
        id(&input.subscription_id)?;
        id(&input.contract_id)?;
        id(&input.plan_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let command = owner::Create {
            contract_id: input.contract_id,
            contract_version: input.contract_version,
            plan_id: input.plan_id,
            plan_version: input.plan_version,
            line_index: input.line_index,
            period: period_input(input.period.as_option())?,
        };
        let db = self.db()?;
        let value = owner::create(
            &self.context(&db, &key),
            &input.subscription_id,
            &command,
            now_nanos(),
        )
        .await
        .map_err(|e| self.write_error("CreateSubscription", e))?;
        let (subscription, receipt) = self.saved(value)?;
        RpcResponse::ok(wire::CreateSubscriptionResponse {
            subscription: Some(subscription).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn transition_subscription(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::TransitionSubscriptionRequest>,
    ) -> ServiceResult<wire::TransitionSubscriptionResponse> {
        let input = req.to_owned_message();
        let command = match input.transition {
            buffa::EnumValue::Known(
                wire::SubscriptionTransition::SUBSCRIPTION_TRANSITION_ACTIVATE,
            ) => owner::Command::Activate,
            buffa::EnumValue::Known(
                wire::SubscriptionTransition::SUBSCRIPTION_TRANSITION_SUSPEND,
            ) => owner::Command::Suspend,
            buffa::EnumValue::Known(
                wire::SubscriptionTransition::SUBSCRIPTION_TRANSITION_RESUME,
            ) => owner::Command::Resume,
            buffa::EnumValue::Known(
                wire::SubscriptionTransition::SUBSCRIPTION_TRANSITION_TERMINATE,
            ) => owner::Command::Terminate,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SUBSCRIPTION_TRANSITION_REQUIRED",
                ));
            }
        };
        let (subscription, receipt) = self
            .mutate(
                &input.subscription_id,
                input.precondition.as_option(),
                command,
                "TransitionSubscription",
            )
            .await?;
        RpcResponse::ok(wire::TransitionSubscriptionResponse {
            subscription: Some(subscription).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn change_subscription_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeSubscriptionPlanRequest>,
    ) -> ServiceResult<wire::ChangeSubscriptionPlanResponse> {
        let input = req.to_owned_message();
        id(&input.plan_id)?;
        let command = owner::Command::ChangePlan {
            contract_version: input.contract_version,
            plan_id: input.plan_id,
            plan_version: input.plan_version,
        };
        let (subscription, receipt) = self
            .mutate(
                &input.subscription_id,
                input.precondition.as_option(),
                command,
                "ChangeSubscriptionPlan",
            )
            .await?;
        RpcResponse::ok(wire::ChangeSubscriptionPlanResponse {
            subscription: Some(subscription).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn renew_subscription_period(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RenewSubscriptionPeriodRequest>,
    ) -> ServiceResult<wire::RenewSubscriptionPeriodResponse> {
        let input = req.to_owned_message();
        id(&input.plan_id)?;
        let command = owner::Command::RenewPeriod {
            contract_version: input.contract_version,
            plan_id: input.plan_id,
            plan_version: input.plan_version,
            period: period_input(input.period.as_option())?,
        };
        let (subscription, receipt) = self
            .mutate(
                &input.subscription_id,
                input.precondition.as_option(),
                command,
                "RenewSubscriptionPeriod",
            )
            .await?;
        RpcResponse::ok(wire::RenewSubscriptionPeriodResponse {
            subscription: Some(subscription).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_subscription_usage(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordSubscriptionUsageRequest>,
    ) -> ServiceResult<wire::RecordSubscriptionUsageResponse> {
        let input = req.to_owned_message();
        id(&input.grant_code)?;
        id(&input.source_reference)?;
        if let Some(case_id) = input.case_id.as_deref() {
            id(case_id)?;
        }
        let command = owner::Command::RecordUsage {
            grant_code: input.grant_code,
            amount: input.amount,
            source_reference: input.source_reference,
            case_id: input.case_id,
        };
        let (subscription, receipt) = self
            .mutate(
                &input.subscription_id,
                input.precondition.as_option(),
                command,
                "RecordSubscriptionUsage",
            )
            .await?;
        RpcResponse::ok(wire::RecordSubscriptionUsageResponse {
            subscription: Some(subscription).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_subscription(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetSubscriptionRequest>,
    ) -> ServiceResult<wire::GetSubscriptionResponse> {
        let input = req.to_owned_message();
        id(&input.subscription_id)?;
        let at = input.as_of.as_option().map(|v| time(Some(v))).transpose()?;
        let db = self.db()?;
        let value = owner::get(&db, &self.actor.tenant, &input.subscription_id, at)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUBSCRIPTION_NOT_FOUND"))?;
        let confirmed = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.actor.tenant, &input.subscription_id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(|row| evidence(row, &self.request_id)),
            None => None,
        };
        RpcResponse::ok(wire::GetSubscriptionResponse {
            subscription: Some(subscription_wire(&value)?).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_subscriptions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSubscriptionsRequest>,
    ) -> ServiceResult<wire::ListSubscriptionsResponse> {
        let input = req.to_owned_message();
        if let Some(value) = input.account_id.as_deref() {
            id(value)?;
        }
        if let Some(value) = input.contract_id.as_deref() {
            id(value)?;
        }
        let (cursor, size) = page(input.page.as_option())?;
        let (values, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            input.account_id.as_deref(),
            input.contract_id.as_deref(),
            cursor,
            size,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let subscriptions = values
            .iter()
            .map(subscription_wire)
            .collect::<RpcResult<Vec<_>>>()?;
        RpcResponse::ok(wire::ListSubscriptionsResponse {
            subscriptions,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_subscription_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSubscriptionHistoryRequest>,
    ) -> ServiceResult<wire::ListSubscriptionHistoryResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let linked_case = if let Some(case_id) = input.case_id.as_deref() {
            id(case_id)?;
            Some(
                crate::support_cases::get_case(&db, &self.actor.tenant, case_id)
                    .await
                    .map_err(|e| self.read_error(e))?
                    .ok_or_else(|| ConnectError::not_found("SUBSCRIPTION_CASE_NOT_FOUND"))?,
            )
        } else {
            None
        };
        let (cursor, size) = page(input.page.as_option())?;
        let (rows, next) = if input.subscription_id.is_empty() {
            let case = linked_case
                .ok_or_else(|| ConnectError::invalid_argument("SUBSCRIPTION_ID_INVALID"))?;
            if !cursor.is_empty() {
                id(cursor)?;
            }
            match case.account_id.as_deref() {
                Some(account_id) => {
                    owner::case_history(&db, &self.actor.tenant, account_id, &case.id, cursor, size)
                        .await
                        .map_err(|e| self.read_error(e))?
                }
                None => (Vec::new(), None),
            }
        } else {
            id(&input.subscription_id)?;
            let subscription = owner::get(&db, &self.actor.tenant, &input.subscription_id, None)
                .await
                .map_err(|e| self.read_error(e))?
                .ok_or_else(|| ConnectError::not_found("SUBSCRIPTION_NOT_FOUND"))?;
            if linked_case.as_ref().is_some_and(|case| {
                case.account_id.as_deref() != Some(subscription.source.account_id.as_str())
            }) {
                return Err(ConnectError::invalid_argument(
                    "SUBSCRIPTION_CASE_ACCOUNT_MISMATCH",
                ));
            }
            let cursor = if cursor.is_empty() {
                0
            } else {
                cursor
                    .parse::<i64>()
                    .map_err(|_| ConnectError::invalid_argument("SUBSCRIPTION_PAGE_INVALID"))?
            };
            if cursor < 0 {
                return Err(ConnectError::invalid_argument("SUBSCRIPTION_PAGE_INVALID"));
            }
            owner::history(
                &db,
                &self.actor.tenant,
                &input.subscription_id,
                cursor,
                size,
                input.case_id.as_deref(),
            )
            .await
            .map_err(|e| self.read_error(e))?
        };
        let events = rows
            .into_iter()
            .map(|row| {
                let value: Subscription = serde_json::from_str(&row.snapshot)
                    .map_err(|_| ConnectError::internal("SUBSCRIPTION_SNAPSHOT_CORRUPT"))?;
                if row.version != value.version {
                    return Err(ConnectError::internal("SUBSCRIPTION_SNAPSHOT_CORRUPT"));
                }
                let usage = match (
                    row.usage_code,
                    row.usage_unit,
                    row.usage_amount,
                    row.usage_reference,
                ) {
                    (Some(grant_code), Some(unit), Some(amount), Some(source_reference)) => {
                        Some(wire::SubscriptionUsage {
                            grant_code,
                            unit,
                            amount: integer(&amount)?,
                            source_reference,
                            case_id: row.usage_case_id,
                            ..Default::default()
                        })
                    }
                    (None, None, None, None) => None,
                    _ => return Err(ConnectError::internal("SUBSCRIPTION_USAGE_CORRUPT")),
                };
                Ok(wire::SubscriptionEvent {
                    subscription: Some(subscription_wire(&value)?).into(),
                    action: row.action,
                    actor: row.actor,
                    request_id: row.request_id,
                    occurred_at: Some(instant(integer(&row.occurred_at)?)).into(),
                    usage: usage.into(),
                    ..Default::default()
                })
            })
            .collect::<RpcResult<Vec<_>>>()?;
        RpcResponse::ok(wire::ListSubscriptionHistoryResponse {
            events,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn check_entitlement(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CheckEntitlementRequest>,
    ) -> ServiceResult<wire::CheckEntitlementResponse> {
        let input = req.to_owned_message();
        id(&input.subscription_id)?;
        id(&input.grant_code)?;
        let at = input
            .as_of
            .as_option()
            .map(|v| time(Some(v)))
            .transpose()?
            .unwrap_or_else(now_nanos);
        let (value, decision, observed_contract_version) = owner::check(
            &self.db()?,
            &self.actor.tenant,
            &input.subscription_id,
            &input.grant_code,
            at,
        )
        .await
        .map_err(|e| self.read_error(e))?
        .ok_or_else(|| ConnectError::not_found("SUBSCRIPTION_NOT_FOUND"))?;
        let (status, remaining) = match decision {
            EntitlementDecision::Available { remaining } => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_AVAILABLE,
                Some(remaining),
            ),
            EntitlementDecision::SubscriptionInactive => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_SUBSCRIPTION_INACTIVE,
                None,
            ),
            EntitlementDecision::OutsidePeriod => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_OUTSIDE_PERIOD,
                None,
            ),
            EntitlementDecision::ContractIneligible => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_CONTRACT_INELIGIBLE,
                None,
            ),
            EntitlementDecision::GrantMissing => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_GRANT_MISSING,
                None,
            ),
            EntitlementDecision::Exhausted => (
                wire::EntitlementStatus::ENTITLEMENT_STATUS_EXHAUSTED,
                Some(0),
            ),
        };
        RpcResponse::ok(wire::CheckEntitlementResponse {
            subscription: Some(subscription_wire(&value)?).into(),
            status: status.into(),
            remaining,
            as_of: Some(instant(at)).into(),
            observed_contract_version,
            ..Default::default()
        })
    }
}
