//! Capture exact original Contracts owner data via generated Connect methods.
//! The existing Health rubric remains unchanged; utilization is descriptive.
use super::*;
use crm_customer_success::{
    AdoptionEvidence, AdoptionGrant, AdoptionSubscription, AdoptionUsage, ChurnSignal,
    RetentionEvidence, RetentionPeriod, calculate_adoption, calculate_retention,
};
use proto::crm::contracts::v2 as subscription_wire;

const MAX_SUBSCRIPTIONS: u32 = 100;
const MAX_HISTORY_EVENTS: u32 = 1000;

impl CustomerSuccessV2Service {
    pub(super) fn adoption_to_wire(value: &AdoptionEvidence) -> wire::HealthAdoptionEvidence {
        wire::HealthAdoptionEvidence {
            formula_version: value.formula_version.clone(),
            retention: value.retention.as_ref().map(Self::retention_to_wire).into(),
            complete: value.complete,
            measured_grants: value.measured_grants,
            used_grants: value.used_grants,
            usage_coverage_percent: value.usage_coverage_percent,
            subscriptions: value
                .subscriptions
                .iter()
                .map(|sub| wire::HealthAdoptionSubscription {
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
                    grants: sub
                        .grants
                        .iter()
                        .map(|grant| wire::HealthAdoptionGrant {
                            grant_code: grant.grant_code.clone(),
                            unit: grant.unit.clone(),
                            limit: grant.limit,
                            used: grant.used,
                            ..Default::default()
                        })
                        .collect(),
                    usage: sub
                        .usage
                        .iter()
                        .map(|event| wire::HealthAdoptionUsage {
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
                        })
                        .collect(),
                    history_complete: sub.history_complete,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn retention_to_wire(value: &RetentionEvidence) -> wire::HealthRetentionEvidence {
        wire::HealthRetentionEvidence {
            formula_version: value.formula_version.clone(),
            complete: value.complete,
            confirmed_renewals: value.confirmed_renewals,
            confirmed_terminations: value.confirmed_terminations,
            ended_unconfirmed: value.ended_unconfirmed,
            known_outcome_retention_percent: value.known_outcome_retention_percent,
            churn_signals_complete: value.churn_signals_complete,
            periods: value
                .periods
                .iter()
                .map(|p| wire::HealthRetentionPeriod {
                    subscription_id: p.subscription_id.clone(),
                    contract_id: p.contract_id.clone(),
                    contract_version: p.contract_version,
                    period_start: Some(Self::timestamp(p.period_start)).into(),
                    period_end: Some(Self::timestamp(p.period_end)).into(),
                    subscription_version: p.subscription_version,
                    was_active: p.was_active,
                    outcome: p.outcome.clone(),
                    outcome_version: p.outcome_version,
                    original_request_id: p.original_request_id.clone(),
                    outcome_at: p.outcome_at.map(Self::timestamp).into(),
                    ..Default::default()
                })
                .collect(),
            churn_signals: value
                .churn_signals
                .iter()
                .map(|s| wire::HealthChurnSignal {
                    record_id: s.record_id.clone(),
                    version: s.version,
                    plan_id: s.plan_id.clone(),
                    decision: s.decision.clone(),
                    reason: s.reason.clone(),
                    churn_category: Self::churn_category_to_wire(s.churn_category).into(),
                    evidence: s.evidence.clone(),
                    commercial_period: s
                        .commercial_period
                        .as_ref()
                        .map(|p| wire::RenewalCommercialPeriod {
                            subscription_id: p.subscription_id.clone(),
                            subscription_version: p.subscription_version,
                            contract_id: p.contract_id.clone(),
                            contract_version: p.contract_version,
                            contract_revision: p.contract_revision,
                            line_index: p.line_index,
                            start: Some(Self::timestamp(p.start_unix_nanos)).into(),
                            end: Some(Self::timestamp(p.end_unix_nanos)).into(),
                            ..Default::default()
                        })
                        .into(),
                    recorded_at: Some(Self::timestamp(s.recorded_at)).into(),
                    original_request_id: s.original_request_id.clone(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    async fn churn_signals(
        &self,
        account_id: &str,
        captured_at: i64,
    ) -> std::result::Result<(Vec<ChurnSignal>, bool), ConnectError> {
        let db = self.d1()?;
        let read_error =
            |_| ConnectError::unavailable("CUSTOMER_SUCCESS_RETENTION_SIGNAL_READ_FAILED");
        let (records, next) = owner::list_renewals(
            &db,
            &self.actor.tenant,
            owner::RenewalListQuery {
                account_id: Some(account_id),
                plan_id: None,
                opportunity_kind: None,
                decision: None,
                owner_identity: None,
                due_from_epoch_day: None,
                due_to_epoch_day: None,
                link_filter: None,
                subscription_id: None,
                contract_id: None,
                commercial_period_start: None,
                commercial_period_end: None,
                include_superseded: false,
                sort: "updated_desc",
                offset: 0,
                size: 100,
            },
        )
        .await
        .map_err(read_error)?;
        let mut complete = next.is_none();
        let mut signals = Vec::new();
        for record in records {
            if record.updated_at_unix_nanos > captured_at {
                complete = false;
                continue;
            }
            if !matches!(
                record.decision,
                crm_customer_success::RenewalDecision::Churned
                    | crm_customer_success::RenewalDecision::NotRenewing
                    | crm_customer_success::RenewalDecision::Retained
            ) {
                continue;
            }
            let (Some(reason), Some(evidence)) = (record.reason, record.evidence) else {
                complete = false;
                continue;
            };
            let (versions, _) =
                owner::list_renewal_history(&db, &self.actor.tenant, &record.record_id, 0, 1)
                    .await
                    .map_err(read_error)?;
            let Some(version) = versions.first().filter(|v| v.version == record.version) else {
                complete = false;
                continue;
            };
            signals.push(ChurnSignal {
                record_id: record.record_id,
                version: record.version,
                plan_id: record.plan_id,
                decision: record.decision.as_str().to_owned(),
                reason,
                churn_category: record.churn_category,
                evidence,
                commercial_period: record.commercial_period,
                recorded_at: record.updated_at_unix_nanos,
                original_request_id: version.request_id.clone(),
            });
        }
        Ok((signals, complete))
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
            page: Some(core_v2::PageRequest {
                page_size: MAX_SUBSCRIPTIONS,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        };
        let response = typed_call!(
            request,
            subscription_wire::ListSubscriptionsRequest,
            |req| { service.list_subscriptions(RequestContext::new(Default::default()), req) }
        )?;
        let complete = response
            .body
            .page_info
            .as_option()
            .is_none_or(|page| page.next_page_token.is_empty());
        let mut remaining = MAX_HISTORY_EVENTS;
        let mut subscriptions = Vec::new();
        let mut periods = Vec::new();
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
                })?
                .body
                .subscription
                .as_option()
                .cloned()
                .ok_or_else(invalid)?;
            }
            let source = sub.source.as_option().ok_or_else(invalid)?;
            if source.account_id != account_id {
                return Err(invalid());
            }
            let plan = sub.plan.as_option().ok_or_else(invalid)?;
            let period = sub.period.as_option().ok_or_else(invalid)?;
            let state = match sub.state {
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_DRAFT => "draft",
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_ACTIVE => {
                    "active"
                }
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_SUSPENDED => {
                    "suspended"
                }
                x if x == subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_TERMINATED => {
                    "terminated"
                }
                _ => return Err(invalid()),
            };
            let grants = plan
                .grants
                .iter()
                .map(|grant| AdoptionGrant {
                    grant_code: grant.code.clone(),
                    unit: grant.unit.clone(),
                    limit: grant.limit,
                    used: match sub
                        .balances
                        .iter()
                        .find(|balance| balance.grant_code == grant.code)
                    {
                        Some(balance) if balance.unit == grant.unit => Some(balance.used),
                        Some(_) => None,
                        None => Some(0),
                    },
                })
                .collect();
            let mut cursor = String::new();
            let mut observed_version = 0;
            let mut usage = Vec::new();
            let mut observed_period: Option<RetentionPeriod> = None;
            while remaining > 0 && observed_version < sub.version {
                let request = subscription_wire::ListSubscriptionHistoryRequest {
                    subscription_id: sub.subscription_id.clone(),
                    page: Some(core_v2::PageRequest {
                        page_size: remaining.min(100),
                        page_token: cursor.clone(),
                        ..Default::default()
                    })
                    .into(),
                    ..Default::default()
                };
                let response = typed_call!(
                    request,
                    subscription_wire::ListSubscriptionHistoryRequest,
                    |req| {
                        service
                            .list_subscription_history(RequestContext::new(Default::default()), req)
                    }
                )?;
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
                    let event_period = event_sub.period.as_option().ok_or_else(invalid)?;
                    let event_source = event_sub.source.as_option().ok_or_else(invalid)?;
                    let start = timestamp(event_period.start.as_option())?;
                    let end = timestamp(event_period.end.as_option())?;
                    let at = timestamp(event.occurred_at.as_option())?;
                    let active = matches!(event_sub.state,
                        x if x==subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_ACTIVE || x==subscription_wire::SubscriptionState::SUBSCRIPTION_STATE_SUSPENDED);
                    if let Some(previous) = observed_period.as_mut() {
                        if previous.period_start != start || previous.period_end != end {
                            if event.action != "renew_period"
                                || previous.period_end != start
                                || previous.contract_id != event_source.contract_id
                                || !previous.was_active
                            {
                                return Err(invalid());
                            }
                            previous.outcome = "renewed".into();
                            previous.outcome_version = Some(event_sub.version);
                            previous.outcome_at = Some(at);
                            previous.original_request_id = Some(event.request_id.clone());
                            if let Some(finished) = observed_period.take() {
                                periods.push(finished);
                            }
                        } else if event.action == "renew_period" {
                            return Err(invalid());
                        }
                    }
                    let current = observed_period.get_or_insert_with(|| RetentionPeriod {
                        subscription_id: event_sub.subscription_id.clone(),
                        contract_id: event_source.contract_id.clone(),
                        contract_version: event_source.contract_version,
                        period_start: start,
                        period_end: end,
                        subscription_version: event_sub.version,
                        was_active: false,
                        outcome: "unactivated".into(),
                        outcome_version: None,
                        original_request_id: None,
                        outcome_at: None,
                    });
                    current.was_active |= active;
                    current.subscription_version = event_sub.version;
                    current.contract_version = event_source.contract_version;
                    if event.action == "terminate" && current.was_active {
                        current.outcome = "terminated".into();
                        current.outcome_version = Some(event_sub.version);
                        current.original_request_id = Some(event.request_id.clone());
                        current.outcome_at = Some(at);
                    }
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
                let next = response
                    .body
                    .page_info
                    .as_option()
                    .map_or_else(String::new, |p| p.next_page_token.clone());
                if next.is_empty() || observed_version >= sub.version {
                    break;
                }
                if next == cursor || count == 0 {
                    return Err(invalid());
                }
                cursor = next;
            }
            if observed_version == sub.version
                && let Some(mut current) = observed_period.take()
            {
                if current.outcome != "terminated" {
                    current.outcome = if !current.was_active {
                        "unactivated"
                    } else if current.period_end <= captured_at {
                        "ended_unconfirmed"
                    } else {
                        "not_due"
                    }
                    .into();
                }
                periods.push(current);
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
        let mut adoption =
            calculate_adoption(captured_at, complete, subscriptions).map_err(Self::sdk_error)?;
        let (signals, signals_complete) = self.churn_signals(account_id, captured_at).await?;
        adoption.retention = Some(
            calculate_retention(
                captured_at,
                adoption.complete,
                periods,
                signals_complete,
                signals,
            )
            .map_err(Self::sdk_error)?,
        );
        Ok(adoption)
    }
}
