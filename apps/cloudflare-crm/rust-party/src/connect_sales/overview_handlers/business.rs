//! Bounded Account card composed exclusively from existing typed owner reads.
use super::*;
use buffa::Message;
use buffa::view::HasMessageView;
use prost::bytes::Bytes;

use proto::crm::{
    contracts::v2 as contracts_wire, customer_success::v2 as success_wire,
    documents::v2 as documents_wire, orders::v2 as orders_wire, support::v2 as support_wire,
};

const BUSINESS_LIMIT: u32 = 10;

// Same generated Connect request boundary used by the Customer Success owner.
// No raw cross-owner SQL, new policy, or mutation.
macro_rules! typed_read {
    ($message:expr, $message_type:ty, $call:expr) => {{
        let body = Bytes::from(Message::encode_to_vec(&$message));
        let view = <$message_type>::decode_view(&body)
            .map_err(|_| ConnectError::internal("CUSTOMER_360_TYPED_REQUEST_INVALID"))?;
        let request = ServiceRequest::<$message_type>::from_parts(&view, &body);
        ($call)(request).await?.body
    }};
}

fn page() -> core_v2::PageRequest {
    core_v2::PageRequest {
        page_size: BUSINESS_LIMIT,
        ..Default::default()
    }
}

fn more(info: Option<&core_v2::PageInfo>) -> bool {
    info.is_some_and(|value| !value.next_page_token.is_empty())
}

impl Customer360V2Service {
    pub(super) async fn business(
        &self,
        id: &str,
    ) -> std::result::Result<overview_wire::AccountBusinessOverview, ConnectError> {
        let orders_service = order_handlers::OrdersV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let orders = typed_read!(
            orders_wire::ListOrdersRequest {
                account_id: Some(id.to_owned()),
                page: Some(page()).into(),
                ..Default::default()
            },
            orders_wire::ListOrdersRequest,
            |request| orders_wire::OrderService::list_orders(
                &orders_service,
                RequestContext::new(Default::default()),
                request
            )
        );
        let contracts_service = contract_handlers::ContractsV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let contracts = typed_read!(
            contracts_wire::ListContractsRequest {
                account_id: Some(id.to_owned()),
                page: Some(page()).into(),
                ..Default::default()
            },
            contracts_wire::ListContractsRequest,
            |request| contracts_wire::ContractService::list_contracts(
                &contracts_service,
                RequestContext::new(Default::default()),
                request
            )
        );
        let subscriptions_service = subscription_handlers::SubscriptionsV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let subscriptions = typed_read!(
            contracts_wire::ListSubscriptionsRequest {
                account_id: Some(id.to_owned()),
                page: Some(page()).into(),
                ..Default::default()
            },
            contracts_wire::ListSubscriptionsRequest,
            |request| contracts_wire::SubscriptionService::list_subscriptions(
                &subscriptions_service,
                RequestContext::new(Default::default()),
                request
            )
        );
        let documents_service = DocumentsV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let documents = typed_read!(
            documents_wire::ListDocumentsRequest {
                account_id: id.to_owned(),
                page: Some(page()).into(),
                ..Default::default()
            },
            documents_wire::ListDocumentsRequest,
            |request| documents_wire::DocumentService::list_documents(
                &documents_service,
                RequestContext::new(Default::default()),
                request
            )
        );
        let support = SupportV2Service(SalesV2Service {
            env: Arc::clone(&self.env),
            tenant: self.actor.tenant.clone(),
            actor: self.actor.identity.clone(),
            role: self.actor.role.clone(),
            scope_grant_id: self.actor.scope_grant_id.clone(),
            admin: self.actor.role == "admin",
            request_id: self.request_id.clone(),
        });
        let cases = typed_read!(
            support_wire::ListCasesRequest {
                account_id: Some(id.to_owned()),
                page: Some(page()).into(),
                ..Default::default()
            },
            support_wire::ListCasesRequest,
            |request| support_wire::CaseService::list_cases(
                &support,
                RequestContext::new(Default::default()),
                request
            )
        );
        let success_service = CustomerSuccessV2Service::new(
            Arc::clone(&self.env),
            self.actor.clone(),
            self.request_id.clone(),
        );
        let plans = typed_read!(
            success_wire::ListSuccessPlansRequest {
                account_id: Some(id.to_owned()),
                page: Some(page()).into(),
                ..Default::default()
            },
            success_wire::ListSuccessPlansRequest,
            |request| success_wire::CustomerSuccessService::list_success_plans(
                &success_service,
                RequestContext::new(Default::default()),
                request
            )
        );
        let truncated = overview_wire::BusinessCollectionTruncation {
            orders: more(orders.page_info.as_option()),
            contracts: more(contracts.page_info.as_option()),
            subscriptions: more(subscriptions.page_info.as_option()),
            documents: more(documents.page_info.as_option()),
            cases: more(cases.page_info.as_option()),
            success_plans: more(plans.page_info.as_option()),
            ..Default::default()
        };
        Ok(overview_wire::AccountBusinessOverview {
            orders: orders.orders,
            contracts: contracts.contracts,
            subscriptions: subscriptions.subscriptions,
            documents: documents.documents,
            cases: cases.cases,
            success_plans: plans.plans,
            truncated: Some(truncated).into(),
            per_collection_limit: BUSINESS_LIMIT,
            ..Default::default()
        })
    }
}
