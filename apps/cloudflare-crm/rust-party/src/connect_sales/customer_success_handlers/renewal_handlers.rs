//! Customer Success renewal coordination Connect handlers.
//! Sales is read through its typed service contract only; follow-up remains
//! the existing Activities capability exposed by CustomerSuccessService.
use super::proto::crm::sales::v2 as sale_wire;
use super::*;
use crate::customer_success as owner;
use crm_customer_success as review_domain;
use crm_customer_success::{
    ChurnReasonCategory, CommercialRenewalStatus, CreateRenewalCoordination, PlanStatus,
    RenewalCommercialPeriod, RenewalCoordination, RenewalDealSnapshot, RenewalDecision,
    RenewalOpportunityKind, RenewalReadinessStatus, RenewalSourceKind, SalesDealStatus,
    UpdateRenewalCoordination, commercial_renewal_status, evaluate_commercial_renewal_readiness,
    evaluate_renewal_readiness,
};

impl CustomerSuccessV2Service {
    fn parse_opportunity_kind(
        value: buffa::EnumValue<wire::RenewalOpportunityKind>,
    ) -> std::result::Result<RenewalOpportunityKind, ConnectError> {
        match value {
            buffa::EnumValue::Known(
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_RENEWAL,
            ) => Ok(RenewalOpportunityKind::Renewal),
            buffa::EnumValue::Known(
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_EXPANSION,
            ) => Ok(RenewalOpportunityKind::Expansion),
            buffa::EnumValue::Known(
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_CHURN,
            ) => Ok(RenewalOpportunityKind::Churn),
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_OPPORTUNITY_KIND_REQUIRED",
            )),
        }
    }

    fn parse_source_kind(
        value: buffa::EnumValue<wire::RenewalSourceKind>,
    ) -> std::result::Result<RenewalSourceKind, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_MANUAL) => {
                Ok(RenewalSourceKind::Manual)
            }
            buffa::EnumValue::Known(
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_HEALTH_SNAPSHOT,
            ) => Ok(RenewalSourceKind::HealthSnapshot),
            buffa::EnumValue::Known(
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_RISK_EVALUATION,
            ) => Ok(RenewalSourceKind::RiskEvaluation),
            buffa::EnumValue::Known(
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_CUSTOMER_REVIEW,
            ) => Ok(RenewalSourceKind::CustomerReview),
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_SOURCE_KIND_REQUIRED",
            )),
        }
    }

    fn parse_decision(
        value: buffa::EnumValue<wire::RenewalDecision>,
    ) -> std::result::Result<RenewalDecision, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_OPEN) => {
                Ok(RenewalDecision::Open)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_PROCEED) => {
                Ok(RenewalDecision::Proceed)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_DEFERRED) => {
                Ok(RenewalDecision::Deferred)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_NO_GO) => {
                Ok(RenewalDecision::NoGo)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_RENEWED) => {
                Ok(RenewalDecision::Renewed)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_NOT_RENEWING) => {
                Ok(RenewalDecision::NotRenewing)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_EXPANDED) => {
                Ok(RenewalDecision::Expanded)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_NOT_EXPANDED) => {
                Ok(RenewalDecision::NotExpanded)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_CHURNED) => {
                Ok(RenewalDecision::Churned)
            }
            buffa::EnumValue::Known(wire::RenewalDecision::RENEWAL_DECISION_RETAINED) => {
                Ok(RenewalDecision::Retained)
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_DECISION_REQUIRED",
            )),
        }
    }

    fn parse_sort(
        value: buffa::EnumValue<wire::RenewalQueueSort>,
    ) -> std::result::Result<&'static str, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalQueueSort::RENEWAL_QUEUE_SORT_UNSPECIFIED)
            | buffa::EnumValue::Known(wire::RenewalQueueSort::RENEWAL_QUEUE_SORT_DUE_DATE_ASC) => {
                Ok("due_date_asc")
            }
            buffa::EnumValue::Known(wire::RenewalQueueSort::RENEWAL_QUEUE_SORT_DUE_DATE_DESC) => {
                Ok("due_date_desc")
            }
            buffa::EnumValue::Known(wire::RenewalQueueSort::RENEWAL_QUEUE_SORT_UPDATED_DESC) => {
                Ok("updated_desc")
            }
            buffa::EnumValue::Known(wire::RenewalQueueSort::RENEWAL_QUEUE_SORT_OWNER_ASC) => {
                Ok("owner_asc")
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_SORT_INVALID",
            )),
        }
    }

    fn parse_link_filter(
        value: buffa::EnumValue<wire::RenewalLinkFilter>,
    ) -> std::result::Result<Option<bool>, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::RenewalLinkFilter::RENEWAL_LINK_FILTER_UNSPECIFIED) => {
                Ok(None)
            }
            buffa::EnumValue::Known(wire::RenewalLinkFilter::RENEWAL_LINK_FILTER_LINKED) => {
                Ok(Some(true))
            }
            buffa::EnumValue::Known(wire::RenewalLinkFilter::RENEWAL_LINK_FILTER_UNLINKED) => {
                Ok(Some(false))
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_LINK_FILTER_INVALID",
            )),
        }
    }

    fn opportunity_kind_to_wire(value: RenewalOpportunityKind) -> wire::RenewalOpportunityKind {
        match value {
            RenewalOpportunityKind::Renewal => {
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_RENEWAL
            }
            RenewalOpportunityKind::Expansion => {
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_EXPANSION
            }
            RenewalOpportunityKind::Churn => {
                wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_CHURN
            }
        }
    }

    fn source_kind_to_wire(value: RenewalSourceKind) -> wire::RenewalSourceKind {
        match value {
            RenewalSourceKind::Manual => wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_MANUAL,
            RenewalSourceKind::HealthSnapshot => {
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_HEALTH_SNAPSHOT
            }
            RenewalSourceKind::RiskEvaluation => {
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_RISK_EVALUATION
            }
            RenewalSourceKind::CustomerReview => {
                wire::RenewalSourceKind::RENEWAL_SOURCE_KIND_CUSTOMER_REVIEW
            }
        }
    }

    fn decision_to_wire(value: RenewalDecision) -> wire::RenewalDecision {
        match value {
            RenewalDecision::Open => wire::RenewalDecision::RENEWAL_DECISION_OPEN,
            RenewalDecision::Proceed => wire::RenewalDecision::RENEWAL_DECISION_PROCEED,
            RenewalDecision::Deferred => wire::RenewalDecision::RENEWAL_DECISION_DEFERRED,
            RenewalDecision::NoGo => wire::RenewalDecision::RENEWAL_DECISION_NO_GO,
            RenewalDecision::Renewed => wire::RenewalDecision::RENEWAL_DECISION_RENEWED,
            RenewalDecision::NotRenewing => wire::RenewalDecision::RENEWAL_DECISION_NOT_RENEWING,
            RenewalDecision::Expanded => wire::RenewalDecision::RENEWAL_DECISION_EXPANDED,
            RenewalDecision::NotExpanded => wire::RenewalDecision::RENEWAL_DECISION_NOT_EXPANDED,
            RenewalDecision::Churned => wire::RenewalDecision::RENEWAL_DECISION_CHURNED,
            RenewalDecision::Retained => wire::RenewalDecision::RENEWAL_DECISION_RETAINED,
        }
    }

    fn parse_churn_category(
        value: buffa::EnumValue<wire::ChurnReasonCategory>,
    ) -> std::result::Result<Option<ChurnReasonCategory>, ConnectError> {
        use wire::ChurnReasonCategory as Category;
        match value {
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_UNSPECIFIED) => Ok(None),
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_BUDGET) => {
                Ok(Some(ChurnReasonCategory::Budget))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_PRODUCT_FIT) => {
                Ok(Some(ChurnReasonCategory::ProductFit))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_SERVICE_QUALITY) => {
                Ok(Some(ChurnReasonCategory::ServiceQuality))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_LOW_ADOPTION) => {
                Ok(Some(ChurnReasonCategory::LowAdoption))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_COMPETITOR) => {
                Ok(Some(ChurnReasonCategory::Competitor))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_BUSINESS_CHANGE) => {
                Ok(Some(ChurnReasonCategory::BusinessChange))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_OTHER) => {
                Ok(Some(ChurnReasonCategory::Other))
            }
            buffa::EnumValue::Known(Category::CHURN_REASON_CATEGORY_UNKNOWN) => {
                Ok(Some(ChurnReasonCategory::Unknown))
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_CHURN_CATEGORY_INVALID",
            )),
        }
    }

    pub(super) fn churn_category_to_wire(
        value: Option<ChurnReasonCategory>,
    ) -> wire::ChurnReasonCategory {
        use wire::ChurnReasonCategory as Category;
        match value {
            None => Category::CHURN_REASON_CATEGORY_UNSPECIFIED,
            Some(ChurnReasonCategory::Budget) => Category::CHURN_REASON_CATEGORY_BUDGET,
            Some(ChurnReasonCategory::ProductFit) => Category::CHURN_REASON_CATEGORY_PRODUCT_FIT,
            Some(ChurnReasonCategory::ServiceQuality) => {
                Category::CHURN_REASON_CATEGORY_SERVICE_QUALITY
            }
            Some(ChurnReasonCategory::LowAdoption) => Category::CHURN_REASON_CATEGORY_LOW_ADOPTION,
            Some(ChurnReasonCategory::Competitor) => Category::CHURN_REASON_CATEGORY_COMPETITOR,
            Some(ChurnReasonCategory::BusinessChange) => {
                Category::CHURN_REASON_CATEGORY_BUSINESS_CHANGE
            }
            Some(ChurnReasonCategory::Other) => Category::CHURN_REASON_CATEGORY_OTHER,
            Some(ChurnReasonCategory::Unknown) => Category::CHURN_REASON_CATEGORY_UNKNOWN,
        }
    }

    fn commercial_period_from_wire(
        value: &wire::RenewalCommercialPeriod,
    ) -> std::result::Result<RenewalCommercialPeriod, ConnectError> {
        let timestamp = |value: Option<&Timestamp>| {
            Self::nanos(value.ok_or_else(|| {
                ConnectError::invalid_argument("CUSTOMER_SUCCESS_RENEWAL_PERIOD_REQUIRED")
            })?)
        };
        let period = RenewalCommercialPeriod {
            subscription_id: value.subscription_id.clone(),
            subscription_version: value.subscription_version,
            contract_id: value.contract_id.clone(),
            contract_version: value.contract_version,
            contract_revision: value.contract_revision,
            line_index: value.line_index,
            start_unix_nanos: timestamp(value.start.as_option())?,
            end_unix_nanos: timestamp(value.end.as_option())?,
        };
        period.validate().map_err(Self::sdk_error)?;
        Ok(period)
    }

    fn commercial_period_to_wire(value: &RenewalCommercialPeriod) -> wire::RenewalCommercialPeriod {
        wire::RenewalCommercialPeriod {
            subscription_id: value.subscription_id.clone(),
            subscription_version: value.subscription_version,
            contract_id: value.contract_id.clone(),
            contract_version: value.contract_version,
            contract_revision: value.contract_revision,
            line_index: value.line_index,
            start: Some(Self::timestamp(value.start_unix_nanos)).into(),
            end: Some(Self::timestamp(value.end_unix_nanos)).into(),
            ..Default::default()
        }
    }

    fn record_to_wire(value: &RenewalCoordination) -> wire::RenewalCoordination {
        wire::RenewalCoordination {
            record_id: value.record_id.clone(),
            plan_id: value.plan_id.clone(),
            account_id: value.account_id.clone(),
            account_version: value.account_version,
            plan_version: value.plan_version,
            opportunity_kind: Self::opportunity_kind_to_wire(value.opportunity_kind).into(),
            source_kind: Self::source_kind_to_wire(value.source_kind).into(),
            source_id: value.source_id.clone(),
            source_version: value.source_version,
            period_start_epoch_day: value.period_start_epoch_day,
            period_end_epoch_day: value.period_end_epoch_day,
            commercial_period: value
                .commercial_period
                .as_ref()
                .map(Self::commercial_period_to_wire)
                .into(),
            due_date_epoch_day: value.due_date_epoch_day,
            owner_identity: value.owner_identity.clone(),
            decision: Self::decision_to_wire(value.decision).into(),
            next_action: value.next_action.clone(),
            reason: value.reason.clone(),
            churn_category: Self::churn_category_to_wire(value.churn_category).into(),
            evidence: value.evidence.clone(),
            linked_deal_snapshot: value
                .linked_deal_snapshot
                .as_ref()
                .map(|snapshot| wire::RenewalDealSnapshot {
                    deal_id: snapshot.deal_id.clone(),
                    version: snapshot.version,
                    status: match snapshot.status {
                        SalesDealStatus::Open => sale_wire::DealStatus::DEAL_STATUS_OPEN,
                        SalesDealStatus::Won => sale_wire::DealStatus::DEAL_STATUS_WON,
                        SalesDealStatus::Lost => sale_wire::DealStatus::DEAL_STATUS_LOST,
                    }
                    .into(),
                    updated_at: Some(Self::timestamp(snapshot.updated_at_unix_nanos)).into(),
                    ..Default::default()
                })
                .into(),
            supersedes_record_id: value.supersedes_record_id.clone(),
            version: value.version,
            created_at: Some(Self::timestamp(value.created_at_unix_nanos)).into(),
            updated_at: Some(Self::timestamp(value.updated_at_unix_nanos)).into(),
            ..Default::default()
        }
    }

    async fn read_linked_deal(
        &self,
        plan: &crm_customer_success::SuccessPlan,
        deal_id: &str,
        expected_version: Option<i64>,
    ) -> std::result::Result<(RenewalDealSnapshot, sale_wire::Deal), ConnectError> {
        let service = self.sales_service();
        let message = sale_wire::GetDealRequest {
            deal_id: deal_id.to_owned(),
            ..Default::default()
        };
        let response = typed_call!(message, sale_wire::GetDealRequest, |request| {
            sale_wire::DealService::get_deal(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        let deal =
            response.body.deal.as_option().cloned().ok_or_else(|| {
                ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_DEAL_NOT_FOUND")
            })?;
        if deal.account_id != plan.account_id {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_RENEWAL_DEAL_ACCOUNT_MISMATCH",
            ));
        }
        if let Some(expected) = expected_version
            && (expected <= 0 || expected != deal.version)
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_RENEWAL_DEAL_VERSION_STALE",
            ));
        }
        let status = if deal.status == sale_wire::DealStatus::DEAL_STATUS_OPEN {
            SalesDealStatus::Open
        } else if deal.status == sale_wire::DealStatus::DEAL_STATUS_WON {
            SalesDealStatus::Won
        } else if deal.status == sale_wire::DealStatus::DEAL_STATUS_LOST {
            SalesDealStatus::Lost
        } else {
            return Err(ConnectError::internal(
                "CUSTOMER_SUCCESS_RENEWAL_DEAL_STATUS_UNKNOWN",
            ));
        };
        let updated_at_unix_nanos = deal
            .updated_at
            .as_option()
            .map(Self::nanos)
            .transpose()?
            .ok_or_else(|| {
                ConnectError::internal("CUSTOMER_SUCCESS_RENEWAL_DEAL_TIMESTAMP_MISSING")
            })?;
        let snapshot = RenewalDealSnapshot {
            deal_id: deal.deal_id.clone(),
            version: deal.version,
            status,
            updated_at_unix_nanos,
        };
        snapshot.validate().map_err(Self::sdk_error)?;
        Ok((snapshot, deal))
    }

    async fn validate_source(
        &self,
        db: &D1Database,
        plan: &crm_customer_success::SuccessPlan,
        source_kind: RenewalSourceKind,
        source_id: &str,
        source_version: i64,
    ) -> std::result::Result<(), ConnectError> {
        if source_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_SOURCE_VERSION_INVALID",
            ));
        }
        match source_kind {
            RenewalSourceKind::Manual => {
                if source_id.trim().is_empty() {
                    return Err(ConnectError::invalid_argument(
                        "CUSTOMER_SUCCESS_RENEWAL_MANUAL_SOURCE_INVALID",
                    ));
                }
            }
            RenewalSourceKind::HealthSnapshot => {
                let snapshot = owner::get_health_snapshot(db, &self.actor.tenant, source_id)
                    .await
                    .map_err(|_| {
                        ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SOURCE_READ_FAILED")
                    })?
                    .ok_or_else(|| {
                        ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SOURCE_NOT_FOUND")
                    })?;
                if snapshot.account_id != plan.account_id
                    || snapshot.plan_id.as_deref() != Some(plan.plan_id.as_str())
                    || snapshot.version != source_version
                {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::FailedPrecondition,
                        "CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH",
                    ));
                }
            }
            RenewalSourceKind::CustomerReview => {
                let account_id = owner::customer_review_source_account(
                    db,
                    &self.actor.tenant,
                    source_id,
                    source_version,
                )
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SOURCE_READ_FAILED")
                })?
                .ok_or_else(|| {
                    ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SOURCE_NOT_FOUND")
                })?;
                if account_id != plan.account_id {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::FailedPrecondition,
                        "CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH",
                    ));
                }
            }
            RenewalSourceKind::RiskEvaluation => {
                let (playbook_id, snapshot_id) = source_id.split_once(':').ok_or_else(|| {
                    ConnectError::invalid_argument(
                        "CUSTOMER_SUCCESS_RENEWAL_RISK_SOURCE_ID_INVALID",
                    )
                })?;
                let row = owner::risk_by_snapshot(
                    db,
                    &self.actor.tenant,
                    playbook_id,
                    source_version,
                    snapshot_id,
                )
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SOURCE_READ_FAILED")
                })?
                .ok_or_else(|| {
                    ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SOURCE_NOT_FOUND")
                })?;
                let evaluation: crm_customer_success::RiskEvaluation =
                    serde_json::from_str(&row.state).map_err(|_| {
                        ConnectError::internal("CUSTOMER_SUCCESS_RENEWAL_RISK_SOURCE_INVALID")
                    })?;
                if evaluation.account_id != plan.account_id {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::FailedPrecondition,
                        "CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH",
                    ));
                }
            }
        }
        Ok(())
    }

    async fn validate_supersedes(
        &self,
        db: &D1Database,
        plan: &crm_customer_success::SuccessPlan,
        kind: RenewalOpportunityKind,
        supersedes_id: &str,
    ) -> std::result::Result<(), ConnectError> {
        let previous = owner::get_renewal(db, &self.actor.tenant, supersedes_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HISTORY_READ_FAILED"))?
            .ok_or_else(|| {
                ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_TARGET_NOT_FOUND")
            })?;
        if previous.plan_id != plan.plan_id
            || previous.account_id != plan.account_id
            || previous.opportunity_kind != kind
            || previous.commercial_period.is_some()
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_SCOPE_MISMATCH",
            ));
        }
        if owner::has_renewal_successor(db, &self.actor.tenant, supersedes_id)
            .await
            .map_err(|_| {
                ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HISTORY_READ_FAILED")
            })?
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_RENEWAL_ALREADY_SUPERSEDED",
            ));
        }
        Ok(())
    }

    async fn read_commercial_period(
        &self,
        db: &D1Database,
        account_id: &str,
        period: &RenewalCommercialPeriod,
    ) -> std::result::Result<crm_contracts::subscriptions::Subscription, ConnectError> {
        let subscription = crate::contract_subscriptions::get_version(
            db,
            &self.actor.tenant,
            &period.subscription_id,
            period.subscription_version,
        )
        .await
        .map_err(|_| {
            ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SUBSCRIPTION_READ_FAILED")
        })?
        .ok_or_else(|| {
            ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SUBSCRIPTION_NOT_FOUND")
        })?;
        if subscription.source.account_id != account_id
            || subscription.subscription_id != period.subscription_id
            || subscription.source.contract_id != period.contract_id
            || subscription.source.contract_version != period.contract_version
            || subscription.source.contract_revision != period.contract_revision
            || subscription.source.line_index != period.line_index
            || subscription.period.start != period.start_unix_nanos
            || subscription.period.end != period.end_unix_nanos
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::FailedPrecondition,
                "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_SCOPE_MISMATCH",
            ));
        }
        Ok(subscription)
    }

    async fn commercial_renewal_outcome(
        &self,
        db: &D1Database,
        record: &RenewalCoordination,
        now: i64,
    ) -> std::result::Result<(CommercialRenewalStatus, wire::CommercialRenewalOutcome), ConnectError>
    {
        let proof = if let Some(period) = &record.commercial_period {
            crate::contract_subscriptions::renewal_evidence(
                db,
                &self.actor.tenant,
                &record.account_id,
                &period.subscription_id,
                crm_contracts::subscriptions::SubscriptionPeriod {
                    start: period.start_unix_nanos,
                    end: period.end_unix_nanos,
                },
            )
            .await
            .map_err(|_| {
                ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_EVIDENCE_READ_FAILED")
            })?
        } else {
            None
        };
        if let (Some(period), Some(proof)) = (&record.commercial_period, &proof)
            && (proof.previous.source.contract_id != period.contract_id
                || proof.previous.source.line_index != period.line_index
                || proof.previous.version < period.subscription_version)
        {
            return Err(ConnectError::internal(
                "CUSTOMER_SUCCESS_RENEWAL_EVIDENCE_SCOPE_INVALID",
            ));
        }
        let status =
            commercial_renewal_status(record.commercial_period.as_ref(), now, proof.is_some());
        let mut outcome = wire::CommercialRenewalOutcome {
            status: match status {
                CommercialRenewalStatus::Unlinked => {
                    wire::CommercialRenewalStatus::COMMERCIAL_RENEWAL_STATUS_UNLINKED
                }
                CommercialRenewalStatus::Awaiting => {
                    wire::CommercialRenewalStatus::COMMERCIAL_RENEWAL_STATUS_AWAITING
                }
                CommercialRenewalStatus::PeriodEnded => {
                    wire::CommercialRenewalStatus::COMMERCIAL_RENEWAL_STATUS_PERIOD_ENDED
                }
                CommercialRenewalStatus::Confirmed => {
                    wire::CommercialRenewalStatus::COMMERCIAL_RENEWAL_STATUS_CONFIRMED
                }
            }
            .into(),
            ..Default::default()
        };
        if let Some(proof) = proof {
            let renewed = &proof.renewed;
            outcome.previous_subscription_version = Some(proof.previous.version);
            outcome.renewed_period =
                Some(Self::commercial_period_to_wire(&RenewalCommercialPeriod {
                    subscription_id: renewed.subscription_id.clone(),
                    subscription_version: renewed.version,
                    contract_id: renewed.source.contract_id.clone(),
                    contract_version: renewed.source.contract_version,
                    contract_revision: renewed.source.contract_revision,
                    line_index: renewed.source.line_index,
                    start_unix_nanos: renewed.period.start,
                    end_unix_nanos: renewed.period.end,
                }))
                .into();
            outcome.recorded_at = Some(Self::timestamp(renewed.updated_at)).into();
            outcome.original_request_id = Some(proof.request_id);
        }
        Ok((status, outcome))
    }

    async fn queue_item(
        &self,
        db: &D1Database,
        record: &RenewalCoordination,
    ) -> std::result::Result<wire::RenewalQueueItem, ConnectError> {
        let plan = owner::get_plan(db, &self.actor.tenant, &record.plan_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_PLAN_NOT_FOUND"))?;
        let account = self.get_account(&record.account_id).await?;
        let health = owner::latest_health(
            db,
            &self.actor.tenant,
            &record.account_id,
            Some(&record.plan_id),
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HEALTH_READ_FAILED"))?;
        let now = crate::now_nanos();
        let as_of_day = i32::try_from(now.div_euclid(86_400_000_000_000))
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_CLOCK_OUT_OF_RANGE"))?;
        let (commercial_status, outcome) = self.commercial_renewal_outcome(db, record, now).await?;
        let is_commercial_renewal = record.opportunity_kind == RenewalOpportunityKind::Renewal
            && record.commercial_period.is_some();
        let mut readiness = match &record.commercial_period {
            Some(period) if is_commercial_renewal => evaluate_commercial_renewal_readiness(
                &plan,
                health.as_ref(),
                period,
                now,
                commercial_status,
            )
            .map_err(Self::sdk_error)?,
            _ => evaluate_renewal_readiness(&plan, health.as_ref(), as_of_day),
        };
        let plan_version_stale = plan.version != record.plan_version
            || plan.account_version != record.account_version
            || account.version != record.account_version;
        if plan_version_stale {
            if !is_commercial_renewal || commercial_status != CommercialRenewalStatus::Confirmed {
                readiness.status = RenewalReadinessStatus::NotReady;
            }
            readiness
                .reason_codes
                .push("RENEWAL_COORDINATION_PLAN_VERSION_STALE".to_owned());
            readiness.reason_codes.sort();
            readiness.reason_codes.dedup();
        }
        let superseded_by = owner::renewal_successor_id(db, &self.actor.tenant, &record.record_id)
            .await
            .map_err(|_| {
                ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HISTORY_READ_FAILED")
            })?;
        Ok(wire::RenewalQueueItem {
            coordination: Some(Self::record_to_wire(record)).into(),
            readiness: Some(Self::readiness_to_wire(&readiness)).into(),
            latest_health_snapshot_id: health.map(|value| value.snapshot_id),
            plan_version_stale,
            superseded_by_record_id: superseded_by,
            subscription_renewal: Some(outcome).into(),
            ..Default::default()
        })
    }

    pub(super) async fn create_renewal_coordination_impl(
        &self,
        input: wire::CreateRenewalCoordinationRequest,
    ) -> ServiceResult<wire::CreateRenewalCoordinationResponse> {
        self.require_admin()?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        if expected.is_some() {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_CREATE_PRECONDITION_INVALID",
            ));
        }
        let kind = Self::parse_opportunity_kind(input.opportunity_kind)?;
        let source_kind = Self::parse_source_kind(input.source_kind)?;
        let decision = Self::parse_decision(input.decision)?;
        let churn_category = Self::parse_churn_category(input.churn_category)?;
        let plan_id = AccountV2Service::valid_id(&input.plan_id)?;
        let source_id = input.source_id.clone();
        let commercial_period = input
            .commercial_period
            .as_option()
            .map(Self::commercial_period_from_wire)
            .transpose()?;
        let record_identity = CreateRenewalCoordination {
            tenant_id: self.actor.tenant.clone(),
            plan_id: plan_id.clone(),
            account_id: "account-placeholder".to_owned(),
            account_version: 1,
            plan_version: 1,
            opportunity_kind: kind,
            source_kind,
            source_id: source_id.clone(),
            source_version: input.source_version,
            period_start_epoch_day: input.period_start_epoch_day,
            period_end_epoch_day: input.period_end_epoch_day,
            commercial_period: commercial_period.clone(),
            due_date_epoch_day: input.due_date_epoch_day,
            owner_identity: input.owner_identity.clone(),
            decision,
            next_action: input.next_action.clone(),
            reason: input.reason.clone(),
            churn_category,
            evidence: input.evidence.clone(),
            linked_deal_snapshot: None,
            supersedes_record_id: input.supersedes_record_id.clone(),
            occurred_at_unix_nanos: 0,
        };
        let record_id =
            RenewalCoordination::deterministic_id(&record_identity).map_err(Self::sdk_error)?;
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            plan_id.clone(),
            format!("{kind:?}"),
            format!("{source_kind:?}"),
            source_id.clone(),
            input.source_version,
            input.period_start_epoch_day,
            input.period_end_epoch_day,
            input.due_date_epoch_day,
            input.owner_identity.clone(),
            format!("{decision:?}"),
            input.next_action.clone(),
            input.reason.clone(),
            input.evidence.clone(),
            input.linked_deal_id.clone(),
            input.expected_deal_version,
            input.supersedes_record_id.clone(),
        );
        let fingerprint = match (&commercial_period, churn_category) {
            (Some(period), Some(category)) => owner::command_digest(
                &context,
                "renewal.create",
                &record_id,
                &(&command_identity, period, category),
            ),
            (None, Some(category)) => owner::command_digest(
                &context,
                "renewal.create",
                &record_id,
                &(&command_identity, category),
            ),
            (Some(period), None) => owner::command_digest(
                &context,
                "renewal.create",
                &record_id,
                &(&command_identity, period),
            ),
            (None, None) => {
                owner::command_digest(&context, "renewal.create", &record_id, &command_identity)
            }
        }
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_renewal(&context, &fingerprint, &record_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateRenewalCoordination", &self.request_id)
            })?
        {
            let item = self.queue_item(&db, &saved.record).await?;
            return RpcResponse::ok(wire::CreateRenewalCoordinationResponse {
                item: Some(item).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        // A new idempotency key for an already-seen signal resolves to its
        // original immutable snapshot before consulting mutable Deal/plan heads.
        if let Some(original) = owner::get_renewal_version(&db, &self.actor.tenant, &record_id, 1)
            .await
            .map_err(|_| {
                ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HISTORY_READ_FAILED")
            })?
        {
            let duplicate_link = match (
                input.linked_deal_id.as_deref(),
                input.expected_deal_version,
                original.linked_deal_snapshot.as_ref(),
            ) {
                (Some(deal_id), Some(version), Some(snapshot))
                    if deal_id == snapshot.deal_id && version == snapshot.version =>
                {
                    Some(snapshot.clone())
                }
                (None, None, None) => None,
                _ => {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::Aborted,
                        "CUSTOMER_SUCCESS_RENEWAL_DEDUP_CONFLICT",
                    ));
                }
            };
            let duplicate = RenewalCoordination::create(CreateRenewalCoordination {
                tenant_id: self.actor.tenant.clone(),
                plan_id: plan_id.clone(),
                account_id: original.account_id.clone(),
                account_version: original.account_version,
                plan_version: original.plan_version,
                opportunity_kind: kind,
                source_kind,
                source_id: source_id.clone(),
                source_version: input.source_version,
                period_start_epoch_day: input.period_start_epoch_day,
                period_end_epoch_day: input.period_end_epoch_day,
                commercial_period: commercial_period.clone(),
                due_date_epoch_day: input.due_date_epoch_day,
                owner_identity: input.owner_identity.clone(),
                decision,
                next_action: input.next_action.clone(),
                reason: input.reason.clone(),
                churn_category,
                evidence: input.evidence.clone(),
                linked_deal_snapshot: duplicate_link,
                supersedes_record_id: input.supersedes_record_id.clone(),
                occurred_at_unix_nanos: crate::now_nanos(),
            })
            .map_err(Self::sdk_error)?;
            // Exact original requests retain historical replay semantics. A
            // different commercial signal must first prove its own account,
            // source and subscription version; it cannot overwrite the original.
            if !original.same_create_intent(&duplicate) {
                if !original.equivalent_create_intent(&duplicate) {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::Aborted,
                        "CUSTOMER_SUCCESS_RENEWAL_DEDUP_CONFLICT",
                    ));
                }
                let requested_plan = owner::get_plan(&db, &self.actor.tenant, &plan_id)
                    .await
                    .map_err(|_| {
                        ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED")
                    })?
                    .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
                if requested_plan.account_id != original.account_id {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::FailedPrecondition,
                        "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_SCOPE_MISMATCH",
                    ));
                }
                self.validate_source(
                    &db,
                    &requested_plan,
                    source_kind,
                    &source_id,
                    input.source_version,
                )
                .await?;
                if let Some(period) = &commercial_period {
                    self.read_commercial_period(&db, &requested_plan.account_id, period)
                        .await?;
                }
            }
            let saved = owner::save_renewal(&context, &duplicate, true, &fingerprint)
                .await
                .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_WRITE_FAILED"))?
                .map_err(|failure| {
                    crate::d1_write::OwnerFailure::Write(failure)
                        .connect("CreateRenewalCoordination", &self.request_id)
                })?;
            let item = self.queue_item(&db, &saved.record).await?;
            return RpcResponse::ok(wire::CreateRenewalCoordinationResponse {
                item: Some(item).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let plan = owner::get_plan(&db, &self.actor.tenant, &plan_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        if plan.status != PlanStatus::Active {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::FailedPrecondition,
                "CUSTOMER_SUCCESS_RENEWAL_PLAN_NOT_ACTIVE",
            ));
        }
        self.ensure_plan_account_current(&plan).await?;
        self.validate_source(&db, &plan, source_kind, &source_id, input.source_version)
            .await?;
        if let Some(period) = &commercial_period {
            self.read_commercial_period(&db, &plan.account_id, period)
                .await?;
        }
        if !owner::is_active_identity(&db, &self.actor.tenant, &input.owner_identity)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_OWNER_READ_FAILED"))?
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_OWNER_NOT_ACTIVE",
            ));
        }
        if let Some(supersedes_id) = input.supersedes_record_id.as_ref() {
            self.validate_supersedes(&db, &plan, kind, supersedes_id)
                .await?;
        }
        let linked_deal_id = input
            .linked_deal_id
            .clone()
            .filter(|value| !value.trim().is_empty());
        let expected_deal_version = input.expected_deal_version;
        let linked_deal_snapshot = if let Some(deal_id) = linked_deal_id.as_deref() {
            let expected = expected_deal_version.ok_or_else(|| {
                ConnectError::invalid_argument("CUSTOMER_SUCCESS_RENEWAL_DEAL_VERSION_REQUIRED")
            })?;
            let (snapshot, _) = self
                .read_linked_deal(&plan, deal_id, Some(expected))
                .await?;
            if let Some(existing) = owner::renewal_by_deal(&db, &self.actor.tenant, deal_id)
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_LINK_READ_FAILED")
                })?
            {
                let supersedes_linked_record = input.supersedes_record_id.as_deref();
                if existing != record_id && supersedes_linked_record != Some(existing.as_str()) {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::Aborted,
                        "CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_CONFLICT",
                    ));
                }
            }
            Some(snapshot)
        } else {
            if expected_deal_version.is_some() {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_RENEWAL_DEAL_VERSION_WITHOUT_DEAL",
                ));
            }
            None
        };
        let record = RenewalCoordination::create(CreateRenewalCoordination {
            tenant_id: self.actor.tenant.clone(),
            plan_id: plan.plan_id.clone(),
            account_id: plan.account_id.clone(),
            account_version: plan.account_version,
            plan_version: plan.version,
            opportunity_kind: kind,
            source_kind,
            source_id,
            source_version: input.source_version,
            period_start_epoch_day: input.period_start_epoch_day,
            period_end_epoch_day: input.period_end_epoch_day,
            commercial_period: commercial_period.clone(),
            due_date_epoch_day: input.due_date_epoch_day,
            owner_identity: input.owner_identity,
            decision,
            next_action: input.next_action,
            reason: input.reason.clone(),
            churn_category,
            evidence: input.evidence.clone(),
            linked_deal_snapshot,
            supersedes_record_id: input.supersedes_record_id.clone(),
            occurred_at_unix_nanos: crate::now_nanos(),
        })
        .map_err(Self::sdk_error)?;
        if record.record_id != record_id {
            return Err(ConnectError::internal(
                "CUSTOMER_SUCCESS_RENEWAL_IDENTITY_CHANGED",
            ));
        }
        let saved = owner::save_renewal(&context, &record, true, &fingerprint)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("CreateRenewalCoordination", &self.request_id)
            })?;
        let item = self.queue_item(&db, &saved.record).await?;
        RpcResponse::ok(wire::CreateRenewalCoordinationResponse {
            item: Some(item).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn update_renewal_coordination_impl(
        &self,
        input: wire::UpdateRenewalCoordinationRequest,
    ) -> ServiceResult<wire::UpdateRenewalCoordinationResponse> {
        self.require_admin()?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        if expected != Some(input.expected_version) || input.expected_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_VERSION_PRECONDITION_MISMATCH",
            ));
        }
        let record_id = input.record_id.clone();
        let decision = Self::parse_decision(input.decision)?;
        let churn_category = Self::parse_churn_category(input.churn_category)?;
        let db = self.d1()?;
        let context = self.context(&db, &key);
        let command_identity = (
            record_id.clone(),
            input.expected_version,
            input.due_date_epoch_day,
            input.owner_identity.clone(),
            format!("{decision:?}"),
            input.next_action.clone(),
            input.reason.clone(),
            input.evidence.clone(),
            input.linked_deal_id.clone(),
            input.expected_deal_version,
        );
        let fingerprint = if let Some(category) = churn_category {
            owner::command_digest(
                &context,
                "renewal.update",
                &record_id,
                &(&command_identity, category),
            )
        } else {
            owner::command_digest(&context, "renewal.update", &record_id, &command_identity)
        }
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        if let Some(saved) = owner::replay_renewal(&context, &fingerprint, &record_id)
            .await
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateRenewalCoordination", &self.request_id)
            })?
        {
            let item = self.queue_item(&db, &saved.record).await?;
            return RpcResponse::ok(wire::UpdateRenewalCoordinationResponse {
                item: Some(item).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let mut record = owner::get_renewal(&db, &self.actor.tenant, &record_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_NOT_FOUND"))?;
        if record.version != input.expected_version {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_RENEWAL_VERSION_CONFLICT",
            ));
        }
        if owner::renewal_successor_id(&db, &self.actor.tenant, &record_id)
            .await
            .map_err(|_| {
                ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_READ_FAILED")
            })?
            .is_some()
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_RENEWAL_SUPERSEDED",
            ));
        }
        let plan = owner::get_plan(&db, &self.actor.tenant, &record.plan_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
        self.ensure_plan_account_current(&plan).await?;
        if plan.status != PlanStatus::Active {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::FailedPrecondition,
                "CUSTOMER_SUCCESS_RENEWAL_PLAN_NOT_ACTIVE",
            ));
        }
        if plan.account_id != record.account_id
            || (record.commercial_period.is_none()
                && (plan.version != record.plan_version
                    || plan.account_version != record.account_version))
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_RENEWAL_PLAN_VERSION_STALE",
            ));
        }
        if !owner::is_active_identity(&db, &self.actor.tenant, &input.owner_identity)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_OWNER_READ_FAILED"))?
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_OWNER_NOT_ACTIVE",
            ));
        }
        let requested_deal = input
            .linked_deal_id
            .clone()
            .filter(|value| !value.trim().is_empty());
        let expected_deal_version = input.expected_deal_version;
        let linked_deal_snapshot = match requested_deal.as_deref() {
            Some(_) if record.linked_deal_snapshot.is_some() => {
                return Err(ConnectError::new(
                    connectrpc::error::ErrorCode::Aborted,
                    "CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_IMMUTABLE",
                ));
            }
            Some(deal_id) => {
                let expected = expected_deal_version.ok_or_else(|| {
                    ConnectError::invalid_argument("CUSTOMER_SUCCESS_RENEWAL_DEAL_VERSION_REQUIRED")
                })?;
                let (snapshot, _) = self
                    .read_linked_deal(&plan, deal_id, Some(expected))
                    .await?;
                if let Some(existing) = owner::renewal_by_deal(&db, &self.actor.tenant, deal_id)
                    .await
                    .map_err(|_| {
                        ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_LINK_READ_FAILED")
                    })?
                    && existing != record_id
                {
                    return Err(ConnectError::new(
                        connectrpc::error::ErrorCode::Aborted,
                        "CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_CONFLICT",
                    ));
                }
                Some(snapshot)
            }
            None => {
                if expected_deal_version.is_some() {
                    return Err(ConnectError::invalid_argument(
                        "CUSTOMER_SUCCESS_RENEWAL_DEAL_VERSION_WITHOUT_DEAL",
                    ));
                }
                None
            }
        };
        let reason = input.reason.clone().or(record.reason.clone());
        let evidence = input.evidence.clone().or(record.evidence.clone());
        record
            .apply_update(UpdateRenewalCoordination {
                expected_version: input.expected_version,
                current_plan_version: plan.version,
                current_account_version: plan.account_version,
                due_date_epoch_day: input.due_date_epoch_day,
                owner_identity: input.owner_identity,
                decision,
                next_action: input.next_action,
                reason,
                churn_category,
                evidence,
                linked_deal_snapshot,
                occurred_at_unix_nanos: crate::now_nanos(),
            })
            .map_err(Self::sdk_error)?;
        let saved = owner::save_renewal(&context, &record, false, &fingerprint)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_WRITE_FAILED"))?
            .map_err(|failure| {
                crate::d1_write::OwnerFailure::Write(failure)
                    .connect("UpdateRenewalCoordination", &self.request_id)
            })?;
        let item = self.queue_item(&db, &saved.record).await?;
        RpcResponse::ok(wire::UpdateRenewalCoordinationResponse {
            item: Some(item).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_renewal_coordination_impl(
        &self,
        input: wire::GetRenewalCoordinationRequest,
    ) -> ServiceResult<wire::GetRenewalCoordinationResponse> {
        let db = self.d1()?;
        let record = owner::get_renewal(&db, &self.actor.tenant, &input.record_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_NOT_FOUND"))?;
        let item = self.queue_item(&db, &record).await?;
        let current_deal = if let Some(snapshot) = &record.linked_deal_snapshot {
            let plan = owner::get_plan(&db, &self.actor.tenant, &record.plan_id)
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED")
                })?
                .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
            let (_, deal) = self
                .read_linked_deal(&plan, &snapshot.deal_id, None)
                .await?;
            Some(deal)
        } else {
            None
        };
        let (linked_subscription, current_subscription) =
            if let Some(period) = &record.commercial_period {
                let linked = self
                    .read_commercial_period(&db, &record.account_id, period)
                    .await?;
                let current = crate::contract_subscriptions::get(
                    &db,
                    &self.actor.tenant,
                    &period.subscription_id,
                    None,
                )
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_SUBSCRIPTION_READ_FAILED")
                })?
                .ok_or_else(|| {
                    ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_SUBSCRIPTION_NOT_FOUND")
                })?;
                if current.source.account_id != record.account_id
                    || current.source.contract_id != period.contract_id
                    || current.source.line_index != period.line_index
                {
                    return Err(ConnectError::internal(
                        "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_SCOPE_MISMATCH",
                    ));
                }
                let wire = super::super::subscription_handlers::subscription_wire;
                (Some(wire(&linked)?), Some(wire(&current)?))
            } else {
                (None, None)
            };
        RpcResponse::ok(wire::GetRenewalCoordinationResponse {
            item: Some(item).into(),
            current_deal: current_deal.into(),
            linked_subscription: linked_subscription.into(),
            current_subscription: current_subscription.into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_renewal_coordinations_impl(
        &self,
        input: wire::ListRenewalCoordinationsRequest,
    ) -> ServiceResult<wire::ListRenewalCoordinationsResponse> {
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        let account_id = if input.across_accounts {
            if !input.account_id.is_empty() || !input.plan_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_RENEWAL_FILTER_SCOPE_MISMATCH",
                ));
            }
            None
        } else {
            let account = AccountV2Service::valid_id(&input.account_id)?;
            self.get_account(&account).await?;
            Some(account)
        };
        let plan_id = if input.plan_id.trim().is_empty() {
            None
        } else {
            let id = AccountV2Service::valid_id(&input.plan_id)?;
            let plan = owner::get_plan(&db, &self.actor.tenant, &id)
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_PLAN_READ_FAILED")
                })?
                .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAN_NOT_FOUND"))?;
            if account_id
                .as_deref()
                .is_some_and(|account| account != plan.account_id)
            {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_RENEWAL_FILTER_SCOPE_MISMATCH",
                ));
            }
            Some(id)
        };
        let kind = if input.opportunity_kind
            == wire::RenewalOpportunityKind::RENEWAL_OPPORTUNITY_KIND_UNSPECIFIED
        {
            None
        } else {
            Some(Self::parse_opportunity_kind(input.opportunity_kind)?.as_str())
        };
        let decision = if input.decision == wire::RenewalDecision::RENEWAL_DECISION_UNSPECIFIED {
            None
        } else {
            Some(Self::parse_decision(input.decision)?.as_str())
        };
        let due_from = input.due_from_epoch_day;
        let due_to = input.due_to_epoch_day;
        if due_from.is_some_and(|value| value < 0)
            || due_to.is_some_and(|value| value < 0)
            || due_from.zip(due_to).is_some_and(|(from, to)| from > to)
        {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_DUE_FILTER_INVALID",
            ));
        }
        let sort = Self::parse_sort(input.sort)?;
        let link_filter = Self::parse_link_filter(input.link_filter)?;
        let subscription_id = input
            .subscription_id
            .as_deref()
            .map(AccountV2Service::valid_id)
            .transpose()?;
        let contract_id = input
            .contract_id
            .as_deref()
            .map(AccountV2Service::valid_id)
            .transpose()?;
        let commercial_period_start = input
            .commercial_period_start
            .as_option()
            .map(Self::nanos)
            .transpose()?;
        let commercial_period_end = input
            .commercial_period_end
            .as_option()
            .map(Self::nanos)
            .transpose()?;
        if match (commercial_period_start, commercial_period_end) {
            (None, None) => false,
            (Some(start), Some(end)) => subscription_id.is_none() || start <= 0 || end <= start,
            _ => true,
        } {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_FILTER_INVALID",
            ));
        }
        let (records, next) = owner::list_renewals(
            &db,
            &self.actor.tenant,
            owner::RenewalListQuery {
                account_id: account_id.as_deref(),
                plan_id: plan_id.as_deref(),
                opportunity_kind: kind,
                decision,
                owner_identity: if input.owner_identity.trim().is_empty() {
                    None
                } else {
                    Some(input.owner_identity.as_str())
                },
                due_from_epoch_day: due_from,
                due_to_epoch_day: due_to,
                link_filter,
                subscription_id: subscription_id.as_deref(),
                contract_id: contract_id.as_deref(),
                commercial_period_start,
                commercial_period_end,
                include_superseded: input.include_superseded,
                sort,
                offset,
                size,
            },
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_QUEUE_READ_FAILED"))?;
        let mut items = Vec::with_capacity(records.len());
        for record in &records {
            items.push(self.queue_item(&db, record).await?);
        }
        RpcResponse::ok(wire::ListRenewalCoordinationsResponse {
            items,
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            ..Default::default()
        })
    }

    pub(super) async fn list_renewal_coordination_history_impl(
        &self,
        input: wire::ListRenewalCoordinationHistoryRequest,
    ) -> ServiceResult<wire::ListRenewalCoordinationHistoryResponse> {
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        owner::get_renewal(&db, &self.actor.tenant, &input.record_id)
            .await
            .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_RENEWAL_NOT_FOUND"))?;
        let (versions, next) =
            owner::list_renewal_history(&db, &self.actor.tenant, &input.record_id, offset, size)
                .await
                .map_err(|_| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_HISTORY_READ_FAILED")
                })?;
        let mut result = Vec::with_capacity(versions.len());
        for value in versions {
            let record: RenewalCoordination = serde_json::from_str(&value.state)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RENEWAL_HISTORY_INVALID"))?;
            if record.version != value.version {
                return Err(ConnectError::internal(
                    "CUSTOMER_SUCCESS_RENEWAL_HISTORY_INVALID",
                ));
            }
            let occurred_at = value.occurred_at.parse::<i64>().map_err(|_| {
                ConnectError::internal("CUSTOMER_SUCCESS_RENEWAL_HISTORY_TIME_INVALID")
            })?;
            result.push(wire::RenewalCoordinationVersion {
                coordination: Some(Self::record_to_wire(&record)).into(),
                action: value.action,
                actor: value.actor,
                request_id: value.request_id,
                occurred_at: Some(Self::timestamp(occurred_at)).into(),
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::ListRenewalCoordinationHistoryResponse {
            versions: result,
            page_info: Some(Self::page_info(next)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_renewal_mutation_impl(
        &self,
        input: wire::GetRenewalMutationRequest,
    ) -> ServiceResult<wire::GetRenewalMutationResponse> {
        review_domain::validate_idempotency_key(&input.receipt_idempotency_key)
            .map_err(Self::sdk_error)?;
        let db = self.d1()?;
        let evidence = owner::renewal_mutation_evidence(
            &db,
            &self.actor.tenant,
            &input.record_id,
            &input.receipt_idempotency_key,
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RENEWAL_RECEIPT_READ_FAILED"))?;
        RpcResponse::ok(wire::GetRenewalMutationResponse {
            confirmed_mutation: evidence
                .map(|value| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: value.original_request_id,
                    resource_version: value.version,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }
}
