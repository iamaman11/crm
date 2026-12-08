//! Capture exact original Contracts owner data via generated Connect methods.
//! The existing Health rubric remains unchanged; utilization is descriptive.
use super::*;
use crm_customer_success::{
    AdoptionEvidence, AdoptionGrant, AdoptionSubscription, AdoptionUsage, calculate_adoption,
};
use proto::crm::contracts::v2 as subscription_wire;

const MAX_SUBSCRIPTIONS: u32 = 100;
const MAX_HISTORY_EVENTS: u32 = 1000;

impl CustomerSuccessV2Service {
    pub(super) fn adoption_to_wire(value: &AdoptionEvidence) -> wire::HealthAdoptionEvidence {
        wire::HealthAdoptionEvidence {
            formula_version: value.formula_version.clone(),
            complete: value.complete,
            measured_grants: value.measured_grants,
            used_grants: value.used_grants,
            usage_coverage_percent: value.usage_coverage_percent,
            subscriptions: value.subscriptions.iter().map(|sub| wire::HealthAdoptionSubscription {
                subscription_id: sub.subscription_id.clone(),
                version: sub.version,
                contract_id: sub.contract_id.clone(),
                contract_version: sub.contract_version,
                plan_id: sub.plan_id.clone(),
                plan_version: sub.plan_version,
                period_start: Some(Self::timestamp(sub.period_start)).into(),
                period_end: Some(Self::timestamp(sub.period_end)).into(),
                state: sub.state.clone(),
                observed_at: Some(Self::timestamp(sub.observed_at)).into(),
                grants: sub.grants.iter().map(|grant| wire::HealthAdoptionGrant {
                    grant_code: grant.grant_code.clone(),
                    unit: grant.unit.clone(),
                    limit: grant.limit,
                    used: grant.used,
                    ..Default::default()
                }).collect(),
                usage: sub.usage.iter().map(|event| wire::HealthAdoptionUsage {
                    subscription_version: event.subscription_version,
                    grant_code: event.grant_code.clone(),
                    unit: event.unit.clone(),
                    amount: event.amount,
                    source_reference: event.source_reference.clone(),
                    period_start: Some(Self::timestamp(event.period_start)).into(),
                    recorded_at: Some(Self::timestamp(event.recorded_at)).into(),
                    original_request_id: event.original_request_id.clone(),
                    case_id: event.case_id.clone(),
                    ..Default::default()
                }).collect(),
                history_complete: sub.history_complete,
                ..Default::default()
            }).collect(),
            ..Default::default()
        }
    }

    pub(super) async fn adoption_inputs(
        &self,
        account_id: &str,
        captured_at: i64,
    ) -> std::result::Result<AdoptionEvidence, ConnectError> {
        use subscription_wire::SubscriptionService;
        let service = super::super::subscription_handlers::SubscriptionsV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let invalid = || ConnectError::internal("CUSTOMER_SUCCESS_ADOPTION_SOURCE_INVALID");
        let timestamp = |value: Option<&Timestamp>| value.ok_or_else(invalid).and_then(Self::nanos);
        let request = subscription_wire::ListSubscriptionsRequest {
            account_id: Some(account_id.to_owned()),
            page: Some(core_v2::PageRequest { page_size: MAX_SUBSCRIPTIONS, ..Default::default() }).into(),
            ..Default::default()
        };
        let response = typed_call!(request, subscription_wire::ListSubscriptionsRequest, |req| {
            service.list_subscriptions(RequestContext::new(Default::default()), req)
        })?;
        let complete = response.body.page_info.as_option().is_none_or(|page| page.next_page_token.is_empty());
        let mut remaining = MAX_HISTORY_EVENTS;
        let mut subscriptions = Vec::new();
        for mut sub in response.body.subscriptions {
            if timestamp(sub.created_at.as_option())? > captured_at {
                continue;
            }
            if timestamp(sub.updated_at.as_option())? > captured_at {
                let request = subscription_wire::GetSubscriptionRequest {
                    subscription_id: sub.subscription_id.clone(),
                    as_of: Some(Self::timestamp(captured_at)).into(),
                    ..Default::default()
                };
                sub = typed_call!(request, subscription_wire::GetSubscriptionRequest, |req| {
                    service.get_subscription(RequestContext::new(Default::default()), req)
                })?.body.subscription.as_option().cloned().ok_or_else(invalid)?;
            }
            let source = sub.source.as_option().ok_or_else(invalid)?;
            if source.account_id != account_id {
                return Err(invalid());
            }
            let plan = sub.plan.as_option().ok_or_else(invalid)?;
            let period = sub.period.as_option().ok_or_else(invalid)?;
            let state = match sub.state {
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_DRAFT => "draft",
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_ACTIVE => "active",
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_SUSPENDED => "suspended",
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_TERMINATED => "terminated",
                _ => return Err(invalid()),
            };
            let grants = plan.grants.iter().map(|grant| AdoptionGrant {
                grant_code: grant.code.clone(),
                unit: grant.unit.clone(),
                limit: grant.limit,
                used: match sub.balances.iter().find(|balance| balance.grant_code == grant.code) {
                    Some(balance) if balance.unit == grant.unit => Some(balance.used),
                    Some(_) => None,
                    None => Some(0),
                },
            }).collect();
            let mut cursor = String::new();
            let mut observed_version = 0;
            let mut usage = Vec::new();
            while remaining > 0 && observed_version < sub.version {
                let request = subscription_wire::ListSubscriptionHistoryRequest {
                    subscription_id: sub.subscription_id.clone(),
                    page: Some(core_v2::PageRequest { page_size: remaining.min(100), page_token: cursor.clone(), ..Default::default() }).into(),
                    ..Default::default()
                };
                let response = typed_call!(request, subscription_wire::ListSubscriptionHistoryRequest, |req| {
                    service.list_subscription_history(RequestContext::new(Default::default()), req)
                })?;
                let count = response.body.events.len() as u32;
                remaining = remaining.saturating_sub(count);
                for event in response.body.events {
                    let event_sub = event.subscription.as_option().ok_or_else(invalid)?;
                    if event_sub.subscription_id != sub.subscription_id {
                        return Err(invalid());
                    }
                    if event_sub.version > sub.version {
                        break;
                    }
                    if event_sub.version != observed_version + 1 {
                        return Err(invalid());
                    }
                    observed_version = event_sub.version;
                    if let Some(record) = event.usage.as_option() {
                        let event_period = event_sub.period.as_option().ok_or_else(invalid)?;
                        usage.push(AdoptionUsage {
                            subscription_version: event_sub.version,
                            grant_code: record.grant_code.clone(),
                            unit: record.unit.clone(),
                            amount: record.amount,
                            source_reference: record.source_reference.clone(),
                            period_start: timestamp(event_period.start.as_option())?,
                            recorded_at: timestamp(event.occurred_at.as_option())?,
                            original_request_id: event.request_id.clone(),
                            case_id: record.case_id.clone(),
                        });
                    }
                }
                let next = response.body.page_info.as_option().map_or_else(String::new, |p| p.next_page_token.clone());
                if next.is_empty() || observed_version >= sub.version {
                    break;
                }
                if next == cursor || count == 0 {
                    return Err(invalid());
                }
                cursor = next;
            }
            subscriptions.push(AdoptionSubscription {
                subscription_id: sub.subscription_id,
                version: sub.version,
                contract_id: source.contract_id.clone(),
                contract_version: source.contract_version,
                plan_id: plan.plan_id.clone(),
                plan_version: plan.version,
                period_start: timestamp(period.start.as_option())?,
                period_end: timestamp(period.end.as_option())?,
                state: state.to_owned(),
                observed_at: timestamp(sub.updated_at.as_option())?,
                grants,
                usage,
                history_complete: observed_version == sub.version,
            });
        }
        calculate_adoption(captured_at, complete, subscriptions).map_err(Self::sdk_error)
    }
}
