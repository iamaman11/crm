//! Wave 4 extensions of the existing Customer Success Connect owner.
use super::*;
use crm_customer_success as review_domain;

impl CustomerSuccessV2Service {
    fn stakeholder_role(
        value: buffa::EnumValue<wire::StakeholderRole>,
    ) -> std::result::Result<review_domain::StakeholderRole, ConnectError> {
        match value {
            buffa::EnumValue::Known(wire::StakeholderRole::STAKEHOLDER_ROLE_EXECUTIVE_SPONSOR) => {
                Ok(review_domain::StakeholderRole::ExecutiveSponsor)
            }
            buffa::EnumValue::Known(wire::StakeholderRole::STAKEHOLDER_ROLE_DECISION_MAKER) => {
                Ok(review_domain::StakeholderRole::DecisionMaker)
            }
            buffa::EnumValue::Known(wire::StakeholderRole::STAKEHOLDER_ROLE_CHAMPION) => {
                Ok(review_domain::StakeholderRole::Champion)
            }
            buffa::EnumValue::Known(wire::StakeholderRole::STAKEHOLDER_ROLE_TECHNICAL_OWNER) => {
                Ok(review_domain::StakeholderRole::TechnicalOwner)
            }
            buffa::EnumValue::Known(wire::StakeholderRole::STAKEHOLDER_ROLE_FINANCE_CONTACT) => {
                Ok(review_domain::StakeholderRole::FinanceContact)
            }
            _ => Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_STAKEHOLDER_ROLE_INVALID",
            )),
        }
    }

    fn role_to_wire(value: review_domain::StakeholderRole) -> wire::StakeholderRole {
        match value {
            review_domain::StakeholderRole::ExecutiveSponsor => {
                wire::StakeholderRole::STAKEHOLDER_ROLE_EXECUTIVE_SPONSOR
            }
            review_domain::StakeholderRole::DecisionMaker => {
                wire::StakeholderRole::STAKEHOLDER_ROLE_DECISION_MAKER
            }
            review_domain::StakeholderRole::Champion => {
                wire::StakeholderRole::STAKEHOLDER_ROLE_CHAMPION
            }
            review_domain::StakeholderRole::TechnicalOwner => {
                wire::StakeholderRole::STAKEHOLDER_ROLE_TECHNICAL_OWNER
            }
            review_domain::StakeholderRole::FinanceContact => {
                wire::StakeholderRole::STAKEHOLDER_ROLE_FINANCE_CONTACT
            }
        }
    }

    fn map_to_wire(value: &review_domain::StakeholderMap) -> wire::StakeholderMap {
        wire::StakeholderMap {
            account_id: value.account_id.clone(),
            account_version: value.account_version,
            version: value.version,
            stakeholders: value
                .stakeholders
                .iter()
                .map(|entry| wire::Stakeholder {
                    party_id: entry.party_id.clone(),
                    contact_point_id: entry.contact_point_id.clone(),
                    role: Self::role_to_wire(entry.role).into(),
                    ..Default::default()
                })
                .collect(),
            missing_roles: value
                .missing_roles()
                .into_iter()
                .map(|role| Self::role_to_wire(role).into())
                .collect(),
            ..Default::default()
        }
    }

    fn review_to_wire(value: &review_domain::CustomerReview) -> wire::CustomerReview {
        let kind = match value.kind {
            review_domain::CustomerReviewKind::TouchPlan => {
                wire::CustomerReviewKind::CUSTOMER_REVIEW_KIND_TOUCH_PLAN
            }
            review_domain::CustomerReviewKind::BusinessReview => {
                wire::CustomerReviewKind::CUSTOMER_REVIEW_KIND_BUSINESS_REVIEW
            }
        };
        wire::CustomerReview {
            review_id: value.review_id.clone(),
            account_id: value.account_id.clone(),
            account_version: value.account_version,
            version: value.version,
            kind: kind.into(),
            scheduled_at: Some(Self::timestamp(value.scheduled_at_unix_nanos)).into(),
            participant_party_ids: value.participant_party_ids.clone(),
            agenda: value.agenda.clone(),
            outcomes: value.outcomes.clone(),
            decisions: value.decisions.clone(),
            risks: value.risks.clone(),
            next_action: value.next_action.clone(),
            follow_up_task_ids: value.follow_up_task_ids.clone(),
            ..Default::default()
        }
    }

    fn playbook_to_wire(value: &review_domain::RiskPlaybook) -> wire::RiskPlaybook {
        wire::RiskPlaybook {
            playbook_id: value.playbook_id.clone(),
            account_id: value.account_id.clone(),
            account_version: value.account_version,
            version: value.version,
            title: value.title.clone(),
            score_at_or_below: u32::from(value.score_at_or_below),
            action_subject: value.action_subject.clone(),
            action_description: value.action_description.clone(),
            approved_by: value.approved_by.clone(),
            ..Default::default()
        }
    }

    fn revision_precondition(
        pre: Option<&core_v2::MutationPrecondition>,
        version: i64,
    ) -> std::result::Result<String, ConnectError> {
        let (key, previous) = wire_precondition(pre, version == 1)?;
        if previous.unwrap_or(0).checked_add(1) != Some(version) {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_REVIEW_VERSION_INVALID",
            ));
        }
        Ok(key)
    }

    async fn review_account(
        &self,
        id: &str,
        version: i64,
    ) -> std::result::Result<account_wire::Account, ConnectError> {
        let account = self.get_account(id).await?;
        if account.version != version {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_ACCOUNT_VERSION_STALE",
            ));
        }
        Ok(account)
    }

    async fn review_parties(
        &self,
        account: &account_wire::Account,
    ) -> std::result::Result<std::collections::BTreeSet<String>, ConnectError> {
        let overview = self
            .get_customer360(&account.account_id)
            .await?
            .ok_or_else(|| {
                ConnectError::not_found("CUSTOMER_SUCCESS_ACCOUNT_OVERVIEW_NOT_FOUND")
            })?;
        if overview.account.as_option().map(|value| value.version) != Some(account.version) {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_ACCOUNT_VERSION_STALE",
            ));
        }
        let mut parties = account
            .parties
            .iter()
            .map(|party| party.party_id.clone())
            .collect::<std::collections::BTreeSet<_>>();
        let associated = parties.clone();
        let now = crate::now_nanos();
        for relationship in &overview.relationships {
            if relationship.status != rel_wire::RelationshipStatus::RELATIONSHIP_STATUS_ACTIVE {
                continue;
            }
            if relationship
                .valid_from
                .as_option()
                .map(Self::nanos)
                .transpose()?
                .is_some_and(|from| from > now)
                || relationship
                    .valid_until
                    .as_option()
                    .map(Self::nanos)
                    .transpose()?
                    .is_some_and(|until| until <= now)
            {
                continue;
            }
            if associated.contains(&relationship.from_party_id) {
                parties.insert(relationship.to_party_id.clone());
            }
            if associated.contains(&relationship.to_party_id) {
                parties.insert(relationship.from_party_id.clone());
            }
        }
        Ok(parties)
    }

    async fn verify_review_contact(
        &self,
        party_id: &str,
        contact_id: &str,
    ) -> std::result::Result<(), ConnectError> {
        let service = ContactPointV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let message = contact_wire::GetContactPointRequest {
            contact_point_id: contact_id.to_owned(),
            ..Default::default()
        };
        let response = typed_call!(message, contact_wire::GetContactPointRequest, |request| {
            contact_wire::ContactPointService::get_contact_point(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        })?;
        let contact = response
            .body
            .contact_point
            .as_option()
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_CONTACT_NOT_FOUND"))?;
        if contact.party_id != party_id
            || contact.status != contact_wire::ContactPointStatus::CONTACT_POINT_STATUS_ACTIVE
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_CONTACT_PARTY_MISMATCH",
            ));
        }
        Ok(())
    }

    async fn verify_review_task(
        &self,
        account_id: &str,
        task_id: &str,
    ) -> std::result::Result<(), ConnectError> {
        let service = self.task_service();
        let message = task_wire::GetTaskRequest {
            task_id: task_id.to_owned(),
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
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_TASK_NOT_FOUND"))?;
        if task.account_id != account_id {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_TASK_ACCOUNT_MISMATCH",
            ));
        }
        Ok(())
    }

    pub(super) async fn save_stakeholder_map_impl(
        &self,
        request: wire::SaveStakeholderMapRequest,
    ) -> ServiceResult<wire::SaveStakeholderMapResponse> {
        self.require_admin()?;
        let input = request.map.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_SUCCESS_REVIEW_RECORD_REQUIRED")
        })?;
        let key = Self::revision_precondition(request.precondition.as_option(), input.version)?;
        let record = review_domain::StakeholderMap {
            account_id: input.account_id.clone(),
            account_version: input.account_version,
            version: input.version,
            stakeholders: input
                .stakeholders
                .iter()
                .map(|entry| {
                    Ok(review_domain::Stakeholder {
                        party_id: entry.party_id.clone(),
                        contact_point_id: entry.contact_point_id.clone(),
                        role: Self::stakeholder_role(entry.role)?,
                    })
                })
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        };
        record.validate().map_err(Self::sdk_error)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        let fingerprint =
            owner::command_digest(&ctx, "stakeholder_map.save", &record.account_id, &record)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        let prior = owner::replay_review::<review_domain::StakeholderMap>(
            &ctx,
            &fingerprint,
            "stakeholder_map",
            &record.account_id,
        )
        .await
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveStakeholderMap", &self.request_id)
        })?;
        if let Some(saved) = prior {
            return RpcResponse::ok(wire::SaveStakeholderMapResponse {
                map: Some(Self::map_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let account = self
            .review_account(&record.account_id, record.account_version)
            .await?;
        let parties = self.review_parties(&account).await?;
        for entry in &record.stakeholders {
            if !parties.contains(&entry.party_id) {
                return Err(ConnectError::new(
                    connectrpc::error::ErrorCode::PermissionDenied,
                    "CUSTOMER_SUCCESS_STAKEHOLDER_ACCOUNT_MISMATCH",
                ));
            }
            if let Some(contact) = &entry.contact_point_id {
                self.verify_review_contact(&entry.party_id, contact).await?;
            }
        }
        let saved = owner::save_review_version(
            &ctx,
            owner::ReviewVersion {
                kind: "stakeholder_map",
                id: &record.account_id,
                account_id: &record.account_id,
                account_version: record.account_version,
                version: record.version,
                state: &record,
            },
            &fingerprint,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_WRITE_FAILED"))?
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveStakeholderMap", &self.request_id)
        })?;
        RpcResponse::ok(wire::SaveStakeholderMapResponse {
            map: Some(Self::map_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_stakeholder_maps_impl(
        &self,
        input: wire::ListStakeholderMapsRequest,
    ) -> ServiceResult<wire::ListStakeholderMapsResponse> {
        self.get_account(&input.account_id).await?;
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        let (records, next) = owner::list_review_versions::<review_domain::StakeholderMap>(
            &db,
            &self.actor.tenant,
            "stakeholder_map",
            &input.account_id,
            offset,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_READ_FAILED"))?;
        RpcResponse::ok(wire::ListStakeholderMapsResponse {
            maps: records.iter().map(Self::map_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            ..Default::default()
        })
    }

    pub(super) async fn save_customer_review_impl(
        &self,
        request: wire::SaveCustomerReviewRequest,
    ) -> ServiceResult<wire::SaveCustomerReviewResponse> {
        self.require_admin()?;
        let input = request.review.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_SUCCESS_REVIEW_RECORD_REQUIRED")
        })?;
        let key = Self::revision_precondition(request.precondition.as_option(), input.version)?;
        let kind = match input.kind {
            buffa::EnumValue::Known(wire::CustomerReviewKind::CUSTOMER_REVIEW_KIND_TOUCH_PLAN) => {
                review_domain::CustomerReviewKind::TouchPlan
            }
            buffa::EnumValue::Known(
                wire::CustomerReviewKind::CUSTOMER_REVIEW_KIND_BUSINESS_REVIEW,
            ) => review_domain::CustomerReviewKind::BusinessReview,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "CUSTOMER_SUCCESS_REVIEW_KIND_INVALID",
                ));
            }
        };
        let record = review_domain::CustomerReview {
            review_id: input.review_id.clone(),
            account_id: input.account_id.clone(),
            account_version: input.account_version,
            version: input.version,
            kind,
            scheduled_at_unix_nanos: Self::nanos(input.scheduled_at.as_option().ok_or_else(
                || ConnectError::invalid_argument("CUSTOMER_SUCCESS_REVIEW_TIME_REQUIRED"),
            )?)?,
            participant_party_ids: input.participant_party_ids.clone(),
            agenda: input.agenda.clone(),
            outcomes: input.outcomes.clone(),
            decisions: input.decisions.clone(),
            risks: input.risks.clone(),
            next_action: input.next_action.clone(),
            follow_up_task_ids: input.follow_up_task_ids.clone(),
        };
        record.validate().map_err(Self::sdk_error)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        let fingerprint =
            owner::command_digest(&ctx, "customer_review.save", &record.review_id, &record)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        let prior = owner::replay_review::<review_domain::CustomerReview>(
            &ctx,
            &fingerprint,
            "customer_review",
            &record.review_id,
        )
        .await
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveCustomerReview", &self.request_id)
        })?;
        if let Some(saved) = prior {
            return RpcResponse::ok(wire::SaveCustomerReviewResponse {
                review: Some(Self::review_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        let account = self
            .review_account(&record.account_id, record.account_version)
            .await?;
        let parties = self.review_parties(&account).await?;
        if record
            .participant_party_ids
            .iter()
            .any(|party| !parties.contains(party))
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::PermissionDenied,
                "CUSTOMER_SUCCESS_REVIEW_PARTICIPANT_ACCOUNT_MISMATCH",
            ));
        }
        for task in &record.follow_up_task_ids {
            self.verify_review_task(&record.account_id, task).await?;
        }
        let saved = owner::save_review_version(
            &ctx,
            owner::ReviewVersion {
                kind: "customer_review",
                id: &record.review_id,
                account_id: &record.account_id,
                account_version: record.account_version,
                version: record.version,
                state: &record,
            },
            &fingerprint,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_WRITE_FAILED"))?
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveCustomerReview", &self.request_id)
        })?;
        RpcResponse::ok(wire::SaveCustomerReviewResponse {
            review: Some(Self::review_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_customer_reviews_impl(
        &self,
        input: wire::ListCustomerReviewsRequest,
    ) -> ServiceResult<wire::ListCustomerReviewsResponse> {
        self.get_account(&input.account_id).await?;
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        let (records, next) = owner::list_review_versions::<review_domain::CustomerReview>(
            &db,
            &self.actor.tenant,
            "customer_review",
            &input.account_id,
            offset,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_READ_FAILED"))?;
        RpcResponse::ok(wire::ListCustomerReviewsResponse {
            reviews: records.iter().map(Self::review_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            ..Default::default()
        })
    }

    pub(super) async fn save_risk_playbook_impl(
        &self,
        request: wire::SaveRiskPlaybookRequest,
    ) -> ServiceResult<wire::SaveRiskPlaybookResponse> {
        self.require_admin()?;
        let input = request.playbook.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("CUSTOMER_SUCCESS_REVIEW_RECORD_REQUIRED")
        })?;
        let key = Self::revision_precondition(request.precondition.as_option(), input.version)?;
        let record = review_domain::RiskPlaybook {
            playbook_id: input.playbook_id.clone(),
            account_id: input.account_id.clone(),
            account_version: input.account_version,
            version: input.version,
            title: input.title.clone(),
            score_at_or_below: u8::try_from(input.score_at_or_below).map_err(|_| {
                ConnectError::invalid_argument("CUSTOMER_SUCCESS_PLAYBOOK_THRESHOLD_INVALID")
            })?,
            action_subject: input.action_subject.clone(),
            action_description: input.action_description.clone(),
            approved_by: self.actor.identity.clone(),
        };
        record.validate().map_err(Self::sdk_error)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        let fingerprint =
            owner::command_digest(&ctx, "risk_playbook.save", &record.playbook_id, &record)
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        let prior = owner::replay_review::<review_domain::RiskPlaybook>(
            &ctx,
            &fingerprint,
            "risk_playbook",
            &record.playbook_id,
        )
        .await
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveRiskPlaybook", &self.request_id)
        })?;
        if let Some(saved) = prior {
            return RpcResponse::ok(wire::SaveRiskPlaybookResponse {
                playbook: Some(Self::playbook_to_wire(&saved.record)).into(),
                receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
                ..Default::default()
            });
        }
        self.review_account(&record.account_id, record.account_version)
            .await?;

        let saved = owner::save_review_version(
            &ctx,
            owner::ReviewVersion {
                kind: "risk_playbook",
                id: &record.playbook_id,
                account_id: &record.account_id,
                account_version: record.account_version,
                version: record.version,
                state: &record,
            },
            &fingerprint,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_WRITE_FAILED"))?
        .map_err(|failure| {
            crate::d1_write::OwnerFailure::Write(failure)
                .connect("SaveRiskPlaybook", &self.request_id)
        })?;
        RpcResponse::ok(wire::SaveRiskPlaybookResponse {
            playbook: Some(Self::playbook_to_wire(&saved.record)).into(),
            receipt: Some(Self::receipt(&saved, &self.request_id)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_risk_playbooks_impl(
        &self,
        input: wire::ListRiskPlaybooksRequest,
    ) -> ServiceResult<wire::ListRiskPlaybooksResponse> {
        self.get_account(&input.account_id).await?;
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        let (records, next) = owner::list_review_versions::<review_domain::RiskPlaybook>(
            &db,
            &self.actor.tenant,
            "risk_playbook",
            &input.account_id,
            offset,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_REVIEW_READ_FAILED"))?;
        RpcResponse::ok(wire::ListRiskPlaybooksResponse {
            playbooks: records.iter().map(Self::playbook_to_wire).collect(),
            page_info: Some(Self::page_info(next)).into(),
            can_write: self.is_admin(),
            ..Default::default()
        })
    }

    fn evaluation_to_wire(
        row: &owner::RiskRow,
    ) -> std::result::Result<wire::RiskEvaluation, ConnectError> {
        let value = row
            .evaluation()
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_DECODE_FAILED"))?;
        let decision = match value.decision {
            review_domain::RiskDecision::InsufficientData => {
                wire::RiskDecision::RISK_DECISION_INSUFFICIENT_DATA
            }
            review_domain::RiskDecision::BelowThreshold => {
                wire::RiskDecision::RISK_DECISION_BELOW_THRESHOLD
            }
            review_domain::RiskDecision::AlreadyAtRisk => {
                wire::RiskDecision::RISK_DECISION_ALREADY_AT_RISK
            }
            review_domain::RiskDecision::ThresholdCrossed => {
                wire::RiskDecision::RISK_DECISION_THRESHOLD_CROSSED
            }
        };
        Ok(wire::RiskEvaluation {
            account_id: value.account_id,
            playbook_id: value.playbook_id,
            playbook_version: value.playbook_version,
            snapshot_id: value.snapshot_id,
            previous_snapshot_id: value.previous_snapshot_id,
            snapshot_score: value.snapshot_score.map(u32::from),
            score_at_or_below: u32::from(value.score_at_or_below),
            decision: decision.into(),
            factors: value
                .factors
                .into_iter()
                .map(|factor| wire::HealthFactor {
                    key: factor.key,
                    source_owner: factor.source_owner,
                    contribution: u32::from(factor.contribution),
                    maximum: u32::from(factor.maximum),
                    explanation: factor.explanation,
                    reason_code: factor.reason_code,
                    ..Default::default()
                })
                .collect(),
            reason_codes: value.reason_codes,
            task_id: value.task_id,
            task_version: row.task_version,
            ..Default::default()
        })
    }

    async fn risk_task_receipt(
        &self,
        task_id: &str,
        account_id: &str,
    ) -> std::result::Result<i64, ConnectError> {
        let service = self.task_service();
        let message = task_wire::GetTaskRequest {
            task_id: task_id.to_owned(),
            receipt_idempotency_key: Some(task_id.to_owned()),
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
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_TASK_NOT_FOUND"))?;
        if task.account_id != account_id {
            return Err(ConnectError::permission_denied(
                "CUSTOMER_SUCCESS_TASK_ACCOUNT_MISMATCH",
            ));
        }
        let receipt = response
            .body
            .confirmed_mutation
            .as_option()
            .filter(|receipt| receipt.resource_version == 1)
            .ok_or_else(|| {
                ConnectError::failed_precondition("CUSTOMER_SUCCESS_RISK_TASK_RECEIPT_REQUIRED")
            })?;
        Ok(receipt.resource_version)
    }

    async fn create_risk_task(
        &self,
        row: &owner::RiskRow,
        evaluation: &review_domain::RiskEvaluation,
        playbook: &review_domain::RiskPlaybook,
        task_id: &str,
    ) -> std::result::Result<i64, ConnectError> {
        if let Ok(version) = self
            .risk_task_receipt(task_id, &evaluation.account_id)
            .await
        {
            return Ok(version);
        }
        let service = self.task_service();
        let message = task_wire::CreateTaskRequest {
            task_id: task_id.to_owned(),
            account_id: evaluation.account_id.clone(),
            subject: playbook.action_subject.clone(),
            description: Some(playbook.action_description.clone()),
            assignee_email: Some(row.actor.clone()),
            priority: task_wire::TaskPriority::TASK_PRIORITY_HIGH.into(),
            precondition: Some(core_v2::MutationPrecondition {
                idempotency_key: task_id.to_owned(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        };
        let result = typed_call!(message, task_wire::CreateTaskRequest, |request| {
            task_wire::TaskService::create_task(
                &service,
                RequestContext::new(Default::default()),
                request,
            )
        });
        match result {
            Ok(response) => {
                let receipt = response
                    .body
                    .receipt
                    .as_option()
                    .filter(|receipt| receipt.resource_version == 1)
                    .ok_or_else(|| {
                        ConnectError::unavailable("CUSTOMER_SUCCESS_RISK_TASK_UNCONFIRMED")
                    })?;
                let task = response.body.task.as_option().ok_or_else(|| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RISK_TASK_UNCONFIRMED")
                })?;
                if task.task_id != task_id || task.account_id != evaluation.account_id {
                    return Err(ConnectError::permission_denied(
                        "CUSTOMER_SUCCESS_TASK_ACCOUNT_MISMATCH",
                    ));
                }
                Ok(receipt.resource_version)
            }
            Err(error) => self
                .risk_task_receipt(task_id, &evaluation.account_id)
                .await
                .map_err(|_| error),
        }
    }

    pub(super) async fn evaluate_risk_playbook_impl(
        &self,
        input: wire::EvaluateRiskPlaybookRequest,
    ) -> ServiceResult<wire::EvaluateRiskPlaybookResponse> {
        self.require_admin()?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if input.playbook_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "CUSTOMER_SUCCESS_PLAYBOOK_VERSION_INVALID",
            ));
        }
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        let fingerprint = owner::command_digest(
            &ctx,
            "risk.evaluate",
            &input.playbook_id,
            &(
                &input.account_id,
                input.playbook_version,
                &input.snapshot_id,
            ),
        )
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_COMMAND_DIGEST_FAILED"))?;
        let keyed = owner::risk_by_key(&ctx)
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_READ_FAILED"))?;
        if keyed
            .as_ref()
            .is_some_and(|row| row.idem_digest != fingerprint)
        {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT",
            ));
        }
        let playbook = owner::get_risk_playbook(
            &db,
            &self.actor.tenant,
            &input.account_id,
            &input.playbook_id,
            input.playbook_version,
        )
        .await
        .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_PLAYBOOK_READ_FAILED"))?
        .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_PLAYBOOK_NOT_FOUND"))?;
        self.get_account(&input.account_id).await?;
        let existing = match keyed {
            Some(row) => Some(row),
            None => owner::risk_by_snapshot(
                &db,
                &self.actor.tenant,
                &input.playbook_id,
                input.playbook_version,
                &input.snapshot_id,
            )
            .await
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_READ_FAILED"))?,
        };
        let mut row = if let Some(row) = existing {
            if row.idem_key == key && row.idem_digest != fingerprint {
                return Err(ConnectError::new(
                    connectrpc::error::ErrorCode::Aborted,
                    "CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT",
                ));
            }
            row
        } else {
            let snapshot = owner::get_health_snapshot(&db, &self.actor.tenant, &input.snapshot_id)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_READ_FAILED"))?
                .ok_or_else(|| ConnectError::not_found("CUSTOMER_SUCCESS_HEALTH_NOT_FOUND"))?;
            let previous = owner::previous_complete_health(&db, &self.actor.tenant, &snapshot)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_HEALTH_READ_FAILED"))?;
            let evaluation = review_domain::evaluate_risk(
                &self.actor.tenant,
                &playbook,
                &snapshot,
                previous.as_ref(),
            )
            .map_err(Self::sdk_error)?;
            owner::reserve_risk(&ctx, &evaluation, &fingerprint)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_WRITE_FAILED"))?
                .map_err(|failure| {
                    crate::d1_write::OwnerFailure::Write(failure)
                        .connect("EvaluateRiskPlaybook", &self.request_id)
                })?
        };
        let evaluation = row
            .evaluation()
            .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_DECODE_FAILED"))?;
        if evaluation.account_id != input.account_id
            || evaluation.playbook_id != input.playbook_id
            || evaluation.playbook_version != input.playbook_version
            || evaluation.snapshot_id != input.snapshot_id
        {
            return Err(ConnectError::permission_denied(
                "CUSTOMER_SUCCESS_RISK_CONTEXT_CONFLICT",
            ));
        }
        if let Some(task_id) = &evaluation.task_id
            && row.task_version.is_none()
        {
            let version = self
                .create_risk_task(&row, &evaluation, &playbook, task_id)
                .await?;
            row = owner::confirm_risk_task(&ctx, &evaluation, version)
                .await
                .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_RISK_TASK_UNCONFIRMED"))?
                .ok_or_else(|| {
                    ConnectError::unavailable("CUSTOMER_SUCCESS_RISK_TASK_UNCONFIRMED")
                })?;
        }
        RpcResponse::ok(wire::EvaluateRiskPlaybookResponse {
            evaluation: Some(Self::evaluation_to_wire(&row)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: row.request_id != self.request_id,
                original_request_id: Some(row.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_risk_evaluations_impl(
        &self,
        input: wire::ListRiskEvaluationsRequest,
    ) -> ServiceResult<wire::ListRiskEvaluationsResponse> {
        self.get_account(&input.account_id).await?;
        let (offset, size) = Self::page(input.page.as_option())?;
        let db = self.d1()?;
        let (rows, next) =
            owner::list_risk_evaluations(&db, &self.actor.tenant, &input.account_id, offset, size)
                .await
                .map_err(|_| ConnectError::internal("CUSTOMER_SUCCESS_RISK_READ_FAILED"))?;
        RpcResponse::ok(wire::ListRiskEvaluationsResponse {
            evaluations: rows
                .iter()
                .map(Self::evaluation_to_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(Self::page_info(next)).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_review_mutation_impl(
        &self,
        input: wire::GetReviewMutationRequest,
    ) -> ServiceResult<wire::GetReviewMutationResponse> {
        review_domain::validate_idempotency_key(&input.receipt_idempotency_key)
            .map_err(Self::sdk_error)?;
        self.get_account(&input.account_id).await?;
        let db = self.d1()?;
        let evidence = owner::review_mutation_evidence(
            &db,
            &self.actor.tenant,
            &input.account_id,
            &input.resource_id,
            &input.receipt_idempotency_key,
        )
        .await
        .map_err(|_| ConnectError::unavailable("CUSTOMER_SUCCESS_REVIEW_RECEIPT_READ_FAILED"))?;
        RpcResponse::ok(wire::GetReviewMutationResponse {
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
