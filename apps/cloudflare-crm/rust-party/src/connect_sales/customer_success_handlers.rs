//! Typed Connect adapter for the Customer Success owner. Upstream data is
//! obtained by invoking the existing Account, Customer360, Support, Sales and
//! Activities service traits with their Protobuf request/response contracts.
//! This module never queries another owner's D1 tables.
use super::proto::crm::customer_success::v2 as wire;
use super::proto::crm::support::v2 as support_wire;
use super::*;
use crate::customer_success as owner;
use buffa::Message;
use buffa::view::HasMessageView;
use crm_customer_success::{
    AccountHealthFact, CreateOnboardingMilestone, CreateSuccessPlan, HealthInputs, HealthSnapshot,
    MilestoneCommand, OnboardingMilestone, RenewalRisk, RenewalStage, SalesDealHealthFact,
    SalesDealStatus, SuccessPlan, SupportCaseHealthFact, SupportCasePriority, SupportCaseStatus,
    SupportEventHealthFact, UpdateOnboardingMilestone, UpdateSuccessPlan, calculate_health,
    evaluate_renewal_readiness,
};
use crm_module_sdk::{ErrorCategory, SdkError};
use prost::bytes::Bytes;
use std::sync::Arc;

macro_rules! typed_call {
    ($message:expr, $message_type:ty, $call:expr) => {{
        let body = Bytes::from(Message::encode_to_vec(&$message));
        let view = <$message_type>::decode_view(&body)
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_TYPED_REQUEST_INVALID"))?;
        let request = ServiceRequest::<$message_type>::from_parts(&view, &body);
        ($call)(request).await
    }};
}

mod adoption_handlers;
mod renewal_handlers;
mod review_handlers;

pub(super) struct CustomerSuccessV2Service {
    env: Arc<Env>,
    actor: access::Actor,
    request_id: String,
}

impl OwnedService for CustomerSuccessV2Service {
    const OWNER: &'static str = crm_customer_success::MODULE_ID;
}

impl CustomerSuccessV2Service {
    pub(super) fn new(env: Arc<Env>, actor: access::Actor, request_id: String) -> Self {
        Self {
            env,
            actor,
            request_id,
        }
    }

    fn role_can_write(role: &str) -> bool {
        role == "admin"
    }

    fn is_admin(&self) -> bool {
        Self::role_can_write(&self.actor.role)
    }

    fn require_admin(&self) -> std::result::Result<(), ConnectError> {
        if self.is_admin() {
            Ok(())
        } else {
            Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_ADMIN_REQUIRED",
            ))
        }
    }

    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("Customer Success D1 unavailable"))
    }

    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> owner::Context<'a> {
        owner::Context {
            db,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
            request_id: &self.request_id,
            key,
        }
    }

    fn sales_service(&self) -> SalesV2Service {
        SalesV2Service {
            env: Arc::clone(&self.env),
            tenant: self.actor.tenant.clone(),
            actor: self.actor.identity.clone(),
            role: self.actor.role.clone(),
            scope_grant_id: self.actor.scope_grant_id.clone(),
            admin: self.is_admin(),
            request_id: self.request_id.clone(),
        }
    }

    fn task_service(&self) -> TaskV2Service {
        TaskV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        }
    }

    fn timestamp(unix_nanos: i64) -> Timestamp {
        let (seconds, nanos) =
            crm_core_contracts::UtcInstant::from_unix_nanos(unix_nanos).proto_parts();
        Timestamp {
            seconds,
            nanos,
            ..Default::default()
        }
    }

    fn nanos(value: &Timestamp) -> std::result::Result<i64, ConnectError> {
        crm_core_contracts::UtcInstant::from_proto_parts(value.seconds, value.nanos)
            .map(crm_core_contracts::UtcInstant::unix_nanos)
            .map_err(|error| ConnectError::invalid_argument(error.message))
    }

    fn history_timestamp(value: &str) -> std::result::Result<Timestamp, ConnectError> {
        let unix_nanos = value
            .parse::<i64>()
            .ok()
            .filter(|value| *value >= 0)
            .ok_or_else(|| ConnectError::internal("CUSTOMER_SUCCESS_HISTORY_TIMESTAMP_INVALID"))?;
        Ok(Self::timestamp(unix_nanos))
    }

    fn page(
        request: Option<&core_v2::PageRequest>,
    ) -> std::result::Result<(i64, usize), ConnectError> {
        let size = request.map_or(25, |page| {
            if page.page_size == 0 {
                25
            } else {
                page.page_size as usize
            }
        });
        if size == 0 || size > 100 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_PAGE_SIZE_INVALID",
            ));
        }
        let token = request.map_or("", |page| page.page_token.as_str());
        let offset = if token.is_empty() {
            0
        } else {
            token
                .parse::<i64>()
                .ok()
                .filter(|value| *value >= 0)
                .ok_or_else(|| {
                    ConnectError::invalid_argument("CUSTOMER_SUCCESS_PAGE_TOKEN_INVALID")
                })?
        };
        Ok((offset, size))
    }

    fn page_info(next: Option<String>) -> core_v2::PageInfo {
        core_v2::PageInfo {
            next_page_token: next.unwrap_or_default(),
            ..Default::default()
        }
    }

    fn sdk_error(error: SdkError) -> ConnectError {
        match error.category {
            ErrorCategory::InvalidArgument => ConnectError::invalid_argument(error.code),
            ErrorCategory::Conflict => {
                ConnectError::new(connectrpc::error::ErrorCode::Aborted, error.code)
            }
            ErrorCategory::NotFound => ConnectError::not_found(error.code),
            ErrorCategory::Authorization => {
                ConnectError::new(connectrpc::error::ErrorCode::PermissionDenied, error.code)
            }
            _ => ConnectError::internal(error.code),
        }
    }

    fn plan_status(value: crm_customer_success::PlanStatus) -> wire::SuccessPlanStatus {
        match value {
            crm_customer_success::PlanStatus::Draft => {
                wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_DRAFT
            }
            crm_customer_success::PlanStatus::Active => {
                wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_ACTIVE
            }
            crm_customer_success::PlanStatus::Completed => {
                wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_COMPLETED
            }
            crm_customer_success::PlanStatus::Cancelled => {
                wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_CANCELLED
            }
        }
    }

    fn renewal_stage(value: RenewalStage) -> wire::RenewalStage {
        match value {
            RenewalStage::Unspecified => wire::RenewalStage::RENEWAL_STAGE_UNSPECIFIED,
            RenewalStage::Planning => wire::RenewalStage::RENEWAL_STAGE_PLANNING,
            RenewalStage::Review => wire::RenewalStage::RENEWAL_STAGE_REVIEW,
            RenewalStage::Decision => wire::RenewalStage::RENEWAL_STAGE_DECISION,
            RenewalStage::Renewed => wire::RenewalStage::RENEWAL_STAGE_RENEWED,
            RenewalStage::NotRenewing => wire::RenewalStage::RENEWAL_STAGE_NOT_RENEWING,
        }
    }

    fn renewal_risk(value: RenewalRisk) -> wire::RenewalRisk {
        match value {
            RenewalRisk::Unspecified => wire::RenewalRisk::RENEWAL_RISK_UNSPECIFIED,
            RenewalRisk::None => wire::RenewalRisk::RENEWAL_RISK_NONE,
            RenewalRisk::Low => wire::RenewalRisk::RENEWAL_RISK_LOW,
            RenewalRisk::Medium => wire::RenewalRisk::RENEWAL_RISK_MEDIUM,
            RenewalRisk::High => wire::RenewalRisk::RENEWAL_RISK_HIGH,
            RenewalRisk::Critical => wire::RenewalRisk::RENEWAL_RISK_CRITICAL,
        }
    }

    fn plan_to_wire(plan: &SuccessPlan) -> wire::SuccessPlan {
        wire::SuccessPlan {
            plan_id: plan.plan_id.clone(),
            account_id: plan.account_id.clone(),
            account_version: plan.account_version,
            name: plan.name.clone(),
            desired_outcome: plan.desired_outcome.clone(),
            owner_identity: plan.owner_identity.clone(),
            status: Self::plan_status(plan.status).into(),
            renewal_date_epoch_days: plan.renewal_date_epoch_days,
            renewal_stage: Self::renewal_stage(plan.renewal_stage).into(),
            renewal_risk: Self::renewal_risk(plan.renewal_risk).into(),
            renewal_blockers: plan.renewal_blockers.clone(),
            renewal_next_action: plan.renewal_next_action.clone(),
            version: plan.version,
            created_at: Some(Self::timestamp(plan.created_at_unix_nanos)).into(),
            updated_at: Some(Self::timestamp(plan.updated_at_unix_nanos)).into(),
            ..Default::default()
        }
    }

    fn milestone_status(
        value: crm_customer_success::MilestoneStatus,
    ) -> wire::OnboardingMilestoneStatus {
        match value {
            crm_customer_success::MilestoneStatus::NotStarted => {
                wire::OnboardingMilestoneStatus::ONBOARDING_MILESTONE_STATUS_NOT_STARTED
            }
            crm_customer_success::MilestoneStatus::InProgress => {
                wire::OnboardingMilestoneStatus::ONBOARDING_MILESTONE_STATUS_IN_PROGRESS
            }
            crm_customer_success::MilestoneStatus::Blocked => {
                wire::OnboardingMilestoneStatus::ONBOARDING_MILESTONE_STATUS_BLOCKED
            }
            crm_customer_success::MilestoneStatus::Completed => {
                wire::OnboardingMilestoneStatus::ONBOARDING_MILESTONE_STATUS_COMPLETED
            }
            crm_customer_success::MilestoneStatus::Cancelled => {
                wire::OnboardingMilestoneStatus::ONBOARDING_MILESTONE_STATUS_CANCELLED
            }
        }
    }

    fn milestone_to_wire(value: &OnboardingMilestone) -> wire::OnboardingMilestone {
        wire::OnboardingMilestone {
            milestone_id: value.milestone_id.clone(),
            plan_id: value.plan_id.clone(),
            title: value.title.clone(),
            owner_identity: value.owner_identity.clone(),
            due_at: value.due_at_unix_nanos.map(Self::timestamp).into(),
            status: Self::milestone_status(value.status).into(),
            completion_evidence: value.completion_evidence.clone(),
            last_reason: value.last_reason.clone(),
            version: value.version,
            created_at: Some(Self::timestamp(value.created_at_unix_nanos)).into(),
            updated_at: Some(Self::timestamp(value.updated_at_unix_nanos)).into(),
            ..Default::default()
        }
    }

    fn onboarding_summary_to_wire(
        value: &crm_customer_success::OnboardingSummary,
    ) -> wire::OnboardingSummary {
        let status = match value.status {
            crm_customer_success::OnboardingStatus::NotStarted => {
                wire::OnboardingStatus::ONBOARDING_STATUS_NOT_STARTED
            }
            crm_customer_success::OnboardingStatus::InProgress => {
                wire::OnboardingStatus::ONBOARDING_STATUS_IN_PROGRESS
            }
            crm_customer_success::OnboardingStatus::Blocked => {
                wire::OnboardingStatus::ONBOARDING_STATUS_BLOCKED
            }
            crm_customer_success::OnboardingStatus::Completed => {
                wire::OnboardingStatus::ONBOARDING_STATUS_COMPLETED
            }
            crm_customer_success::OnboardingStatus::Cancelled => {
                wire::OnboardingStatus::ONBOARDING_STATUS_CANCELLED
            }
        };
        wire::OnboardingSummary {
            status: status.into(),
            total_milestones: value.total_milestones,
            not_started_milestones: value.not_started_milestones,
            in_progress_milestones: value.in_progress_milestones,
            blocked_milestones: value.blocked_milestones,
            completed_milestones: value.completed_milestones,
            cancelled_milestones: value.cancelled_milestones,
            completion_percent: u32::from(value.completion_percent),
            next_due_at: value.next_due_at_unix_nanos.map(Self::timestamp).into(),
            ..Default::default()
        }
    }

    fn health_status(
        value: crm_customer_success::HealthSnapshotStatus,
    ) -> wire::HealthSnapshotStatus {
        match value {
            crm_customer_success::HealthSnapshotStatus::Complete => {
                wire::HealthSnapshotStatus::HEALTH_SNAPSHOT_STATUS_COMPLETE
            }
            crm_customer_success::HealthSnapshotStatus::InsufficientData => {
                wire::HealthSnapshotStatus::HEALTH_SNAPSHOT_STATUS_INSUFFICIENT_DATA
            }
        }
    }

    fn health_band(value: crm_customer_success::HealthBand) -> wire::HealthBand {
        match value {
            crm_customer_success::HealthBand::Healthy => wire::HealthBand::HEALTH_BAND_HEALTHY,
            crm_customer_success::HealthBand::Watch => wire::HealthBand::HEALTH_BAND_WATCH,
            crm_customer_success::HealthBand::AtRisk => wire::HealthBand::HEALTH_BAND_AT_RISK,
            crm_customer_success::HealthBand::Unknown => wire::HealthBand::HEALTH_BAND_UNKNOWN,
        }
    }

    fn health_to_wire(value: &HealthSnapshot) -> wire::HealthSnapshot {
        let input = &value.inputs;
        let support_cases = input.support_cases.as_deref().unwrap_or_default();
        let support_events = input.support_events.as_deref().unwrap_or_default();
        let sales_deals = input.sales_deals.as_deref().unwrap_or_default();
        let customer360 = input.customer360.as_ref();
        let account = input.account.as_ref();
        let open_support = support_cases
            .iter()
            .filter(|case| case.status != SupportCaseStatus::Resolved)
            .count() as u32;
        let open_deals = sales_deals
            .iter()
            .filter(|deal| deal.status == SalesDealStatus::Open)
            .count() as u32;
        let won_deals = sales_deals
            .iter()
            .filter(|deal| deal.status == SalesDealStatus::Won)
            .count() as u32;
        let lost_deals = sales_deals
            .iter()
            .filter(|deal| deal.status == SalesDealStatus::Lost)
            .count() as u32;
        let input_wire = wire::HealthInputSnapshot {
            captured_at: Some(Self::timestamp(input.captured_at_unix_nanos)).into(),
            account_version: account.map_or(0, |fact| fact.version),
            customer360_account_version: customer360.map_or(0, |fact| fact.account_version),
            contact_point_count: customer360.map_or(0, |fact| fact.contact_point_count),
            relationship_count: customer360.map_or(0, |fact| fact.relationship_count),
            support_case_count: support_cases.len() as u32,
            support_event_count: support_events.len() as u32,
            sales_deal_count: sales_deals.len() as u32,
            open_support_case_count: open_support,
            open_sales_deal_count: open_deals,
            won_sales_deal_count: won_deals,
            lost_sales_deal_count: lost_deals,
            support_complete: input.support_complete,
            support_events_complete: input.support_events_complete,
            sales_complete: input.sales_complete,
            adoption: input.adoption.as_ref().map(Self::adoption_to_wire).into(),
            account_active: account.is_some_and(|fact| fact.active),
            primary_party_present: customer360.is_some_and(|fact| fact.primary_party_present),
            contact_points_truncated: customer360.is_some_and(|fact| fact.contact_points_truncated),
            support_cases: support_cases
                .iter()
                .map(|case| wire::HealthSupportCaseInput {
                    case_id: case.case_id.clone(),
                    version: case.version,
                    status: match case.status {
                        SupportCaseStatus::Open => "open",
                        SupportCaseStatus::InProgress => "in_progress",
                        SupportCaseStatus::Resolved => "resolved",
                    }
                    .to_owned(),
                    priority: match case.priority {
                        SupportCasePriority::Low => "low",
                        SupportCasePriority::Normal => "normal",
                        SupportCasePriority::High => "high",
                        SupportCasePriority::Urgent => "urgent",
                    }
                    .to_owned(),
                    updated_at: Some(Self::timestamp(case.updated_at_unix_nanos)).into(),
                    ..Default::default()
                })
                .collect(),
            support_events: support_events
                .iter()
                .map(|event| wire::HealthSupportEventInput {
                    case_id: event.case_id.clone(),
                    version: event.version,
                    occurred_at: Some(Self::timestamp(event.occurred_at_unix_nanos)).into(),
                    ..Default::default()
                })
                .collect(),
            sales_deals: sales_deals
                .iter()
                .map(|deal| wire::HealthSalesDealInput {
                    deal_id: deal.deal_id.clone(),
                    version: deal.version,
                    status: match deal.status {
                        SalesDealStatus::Open => "open",
                        SalesDealStatus::Won => "won",
                        SalesDealStatus::Lost => "lost",
                    }
                    .to_owned(),
                    updated_at: Some(Self::timestamp(deal.updated_at_unix_nanos)).into(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        wire::HealthSnapshot {
            snapshot_id: value.snapshot_id.clone(),
            account_id: value.account_id.clone(),
            plan_id: value.plan_id.clone(),
            rubric_version: value.rubric_version.clone(),
            status: Self::health_status(value.status).into(),
            score: value.score.map(u32::from),
            band: Self::health_band(value.band).into(),
            factors: value
                .factors
                .iter()
                .map(|factor| wire::HealthFactor {
                    key: factor.key.clone(),
                    source_owner: factor.source_owner.clone(),
                    contribution: u32::from(factor.contribution),
                    maximum: u32::from(factor.maximum),
                    explanation: factor.explanation.clone(),
                    reason_code: factor.reason_code.clone(),
                    ..Default::default()
                })
                .collect(),
            reason_codes: value.reason_codes.clone(),
            sources: value
                .sources
                .iter()
                .map(|source| wire::HealthSourceVersion {
                    owner: source.owner.clone(),
                    resource_id: source.resource_id.clone(),
                    version: source.version,
                    observed_at: Some(Self::timestamp(source.observed_at_unix_nanos)).into(),
                    ..Default::default()
                })
                .collect(),
            inputs: Some(input_wire).into(),
            version: value.version,
            created_at: Some(Self::timestamp(value.created_at_unix_nanos)).into(),
            healthy_threshold: u32::from(value.healthy_threshold),
            watch_threshold: u32::from(value.watch_threshold),
            ..Default::default()
        }
    }

    fn readiness_status(
        value: crm_customer_success::RenewalReadinessStatus,
    ) -> wire::RenewalReadinessStatus {
        match value {
            crm_customer_success::RenewalReadinessStatus::NotReady => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_NOT_READY
            }
            crm_customer_success::RenewalReadinessStatus::InsufficientData => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_INSUFFICIENT_DATA
            }
            crm_customer_success::RenewalReadinessStatus::AtRisk => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_AT_RISK
            }
            crm_customer_success::RenewalReadinessStatus::NeedsAttention => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_NEEDS_ATTENTION
            }
            crm_customer_success::RenewalReadinessStatus::Ready => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_READY
            }
            crm_customer_success::RenewalReadinessStatus::Renewed => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_RENEWED
            }
            crm_customer_success::RenewalReadinessStatus::NotRenewing => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_NOT_RENEWING
            }
            crm_customer_success::RenewalReadinessStatus::Overdue => {
                wire::RenewalReadinessStatus::RENEWAL_READINESS_STATUS_OVERDUE
            }
        }
    }

    fn readiness_to_wire(value: &crm_customer_success::RenewalReadiness) -> wire::RenewalReadiness {
        wire::RenewalReadiness {
            plan_id: value.plan_id.clone(),
            account_id: value.account_id.clone(),
            status: Self::readiness_status(value.status).into(),
            renewal_date_epoch_days: value.renewal_date_epoch_days,
            stage: Self::renewal_stage(value.stage).into(),
            risk: Self::renewal_risk(value.risk).into(),
            blockers: value.blockers.clone(),
            next_action: value.next_action.clone(),
            health_score: value.health_score.map(u32::from),
            reason_codes: value.reason_codes.clone(),
            evaluated_at_epoch_day: value.evaluated_at_epoch_day,
            ..Default::default()
        }
    }

    fn receipt<T>(saved: &owner::Saved<T>, request_id: &str) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: request_id.to_owned(),
            resource_version: saved.version,
            replayed: saved.replayed,
            original_request_id: Some(saved.original_request_id.clone()),
            ..Default::default()
        }
    }

    async fn get_account(
        &self,
        account_id: &str,
    ) -> std::result::Result<account_wire::Account, ConnectError> {
        let service = AccountV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let message = account_wire::GetAccountRequest {
            account_id: account_id.to_owned(),
            ..Default::default()
        };
        let response = typed_call!(message, account_wire::GetAccountRequest, |request| {
            account_wire::AccountService::get_account(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        response
            .body
            .account
            .as_option()
            .cloned()
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_ACCOUNTS_NOT_FOUND"))
    }

    async fn ensure_plan_account_current(
        &self,
        plan: &SuccessPlan,
    ) -> std::result::Result<(), ConnectError> {
        let account = self.get_account(&plan.account_id).await?;
        plan.ensure_account_version(account.version)
            .map_err(Self::sdk_error)
    }

    async fn get_customer360(
        &self,
        account_id: &str,
    ) -> std::result::Result<Option<overview_wire::AccountOverview>, ConnectError> {
        let service = Customer360V2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let message = overview_wire::GetAccountOverviewRequest {
            account_id: account_id.to_owned(),
            ..Default::default()
        };
        let response = typed_call!(
            message,
            overview_wire::GetAccountOverviewRequest,
            |request| overview_wire::Customer360Service::get_account_overview(
                &service,
                RequestContext::new(Default::default()),
                request
            )
        )?;
        Ok(response.body.overview.as_option().cloned())
    }

    async fn health_inputs(
        &self,
        account_id: &str,
        captured_at: i64,
    ) -> std::result::Result<HealthInputs, ConnectError> {
        let account = self.get_account(account_id).await?;
        let account_fact = AccountHealthFact {
            account_id: account.account_id.clone(),
            version: account.version,
            active: account.status == account_wire::AccountStatus::ACCOUNT_STATUS_ACTIVE,
        };

        let customer360 = self.get_customer360(account_id).await?;
        let customer360_fact = customer360.as_ref().map(|overview| {
            let overview_account_version = overview
                .account
                .as_option()
                .map_or(0, |value| value.version);
            let truncated = overview.truncated.as_option().cloned().unwrap_or_else(|| {
                overview_wire::CollectionTruncation {
                    contact_points: true,
                    relationships: true,
                    deals: true,
                    tasks: true,
                    ..Default::default()
                }
            });
            crm_customer_success::Customer360HealthFact {
                account_id: overview
                    .account
                    .as_option()
                    .map_or_else(|| account_id.to_owned(), |value| value.account_id.clone()),
                account_version: overview_account_version,
                primary_party_present: overview.primary_party.as_option().is_some(),
                contact_point_count: overview.contact_points.len() as u32,
                relationship_count: overview.relationships.len() as u32,
                contact_points_truncated: truncated.contact_points,
            }
        });

        let sales = self.sales_service();
        let support = support_case_handlers::SupportV2Service(sales.clone());
        let mut support_cases = Vec::new();
        let mut support_token = String::new();
        let mut support_complete = true;
        for page_index in 0..10 {
            let message = support_wire::ListCasesRequest {
                page: Some(core_v2::PageRequest {
                    page_size: 100,
                    page_token: support_token.clone(),
                    ..Default::default()
                })
                .into(),
                account_id: Some(account_id.to_owned()),
                ..Default::default()
            };
            let response = typed_call!(message, support_wire::ListCasesRequest, |request| {
                support_wire::CaseService::list_cases(
                    &support,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?;
            for case in response.body.cases {
                let status = if case.status == support_wire::CaseStatus::CASE_STATUS_RESOLVED {
                    SupportCaseStatus::Resolved
                } else if case.status == support_wire::CaseStatus::CASE_STATUS_IN_PROGRESS {
                    SupportCaseStatus::InProgress
                } else if case.status == support_wire::CaseStatus::CASE_STATUS_OPEN {
                    SupportCaseStatus::Open
                } else {
                    return Err(ConnectError::internal(
                        "CUSTOMER_SUCCESS_SUPPORT_STATUS_UNKNOWN",
                    ));
                };
                let priority = if case.priority == support_wire::CasePriority::CASE_PRIORITY_LOW {
                    SupportCasePriority::Low
                } else if case.priority == support_wire::CasePriority::CASE_PRIORITY_NORMAL {
                    SupportCasePriority::Normal
                } else if case.priority == support_wire::CasePriority::CASE_PRIORITY_HIGH {
                    SupportCasePriority::High
                } else if case.priority == support_wire::CasePriority::CASE_PRIORITY_URGENT {
                    SupportCasePriority::Urgent
                } else {
                    return Err(ConnectError::internal(
                        "CUSTOMER_SUCCESS_SUPPORT_PRIORITY_UNKNOWN",
                    ));
                };
                let updated_at = case
                    .updated_at
                    .as_option()
                    .map(Self::nanos)
                    .transpose()?
                    .unwrap_or(captured_at);
                let case_id = case.case_id.clone();
                let case_version = case.version;
                support_cases.push(SupportCaseHealthFact {
                    case_id: case_id.clone(),
                    version: case_version,
                    status,
                    priority,
                    updated_at_unix_nanos: updated_at,
                });
            }
            support_token = response
                .body
                .page_info
                .as_option()
                .map(|page| page.next_page_token.clone())
                .unwrap_or_default();
            if support_token.is_empty() {
                break;
            }
            if page_index == 9 {
                support_complete = false;
            }
        }

        let mut support_events = Vec::new();
        let mut support_events_complete = support_complete;
        for case in support_cases
            .iter()
            .filter(|case| case.status != SupportCaseStatus::Resolved)
        {
            let mut token = String::new();
            for page_index in 0..10 {
                let message = support_wire::ListCaseEventsRequest {
                    case_id: case.case_id.clone(),
                    page: Some(core_v2::PageRequest {
                        page_size: 100,
                        page_token: token.clone(),
                        ..Default::default()
                    })
                    .into(),
                    ..Default::default()
                };
                let response =
                    typed_call!(message, support_wire::ListCaseEventsRequest, |request| {
                        support_wire::CaseService::list_case_events(
                            &support,
                            RequestContext::new(Default::default()),
                            request,
                        )
                    })?;
                for event in response.body.events {
                    let occurred_at = event
                        .occurred_at
                        .as_option()
                        .map(Self::nanos)
                        .transpose()?
                        .unwrap_or(captured_at);
                    support_events.push(SupportEventHealthFact {
                        case_id: case.case_id.clone(),
                        version: event.version,
                        occurred_at_unix_nanos: occurred_at,
                    });
                }
                token = response
                    .body
                    .page_info
                    .as_option()
                    .map(|page| page.next_page_token.clone())
                    .unwrap_or_default();
                if token.is_empty() {
                    break;
                }
                if page_index == 9 {
                    support_events_complete = false;
                }
            }
        }

        let mut sales_deals = Vec::new();
        let mut sales_token = String::new();
        let mut sales_complete = true;
        for page_index in 0..10 {
            let message = sale_wire::ListDealsRequest {
                page: Some(core_v2::PageRequest {
                    page_size: 100,
                    page_token: sales_token.clone(),
                    ..Default::default()
                })
                .into(),
                account_id: Some(account_id.to_owned()),
                ..Default::default()
            };
            let response = typed_call!(message, sale_wire::ListDealsRequest, |request| {
                sale_wire::DealService::list_deals(
                    &sales,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?;
            for deal in response.body.deals {
                let status = if deal.status == sale_wire::DealStatus::DEAL_STATUS_OPEN {
                    SalesDealStatus::Open
                } else if deal.status == sale_wire::DealStatus::DEAL_STATUS_WON {
                    SalesDealStatus::Won
                } else if deal.status == sale_wire::DealStatus::DEAL_STATUS_LOST {
                    SalesDealStatus::Lost
                } else {
                    return Err(ConnectError::internal(
                        "CUSTOMER_SUCCESS_SALES_STATUS_UNKNOWN",
                    ));
                };
                let updated_at = deal
                    .updated_at
                    .as_option()
                    .map(Self::nanos)
                    .transpose()?
                    .unwrap_or(captured_at);
                sales_deals.push(SalesDealHealthFact {
                    deal_id: deal.deal_id,
                    version: deal.version,
                    status,
                    updated_at_unix_nanos: updated_at,
                });
            }
            sales_token = response
                .body
                .page_info
                .as_option()
                .map(|page| page.next_page_token.clone())
                .unwrap_or_default();
            if sales_token.is_empty() {
                break;
            }
            if page_index == 9 {
                sales_complete = false;
            }
        }

        Ok(HealthInputs {
            captured_at_unix_nanos: captured_at,
            account: Some(account_fact),
            customer360: customer360_fact,
            support_cases: Some(support_cases),
            support_events: Some(support_events),
            sales_deals: Some(sales_deals),
            support_complete,
            support_events_complete,
            sales_complete,
            adoption: Some(self.adoption_inputs(account_id, captured_at).await?),
        })
    }

    async fn get_task_for_plan(
        &self,
        plan: &SuccessPlan,
        task_id: &str,
        key: Option<&str>,
    ) -> std::result::Result<task_wire::Task, ConnectError> {
        let service = self.task_service();
        let message = task_wire::GetTaskRequest {
            task_id: task_id.to_owned(),
            receipt_idempotency_key: key.map(str::to_owned),
            ..Default::default()
        };
        let response = typed_call!(message, task_wire::GetTaskRequest, |request| {
            task_wire::TaskService::get_task(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        let task = response
            .body
            .task
            .as_option()
            .cloned()
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_TASK_NOT_FOUND"))?;
        if task.account_id != plan.account_id {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_TASK_ACCOUNT_MISMATCH",
            ));
        }
        Ok(task)
    }

    async fn completed_task_evidence(
        &self,
        plan: &SuccessPlan,
        task_id: &str,
    ) -> std::result::Result<String, ConnectError> {
        let task = self.get_task_for_plan(plan, task_id, None).await?;
        if task.status != task_wire::TaskStatus::TASK_STATUS_COMPLETED
            || task.completed_at.as_option().is_none()
        {
            return Err(ConnectError::failed_precondition(
                "CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_TASK_NOT_COMPLETED",
            ));
        }
        if task.version <= 0 {
            return Err(ConnectError::failed_precondition(
                "CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_TASK_VERSION_INVALID",
            ));
        }
        Ok(format!(
            "activities.task:{}@v{}",
            task.task_id, task.version
        ))
    }
}

#[allow(refining_impl_trait)]
impl wire::CustomerSuccessService for CustomerSuccessV2Service {
    #[worker::send]
    async fn create_renewal_coordination(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateRenewalCoordinationRequest>,
    ) -> ServiceResult<wire::CreateRenewalCoordinationResponse> {
        self.create_renewal_coordination_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn update_renewal_coordination(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateRenewalCoordinationRequest>,
    ) -> ServiceResult<wire::UpdateRenewalCoordinationResponse> {
        self.update_renewal_coordination_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn get_renewal_coordination(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetRenewalCoordinationRequest>,
    ) -> ServiceResult<wire::GetRenewalCoordinationResponse> {
        self.get_renewal_coordination_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn list_renewal_coordinations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListRenewalCoordinationsRequest>,
    ) -> ServiceResult<wire::ListRenewalCoordinationsResponse> {
        self.list_renewal_coordinations_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn list_renewal_coordination_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListRenewalCoordinationHistoryRequest>,
    ) -> ServiceResult<wire::ListRenewalCoordinationHistoryResponse> {
        self.list_renewal_coordination_history_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn get_renewal_mutation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetRenewalMutationRequest>,
    ) -> ServiceResult<wire::GetRenewalMutationResponse> {
        self.get_renewal_mutation_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_review_mutation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetReviewMutationRequest>,
    ) -> ServiceResult<wire::GetReviewMutationResponse> {
        self.get_review_mutation_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn evaluate_risk_playbook(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::EvaluateRiskPlaybookRequest>,
    ) -> ServiceResult<wire::EvaluateRiskPlaybookResponse> {
        self.evaluate_risk_playbook_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn list_risk_evaluations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListRiskEvaluationsRequest>,
    ) -> ServiceResult<wire::ListRiskEvaluationsResponse> {
        self.list_risk_evaluations_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn save_stakeholder_map(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveStakeholderMapRequest>,
    ) -> ServiceResult<wire::SaveStakeholderMapResponse> {
        self.save_stakeholder_map_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn list_stakeholder_maps(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListStakeholderMapsRequest>,
    ) -> ServiceResult<wire::ListStakeholderMapsResponse> {
        self.list_stakeholder_maps_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn save_customer_review(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveCustomerReviewRequest>,
    ) -> ServiceResult<wire::SaveCustomerReviewResponse> {
        self.save_customer_review_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn list_customer_reviews(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCustomerReviewsRequest>,
    ) -> ServiceResult<wire::ListCustomerReviewsResponse> {
        self.list_customer_reviews_impl(req.to_owned_message())
            .await
    }

    #[worker::send]
    async fn save_risk_playbook(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveRiskPlaybookRequest>,
    ) -> ServiceResult<wire::SaveRiskPlaybookResponse> {
        self.save_risk_playbook_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn list_risk_playbooks(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListRiskPlaybooksRequest>,
    ) -> ServiceResult<wire::ListRiskPlaybooksResponse> {
        self.list_risk_playbooks_impl(req.to_owned_message()).await
    }

    #[worker::send]
    async fn create_success_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateSuccessPlanRequest>,
    ) -> ServiceResult<wire::CreateSuccessPlanResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let account_id = AccountV2Service::valid_id(&input.account_id)?;
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            input.plan_id.clone(),
            account_id.clone(),
            input.name.clone(),
            input.desired_outcome.clone(),
            input.owner_identity.clone(),
            input.renewal_date_epoch_days,
            format!("{:?}", input.renewal_stage),
            format!("{:?}", input.renewal_risk),
            input.renewal_blockers.clone(),
            input.renewal_next_action.clone(),
        );
        let fingerprint =
            owner::command_digest(&context, "plan.create", &input.plan_id, &command_identity)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_plan(&context, &fingerprint, &input.plan_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateSuccessPlan", &self.request_id)
            })?
        {
            return RpcResponse::ok(wire::CreateSuccessPlanResponse {
                plan: Some(Self::plan_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let account = self.get_account(&account_id).await?;
        let plan = SuccessPlan::create(CreateSuccessPlan {
            plan_id: input.plan_id,
            account_id,
            account_version: account.version,
            name: input.name,
            desired_outcome: input.desired_outcome,
            owner_identity: input.owner_identity,
            renewal_date_epoch_days: input.renewal_date_epoch_days,
            renewal_stage: match input.renewal_stage {
                x if x == wire::RenewalStage::RENEWAL_STAGE_PLANNING => RenewalStage::Planning,
                x if x == wire::RenewalStage::RENEWAL_STAGE_REVIEW => RenewalStage::Review,
                x if x == wire::RenewalStage::RENEWAL_STAGE_DECISION => RenewalStage::Decision,
                x if x == wire::RenewalStage::RENEWAL_STAGE_RENEWED => RenewalStage::Renewed,
                x if x == wire::RenewalStage::RENEWAL_STAGE_NOT_RENEWING => {
                    RenewalStage::NotRenewing
                }
                x if x == wire::RenewalStage::RENEWAL_STAGE_UNSPECIFIED => {
                    RenewalStage::Unspecified
                }
                _ => {
                    return Err(ConnectError::invalid_argument(
                        "CUSTOMER_SUCCESS_RENEWAL_STAGE_INVALID",
                    ));
                }
            },
            renewal_risk: Self::parse_renewal_risk(input.renewal_risk)?,
            renewal_blockers: input.renewal_blockers,
            renewal_next_action: input.renewal_next_action,
            occurred_at_unix_nanos: crate::now_nanos(),
        })
        .map_err(Self::sdk_error)?;
        let saved = owner::save_plan(&context, &plan, true, &fingerprint)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateSuccessPlan", &self.request_id)
            })?;
        RpcResponse::ok(wire::CreateSuccessPlanResponse {
            plan: Some(Self::plan_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_success_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateSuccessPlanRequest>,
    ) -> ServiceResult<wire::UpdateSuccessPlanResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        if expected != Some(input.expected_version) {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_VERSION_PRECONDITION_MISMATCH",
            ));
        }
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            input.plan_id.clone(),
            input.expected_version,
            input.name.clone(),
            input.desired_outcome.clone(),
            input.owner_identity.clone(),
            format!("{:?}", input.status),
            input.renewal_date_epoch_days,
            format!("{:?}", input.renewal_stage),
            format!("{:?}", input.renewal_risk),
            input.renewal_blockers.clone(),
            input.renewal_next_action.clone(),
        );
        let fingerprint =
            owner::command_digest(&context, "plan.update", &input.plan_id, &command_identity)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_plan(&context, &fingerprint, &input.plan_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateSuccessPlan", &self.request_id)
            })?
        {
            return RpcResponse::ok(wire::UpdateSuccessPlanResponse {
                plan: Some(Self::plan_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let mut plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        let account = self.get_account(&plan.account_id).await?;
        let status = match input.status {
            x if x == wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_DRAFT => {
                crm_customer_success::PlanStatus::Draft
            }
            x if x == wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_ACTIVE => {
                crm_customer_success::PlanStatus::Active
            }
            x if x == wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_COMPLETED => {
                crm_customer_success::PlanStatus::Completed
            }
            x if x == wire::SuccessPlanStatus::SUCCESS_PLAN_STATUS_CANCELLED => {
                crm_customer_success::PlanStatus::Cancelled
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_PLAN_STATUS_INVALID",
                ));
            }
        };
        plan.apply_update(UpdateSuccessPlan {
            expected_version: input.expected_version,
            current_account_version: account.version,
            name: input.name,
            desired_outcome: input.desired_outcome,
            owner_identity: input.owner_identity,
            status,
            renewal_date_epoch_days: input.renewal_date_epoch_days,
            renewal_stage: Self::parse_renewal_stage(input.renewal_stage)?,
            renewal_risk: Self::parse_renewal_risk(input.renewal_risk)?,
            renewal_blockers: input.renewal_blockers,
            renewal_next_action: input.renewal_next_action,
            occurred_at_unix_nanos: crate::now_nanos(),
        })
        .map_err(Self::sdk_error)?;
        let saved = owner::save_plan(&context, &plan, false, &fingerprint)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateSuccessPlan", &self.request_id)
            })?;
        RpcResponse::ok(wire::UpdateSuccessPlanResponse {
            plan: Some(Self::plan_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_success_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetSuccessPlanRequest>,
    ) -> ServiceResult<wire::GetSuccessPlanResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        let evidence = if let Some(key) = input.receipt_idempotency_key.as_deref() {
            if !(8..=120).contains(&key.len()) {
                return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"));
            }
            owner::receipt_evidence(&db, &self.actor.tenant, key, "plan", &plan.plan_id)
                .await
                .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RECEIPT_READ_FAILED"))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
        } else {
            None
        };
        RpcResponse::ok(wire::GetSuccessPlanResponse {
            plan: Some(Self::plan_to_wire(&plan)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_onboarding_milestone(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetOnboardingMilestoneRequest>,
    ) -> ServiceResult<wire::GetOnboardingMilestoneResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let milestone = owner::get_milestone(&db, &self.actor.tenant, &input.milestone_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_MILESTONE_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_MILESTONE_NOT_FOUND"))?;
        let evidence = if let Some(key) = input.receipt_idempotency_key.as_deref() {
            if !(8..=120).contains(&key.len()) {
                return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"));
            }
            owner::receipt_evidence(
                &db,
                &self.actor.tenant,
                key,
                "milestone",
                &milestone.milestone_id,
            )
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RECEIPT_READ_FAILED"))?
            .map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            )
        } else {
            None
        };
        RpcResponse::ok(wire::GetOnboardingMilestoneResponse {
            milestone: Some(Self::milestone_to_wire(&milestone)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_success_plans(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSuccessPlansRequest>,
    ) -> ServiceResult<wire::ListSuccessPlansResponse> {
        let input = req.to_owned_message();
        let (offset, size) = Self::page(input.page.as_option())?;
        if input
            .account_id
            .as_deref()
            .is_some_and(|id| AccountV2Service::valid_id(id).is_err())
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_ACCOUNT_ID_INVALID",
            ));
        }
        let db = self.d1()?;
        let (plans, next) = owner::list_plans(
            &db,
            &self.actor.tenant,
            input.account_id.as_deref(),
            offset,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_LIST_FAILED"))?;
        RpcResponse::ok(wire::ListSuccessPlansResponse {
            plans: plans.iter().map(Self::plan_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_onboarding_milestone(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateOnboardingMilestoneRequest>,
    ) -> ServiceResult<wire::CreateOnboardingMilestoneResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let due = input.due_at.as_option().map(Self::nanos).transpose()?;
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            input.milestone_id.clone(),
            input.plan_id.clone(),
            input.title.clone(),
            input.owner_identity.clone(),
            due,
        );
        let fingerprint = owner::command_digest(
            &context,
            "milestone.create",
            &input.milestone_id,
            &command_identity,
        )
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_milestone(&context, &fingerprint, &input.milestone_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateOnboardingMilestone", &self.request_id)
            })?
        {
            return RpcResponse::ok(wire::CreateOnboardingMilestoneResponse {
                milestone: Some(Self::milestone_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        self.ensure_plan_account_current(&plan).await?;
        if !matches!(
            plan.status,
            crm_customer_success::PlanStatus::Draft | crm_customer_success::PlanStatus::Active
        ) {
            return Err(ConnectError::failed_precondition(
                "CUSTOMER_SUCCESS_PLAN_NOT_ACTIVE",
            ));
        }
        let milestone = OnboardingMilestone::create(CreateOnboardingMilestone {
            milestone_id: input.milestone_id,
            plan_id: input.plan_id,
            title: input.title,
            owner_identity: input.owner_identity,
            due_at_unix_nanos: due,
            occurred_at_unix_nanos: crate::now_nanos(),
        })
        .map_err(Self::sdk_error)?;
        let saved = owner::save_milestone(&context, &milestone, true, &fingerprint)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_MILESTONE_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateOnboardingMilestone", &self.request_id)
            })?;
        RpcResponse::ok(wire::CreateOnboardingMilestoneResponse {
            milestone: Some(Self::milestone_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_onboarding_milestone(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateOnboardingMilestoneRequest>,
    ) -> ServiceResult<wire::UpdateOnboardingMilestoneResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        if expected != Some(input.expected_version) {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_VERSION_PRECONDITION_MISMATCH",
            ));
        }
        let due_at_unix_nanos = input.due_at.as_option().map(Self::nanos).transpose()?;
        let mut command = match input.command {
            x if x == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_START => {
                Some(MilestoneCommand::Start)
            }
            x if x == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_BLOCK => {
                Some(MilestoneCommand::Block {
                    reason: input.reason.clone(),
                })
            }
            x if x == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_COMPLETE => {
                Some(MilestoneCommand::Complete {
                    evidence: input.completion_evidence.clone(),
                })
            }
            x if x == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_REOPEN => {
                Some(MilestoneCommand::Reopen {
                    reason: input.reason.clone(),
                })
            }
            x if x == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_CANCEL => {
                Some(MilestoneCommand::Cancel {
                    reason: input.reason.clone(),
                })
            }
            x if x
                == wire::OnboardingMilestoneCommand::ONBOARDING_MILESTONE_COMMAND_UNSPECIFIED =>
            {
                None
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_MILESTONE_COMMAND_INVALID",
                ));
            }
        };
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            input.milestone_id.clone(),
            input.expected_version,
            input.title.clone(),
            input.owner_identity.clone(),
            due_at_unix_nanos,
            format!("{:?}", input.command),
            input.reason.clone(),
            input.completion_evidence.clone(),
        );
        let fingerprint = owner::command_digest(
            &context,
            "milestone.update",
            &input.milestone_id,
            &command_identity,
        )
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_milestone(&context, &fingerprint, &input.milestone_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateOnboardingMilestone", &self.request_id)
            })?
        {
            return RpcResponse::ok(wire::UpdateOnboardingMilestoneResponse {
                milestone: Some(Self::milestone_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let mut milestone = owner::get_milestone(&db, &self.actor.tenant, &input.milestone_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_MILESTONE_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_MILESTONE_NOT_FOUND"))?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &milestone.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        self.ensure_plan_account_current(&plan).await?;
        if !matches!(
            plan.status,
            crm_customer_success::PlanStatus::Draft | crm_customer_success::PlanStatus::Active
        ) {
            return Err(ConnectError::failed_precondition(
                "CUSTOMER_SUCCESS_PLAN_NOT_ACTIVE",
            ));
        }
        if let Some(task_id) = command.as_ref().and_then(|command| match command {
            MilestoneCommand::Complete { evidence } => Some(evidence.clone()),
            _ => None,
        }) {
            let evidence = self.completed_task_evidence(&plan, &task_id).await?;
            command = Some(MilestoneCommand::Complete { evidence });
        }
        milestone
            .apply_update(UpdateOnboardingMilestone {
                expected_version: input.expected_version,
                title: input.title,
                owner_identity: input.owner_identity,
                due_at_unix_nanos,
                command,
                occurred_at_unix_nanos: crate::now_nanos(),
            })
            .map_err(Self::sdk_error)?;
        let saved = owner::save_milestone(&context, &milestone, false, &fingerprint)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_MILESTONE_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateOnboardingMilestone", &self.request_id)
            })?;
        RpcResponse::ok(wire::UpdateOnboardingMilestoneResponse {
            milestone: Some(Self::milestone_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_onboarding_milestones(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListOnboardingMilestonesRequest>,
    ) -> ServiceResult<wire::ListOnboardingMilestonesResponse> {
        let input = req.to_owned_message();
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        if owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .is_none()
        {
            return Err(ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"));
        }
        let (milestones, next) =
            owner::list_milestones(&db, &self.actor.tenant, &input.plan_id, offset, size)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_MILESTONE_LIST_FAILED"))?;
        let all_milestones = owner::all_milestones(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_ONBOARDING_SUMMARY_FAILED"))?;
        let onboarding = crm_customer_success::summarize_onboarding(&all_milestones);
        RpcResponse::ok(wire::ListOnboardingMilestonesResponse {
            milestones: milestones.iter().map(Self::milestone_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            onboarding: Some(Self::onboarding_summary_to_wire(&onboarding)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_success_plan_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSuccessPlanHistoryRequest>,
    ) -> ServiceResult<wire::ListSuccessPlanHistoryResponse> {
        let input = req.to_owned_message();
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        if owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .is_none()
        {
            return Err(ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"));
        }
        let (rows, next) =
            owner::list_plan_history(&db, &self.actor.tenant, &input.plan_id, offset, size)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HISTORY_READ_FAILED"))?;
        let events = rows
            .into_iter()
            .map(|row| {
                let plan = if row.aggregate_kind == "plan" {
                    Some(
                        serde_json::from_str::<SuccessPlan>(&row.state).map_err(|_| {
                            ConnectError::internal("CUSTOMER_SUCCESS_HISTORY_CORRUPT")
                        })?,
                    )
                } else {
                    None
                };
                let milestone = if row.aggregate_kind == "milestone" {
                    Some(
                        serde_json::from_str::<OnboardingMilestone>(&row.state).map_err(|_| {
                            ConnectError::internal("CUSTOMER_SUCCESS_HISTORY_CORRUPT")
                        })?,
                    )
                } else {
                    None
                };
                Ok(wire::CustomerSuccessHistoryEntry {
                    aggregate_kind: row.aggregate_kind,
                    aggregate_id: row.aggregate_id,
                    plan_id: row.plan_id,
                    version: row.version,
                    action: row.action,
                    plan: plan.as_ref().map(Self::plan_to_wire).into(),
                    milestone: milestone.as_ref().map(Self::milestone_to_wire).into(),
                    actor: row.actor,
                    occurred_at: Some(Self::history_timestamp(&row.occurred_at)?).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListSuccessPlanHistoryResponse {
            events,
            page_info: Some(Self::page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn refresh_health(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RefreshHealthRequest>,
    ) -> ServiceResult<wire::RefreshHealthResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let account_id = AccountV2Service::valid_id(&input.account_id)?;
        let plan_id = input.plan_id.as_deref();
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            account_id.clone(),
            plan_id.map(str::to_owned),
            input.rubric_version.clone(),
        );
        let fingerprint = owner::command_digest(
            &context,
            "health.refresh",
            &input.snapshot_id,
            &command_identity,
        )
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) =
            owner::replay_health_snapshot(&context, &fingerprint, &input.snapshot_id)
                .await
                .map_err(|failure| {
                    crate::d1_write::OwnerFailure::Write(failure)
                        .connect("RefreshHealth", &self.request_id)
                })?
        {
            return RpcResponse::ok(wire::RefreshHealthResponse {
                snapshot: Some(Self::health_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let plan = if let Some(plan_id) = plan_id {
            let plan = owner::get_plan(&db, &self.actor.tenant, plan_id)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
                .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
            if plan.account_id != account_id {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_PLAN_ACCOUNT_MISMATCH",
                ));
            }
            Some(plan)
        } else {
            None
        };
        let captured_at = crate::now_nanos();
        let inputs = self.health_inputs(&account_id, captured_at).await?;
        if let Some(plan) = plan.as_ref() {
            let account_version = inputs.account.as_ref().map_or(0, |fact| fact.version);
            plan.ensure_account_version(account_version)
                .map_err(Self::sdk_error)?;
        }
        let snapshot = calculate_health(
            &input.snapshot_id,
            &account_id,
            plan_id,
            &input.rubric_version,
            inputs,
        )
        .map_err(Self::sdk_error)?;
        let saved = owner::save_health_snapshot(&context, &snapshot, &command_identity)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("RefreshHealth", &self.request_id)
            })?;
        RpcResponse::ok(wire::RefreshHealthResponse {
            snapshot: Some(Self::health_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_health_snapshot(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetHealthSnapshotRequest>,
    ) -> ServiceResult<wire::GetHealthSnapshotResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let snapshot = owner::get_health_snapshot(&db, &self.actor.tenant, &input.snapshot_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_HEALTH_NOT_FOUND"))?;
        let evidence = if let Some(key) = input.receipt_idempotency_key.as_deref() {
            if !(8..=120).contains(&key.len()) {
                return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"));
            }
            owner::receipt_evidence(
                &db,
                &self.actor.tenant,
                key,
                "health_snapshot",
                &snapshot.snapshot_id,
            )
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RECEIPT_READ_FAILED"))?
            .map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            )
        } else {
            None
        };
        RpcResponse::ok(wire::GetHealthSnapshotResponse {
            snapshot: Some(Self::health_to_wire(&snapshot)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_health_snapshots(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListHealthSnapshotsRequest>,
    ) -> ServiceResult<wire::ListHealthSnapshotsResponse> {
        let input = req.to_owned_message();
        let (offset, size) = Self::page(input.page.as_option())?;
        let account_id = AccountV2Service::valid_id(&input.account_id)?;
        let db = self.d1()?;
        let (snapshots, next) = owner::list_health_snapshots(
            &db,
            &self.actor.tenant,
            &account_id,
            input.plan_id.as_deref(),
            offset,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_HISTORY_READ_FAILED"))?;
        RpcResponse::ok(wire::ListHealthSnapshotsResponse {
            snapshots: snapshots.iter().map(Self::health_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_retention_portfolio(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetRetentionPortfolioRequest>,
    ) -> ServiceResult<wire::GetRetentionPortfolioResponse> {
        let input = req.to_owned_message();
        let as_of = crate::now_nanos();
        let start = input
            .period_start
            .as_option()
            .map(Self::nanos)
            .transpose()?
            .ok_or_else(|| ConnectError::invalid_argument("RETENTION_PERIOD_REQUIRED"))?;
        let end = input
            .period_end_exclusive
            .as_option()
            .map(Self::nanos)
            .transpose()?
            .ok_or_else(|| ConnectError::invalid_argument("RETENTION_PERIOD_REQUIRED"))?;
        if start <= 0 || end <= start || end > as_of || end - start > 366 * 86_400_000_000_000 {
            return Err(ConnectError::invalid_argument("RETENTION_PERIOD_INVALID"));
        }
        let accounts = AccountV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        const PAGE_SIZE: u32 = 100;
        const MAX_PAGES: u32 = 10;
        let db = self.d1()?;
        let mut report = wire::GetRetentionPortfolioResponse {
            formula_version: "subscription-retention-v1".to_owned(),
            read_at: Some(Self::timestamp(as_of)).into(),
            period_start: Some(Self::timestamp(start)).into(),
            period_end_exclusive: Some(Self::timestamp(end)).into(),
            complete: true,
            account_limit: PAGE_SIZE * MAX_PAGES,
            ..Default::default()
        };
        let mut seen = std::collections::BTreeSet::new();
        let mut cursor = String::new();
        for _ in 0..MAX_PAGES {
            let message = account_wire::ListAccountsRequest {
                page: Some(core_v2::PageRequest {
                    page_size: PAGE_SIZE,
                    page_token: cursor.clone(),
                    ..Default::default()
                })
                .into(),
                ..Default::default()
            };
            let response = typed_call!(message, account_wire::ListAccountsRequest, |request| {
                account_wire::AccountService::list_accounts(
                    &accounts,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?;
            let next = response
                .body
                .page_info
                .as_option()
                .ok_or_else(|| ConnectError::internal("RETENTION_ACCOUNT_PAGE_INVALID"))?
                .next_page_token
                .clone();
            let ids: Vec<_> = response
                .body
                .accounts
                .iter()
                .map(|account| account.account_id.clone())
                .collect();
            if ids.len() > PAGE_SIZE as usize
                || ids.first().is_some_and(|id| id <= &cursor)
                || ids.windows(2).any(|pair| pair[0] >= pair[1])
                || (!next.is_empty() && ids.last() != Some(&next))
            {
                return Err(ConnectError::internal("RETENTION_ACCOUNT_PAGE_INVALID"));
            }
            let snapshots = owner::latest_health_portfolio(&db, &self.actor.tenant, &ids, as_of)
                .await
                .map_err(|_| ConnectError::internal("RETENTION_PORTFOLIO_READ_FAILED"))?;
            let mut snapshots: std::collections::BTreeMap<_, _> = snapshots
                .into_iter()
                .map(|snapshot| (snapshot.account_id.clone(), snapshot))
                .collect();
            for account_id in ids {
                let mut source = wire::RetentionPortfolioSource {
                    account_id: account_id.clone(),
                    ..Default::default()
                };
                if let Some(snapshot) = snapshots.remove(&account_id) {
                    source.snapshot_id = Some(snapshot.snapshot_id.clone());
                    source.snapshot_version = Some(snapshot.version);
                    source.captured_at =
                        Some(Self::timestamp(snapshot.created_at_unix_nanos)).into();
                    if let Some(retention) = snapshot
                        .inputs
                        .adoption
                        .as_ref()
                        .and_then(|adoption| adoption.retention.as_ref())
                        && retention.complete
                        && snapshot.created_at_unix_nanos >= end
                        && crm_customer_success::calculate_retention(
                            snapshot.created_at_unix_nanos,
                            true,
                            retention.periods.clone(),
                            retention.churn_signals_complete,
                            retention.churn_signals.clone(),
                        )
                        .is_ok_and(|verified| verified == *retention)
                    {
                        let subscriptions: std::collections::BTreeSet<_> = retention
                            .periods
                            .iter()
                            .map(|period| period.subscription_id.clone())
                            .collect();
                        if subscriptions.is_disjoint(&seen) {
                            seen.extend(subscriptions);
                            source.complete = true;
                            for period in &retention.periods {
                                if period.period_end < start || period.period_end >= end {
                                    continue;
                                }
                                match period.outcome.as_str() {
                                    "renewed" => source.confirmed_renewals += 1,
                                    "terminated" => source.confirmed_terminations += 1,
                                    "ended_unconfirmed" => source.ended_unconfirmed += 1,
                                    "not_due" => source.not_due += 1,
                                    "unactivated" => source.unactivated += 1,
                                    _ => source.complete = false,
                                }
                            }
                        }
                    }
                }
                report.complete &= source.complete;
                if source.complete {
                    report.confirmed_renewals += source.confirmed_renewals;
                    report.confirmed_terminations += source.confirmed_terminations;
                    report.ended_unconfirmed += source.ended_unconfirmed;
                    report.not_due += source.not_due;
                    report.unactivated += source.unactivated;
                }
                report.sources.push(source);
            }

            if !snapshots.is_empty() {
                return Err(ConnectError::internal("RETENTION_SOURCE_SCOPE_INVALID"));
            }
            if next.is_empty() {
                report.account_scope_complete = true;
                break;
            }
            cursor = next;
        }
        report.complete &= report.account_scope_complete;
        let denominator = report.confirmed_renewals + report.confirmed_terminations;
        if report.complete && denominator > 0 {
            report.known_outcome_retention_percent =
                Some((report.confirmed_renewals * 100 / denominator) as u32);
        }
        RpcResponse::ok(report)
    }

    #[worker::send]
    async fn get_renewal_readiness(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetRenewalReadinessRequest>,
    ) -> ServiceResult<wire::GetRenewalReadinessResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        let current_account = self.get_account(&plan.account_id).await?;
        let account_version_stale = current_account.version != plan.account_version;
        let health = owner::latest_health(
            &db,
            &self.actor.tenant,
            &plan.account_id,
            Some(&plan.plan_id),
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_HISTORY_READ_FAILED"))?;
        let as_of_day = i32::try_from(crate::now_nanos().div_euclid(86_400_000_000_000))
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_CLOCK_OUT_OF_RANGE"))?;
        let mut readiness = evaluate_renewal_readiness(&plan, health.as_ref(), as_of_day);
        if account_version_stale {
            readiness.status = crm_customer_success::RenewalReadinessStatus::NotReady;
            readiness
                .reason_codes
                .push("RENEWAL_PLAN_ACCOUNT_VERSION_STALE".to_owned());
            readiness.reason_codes.sort();
            readiness.reason_codes.dedup();
        }
        RpcResponse::ok(wire::GetRenewalReadinessResponse {
            readiness: Some(Self::readiness_to_wire(&readiness)).into(),
            latest_health: health.as_ref().map(Self::health_to_wire).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_follow_up_task(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateFollowUpTaskRequest>,
    ) -> ServiceResult<wire::CreateFollowUpTaskResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        if expected.is_some() {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_TASK_CREATE_PRECONDITION_INVALID",
            ));
        }
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        self.ensure_plan_account_current(&plan).await?;
        let priority = input.priority;
        if priority == task_wire::TaskPriority::TASK_PRIORITY_UNSPECIFIED {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_TASK_PRIORITY_REQUIRED",
            ));
        }
        let service = self.task_service();
        let message = task_wire::CreateTaskRequest {
            task_id: input.task_id.clone(),
            subject: input.subject,
            description: Some(input.description),
            account_id: plan.account_id.clone(),
            priority,
            due_at: input.due_at.as_option().cloned().into(),
            precondition: input.precondition.as_option().cloned().into(),
            ..Default::default()
        };
        let create_result = typed_call!(message, task_wire::CreateTaskRequest, |request| {
            task_wire::TaskService::create_task(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        });
        match create_result {
            Ok(response) => RpcResponse::ok(wire::CreateFollowUpTaskResponse {
                task: response.body.task,
                receipt: response.body.receipt,
                ..Default::default()
            }),
            Err(create_error) => {
                let task = self
                    .get_task_for_plan(&plan, &input.task_id, Some(&key))
                    .await;
                if let Ok(task) = task {
                    let get_message = task_wire::GetTaskRequest {
                        task_id: input.task_id,
                        receipt_idempotency_key: Some(key),
                        ..Default::default()
                    };
                    let get_result =
                        typed_call!(get_message, task_wire::GetTaskRequest, |request| {
                            task_wire::TaskService::get_task(
                                &service,
                                RequestContext::new(Default::default()),
                                request,
                            )
                        });
                    if let Ok(evidence) = get_result
                        && let Some(confirmed) = evidence.body.confirmed_mutation.as_option()
                    {
                        let receipt = core_v2::MutationReceipt {
                            request_id: self.request_id.clone(),
                            resource_version: confirmed.resource_version,
                            replayed: true,
                            original_request_id: Some(confirmed.original_request_id.clone()),
                            ..Default::default()
                        };
                        return RpcResponse::ok(wire::CreateFollowUpTaskResponse {
                            task: Some(task).into(),
                            receipt: Some(receipt).into(),
                            ..Default::default()
                        });
                    }
                }
                Err(create_error)
            }
        }
    }

    #[worker::send]
    async fn list_account_tasks(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListAccountTasksRequest>,
    ) -> ServiceResult<wire::ListAccountTasksResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        let size = input.page.as_option().map_or(25, |page| {
            if page.page_size == 0 {
                25
            } else {
                page.page_size as usize
            }
        });
        if size == 0 || size > 100 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_PAGE_SIZE_INVALID",
            ));
        }
        let page_token = input
            .page
            .as_option()
            .map_or_else(String::new, |page| page.page_token.clone());
        let service = self.task_service();
        let message = task_wire::ListTasksRequest {
            page: Some(core_v2::PageRequest {
                page_size: size as u32,
                page_token,
                ..Default::default()
            })
            .into(),
            account_id: Some(plan.account_id),
            ..Default::default()
        };
        let response = typed_call!(message, task_wire::ListTasksRequest, |request| {
            task_wire::TaskService::list_tasks(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        RpcResponse::ok(wire::ListAccountTasksResponse {
            tasks: response.body.tasks,
            page_info: response.body.page_info,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_account_task(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetAccountTaskRequest>,
    ) -> ServiceResult<wire::GetAccountTaskResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        let service = self.task_service();
        let message = task_wire::GetTaskRequest {
            task_id: input.task_id,
            receipt_idempotency_key: input.receipt_idempotency_key,
            ..Default::default()
        };
        let response = typed_call!(message, task_wire::GetTaskRequest, |request| {
            task_wire::TaskService::get_task(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        let task = response
            .body
            .task
            .as_option()
            .cloned()
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_TASK_NOT_FOUND"))?;
        if task.account_id != plan.account_id {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_TASK_ACCOUNT_MISMATCH",
            ));
        }
        RpcResponse::ok(wire::GetAccountTaskResponse {
            task: Some(task).into(),
            confirmed_mutation: response.body.confirmed_mutation,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_follow_up_task(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateFollowUpTaskRequest>,
    ) -> ServiceResult<wire::UpdateFollowUpTaskResponse> {
        self.require_admin()?;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected = expected.ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_SUCCESS_TASK_VERSION_REQUIRED")
        })?;
        let db = self.d1()?;
        let plan = owner::get_plan(&db, &self.actor.tenant, &input.plan_id)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        self.ensure_plan_account_current(&plan).await?;
        let service = self.task_service();
        self.get_task_for_plan(&plan, &input.task_id, Some(&key))
            .await?;
        let message = task_wire::UpdateTaskRequest {
            task_id: input.task_id,
            subject: Some(core_v2::StringPatch {
                operation: Some(core_v2::string_patch::Operation::Set(input.subject)),
                ..Default::default()
            })
            .into(),
            description: Some(core_v2::StringPatch {
                operation: Some(core_v2::string_patch::Operation::Set(input.description)),
                ..Default::default()
            })
            .into(),
            priority: Some(input.priority),
            due_at: Some(core_v2::TimestampPatch {
                operation: Some(core_v2::timestamp_patch::Operation::Set(Box::new(
                    input.due_at.as_option().cloned().ok_or_else(|| {
                        ConnectError::invalid_argument("CUSTOMER_SUCCESS_TASK_DUE_REQUIRED")
                    })?,
                ))),
                ..Default::default()
            })
            .into(),
            precondition: Some(core_v2::MutationPrecondition {
                idempotency_key: key,
                expected_version: Some(expected),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        };
        let response = typed_call!(message, task_wire::UpdateTaskRequest, |request| {
            task_wire::TaskService::update_task(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        RpcResponse::ok(wire::UpdateFollowUpTaskResponse {
            task: response.body.task,
            receipt: response.body.receipt,
            ..Default::default()
        })
    }
}

impl CustomerSuccessV2Service {
    fn parse_renewal_stage(
        value: buffa::EnumValue<wire::RenewalStage>,
    ) -> std::result::Result<RenewalStage, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_UNSPECIFIED) => {
                Ok(RenewalStage::Unspecified)
            }
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_PLANNING) => {
                Ok(RenewalStage::Planning)
            }
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_REVIEW) => {
                Ok(RenewalStage::Review)
            }
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_DECISION) => {
                Ok(RenewalStage::Decision)
            }
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_RENEWED) => {
                Ok(RenewalStage::Renewed)
            }
            buffa::EnumValue::Known(wire::RenewalStage::RENEWAL_STAGE_NOT_RENEWING) => {
                Ok(RenewalStage::NotRenewing)
            }
            buffa::EnumValue::Unknown(_) => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_STAGE_INVALID",
            )),
        }
    }

    fn parse_renewal_risk(
        value: buffa::EnumValue<wire::RenewalRisk>,
    ) -> std::result::Result<RenewalRisk, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_UNSPECIFIED) => {
                Ok(RenewalRisk::Unspecified)
            }
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_NONE) => Ok(RenewalRisk::None),
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_LOW) => Ok(RenewalRisk::Low),
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_MEDIUM) => {
                Ok(RenewalRisk::Medium)
            }
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_HIGH) => Ok(RenewalRisk::High),
            buffa::EnumValue::Known(wire::RenewalRisk::RENEWAL_RISK_CRITICAL) => {
                Ok(RenewalRisk::Critical)
            }
            buffa::EnumValue::Unknown(_) => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_RISK_INVALID",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_timestamp_round_trips_full_nanosecond_precision() {
        let expected = 1_796_011_945_113_000_000_i64;
        let timestamp = CustomerSuccessV2Service::history_timestamp(&expected.to_string()).unwrap();
        let actual =
            crm_core_contracts::UtcInstant::from_proto_parts(timestamp.seconds, timestamp.nanos)
                .unwrap()
                .unix_nanos();
        assert_eq!(actual, expected);
    }

    #[test]
    fn viewer_role_is_read_only() {
        assert!(!CustomerSuccessV2Service::role_can_write("viewer"));
        assert!(CustomerSuccessV2Service::role_can_write("admin"));
    }
}
