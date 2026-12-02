//! Typed Support routing RPC boundary over the original Support owner and signed context.
use super::support_case_handlers::{case_wire, checked_id, page, page_info};
use super::*;
use crate::{diagnostics, support_cases, support_routing as owner};
use crm_support::{
    CaseStatus, Priority,
    routing::{Candidate, ExclusionReason, SkillRequirement},
};
use proto::crm::support::v2 as wire;

pub(super) struct SupportRoutingV2Service(pub SalesV2Service);

impl OwnedService for SupportRoutingV2Service {
    const OWNER: &'static str = crm_support::MODULE_ID;
}

type Checked<T> = std::result::Result<T, ConnectError>;

fn time(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        ..Default::default()
    }
}

fn versioned_precondition(
    pre: Option<&core_v2::MutationPrecondition>,
) -> Checked<(String, Option<i64>)> {
    let pre = pre.ok_or_else(|| ConnectError::invalid_argument("precondition required"))?;
    wire_precondition(Some(pre), pre.expected_version.is_none())
}

fn strategy_name(strategy: buffa::EnumValue<wire::RoutingStrategy>) -> Checked<&'static str> {
    if strategy == wire::RoutingStrategy::ROUTING_STRATEGY_LEAST_UTILIZED_V1 {
        Ok("least_utilized_v1")
    } else {
        Err(ConnectError::invalid_argument(
            "SUPPORT_ROUTING_STRATEGY_INVALID",
        ))
    }
}

fn skill_wire(skill: owner::Skill) -> wire::SupportSkill {
    wire::SupportSkill {
        skill_id: skill.skill_id,
        name: skill.name,
        description: skill.description,
        active: skill.active,
        version: skill.version,
        updated_at: time(skill.updated_at).into(),
        ..Default::default()
    }
}

fn requirement_wire(skill: SkillRequirement) -> wire::SkillRequirement {
    wire::SkillRequirement {
        skill_id: skill.skill_id,
        skill_version: skill.skill_version,
        ..Default::default()
    }
}

fn profile_wire(profile: owner::MemberProfile) -> wire::MemberRoutingProfile {
    wire::MemberRoutingProfile {
        member_email: profile.member_email,
        skills: profile.skills.into_iter().map(requirement_wire).collect(),
        max_open_cases: profile.max_open_cases,
        active: profile.active,
        version: profile.version,
        updated_at: time(profile.updated_at).into(),
        ..Default::default()
    }
}

fn policy_wire(policy: owner::Policy) -> wire::QueueRoutingPolicy {
    wire::QueueRoutingPolicy {
        queue_id: policy.queue_id,
        active: policy.active,
        required_skills: policy
            .required_skills
            .into_iter()
            .map(requirement_wire)
            .collect(),
        strategy: if policy.strategy == "least_utilized_v1" {
            wire::RoutingStrategy::ROUTING_STRATEGY_LEAST_UTILIZED_V1.into()
        } else {
            wire::RoutingStrategy::ROUTING_STRATEGY_UNSPECIFIED.into()
        },
        version: policy.version,
        updated_at: time(policy.updated_at).into(),
        ..Default::default()
    }
}

fn exclusion_wire(reason: Option<ExclusionReason>) -> wire::RoutingExclusionReason {
    match reason {
        None => wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_UNSPECIFIED,
        Some(ExclusionReason::QueueInactive) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_QUEUE_INACTIVE
        }
        Some(ExclusionReason::TeamInactive) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_TEAM_INACTIVE
        }
        Some(ExclusionReason::ServiceIdentity) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_SERVICE_IDENTITY
        }
        Some(ExclusionReason::NotInQueueTeam) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_NOT_IN_QUEUE_TEAM
        }
        Some(ExclusionReason::MemberInactive) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_MEMBER_INACTIVE
        }
        Some(ExclusionReason::MemberRoleUnsupported) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_MEMBER_ROLE_UNSUPPORTED
        }
        Some(ExclusionReason::ProfileNotConfigured) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_PROFILE_NOT_CONFIGURED
        }
        Some(ExclusionReason::ProfileInactive) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_PROFILE_INACTIVE
        }
        Some(ExclusionReason::CapacityNotConfigured) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_CAPACITY_NOT_CONFIGURED
        }
        Some(ExclusionReason::MissingRequiredSkill) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_MISSING_REQUIRED_SKILL
        }
        Some(ExclusionReason::SkillVersionStale) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_SKILL_VERSION_STALE
        }
        Some(ExclusionReason::AtCapacity) => {
            wire::RoutingExclusionReason::ROUTING_EXCLUSION_REASON_AT_CAPACITY
        }
    }
}

fn candidate_wire(candidate: Candidate) -> wire::RoutingCandidate {
    wire::RoutingCandidate {
        member_email: candidate.member_email,
        eligible: candidate.eligible,
        open_case_count: candidate.open_case_count,
        capacity: candidate.capacity,
        remaining_capacity: candidate.remaining_capacity,
        matched_skill_ids: candidate.matched_skill_ids,
        missing_skill_ids: candidate.missing_skill_ids,
        exclusion_reason: exclusion_wire(candidate.exclusion_reason).into(),
        profile_version: candidate.profile_version,
        stale_skill_ids: candidate.stale_skill_ids,
        ..Default::default()
    }
}

fn priority_wire(priority: Priority) -> wire::CasePriority {
    match priority {
        Priority::Low => wire::CasePriority::CASE_PRIORITY_LOW,
        Priority::Normal => wire::CasePriority::CASE_PRIORITY_NORMAL,
        Priority::High => wire::CasePriority::CASE_PRIORITY_HIGH,
        Priority::Urgent => wire::CasePriority::CASE_PRIORITY_URGENT,
    }
}

fn status_wire(status: CaseStatus) -> wire::CaseStatus {
    match status {
        CaseStatus::Open => wire::CaseStatus::CASE_STATUS_OPEN,
        CaseStatus::InProgress => wire::CaseStatus::CASE_STATUS_IN_PROGRESS,
        CaseStatus::Resolved => wire::CaseStatus::CASE_STATUS_RESOLVED,
    }
}

fn decision_wire(decision: owner::Decision) -> wire::CaseRoutingDecision {
    wire::CaseRoutingDecision {
        decision_id: decision.decision_id,
        case_id: decision.case_id,
        case_version: decision.case_version,
        queue_id: decision.queue_id,
        team_id: decision.team_id,
        policy_version: decision.policy_version,
        profile_version: decision.profile_version,
        selected_member_email: decision.selected_member_email,
        selected_open_case_count: decision.selected_open_case_count,
        selected_capacity: decision.selected_capacity,
        required_skills: decision
            .required_skills
            .into_iter()
            .map(requirement_wire)
            .collect(),
        candidates: decision
            .candidates
            .into_iter()
            .map(candidate_wire)
            .collect(),
        strategy: wire::RoutingStrategy::ROUTING_STRATEGY_LEAST_UTILIZED_V1.into(),
        case_priority: priority_wire(decision.case_priority).into(),
        case_status: status_wire(decision.case_status).into(),
        occurred_at: time(decision.occurred_at).into(),
        actor: decision.actor,
        request_id: decision.request_id,
        ..Default::default()
    }
}

impl SupportRoutingV2Service {
    fn writable(&self) -> Checked<()> {
        if !self.0.admin {
            return Err(ConnectError::permission_denied(
                "SUPPORT_ROUTING_WRITE_FORBIDDEN",
            ));
        }
        Ok(())
    }

    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> support_cases::Context<'a> {
        support_cases::Context {
            db,
            key,
            tenant: &self.0.tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
        }
    }

    fn read_error(&self, error: worker::Error) -> ConnectError {
        diagnostics::read_error(&self.0.request_id, &error)
    }

    fn write<T>(
        &self,
        operation: &'static str,
        result: Result<crate::d1_write::WriteResult<T>>,
    ) -> Checked<T> {
        result
            .map_err(|_| diagnostics::mutation_preparation_failure(operation, &self.0.request_id))?
            .map_err(|failure| diagnostics::mutation_error(operation, &self.0.request_id, failure))
    }

    fn routing_receipt<T>(
        &self,
        operation: &'static str,
        saved: &owner::SavedRouting<T>,
        version: i64,
    ) -> core_v2::MutationReceipt {
        diagnostics::receipt(
            operation,
            &self.0.request_id,
            Some(&saved.original_request_id),
            version,
            saved.replayed,
            None,
        )
    }

    fn case_receipt(
        &self,
        operation: &'static str,
        saved: &support_cases::Saved<support_cases::Case>,
    ) -> core_v2::MutationReceipt {
        diagnostics::receipt(
            operation,
            &self.0.request_id,
            Some(&saved.original_request_id),
            saved.record.version,
            saved.replayed,
            None,
        )
    }
}

impl wire::SupportRoutingService for SupportRoutingV2Service {
    #[worker::send]
    async fn save_support_skill(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveSupportSkillRequest>,
    ) -> ServiceResult<wire::SaveSupportSkillResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        let (key, expected) = versioned_precondition(input.precondition.as_option())?;
        let db = self.0.d1()?;
        let saved = self.write(
            "SaveSupportSkill",
            owner::save_skill(
                &self.context(&db, &key),
                &input.skill_id,
                &input.name,
                &input.description,
                input.active,
                expected,
            )
            .await,
        )?;
        let receipt = self.routing_receipt("SaveSupportSkill", &saved, saved.record.version);
        RpcResponse::ok(wire::SaveSupportSkillResponse {
            skill: skill_wire(saved.record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_support_skills(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSupportSkillsRequest>,
    ) -> ServiceResult<wire::ListSupportSkillsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let db = self.0.d1()?;
        let (skills, next) =
            owner::list_skills(&db, &self.0.tenant, cursor, size, input.include_inactive)
                .await
                .map_err(|error| self.read_error(error))?;
        RpcResponse::ok(wire::ListSupportSkillsResponse {
            skills: skills.into_iter().map(skill_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn set_member_routing_profile(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetMemberRoutingProfileRequest>,
    ) -> ServiceResult<wire::SetMemberRoutingProfileResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        let (key, expected) = versioned_precondition(input.precondition.as_option())?;
        let db = self.0.d1()?;
        let saved = self.write(
            "SetMemberRoutingProfile",
            owner::set_profile(
                &self.context(&db, &key),
                &input.member_email,
                &input.skill_ids,
                input.max_open_cases,
                input.active,
                expected,
            )
            .await,
        )?;
        let receipt = self.routing_receipt("SetMemberRoutingProfile", &saved, saved.record.version);
        RpcResponse::ok(wire::SetMemberRoutingProfileResponse {
            profile: profile_wire(saved.record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_member_routing_profiles(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListMemberRoutingProfilesRequest>,
    ) -> ServiceResult<wire::ListMemberRoutingProfilesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let db = self.0.d1()?;
        let (profiles, next) =
            owner::list_profiles(&db, &self.0.tenant, cursor, size, input.include_inactive)
                .await
                .map_err(|error| self.read_error(error))?;
        RpcResponse::ok(wire::ListMemberRoutingProfilesResponse {
            profiles: profiles.into_iter().map(profile_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_queue_routing_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveQueueRoutingPolicyRequest>,
    ) -> ServiceResult<wire::SaveQueueRoutingPolicyResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        let (key, expected) = versioned_precondition(input.precondition.as_option())?;
        let strategy = strategy_name(input.strategy)?;
        let db = self.0.d1()?;
        let saved = self.write(
            "SaveQueueRoutingPolicy",
            owner::save_policy(
                &self.context(&db, &key),
                &input.queue_id,
                input.active,
                &input.required_skill_ids,
                strategy,
                expected,
            )
            .await,
        )?;
        let receipt = self.routing_receipt("SaveQueueRoutingPolicy", &saved, saved.record.version);
        RpcResponse::ok(wire::SaveQueueRoutingPolicyResponse {
            policy: policy_wire(saved.record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_queue_routing_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetQueueRoutingPolicyRequest>,
    ) -> ServiceResult<wire::GetQueueRoutingPolicyResponse> {
        let input = req.to_owned_message();
        checked_id(&input.queue_id)?;
        let db = self.0.d1()?;
        if support_cases::get_queue(&db, &self.0.tenant, &input.queue_id)
            .await
            .map_err(|error| self.read_error(error))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_QUEUE_NOT_FOUND"));
        }
        let (policy, current) = owner::get_queue_policy(&db, &self.0.tenant, &input.queue_id)
            .await
            .map_err(|error| self.read_error(error))?;
        let configured = policy.is_some();
        RpcResponse::ok(wire::GetQueueRoutingPolicyResponse {
            policy: policy.map(policy_wire).into(),
            configured,
            current,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_queue_workload(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetQueueWorkloadRequest>,
    ) -> ServiceResult<wire::GetQueueWorkloadResponse> {
        let input = req.to_owned_message();
        checked_id(&input.queue_id)?;
        let db = self.0.d1()?;
        let workload = owner::workload(&db, &self.0.tenant, &input.queue_id)
            .await
            .map_err(|error| self.read_error(error))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_QUEUE_NOT_FOUND"))?;
        let policy_version = workload.policy.as_ref().map_or(0, |policy| policy.version);
        let policy_active = workload.policy.as_ref().is_some_and(|policy| policy.active);
        let policy_configured = workload.policy.is_some();
        RpcResponse::ok(wire::GetQueueWorkloadResponse {
            queue_id: workload.queue_id,
            open_case_count: workload.open_case_count,
            unassigned_case_count: workload.unassigned_case_count,
            policy_configured,
            policy_version,
            candidates: workload
                .candidates
                .into_iter()
                .map(candidate_wire)
                .collect(),
            policy_active,
            policy_current: workload.policy_current,
            explanation: workload.explanation,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn preview_case_routing(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PreviewCaseRoutingRequest>,
    ) -> ServiceResult<wire::PreviewCaseRoutingResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let db = self.0.d1()?;
        let preview = owner::preview(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|error| self.read_error(error))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"))?;
        let policy_configured = preview.policy.is_some();
        let policy_active = preview.policy.as_ref().is_some_and(|policy| policy.active);
        RpcResponse::ok(wire::PreviewCaseRoutingResponse {
            case: case_wire(preview.case).into(),
            policy: preview.policy.map(policy_wire).into(),
            policy_configured,
            candidates: preview.candidates.into_iter().map(candidate_wire).collect(),
            selected_member_email: preview.selected_member_email,
            explanation: preview.explanation,
            policy_active,
            policy_current: preview.policy_current,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn dispatch_case_routing(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::DispatchCaseRoutingRequest>,
    ) -> ServiceResult<wire::DispatchCaseRoutingResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (key, expected_case_version) =
            wire_precondition(input.precondition.as_option(), false)?;
        let expected_case_version = expected_case_version.unwrap_or_default();
        let db = self.0.d1()?;
        let saved = self.write(
            "DispatchCaseRouting",
            owner::dispatch(
                &self.context(&db, &key),
                &input.case_id,
                expected_case_version,
                input.expected_policy_version,
            )
            .await,
        )?;
        let receipt = self.case_receipt("DispatchCaseRouting", &saved.case);
        RpcResponse::ok(wire::DispatchCaseRoutingResponse {
            case: case_wire(saved.case.record).into(),
            decision: decision_wire(saved.decision).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_routing_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseRoutingHistoryRequest>,
    ) -> ServiceResult<wire::ListCaseRoutingHistoryResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let after = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|value| *value > 0)
                .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_ROUTING_CURSOR_INVALID"))?
        };
        let db = self.0.d1()?;
        let (decisions, next) =
            owner::list_history(&db, &self.0.tenant, &input.case_id, after, size)
                .await
                .map_err(|error| self.read_error(error))?;
        RpcResponse::ok(wire::ListCaseRoutingHistoryResponse {
            decisions: decisions.into_iter().map(decision_wire).collect(),
            page_info: page_info(next).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_routing_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetRoutingReceiptRequest>,
    ) -> ServiceResult<wire::GetRoutingReceiptResponse> {
        let input = req.to_owned_message();
        let key = receipt_key(Some(&input.idempotency_key))?
            .ok_or_else(|| ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED"))?;
        let db = self.0.d1()?;
        let (resource_kind, resource_id, version, original_request_id) =
            owner::routing_evidence(&db, &self.0.tenant, key)
                .await
                .map_err(|error| self.read_error(error))?
                .ok_or_else(|| ConnectError::not_found("SUPPORT_ROUTING_RECEIPT_NOT_FOUND"))?;
        RpcResponse::ok(wire::GetRoutingReceiptResponse {
            resource_kind,
            resource_id,
            resource_version: version,
            confirmed_mutation: Some(core_v2::MutationCommitEvidence {
                request_id: self.0.request_id.clone(),
                resource_version: version,
                original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
