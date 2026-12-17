//! One generated Connect service for ORIGINAL crm.activities automation.
//! Policy and tenant come only from the central signed-Access router.
//! One typed rule service for Deal/Task scheduled sources and retained signed
//! manual Interaction→Task execution.
use super::*;
use crate::activity_automation as automation;
use crm_activities::automation::{
    ConditionField, ConditionGroup, ConditionGroupSource, ConditionOperator, ConditionOutcome,
    ConditionPredicate, ConditionTaskAction, ConditionTaskPriority, RuleConditions,
};

impl auto_wire::AutomationService for AutomationV2Service {
    #[worker::send]
    async fn preview_automation_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::PreviewAutomationDraftRequest>,
    ) -> ServiceResult<auto_wire::PreviewAutomationDraftResponse> {
        let input = req.to_owned_message();
        let candidate = input
            .candidate
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("AUTOMATION_DRAFT_REQUIRED"))?;
        if candidate.precondition.as_option().is_some() {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_DRAFT_PRECONDITION_NOT_ALLOWED",
            ));
        }
        let (candidate, current) = automation::preview_draft(
            &self.d1()?,
            &self.actor,
            Self::rule_input(candidate.clone())?,
            input.base_version,
        )
        .await?;
        automation::verify_definition_digest(&candidate, &input.expected_definition_digest)?;
        RpcResponse::ok(auto_wire::PreviewAutomationDraftResponse {
            candidate: Some(Self::rule(&candidate)?).into(),
            current: current.as_ref().map(Self::rule).transpose()?.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_automation_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::SaveAutomationDraftRequest>,
    ) -> ServiceResult<auto_wire::SaveAutomationDraftResponse> {
        let input = req.to_owned_message();
        let candidate = input
            .candidate
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("AUTOMATION_DRAFT_REQUIRED"))?;
        if candidate.precondition.as_option().is_some() {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_DRAFT_PRECONDITION_NOT_ALLOWED",
            ));
        }
        let create = input
            .precondition
            .as_option()
            .and_then(|p| p.expected_version)
            .is_none();
        let (key, expected) = wire_precondition(input.precondition.as_option(), create)?;
        let (saved, replayed) = automation::save_draft(
            &self.d1()?,
            &self.actor,
            Self::rule_input(candidate.clone())?,
            automation::DraftSaveGuard {
                base: input.base_version,
                expected,
                definition_digest: &input.expected_definition_digest,
            },
            &key,
            &self.request_id,
        )
        .await?;
        RpcResponse::ok(auto_wire::SaveAutomationDraftResponse {
            draft: Some(Self::draft_wire(&saved)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.draft_version,
                replayed,
                original_request_id: Some(saved.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_automation_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::GetAutomationDraftRequest>,
    ) -> ServiceResult<auto_wire::GetAutomationDraftResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let tenant = &self.actor.tenant;
        let draft = automation::get_draft(&db, tenant, &input.rule_id, input.draft_version)
            .await?
            .ok_or_else(|| ConnectError::not_found("AUTOMATION_DRAFT_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => automation::draft_receipt(&db, tenant, key)
                .await
                .map_err(|_| ConnectError::unavailable("AUTOMATION_DRAFT_RECEIPT_READ_FAILED"))?
                .filter(|saved| saved.rule_id == input.rule_id)
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.request_id,
                    resource_version: saved.draft_version,
                    ..Default::default()
                }),
        };
        RpcResponse::ok(auto_wire::GetAutomationDraftResponse {
            draft: Some(Self::draft_wire(&draft)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_automation_drafts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::ListAutomationDraftsRequest>,
    ) -> ServiceResult<auto_wire::ListAutomationDraftsResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = input.page.page_token.as_str();
        if !after.is_empty() {
            automation::rule_id(after)?;
        }
        use auto_wire::AutomationDraftBaseState as State;
        use automation::DraftBaseFilter as Filter;
        let base_state = match input.base_state {
            buffa::EnumValue::Known(State::AUTOMATION_DRAFT_BASE_STATE_UNSPECIFIED) => Filter::All,
            buffa::EnumValue::Known(State::AUTOMATION_DRAFT_BASE_STATE_CURRENT) => Filter::Current,
            buffa::EnumValue::Known(State::AUTOMATION_DRAFT_BASE_STATE_STALE) => Filter::Stale,
            buffa::EnumValue::Known(State::AUTOMATION_DRAFT_BASE_STATE_ARCHIVED) => {
                Filter::Archived
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_DRAFT_FILTER_INVALID",
                ));
            }
        };
        let search = input.search.as_str();
        if search.chars().count() > 200 || search.chars().any(char::is_control) {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_DRAFT_SEARCH_INVALID",
            ));
        }
        let mut rows = automation::list_drafts(
            &self.d1()?,
            &self.actor.tenant,
            after,
            size + 1,
            base_state,
            search,
        )
        .await?;
        let next = if rows.len() > size as usize {
            rows.truncate(size as usize);
            rows.last()
                .map(|row| row.rule_id.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        RpcResponse::ok(auto_wire::ListAutomationDraftsResponse {
            drafts: rows
                .iter()
                .map(Self::draft_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_automation_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::PublishAutomationDraftRequest>,
    ) -> ServiceResult<auto_wire::PublishAutomationDraftResponse> {
        let input = req.to_owned_message();
        let create = input
            .precondition
            .as_option()
            .and_then(|p| p.expected_version)
            .is_none();
        let (key, expected) = wire_precondition(input.precondition.as_option(), create)?;
        let db = self.d1()?;
        let draft = automation::get_draft(
            &db,
            &self.actor.tenant,
            &input.rule_id,
            Some(input.draft_version),
        )
        .await?
        .ok_or_else(|| ConnectError::not_found("AUTOMATION_DRAFT_NOT_FOUND"))?;
        if expected.unwrap_or(0) != draft.base_version {
            return Err(ConnectError::aborted(
                "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT",
            ));
        }
        let candidate = draft.candidate()?;
        automation::verify_definition_digest(&candidate, &input.expected_definition_digest)?;
        let saved = automation::put(
            &db,
            &self.actor,
            automation::wire_input(&candidate),
            &key,
            expected,
            &self.request_id,
            Some(draft.draft_version),
        )
        .await?;
        RpcResponse::ok(auto_wire::PublishAutomationDraftResponse {
            rule: Some(Self::rule(&saved.rule)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.rule.version,
                replayed: saved.replayed,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn simulate_automation_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::SimulateAutomationRuleRequest>,
    ) -> ServiceResult<auto_wire::SimulateAutomationRuleResponse> {
        let input = req.to_owned_message();
        use crm_activities::automation::{
            AssignmentChangeFacts, AutomationSource, HealthChangeFacts, ImportResultFacts,
        };
        let supplied = [
            !input.interaction_id.is_empty(),
            input.deal.as_option().is_some(),
            input.case_assignment.as_option().is_some(),
            input.task_assignment.as_option().is_some(),
            input.health.as_option().is_some(),
            input.import_result.as_option().is_some(),
            input.schedule_occurrence_millis.is_some(),
            !input.overdue_task_id.is_empty(),
        ];
        if supplied.into_iter().filter(|present| *present).count() != 1 {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_SIMULATION_SOURCE_REQUIRED",
            ));
        }
        fn assignment_facts(
            value: &auto_wire::AutomationSimulationAssignment,
        ) -> AssignmentChangeFacts<'_> {
            AssignmentChangeFacts {
                previous: value.previous_assignment.as_deref(),
                current: value.current_assignment.as_deref(),
                previous_assignee: value.previous_assignee.as_deref(),
                current_assignee: value.current_assignee.as_deref(),
                previous_team: value.previous_team.as_deref(),
                current_team: value.current_team.as_deref(),
            }
        }
        let source = if !input.interaction_id.is_empty() {
            automation::PreviewSource::Interaction(&input.interaction_id)
        } else if let Some(deal) = input.deal.as_option() {
            match deal.change.as_option() {
                None => automation::PreviewSource::DealCreated {
                    deal_id: &deal.deal_id,
                    account_id: &deal.account_id,
                    source_version: deal.source_version,
                },
                Some(change) => automation::PreviewSource::DealChanged {
                    deal_id: &deal.deal_id,
                    account_id: &deal.account_id,
                    source_version: deal.source_version,
                    facts: crm_activities::automation::DealChangeFacts {
                        action: &change.action,
                        previous_stage_id: change.previous_stage_id.as_deref(),
                        stage_id: &change.stage_id,
                        previous_status: change.previous_status.as_deref(),
                        status: &change.status,
                    },
                },
            }
        } else if let Some(value) = input.case_assignment.as_option() {
            automation::PreviewSource::Synthetic(AutomationSource::CaseAssignmentChanged {
                case_id: &value.record_id,
                account_id: &value.account_id,
                source_version: value.source_version,
                facts: assignment_facts(value),
            })
        } else if let Some(value) = input.task_assignment.as_option() {
            automation::PreviewSource::Synthetic(AutomationSource::TaskAssignmentChanged {
                task_id: &value.record_id,
                account_id: &value.account_id,
                source_version: value.source_version,
                facts: assignment_facts(value),
            })
        } else if let Some(value) = input.health.as_option() {
            automation::PreviewSource::Synthetic(AutomationSource::HealthThresholdCrossed {
                snapshot_id: &value.snapshot_id,
                account_id: &value.account_id,
                source_version: 1,
                facts: HealthChangeFacts {
                    previous_band: &value.previous_band,
                    current_band: &value.current_band,
                    previous_score: value.previous_score,
                    current_score: value.current_score,
                },
            })
        } else if let Some(value) = input.import_result.as_option() {
            automation::PreviewSource::Import {
                job_id: &value.job_id,
                source_version: value.source_version,
                facts: ImportResultFacts {
                    outcome: &value.outcome,
                    total_rows: value.total_rows,
                    succeeded_rows: value.succeeded_rows,
                    invalid_rows: value.invalid_rows,
                    checkpoint: value.checkpoint,
                },
            }
        } else if let Some(value) = input.schedule_occurrence_millis {
            automation::PreviewSource::Schedule(value)
        } else {
            automation::PreviewSource::Overdue(&input.overdue_task_id)
        };
        let mut draft = if let Some(draft) = input.draft.as_option() {
            if self.actor.role != "admin" || self.actor.scope_grant_id.is_some() {
                return Err(ConnectError::permission_denied(
                    "AUTOMATION_DRAFT_ADMIN_REQUIRED",
                ));
            }
            if draft.precondition.as_option().is_some() {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_DRAFT_PRECONDITION_NOT_ALLOWED",
                ));
            }
            Some(Self::rule_input(draft.clone())?)
        } else {
            None
        };
        if !input.hypothetical_actions.is_empty() && draft.is_none() {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_HYPOTHETICAL_GRAPH_DRAFT_REQUIRED",
            ));
        }
        let mut hypothetical_actions = Self::task_nodes(&input.hypothetical_actions)?;
        if let Some(candidate) = &mut draft {
            let saved = automation::draft_actions(&candidate.draft_actions_json)?;
            if !saved.is_empty() {
                if !hypothetical_actions.is_empty() {
                    return Err(ConnectError::invalid_argument(
                        "AUTOMATION_HYPOTHETICAL_GRAPH_CONFLICT",
                    ));
                }
                hypothetical_actions = saved;
            }
            hypothetical_actions =
                automation::normalize_task_nodes(&hypothetical_actions, candidate)?;
            // Validate transient nodes through the same read-only draft dependency
            // checks as saved nodes. This candidate is never published here.
            if !hypothetical_actions.is_empty() {
                candidate.draft_actions_json = serde_json::to_string(&hypothetical_actions)
                    .map_err(|_| ConnectError::internal("AUTOMATION_DRAFT_ENCODING_FAILED"))?;
            }
        }
        let mut preview = automation::simulate(
            &self.d1()?,
            &self.actor,
            &input.rule_id,
            input.version,
            source,
            draft,
        )
        .await?;
        if !preview.draft {
            hypothetical_actions = automation::draft_actions(&preview.rule.draft_actions_json)?;
        }
        if let Some(plan) = &mut preview.plan {
            automation::bind_sla_policy(
                &self.d1()?,
                &self.actor.tenant,
                plan,
                &mut hypothetical_actions,
            )
            .await?;
        }
        use auto_wire::AutomationSimulationEligibility as Eligibility;
        let eligibility = if !preview.rule.enabled {
            Eligibility::AUTOMATION_SIMULATION_ELIGIBILITY_RULE_DISABLED
        } else if preview.plan.is_some() {
            Eligibility::AUTOMATION_SIMULATION_ELIGIBILITY_ELIGIBLE
        } else {
            Eligibility::AUTOMATION_SIMULATION_ELIGIBILITY_SOURCE_INELIGIBLE
        };
        use auto_wire::AutomationConditionOutcome as Outcome;
        let outcome = |value: ConditionOutcome| match value {
            ConditionOutcome::Matched => Outcome::AUTOMATION_CONDITION_OUTCOME_MATCHED,
            ConditionOutcome::False => Outcome::AUTOMATION_CONDITION_OUTCOME_FALSE,
            ConditionOutcome::Unknown => Outcome::AUTOMATION_CONDITION_OUTCOME_UNKNOWN,
        };
        let action_planned = preview
            .plan
            .as_ref()
            .is_some_and(|plan| plan.condition_outcome == ConditionOutcome::Matched);
        let attempt_limit = match preview.rule.retry_attempt_limit {
            0 => 5,
            attempts => attempts,
        };
        let retry_delay_seconds = match preview.rule.retry_delay_seconds {
            0 => 5,
            seconds => seconds,
        };
        let mut response = auto_wire::SimulateAutomationRuleResponse {
            rule_id: preview.rule.rule_id,
            version: preview.version,
            draft: preview.draft,
            synthetic: preview.synthetic,
            eligibility: eligibility.into(),
            action_planned,
            current_revision: preview.current_revision,
            publisher_authorized: preview.publisher_authorized,
            assignee_active: preview.assignee_active,
            approvers_active: preview.approvers_active,
            ..Default::default()
        };
        if let Some(plan) = preview.plan {
            if !hypothetical_actions.is_empty() {
                let mut effects = plan
                    .plan_effects(!preview.rule.omit_primary_task, &hypothetical_actions)
                    .map_err(|error| ConnectError::invalid_argument(error.code))?;
                automation::bind_project_template_effects(
                    &self.d1()?,
                    &self.actor.tenant,
                    &mut effects,
                )
                .await?;
                response.hypothetical_effects = effects
                    .into_iter()
                    .map(|effect| {
                        use crm_activities::TaskPriority;
                        use task_wire::TaskPriority as Wire;
                        auto_wire::AutomationSimulationTaskEffect {
                            key: effect.key,
                            task_id: effect.task_id.as_str().to_owned(),
                            depends_on_task_ids: effect
                                .depends_on
                                .iter()
                                .map(|id| id.as_str().to_owned())
                                .collect(),
                            subject: effect.subject,
                            advance_stage: effect
                                .advance_stage
                                .as_ref()
                                .map(Self::advance_stage_wire)
                                .into(),
                            change_cadence: effect
                                .change_cadence
                                .as_ref()
                                .map(Self::change_cadence_wire)
                                .into(),
                            create_document: effect
                                .create_document
                                .as_ref()
                                .map(Self::create_document_wire)
                                .into(),
                            queue_purpose_contact: effect
                                .queue_purpose_contact
                                .as_ref()
                                .map(Self::queue_purpose_contact_wire)
                                .into(),
                            publish_outbound: effect
                                .publish_outbound
                                .as_ref()
                                .map(Self::publish_outbound_wire)
                                .into(),
                            send_web_chat: effect
                                .send_web_chat
                                .as_ref()
                                .map(Self::send_web_chat_wire)
                                .into(),
                            change_document: effect
                                .change_document
                                .as_ref()
                                .map(Self::change_document_wire)
                                .into(),
                            enroll_cadence: effect
                                .enroll_cadence
                                .as_ref()
                                .map(Self::enroll_cadence_wire)
                                .into(),
                            escalate_sla: effect
                                .escalate_sla
                                .as_ref()
                                .map(Self::escalate_sla_wire)
                                .into(),
                            approve_quote: effect
                                .approve_quote
                                .as_ref()
                                .map(Self::approve_quote_wire)
                                .into(),
                            create_order: effect
                                .create_order
                                .as_ref()
                                .map(Self::create_order_wire)
                                .into(),
                            apply_project_template: effect
                                .apply_project_template
                                .as_ref()
                                .map(Self::planned_project_template_wire)
                                .into(),
                            description_patch: effect.description_patch,
                            clear_due: effect.clear_due,
                            wait_for_completion: effect.wait_for_completion,
                            completion_join_any: effect.completion_join_any,
                            start_after_seconds: effect.start_after_seconds.unwrap_or_default(),
                            kind: Self::action_kind_wire(effect.kind).into(),
                            resource_id: effect.resource_id.as_str().to_owned(),
                            expected_resource_version: effect.expected_resource_version,
                            capability_version: effect.kind.capability_version(),
                            capability_method: effect.kind.capability_method().to_owned(),
                            assignee_email: match &effect.target {
                                crm_activities::TaskOwner::Actor(actor) => {
                                    actor.as_str().to_owned()
                                }
                                crm_activities::TaskOwner::Team(_) => String::new(),
                            },
                            owner_team_id: match &effect.target {
                                crm_activities::TaskOwner::Team(team) => team.as_str().to_owned(),
                                crm_activities::TaskOwner::Actor(_) => String::new(),
                            },
                            priority: match effect.priority {
                                TaskPriority::Low => Wire::TASK_PRIORITY_LOW,
                                TaskPriority::Normal => Wire::TASK_PRIORITY_NORMAL,
                                TaskPriority::High => Wire::TASK_PRIORITY_HIGH,
                                TaskPriority::Urgent => Wire::TASK_PRIORITY_URGENT,
                            }
                            .into(),
                            due_after_seconds: effect.due_after_seconds.unwrap_or_default(),
                            reminder_after_seconds: if matches!(
                                effect.kind,
                                automation::ActionKind::UpdateTask
                                    | automation::ActionKind::CompleteTask
                                    | automation::ActionKind::AdvanceStage
                                    | automation::ActionKind::EnrollCadence
                                    | automation::ActionKind::ChangeCadence
                                    | automation::ActionKind::CreateDocument
                                    | automation::ActionKind::QueuePurposeContact
                                    | automation::ActionKind::PublishOutbound
                                    | automation::ActionKind::SendWebChat
                                    | automation::ActionKind::IssueDocument
                                    | automation::ActionKind::CancelDocumentDraft
                                    | automation::ActionKind::VoidDocument
                                    | automation::ActionKind::EscalateSla
                                    | automation::ActionKind::ApplyProjectTemplate
                                    | automation::ActionKind::ApproveQuote
                                    | automation::ActionKind::CreateOrder
                            ) {
                                0
                            } else {
                                effect
                                    .reminder_after_seconds
                                    .unwrap_or(preview.rule.reminder_after_seconds)
                            },
                            retry_delay_seconds: effect
                                .retry_delay_seconds
                                .unwrap_or(retry_delay_seconds),
                            attempt_limit: effect
                                .retry_attempt_limit
                                .unwrap_or(attempt_limit)
                                .min(attempt_limit),
                            approval_required: preview.rule.approval_mode != "none"
                                || effect.approval_policy.is_some(),
                            action_approval_policy: effect
                                .approval_policy
                                .as_ref()
                                .map(Self::node_approval_wire)
                                .into(),
                            ..Default::default()
                        }
                    })
                    .collect();
            }
            response.condition_outcome = outcome(plan.condition_outcome).into();
            response.condition_evidence = plan
                .condition_evidence
                .into_iter()
                .map(|group| auto_wire::AutomationConditionGroupEvidence {
                    predicate_outcomes: group
                        .into_iter()
                        .map(|value| outcome(value).into())
                        .collect(),
                    ..Default::default()
                })
                .collect();
            response.task_id = plan.task_id.as_str().to_owned();
            if action_planned {
                response.task_subject = plan.subject;
                response.task_priority = match plan.priority {
                    crm_activities::TaskPriority::Low => task_wire::TaskPriority::TASK_PRIORITY_LOW,
                    crm_activities::TaskPriority::Normal => {
                        task_wire::TaskPriority::TASK_PRIORITY_NORMAL
                    }
                    crm_activities::TaskPriority::High => {
                        task_wire::TaskPriority::TASK_PRIORITY_HIGH
                    }
                    crm_activities::TaskPriority::Urgent => {
                        task_wire::TaskPriority::TASK_PRIORITY_URGENT
                    }
                }
                .into();
                response.assignee_email = preview.rule.assignee_email;
                response.owner_team_id = preview.rule.owner_team_id;
                response.due_after_seconds = plan.due_after_seconds.unwrap_or_default();
                response.reminder_after_seconds = preview.rule.reminder_after_seconds;
                response.wait_after_seconds = preview.rule.wait_after_seconds;
                response.approval_required = preview.rule.approval_mode != "none"
                    || response
                        .hypothetical_effects
                        .iter()
                        .any(|effect| effect.approval_required);
            }
        }
        RpcResponse::ok(response)
    }

    #[worker::send]
    async fn put_automation_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::PutAutomationRuleRequest>,
    ) -> ServiceResult<auto_wire::PutAutomationRuleResponse> {
        let input = req.to_owned_message();
        let create = input
            .precondition
            .as_option()
            .and_then(|p| p.expected_version)
            .is_none();
        let (key, expected) = wire_precondition(input.precondition.as_option(), create)?;
        let row = Self::rule_input(input)?;
        let saved = automation::put(
            &self.d1()?,
            &self.actor,
            row,
            &key,
            expected,
            &self.request_id,
            None,
        )
        .await?;
        RpcResponse::ok(auto_wire::PutAutomationRuleResponse {
            rule: Some(Self::rule(&saved.rule)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.rule.version,
                replayed: saved.replayed,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn decide_automation_approval(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::DecideAutomationApprovalRequest>,
    ) -> ServiceResult<auto_wire::DecideAutomationApprovalResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        use auto_wire::AutomationApprovalDecision as Decision;
        let decision = match input.decision {
            buffa::EnumValue::Known(Decision::AUTOMATION_APPROVAL_DECISION_APPROVE) => "approve",
            buffa::EnumValue::Known(Decision::AUTOMATION_APPROVAL_DECISION_REJECT) => "reject",
            buffa::EnumValue::Known(Decision::AUTOMATION_APPROVAL_DECISION_DELEGATE) => "delegate",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_APPROVAL_DECISION_INVALID",
                ));
            }
        };
        use auto_wire::AutomationTrigger as Trigger;
        let source_type = match input.source_type {
            buffa::EnumValue::Known(
                Trigger::AUTOMATION_TRIGGER_UNSPECIFIED | Trigger::AUTOMATION_TRIGGER_DEAL_CREATED,
            ) => "deal_created",
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_DEAL_CHANGED) => "deal_changed",
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_CASE_ASSIGNMENT_CHANGED) => {
                "case_assignment_changed"
            }
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_HEALTH_THRESHOLD_CROSSED) => {
                "health_threshold_crossed"
            }
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_TASK_ASSIGNMENT_CHANGED) => {
                "task_assignment_changed"
            }
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_TASK_OVERDUE) => "task_overdue",
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_INTERACTION_CREATED) => {
                "interaction_created"
            }
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_SCHEDULE_DUE) => "schedule_due",
            buffa::EnumValue::Known(Trigger::AUTOMATION_TRIGGER_IMPORT_FINISHED) => {
                "import_finished"
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_APPROVAL_SOURCE_INVALID",
                ));
            }
        };
        let saved = automation::decide_approval(
            &self.d1()?,
            &self.actor,
            automation::ApprovalDecisionInput {
                rule_id: &input.rule_id,
                rule_version: input.rule_version,
                source_type,
                source_id: &input.source_id,
                task_id: &input.expected_task_id,
                decision,
                delegate_email: &input.delegate_email,
            },
            &key,
            &self.request_id,
        )
        .await?;
        RpcResponse::ok(auto_wire::DecideAutomationApprovalResponse {
            run: Some(Self::run(&saved.run)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: Some(saved.decision.request_id.clone()),
                ..Default::default()
            })
            .into(),
            evidence: Some(Self::approval_evidence(&saved.decision)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_automation_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::GetAutomationRuleRequest>,
    ) -> ServiceResult<auto_wire::GetAutomationRuleResponse> {
        let input = req.to_owned_message();
        let id = automation::rule_id(&input.rule_id)?;
        let db = self.d1()?;
        if input.version.is_some() && input.receipt_idempotency_key.is_some() {
            return Err(ConnectError::invalid_argument(
                "ACTIVITIES_AUTOMATION_HISTORICAL_RECEIPT_LOOKUP_INVALID",
            ));
        }
        let rule = match input.version {
            Some(version) => {
                automation::get_version(&db, &self.actor.tenant, id.as_str(), version).await?
            }
            None => automation::get(&db, &self.actor.tenant, id.as_str()).await?,
        }
        .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RULE_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let stored =
                    crud_receipt(&db, &self.actor.tenant, key, CrudReceiptOwner::Automation)
                        .await
                        .map_err(|_| ConnectError::unavailable("AUTOMATION_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(stored, id.as_str(), &self.request_id, |state| {
                    let saved: automation::RuleRow = serde_json::from_str(state).map_err(|_| {
                        worker::Error::RustError("Automation receipt invalid".into())
                    })?;
                    Ok((saved.rule_id, saved.version))
                })
                .map_err(|_| ConnectError::unavailable("AUTOMATION_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(auto_wire::GetAutomationRuleResponse {
            rule: Some(Self::rule(&rule)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_automation_rules(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::ListAutomationRulesRequest>,
    ) -> ServiceResult<auto_wire::ListAutomationRulesResponse> {
        let input = req.to_owned_message();
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = input.page.page_token.as_str();
        if !after.is_empty() {
            automation::rule_id(after)?;
        }
        use auto_wire::AutomationRuleLifecycle as Lifecycle;
        use automation::RuleLifecycleFilter as Filter;
        let lifecycle = match input.lifecycle {
            buffa::EnumValue::Known(Lifecycle::AUTOMATION_RULE_LIFECYCLE_UNSPECIFIED) => {
                Filter::All
            }
            buffa::EnumValue::Known(Lifecycle::AUTOMATION_RULE_LIFECYCLE_ACTIVE) => Filter::Active,
            buffa::EnumValue::Known(Lifecycle::AUTOMATION_RULE_LIFECYCLE_DISABLED) => {
                Filter::Disabled
            }
            buffa::EnumValue::Known(Lifecycle::AUTOMATION_RULE_LIFECYCLE_RETIRED) => {
                Filter::Retired
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_RULE_FILTER_INVALID",
                ));
            }
        };
        let search = input.search.as_str();
        if search.chars().count() > 200 || search.chars().any(char::is_control) {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_RULE_SEARCH_INVALID",
            ));
        }
        let mut rows = automation::list_rules(
            &self.d1()?,
            &self.actor.tenant,
            after,
            size + 1,
            lifecycle,
            search.trim(),
        )
        .await?;
        let next = if rows.len() > size as usize {
            rows.truncate(size as usize);
            rows.last()
                .map(|row| row.rule_id.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let rules = rows
            .iter()
            .map(Self::rule)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(auto_wire::ListAutomationRulesResponse {
            rules,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn run_interaction_automation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::RunInteractionAutomationRequest>,
    ) -> ServiceResult<auto_wire::RunInteractionAutomationResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = automation::execute_interaction(
            &self.d1()?,
            &self.actor,
            &input.rule_id,
            &input.interaction_id,
            input.expected_rule_version,
            &key,
            &self.request_id,
        )
        .await?;
        RpcResponse::ok(auto_wire::RunInteractionAutomationResponse {
            run: Some(Self::run(&saved.run)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn recover_automation_action(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::RecoverAutomationActionRequest>,
    ) -> ServiceResult<auto_wire::RecoverAutomationActionResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (source_type, source_id) =
            Self::source_identity(input.source_type, &input.source_id, "")?;
        let saved = automation::recover_action(
            &self.d1()?,
            &self.actor,
            automation::RunIdentity {
                rule_id: &input.rule_id,
                source_type: &source_type,
                source_id: &source_id,
                rule_version: input.expected_rule_version,
            },
            &input.expected_task_id,
            &input.reason,
            &key,
            &self.request_id,
        )
        .await?;
        RpcResponse::ok(auto_wire::RecoverAutomationActionResponse {
            run: Some(Self::run(&saved.run)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn cancel_automation_run(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::CancelAutomationRunRequest>,
    ) -> ServiceResult<auto_wire::CancelAutomationRunResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let (source_type, source_id) =
            Self::source_identity(input.source_type, &input.source_id, &input.interaction_id)?;
        let saved = automation::cancel(
            &self.d1()?,
            &self.actor,
            automation::RunIdentity {
                rule_id: &input.rule_id,
                source_type: &source_type,
                source_id: &source_id,
                rule_version: input.expected_rule_version,
            },
            &key,
            &self.request_id,
        )
        .await?;
        RpcResponse::ok(auto_wire::CancelAutomationRunResponse {
            run: Some(Self::run(&saved.run)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_automation_run(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::GetAutomationRunRequest>,
    ) -> ServiceResult<auto_wire::GetAutomationRunResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let (source_type, source_id) =
            Self::source_identity(input.source_type, &input.source_id, &input.interaction_id)?;
        let run = automation::get_run(
            &db,
            &self.actor,
            &input.rule_id,
            &source_type,
            &source_id,
            input.expected_rule_version,
        )
        .await?
        .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RUN_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => automation::confirmed_request(&db, &self.actor.tenant, &run, key)
                .await?
                .map(|original_request_id| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id,
                    resource_version: 1,
                    ..Default::default()
                }),
        };
        let confirmed_approval = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => automation::confirmed_approval(&db, &self.actor.tenant, &run, key)
                .await?
                .as_ref()
                .map(Self::approval_evidence)
                .transpose()?,
        };
        RpcResponse::ok(auto_wire::GetAutomationRunResponse {
            run: Some(Self::run(&run)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            confirmed_approval: confirmed_approval.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_automation_runs(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, auto_wire::ListAutomationRunsRequest>,
    ) -> ServiceResult<auto_wire::ListAutomationRunsResponse> {
        let input = req.to_owned_message();
        if !input.rule_id.is_empty() {
            automation::rule_id(&input.rule_id)?;
        }
        let after = if input.page.page_token.is_empty() {
            0
        } else {
            input
                .page
                .page_token
                .parse::<i64>()
                .map_err(|_| ConnectError::invalid_argument("INVALID_AUTOMATION_CURSOR"))?
        };
        if after < 0 {
            return Err(ConnectError::invalid_argument("INVALID_AUTOMATION_CURSOR"));
        }
        let size = if input.page.page_size == 0 {
            25
        } else {
            input.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if input.rule_version.is_some_and(|version| {
            input.rule_id.is_empty() || !(1..=9_007_199_254_740_991).contains(&version)
        }) {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_RUN_FILTER_VERSION_INVALID",
            ));
        }
        use auto_wire::AutomationRunStatus as Status;
        let status = match input.status {
            buffa::EnumValue::Known(Status::AUTOMATION_RUN_STATUS_UNSPECIFIED) => "",
            buffa::EnumValue::Known(Status::AUTOMATION_RUN_STATUS_PENDING) => "pending",
            buffa::EnumValue::Known(Status::AUTOMATION_RUN_STATUS_COMMITTED) => "committed",
            buffa::EnumValue::Known(Status::AUTOMATION_RUN_STATUS_CANCELLED) => "cancelled",
            buffa::EnumValue::Known(Status::AUTOMATION_RUN_STATUS_NO_ACTION) => "no_action",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_RUN_FILTER_STATUS_INVALID",
                ));
            }
        };
        if input.lookup_id.len() > 200
            || input.lookup_id.trim() != input.lookup_id
            || input.lookup_id.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_RUN_LOOKUP_ID_INVALID",
            ));
        }
        if input.needs_reconciliation && input.stopped_failures_only {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_RECOVERY_FILTER_CONFLICT",
            ));
        }
        let period = match (
            input.created_from_unix_millis,
            input.created_before_unix_millis,
        ) {
            (None, None) => None,
            (Some(from), Some(before))
                if from >= 0 && before > from && before <= 9_007_199_254_740_991 =>
            {
                Some((from, before))
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "AUTOMATION_RUN_PERIOD_INVALID",
                ));
            }
        };
        if input.include_summary
            && input.rule_id.is_empty()
            && !period.is_some_and(|(from, before)| before - from <= 31 * 86_400_000)
        {
            return Err(ConnectError::invalid_argument(
                "AUTOMATION_SUMMARY_RULE_OR_PERIOD_REQUIRED",
            ));
        }
        let db = self.d1()?;
        let criteria = automation::RunFilter {
            rule_id: &input.rule_id,
            rule_version: input.rule_version,
            created_from: input.created_from_unix_millis,
            created_before: input.created_before_unix_millis,
            status,
            with_history_errors: input.with_history_errors,
            lookup_id: &input.lookup_id,
            needs_reconciliation: input.needs_reconciliation,
            stopped_failures_only: input.stopped_failures_only,
            with_unknown_admissions: input.with_unknown_admissions,
            awaiting_my_approval: input.awaiting_my_approval,
        };
        let mut rows = automation::list_runs(&db, &self.actor, &criteria, after, size + 1).await?;
        let next = if rows.len() > size as usize {
            rows.truncate(size as usize);
            rows.last()
                .map(|run| run.seq.to_string())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let runs = rows
            .iter()
            .map(Self::run)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let summary = if input.include_summary {
            let counts = automation::summarize_runs(&db, &self.actor, &criteria).await?;
            Some(auto_wire::AutomationRunSummary {
                total: counts.total,
                committed: counts.committed,
                cancelled: counts.cancelled,
                no_action: counts.no_action,
                pending: counts.pending,
                attempts: counts.attempts,
                with_current_error: counts.with_current_error,
                history_error_events: counts.history_error_events,
                runs_with_history_errors: counts.runs_with_history_errors,
                committed_after_history_error: counts.committed_after_history_error,
                planned_actions: counts.planned_actions,
                confirmed_actions: counts.confirmed_actions,
                action_attempts: counts.action_attempts,
                action_failure_events: counts.action_failure_events,
                unknown_action_admissions: counts.unknown_action_admissions,
                completion_samples: counts.completion_samples,
                mean_completion_millis: counts.mean_completion_millis,
                max_completion_millis: counts.max_completion_millis,
                oldest_pending_created_at_unix_millis: counts.oldest_pending_created_at_unix_millis,
                ..Default::default()
            })
        } else {
            None
        };
        RpcResponse::ok(auto_wire::ListAutomationRunsResponse {
            runs,
            summary: summary.into(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}

impl AutomationV2Service {
    fn node_approval_policy(
        policy: &auto_wire::AutomationApprovalPolicy,
    ) -> Result<crm_activities::automation_approvals::ActionApprovalPolicy, ConnectError> {
        use auto_wire::AutomationApprovalMode as Mode;
        use crm_activities::automation_approvals::{
            ActionApprovalPolicy, ApprovalMode, ApprovalPolicy,
        };
        let mode = match policy.mode {
            buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_SINGLE) => ApprovalMode::Single,
            buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_SERIAL) => ApprovalMode::Serial,
            buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_PARALLEL) => {
                ApprovalMode::Parallel
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_APPROVAL_POLICY_INVALID",
                ));
            }
        };
        let value = ActionApprovalPolicy {
            policy: ApprovalPolicy {
                mode,
                first_approver: policy.first_approver.clone(),
                second_approver: policy.second_approver.clone(),
                delay_seconds: policy.delay_seconds,
                expiry_seconds: policy.expiry_seconds,
                join_any: policy.join_any,
            },
            escalation_slot: policy.escalation_slot,
            escalation_approver: policy.escalation_approver.clone(),
            escalation_after_seconds: policy.escalation_after_seconds,
        };
        value
            .validate()
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        Ok(value)
    }

    fn node_approval_wire(
        value: &crm_activities::automation_approvals::ActionApprovalPolicy,
    ) -> auto_wire::AutomationApprovalPolicy {
        use auto_wire::AutomationApprovalMode as Mode;
        use crm_activities::automation_approvals::ApprovalMode;
        auto_wire::AutomationApprovalPolicy {
            mode: match value.policy.mode {
                ApprovalMode::None => Mode::AUTOMATION_APPROVAL_MODE_UNSPECIFIED,
                ApprovalMode::Single => Mode::AUTOMATION_APPROVAL_MODE_SINGLE,
                ApprovalMode::Serial => Mode::AUTOMATION_APPROVAL_MODE_SERIAL,
                ApprovalMode::Parallel => Mode::AUTOMATION_APPROVAL_MODE_PARALLEL,
            }
            .into(),
            first_approver: value.policy.first_approver.clone(),
            second_approver: value.policy.second_approver.clone(),
            delay_seconds: value.policy.delay_seconds,
            expiry_seconds: value.policy.expiry_seconds,
            join_any: value.policy.join_any,
            escalation_slot: value.escalation_slot,
            escalation_approver: value.escalation_approver.clone(),
            escalation_after_seconds: value.escalation_after_seconds,
            ..Default::default()
        }
    }

    fn action_kind_wire(kind: automation::ActionKind) -> auto_wire::AutomationActionKind {
        match kind {
            automation::ActionKind::CreateTask => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_TASK
            }
            automation::ActionKind::UpdateTask => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_UPDATE_TASK
            }
            automation::ActionKind::ScheduleReminder => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_SCHEDULE_REMINDER
            }
            automation::ActionKind::CompleteTask => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_COMPLETE_TASK
            }
            automation::ActionKind::AdvanceStage => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ADVANCE_STAGE
            }
            automation::ActionKind::EnrollCadence => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ENROLL_CADENCE
            }
            automation::ActionKind::ChangeCadence => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CHANGE_CADENCE
            }
            automation::ActionKind::CreateDocument => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_DOCUMENT
            }
            automation::ActionKind::QueuePurposeContact => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_QUEUE_PURPOSE_CONTACT
            }
            automation::ActionKind::PublishOutbound => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_PUBLISH_OUTBOUND
            }
            automation::ActionKind::SendWebChat => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_SEND_WEB_CHAT
            }
            automation::ActionKind::IssueDocument => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ISSUE_DOCUMENT
            }
            automation::ActionKind::CancelDocumentDraft => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CANCEL_DOCUMENT_DRAFT
            }
            automation::ActionKind::VoidDocument => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_VOID_DOCUMENT
            }
            automation::ActionKind::CreateOrder => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_ORDER
            }
            automation::ActionKind::ApproveQuote => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_APPROVE_QUOTE
            }
            automation::ActionKind::ApplyProjectTemplate => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_APPLY_PROJECT_TEMPLATE
            }
            automation::ActionKind::EscalateSla => {
                auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ESCALATE_SLA
            }
        }
    }

    fn advance_stage_wire(
        value: &crm_activities::automation::AdvanceStageAction,
    ) -> auto_wire::AutomationAdvanceStage {
        auto_wire::AutomationAdvanceStage {
            pipeline_id: value.pipeline_id.clone(),
            stage_id: value.stage_id.clone(),
            transition_reason_code: value.transition_reason_code.clone(),
            exit_checklist_catalog_version: value.exit_checklist_catalog_version,
            completed_exit_item_ids: value.completed_exit_item_ids.clone(),
            ..Default::default()
        }
    }

    fn enroll_cadence_wire(
        value: &crm_activities::automation::EnrollCadenceAction,
    ) -> auto_wire::AutomationEnrollCadence {
        auto_wire::AutomationEnrollCadence {
            cadence_id: value.cadence_id.clone(),
            cadence_version: value.cadence_version,
            account_id: value.account_id.clone(),
            party_id: value.party_id.clone(),
            contact_point_id: value.contact_point_id.clone(),
            assignee_identity: value.assignee_identity.clone(),
            timezone: value.timezone.clone(),
            risk_playbook: value
                .risk_playbook
                .as_ref()
                .map(|p| auto_wire::AutomationCadenceRiskPlaybook {
                    playbook_id: p.playbook_id.clone(),
                    playbook_version: p.playbook_version,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        }
    }

    fn change_document_wire(
        value: &crm_activities::automation::ChangeDocumentAction,
    ) -> auto_wire::AutomationChangeDocument {
        auto_wire::AutomationChangeDocument {
            account_id: value.account_id.clone(),
            document_id: value.document_id.clone(),
            document_version: value.document_version,
            original_receipt_key: value.original_receipt_key.clone(),
            reason: value.reason.clone(),
            ..Default::default()
        }
    }

    fn queue_purpose_contact_wire(
        value: &crm_activities::automation::QueuePurposeContactAction,
    ) -> auto_wire::AutomationQueuePurposeContact {
        auto_wire::AutomationQueuePurposeContact {
            account_id: value.account_id.clone(),
            party_id: value.party_id.clone(),
            contact_point_id: value.contact_point_id.clone(),
            purpose: value.purpose.clone(),
            subject: value.subject.clone(),
            assignee_identity: value.assignee_identity.clone(),
            assignee_version: value.assignee_version,
            ..Default::default()
        }
    }

    fn publish_outbound_wire(
        value: &crm_activities::automation::PublishOutboundAction,
    ) -> auto_wire::AutomationPublishOutbound {
        auto_wire::AutomationPublishOutbound {
            account_id: value.account_id.clone(),
            source_id: value.source_id.clone(),
            party_id: value.party_id.clone(),
            external_id_sha256: value.external_id_sha256.clone(),
            party_version: value.party_version,
            envelope_sha256: value.envelope_sha256.clone(),
            contract_revision: value.contract_revision,
            ..Default::default()
        }
    }

    fn send_web_chat_wire(
        value: &crm_activities::automation::SendWebChatAction,
    ) -> auto_wire::AutomationSendWebChat {
        auto_wire::AutomationSendWebChat {
            account_id: value.account_id.clone(),
            party_id: value.party_id.clone(),
            contact_point_id: value.contact_point_id.clone(),
            thread_id: value.thread_id.clone(),
            thread_version: value.thread_version,
            source_version: value.source_version,
            grant_version: value.grant_version,
            employee_identity: value.employee_identity.clone(),
            membership_version: value.membership_version,
            template_id: value.template_id.clone(),
            template_version: value.template_version,
            ..Default::default()
        }
    }

    fn create_document_wire(
        value: &crm_activities::automation::CreateDocumentAction,
    ) -> auto_wire::AutomationCreateDocument {
        auto_wire::AutomationCreateDocument {
            account_id: value.account_id.clone(),
            template_id: value.template_id.clone(),
            template_revision: value.template_revision,
            source_id: value.source_id.clone(),
            source_version: value.source_version,
            ..Default::default()
        }
    }

    fn change_cadence_wire(
        value: &crm_activities::automation::ChangeCadenceAction,
    ) -> auto_wire::AutomationChangeCadence {
        use auto_wire::AutomationCadenceChangeCommand as W;
        use crm_activities::automation::CadenceChangeCommand as C;
        auto_wire::AutomationChangeCadence {
            account_id: value.account_id.clone(),
            enrollment_id: value.enrollment_id.clone(),
            enrollment_version: value.enrollment_version,
            command: match value.command {
                C::Pause => W::AUTOMATION_CADENCE_CHANGE_COMMAND_PAUSE,
                C::Resume => W::AUTOMATION_CADENCE_CHANGE_COMMAND_RESUME,
                C::Cancel => W::AUTOMATION_CADENCE_CHANGE_COMMAND_CANCEL,
            }
            .into(),
            ..Default::default()
        }
    }

    fn parse_change_cadence(
        value: &auto_wire::AutomationChangeCadence,
    ) -> std::result::Result<crm_activities::automation::ChangeCadenceAction, ConnectError> {
        use auto_wire::AutomationCadenceChangeCommand as W;
        use crm_activities::automation::CadenceChangeCommand as C;
        let command = match value.command {
            x if x == W::AUTOMATION_CADENCE_CHANGE_COMMAND_PAUSE => C::Pause,
            x if x == W::AUTOMATION_CADENCE_CHANGE_COMMAND_RESUME => C::Resume,
            x if x == W::AUTOMATION_CADENCE_CHANGE_COMMAND_CANCEL => C::Cancel,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_CHANGE_CADENCE_INVALID",
                ));
            }
        };
        Ok(crm_activities::automation::ChangeCadenceAction {
            account_id: value.account_id.clone(),
            enrollment_id: value.enrollment_id.clone(),
            enrollment_version: value.enrollment_version,
            command,
        })
    }

    fn approve_quote_wire(
        value: &crm_activities::automation::ApproveQuoteAction,
    ) -> auto_wire::AutomationApproveQuote {
        auto_wire::AutomationApproveQuote {
            account_id: value.account_id.clone(),
            quote_id: value.quote_id.clone(),
            quote_revision: value.quote_revision,
            quote_version: value.quote_version,
            ..Default::default()
        }
    }

    fn create_order_wire(
        value: &crm_activities::automation::CreateOrderAction,
    ) -> auto_wire::AutomationCreateOrder {
        auto_wire::AutomationCreateOrder {
            account_id: value.account_id.clone(),
            quote_id: value.quote_id.clone(),
            quote_revision: value.quote_revision,
            quote_version: value.quote_version,
            ..Default::default()
        }
    }

    fn project_template_wire(
        value: &crm_activities::automation::ApplyProjectTemplateAction,
    ) -> auto_wire::AutomationApplyProjectTemplate {
        auto_wire::AutomationApplyProjectTemplate {
            account_id: value.account_id.clone(),
            project_id: value.project_id.clone(),
            template_id: value.template_id.clone(),
            template_version: value.template_version,
            ..Default::default()
        }
    }

    fn planned_project_template_wire(
        value: &crm_activities::automation::PlannedProjectTemplate,
    ) -> auto_wire::AutomationPlannedProjectTemplate {
        auto_wire::AutomationPlannedProjectTemplate {
            target: Some(Self::project_template_wire(&value.target)).into(),
            period_key: value.period_key.clone(),
            application_id: value.application_id.clone(),
            ..Default::default()
        }
    }

    fn escalate_sla_wire(
        value: &crm_activities::automation::EscalateSlaAction,
    ) -> auto_wire::AutomationEscalateSla {
        let mut wire = Self::sla_policy_wire(&value.policy());
        wire.policy_scope = false;
        wire.case_id = value.case_id.clone();
        wire.case_version = value.case_version;
        wire.sla_version = value.sla_version;
        wire
    }

    fn sla_definition_wire(
        value: &crm_activities::automation::SlaEscalationDefinition,
    ) -> auto_wire::AutomationEscalateSla {
        use crm_activities::automation::SlaEscalationDefinition;
        match value {
            SlaEscalationDefinition::Exact(action) => Self::escalate_sla_wire(action),
            SlaEscalationDefinition::Policy(policy) => Self::sla_policy_wire(policy),
        }
    }

    fn sla_policy_wire(
        value: &crm_activities::automation::SlaPolicyEscalation,
    ) -> auto_wire::AutomationEscalateSla {
        use crm_activities::automation::{
            SlaEscalationClock as C, SlaEscalationPriority as P, SlaEscalationTarget as T,
        };
        use proto::crm::support::v2::CasePriority as W;
        let (priority, queue_id, assignee_identity) = match &value.target {
            T::Priority(priority) => (
                Some(
                    match priority {
                        P::Low => W::CASE_PRIORITY_LOW,
                        P::Normal => W::CASE_PRIORITY_NORMAL,
                        P::High => W::CASE_PRIORITY_HIGH,
                        P::Urgent => W::CASE_PRIORITY_URGENT,
                    }
                    .into(),
                ),
                None,
                None,
            ),
            T::Queue(queue) => (None, Some(queue.clone()), None),
            T::Assignee(email) => (None, None, Some(email.clone())),
        };
        auto_wire::AutomationEscalateSla {
            account_id: value.account_id.clone(),
            policy_scope: true,
            policy_id: value.policy_id.clone(),
            policy_version: value.policy_version,
            calendar_id: value.calendar_id.clone(),
            calendar_version: value.calendar_version,
            clock: match value.clock {
                C::FirstResponse => {
                    auto_wire::AutomationSlaClock::AUTOMATION_SLA_CLOCK_FIRST_RESPONSE
                }
                C::Resolution => auto_wire::AutomationSlaClock::AUTOMATION_SLA_CLOCK_RESOLUTION,
            }
            .into(),
            priority,
            queue_id,
            assignee_identity,
            reason: value.reason.clone(),
            ..Default::default()
        }
    }

    fn parse_escalate_sla(
        value: &auto_wire::AutomationEscalateSla,
    ) -> Result<crm_activities::automation::SlaEscalationDefinition, ConnectError> {
        use buffa::EnumValue::Known;
        use crm_activities::automation::{
            SlaEscalationClock as C, SlaEscalationDefinition, SlaEscalationPriority as P,
            SlaEscalationTarget as T, SlaPolicyEscalation,
        };
        use proto::crm::support::v2::CasePriority as W;
        let invalid =
            || ConnectError::invalid_argument("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID");
        let target = match (
            value.priority,
            value.queue_id.as_ref(),
            value.assignee_identity.as_ref(),
        ) {
            (Some(Known(priority)), None, None) => T::Priority(match priority {
                W::CASE_PRIORITY_LOW => P::Low,
                W::CASE_PRIORITY_NORMAL => P::Normal,
                W::CASE_PRIORITY_HIGH => P::High,
                W::CASE_PRIORITY_URGENT => P::Urgent,
                _ => return Err(invalid()),
            }),
            (None, Some(queue), None) => T::Queue(queue.clone()),
            (None, None, Some(email)) => T::Assignee(email.clone()),
            _ => return Err(invalid()),
        };
        let clock = match value.clock {
            Known(auto_wire::AutomationSlaClock::AUTOMATION_SLA_CLOCK_FIRST_RESPONSE) => {
                C::FirstResponse
            }
            Known(auto_wire::AutomationSlaClock::AUTOMATION_SLA_CLOCK_RESOLUTION) => C::Resolution,
            _ => return Err(invalid()),
        };
        let policy = SlaPolicyEscalation {
            account_id: value.account_id.clone(),
            policy_id: value.policy_id.clone(),
            policy_version: value.policy_version,
            calendar_id: value.calendar_id.clone(),
            calendar_version: value.calendar_version,
            clock,
            target,
            reason: value.reason.clone(),
        };
        let result = if value.policy_scope {
            if !value.case_id.is_empty() || value.case_version != 0 || value.sla_version != 0 {
                return Err(invalid());
            }
            SlaEscalationDefinition::Policy(policy)
        } else {
            SlaEscalationDefinition::Exact(policy.pin(
                value.case_id.clone(),
                value.case_version,
                value.sla_version,
            ))
        };
        result
            .validate()
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        Ok(result)
    }

    fn task_nodes(
        nodes: &[auto_wire::AutomationSimulationTaskNode],
    ) -> Result<Vec<crm_activities::automation::TaskActionNode>, ConnectError> {
        nodes
            .iter()
            .map(|node| {
                use buffa::EnumValue::Known;
                use crm_activities::automation::ConditionTaskPriority as TaskPriority;
                use task_wire::TaskPriority as Wire;
                let priority = match node.priority {
                    Known(Wire::TASK_PRIORITY_UNSPECIFIED) => None,
                    Known(Wire::TASK_PRIORITY_LOW) => Some(TaskPriority::Low),
                    Known(Wire::TASK_PRIORITY_NORMAL) => Some(TaskPriority::Normal),
                    Known(Wire::TASK_PRIORITY_HIGH) => Some(TaskPriority::High),
                    Known(Wire::TASK_PRIORITY_URGENT) => Some(TaskPriority::Urgent),
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACTIVITIES_AUTOMATION_ACTION_INVALID",
                        ));
                    }
                };
                let kind = match node.kind {
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_UNSPECIFIED
                        | auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_TASK,
                    ) => automation::ActionKind::CreateTask,
                    Known(auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_UPDATE_TASK) => {
                        automation::ActionKind::UpdateTask
                    }
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_SCHEDULE_REMINDER,
                    ) => automation::ActionKind::ScheduleReminder,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_COMPLETE_TASK,
                    ) => automation::ActionKind::CompleteTask,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ADVANCE_STAGE,
                    ) => automation::ActionKind::AdvanceStage,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ENROLL_CADENCE,
                    ) => automation::ActionKind::EnrollCadence,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CHANGE_CADENCE,
                    ) => automation::ActionKind::ChangeCadence,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_DOCUMENT,
                    ) => automation::ActionKind::CreateDocument,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_QUEUE_PURPOSE_CONTACT,
                    ) => automation::ActionKind::QueuePurposeContact,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_PUBLISH_OUTBOUND,
                    ) => automation::ActionKind::PublishOutbound,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_SEND_WEB_CHAT,
                    ) => automation::ActionKind::SendWebChat,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ISSUE_DOCUMENT,
                    ) => automation::ActionKind::IssueDocument,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CANCEL_DOCUMENT_DRAFT,
                    ) => automation::ActionKind::CancelDocumentDraft,
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_VOID_DOCUMENT,
                    ) => automation::ActionKind::VoidDocument,
                    Known(auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_CREATE_ORDER) => {
                        automation::ActionKind::CreateOrder
                    }
                    Known(auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_APPROVE_QUOTE) => {
                        automation::ActionKind::ApproveQuote
                    }
                    Known(
                        auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_APPLY_PROJECT_TEMPLATE,
                    ) => automation::ActionKind::ApplyProjectTemplate,
                    Known(auto_wire::AutomationActionKind::AUTOMATION_ACTION_KIND_ESCALATE_SLA) => {
                        automation::ActionKind::EscalateSla
                    }
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACTIVITIES_AUTOMATION_CAPABILITY_UNSUPPORTED",
                        ));
                    }
                };
                Ok(crm_activities::automation::TaskActionNode {
                    kind,
                    key: node.key.clone(),
                    depends_on: node.depends_on.clone(),
                    subject: node.subject.clone(),
                    target_action_key: (!node.target_action_key.is_empty())
                        .then(|| node.target_action_key.clone()),
                    existing_task: node.existing_task.as_option().map(|target| {
                        crm_activities::automation::ExistingTaskTarget {
                            task_id: target.task_id.clone(),
                            version: target.version,
                        }
                    }),
                    advance_stage: node.advance_stage.as_option().map(|value| {
                        crm_activities::automation::AdvanceStageAction {
                            pipeline_id: value.pipeline_id.clone(),
                            stage_id: value.stage_id.clone(),
                            transition_reason_code: value.transition_reason_code.clone(),
                            exit_checklist_catalog_version: value.exit_checklist_catalog_version,
                            completed_exit_item_ids: value.completed_exit_item_ids.clone(),
                        }
                    }),
                    change_cadence: node.change_cadence.as_option().map(Self::parse_change_cadence).transpose()?,
                    create_document: node.create_document.as_option().map(|value| crm_activities::automation::CreateDocumentAction {
                        account_id: value.account_id.clone(),
                        template_id: value.template_id.clone(),
                        template_revision: value.template_revision,
                        source_id: value.source_id.clone(),
                        source_version: value.source_version,
                    }),
                    queue_purpose_contact: node.queue_purpose_contact.as_option().map(|value| crm_activities::automation::QueuePurposeContactAction {
                        account_id: value.account_id.clone(),
                        party_id: value.party_id.clone(),
                        contact_point_id: value.contact_point_id.clone(),
                        purpose: value.purpose.clone(),
                        subject: value.subject.clone(),
                        assignee_identity: value.assignee_identity.clone(),
                        assignee_version: value.assignee_version,
                    }),
                    publish_outbound: node.publish_outbound.as_option().map(|value| crm_activities::automation::PublishOutboundAction {
                        account_id: value.account_id.clone(),
                        source_id: value.source_id.clone(),
                        party_id: value.party_id.clone(),
                        external_id_sha256: value.external_id_sha256.clone(),
                        party_version: value.party_version,
                        envelope_sha256: value.envelope_sha256.clone(),
                        contract_revision: value.contract_revision,
                    }),
                    send_web_chat: node.send_web_chat.as_option().map(|value| crm_activities::automation::SendWebChatAction {
                        account_id: value.account_id.clone(),
                        party_id: value.party_id.clone(),
                        contact_point_id: value.contact_point_id.clone(),
                        thread_id: value.thread_id.clone(),
                        thread_version: value.thread_version,
                        source_version: value.source_version,
                        grant_version: value.grant_version,
                        employee_identity: value.employee_identity.clone(),
                        membership_version: value.membership_version,
                        template_id: value.template_id.clone(),
                        template_version: value.template_version,
                    }),
                    change_document: node.change_document.as_option().map(|value| crm_activities::automation::ChangeDocumentAction {
                        account_id: value.account_id.clone(),
                        document_id: value.document_id.clone(),
                        document_version: value.document_version,
                        original_receipt_key: value.original_receipt_key.clone(),
                        reason: value.reason.clone(),
                    }),
                    enroll_cadence: node.enroll_cadence.as_option().map(|value| {
                        crm_activities::automation::EnrollCadenceAction {
                            cadence_id: value.cadence_id.clone(),
                            cadence_version: value.cadence_version,
                            account_id: value.account_id.clone(),
                            party_id: value.party_id.clone(),
                            contact_point_id: value.contact_point_id.clone(),
                            assignee_identity: value.assignee_identity.clone(),
                            timezone: value.timezone.clone(),
                            risk_playbook: value.risk_playbook.as_option().map(|p| crm_activities::automation::CadenceRiskPlaybook {
                                playbook_id: p.playbook_id.clone(),
                                playbook_version: p.playbook_version,
                            }),
                        }
                    }),
                    escalate_sla: node
                        .escalate_sla
                        .as_option()
                        .map(Self::parse_escalate_sla)
                        .transpose()?,
                    approve_quote: node.approve_quote.as_option().map(|value| {
                        crm_activities::automation::ApproveQuoteAction {
                            account_id: value.account_id.clone(),
                            quote_id: value.quote_id.clone(),
                            quote_revision: value.quote_revision,
                            quote_version: value.quote_version,
                        }
                    }),
                    create_order: node.create_order.as_option().map(|value| {
                        crm_activities::automation::CreateOrderAction {
                            account_id: value.account_id.clone(),
                            quote_id: value.quote_id.clone(),
                            quote_revision: value.quote_revision,
                            quote_version: value.quote_version,
                        }
                    }),
                    apply_project_template: node
                        .apply_project_template
                        .as_option()
                        .map(|value| crm_activities::automation::ApplyProjectTemplateAction {
                            account_id: value.account_id.clone(),
                            project_id: value.project_id.clone(),
                            template_id: value.template_id.clone(),
                            template_version: value.template_version,
                        }),
                    description_patch: node.description_patch.clone(),
                    clear_due: node.clear_due,
                    priority,
                    due_after_seconds: (node.due_after_seconds != 0)
                        .then_some(node.due_after_seconds),
                    retry_delay_seconds: (node.retry_delay_seconds != 0)
                        .then_some(node.retry_delay_seconds),
                    retry_attempt_limit: (node.retry_attempt_limit != 0)
                        .then_some(node.retry_attempt_limit),
                    reminder_after_seconds: node.reminder_after_seconds,
                    wait_for_completion: node.wait_for_completion,
                    completion_join_any: node.completion_join_any,
                    start_after_seconds: (node.start_after_seconds != 0)
                        .then_some(node.start_after_seconds),
                    assignee_email: (!node.assignee_email.is_empty())
                        .then(|| node.assignee_email.clone()),
                    owner_team_id: (!node.owner_team_id.is_empty())
                        .then(|| node.owner_team_id.clone()),
                    approval_policy: node
                        .approval_policy
                        .as_option()
                        .map(Self::node_approval_policy)
                        .transpose()?,
                })
            })
            .collect::<Result<Vec<_>, ConnectError>>()
    }

    fn rule_input(
        input: auto_wire::PutAutomationRuleRequest,
    ) -> Result<automation::RuleInput, ConnectError> {
        let trigger = match input.trigger {
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_INTERACTION_CREATED,
            ) => "interaction_created",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_OVERDUE,
            ) => "task_overdue",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CREATED,
            ) => "deal_created",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CHANGED,
            ) => "deal_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_CASE_ASSIGNMENT_CHANGED,
            ) => "case_assignment_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_HEALTH_THRESHOLD_CROSSED,
            ) => "health_threshold_crossed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_ASSIGNMENT_CHANGED,
            ) => "task_assignment_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_SCHEDULE_DUE,
            ) => "schedule_due",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_IMPORT_FINISHED,
            ) => "import_finished",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_TRIGGER_NOT_ENABLED",
                ));
            }
        };
        let policy = input.approval_policy.as_option();
        use auto_wire::AutomationApprovalMode as Mode;
        let approval_mode = match policy.map(|value| value.mode) {
            None | Some(buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_UNSPECIFIED)) => {
                "none"
            }
            Some(buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_SINGLE)) => "single",
            Some(buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_SERIAL)) => "serial",
            Some(buffa::EnumValue::Known(Mode::AUTOMATION_APPROVAL_MODE_PARALLEL)) => "parallel",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_APPROVAL_POLICY_INVALID",
                ));
            }
        };
        Ok(automation::RuleInput {
            rule_id: input.rule_id,
            trigger: trigger.into(),
            enabled: input.enabled,
            retired: input.retired,
            task_priority: match input.task_priority {
                buffa::EnumValue::Known(task_wire::TaskPriority::TASK_PRIORITY_UNSPECIFIED | task_wire::TaskPriority::TASK_PRIORITY_HIGH) => 0,
                buffa::EnumValue::Known(task_wire::TaskPriority::TASK_PRIORITY_LOW) => 1,
                buffa::EnumValue::Known(task_wire::TaskPriority::TASK_PRIORITY_NORMAL) => 2,
                buffa::EnumValue::Known(task_wire::TaskPriority::TASK_PRIORITY_URGENT) => 4,
                _ => return Err(ConnectError::invalid_argument("AUTOMATION_TASK_PRIORITY_INVALID")),
            },
            task_subject: input.task_subject,
            assignee_email: input.assignee_email,
            owner_team_id: input.owner_team_id,
            action_source_rule_id: input.action_source_rule_id,
            action_source_version: input.action_source_version,
            omit_primary_task: input.omit_primary_task,
            draft_actions_json: if input.draft_actions.is_empty() {
                String::new()
            } else {
                serde_json::to_string(&Self::task_nodes(&input.draft_actions)?)
                    .map_err(|_| ConnectError::internal("AUTOMATION_GRAPH_ENCODING_FAILED"))?
            },
            process_metadata_json: match input.process_metadata.as_option() {
                Some(value) => {
                    let metadata = automation::ProcessMetadata {
                        workspace_version: value.workspace_version,
                        text_label: value.text_label.clone(),
                        text_value: value.text_value.clone(),
                        number_label: value.number_label.clone(),
                        number_value: value.number_value,
                    };
                    metadata.validate()?;
                    serde_json::to_string(&metadata)
                        .map_err(|_| ConnectError::internal("AUTOMATION_PROCESS_METADATA_INVALID"))?
                }
                None => String::new(),
            },
            due_after_seconds: input.due_after_seconds,
            reminder_after_seconds: input.reminder_after_seconds,
            approval_mode: approval_mode.into(),
            first_approver: policy
                .map(|value| value.first_approver.clone())
                .unwrap_or_default(),
            second_approver: policy
                .map(|value| value.second_approver.clone())
                .unwrap_or_default(),
            approval_delay_seconds: policy.map(|value| value.delay_seconds).unwrap_or_default(),
            approval_expiry_seconds: policy.map(|value| value.expiry_seconds).unwrap_or_default(),
            approval_join_any: if policy.is_some_and(|value| value.join_any) {
                1
            } else {
                0
            },
            approval_escalation_slot: policy.map(|value| value.escalation_slot).unwrap_or_default(),
            approval_escalation_approver: policy
                .map(|value| value.escalation_approver.clone())
                .unwrap_or_default(),
            approval_escalation_after_seconds: policy
                .map(|value| value.escalation_after_seconds)
                .unwrap_or_default(),
            conditions_json: Self::conditions_input(input.conditions.as_option())?,
            wait_after_seconds: input.wait_after_seconds,
            overdue_grace_seconds: input.overdue_grace_seconds,
            retry_attempt_limit: input.retry_attempt_limit,
            retry_delay_seconds: input.retry_delay_seconds,
            wait_calendar_id: input.wait_calendar_id,
            wait_calendar_version: input.wait_calendar_version,
            schedule_account_id: input.schedule_account_id,
            import_account_id: input.import_account_id,
            schedule_start_millis: input.schedule_start_millis,
            schedule_interval_seconds: input.schedule_interval_seconds,
            schedule_calendar_frequency: match input.schedule_calendar_frequency {
                buffa::EnumValue::Known(auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_UNSPECIFIED) => 0,
                buffa::EnumValue::Known(auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_DAILY) => 1,
                buffa::EnumValue::Known(auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_WEEKLY) => 2,
                buffa::EnumValue::Known(auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_MONTHLY) => 3,
                _ => return Err(ConnectError::invalid_argument("AUTOMATION_SCHEDULE_CALENDAR_INVALID")),
            },
            schedule_calendar_interval: input.schedule_calendar_interval,
            schedule_calendar_count: input.schedule_calendar_count,
            schedule_timezone: input.schedule_timezone,
            schedule_local_start: input.schedule_local_start,
        })
    }

    fn conditions_input(
        value: Option<&auto_wire::AutomationConditions>,
    ) -> std::result::Result<String, ConnectError> {
        use auto_wire::{AutomationConditionField as Field, AutomationConditionOperator as Op};
        let Some(value) = value else {
            return Ok(String::new());
        };
        let invalid = || ConnectError::invalid_argument("ACTIVITIES_AUTOMATION_CONDITIONS_INVALID");
        let mut groups = Vec::new();
        for group in &value.any_of {
            let mut predicates = Vec::new();
            for predicate in &group.all_of {
                let field = match predicate.field {
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_ACCOUNT_ID) => {
                        ConditionField::AccountId
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_DEAL_ID) => {
                        ConditionField::DealId
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_SOURCE_VERSION) => {
                        ConditionField::SourceVersion
                    }
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_DEAL_EVENT_ACTION,
                    ) => ConditionField::DealEventAction,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_STAGE_ID,
                    ) => ConditionField::PreviousStageId,
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_CURRENT_STAGE_ID) => {
                        ConditionField::CurrentStageId
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_STATUS) => {
                        ConditionField::PreviousStatus
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_CURRENT_STATUS) => {
                        ConditionField::CurrentStatus
                    }
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_HEALTH_BAND,
                    ) => ConditionField::PreviousHealthBand,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_HEALTH_BAND,
                    ) => ConditionField::CurrentHealthBand,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_HEALTH_SCORE,
                    ) => ConditionField::PreviousHealthScore,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_HEALTH_SCORE,
                    ) => ConditionField::CurrentHealthScore,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_HEALTH_SCORE_DELTA,
                    ) => ConditionField::HealthScoreDelta,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_QUEUE_ID,
                    ) => ConditionField::PreviousQueueId,
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_CURRENT_QUEUE_ID) => {
                        ConditionField::CurrentQueueId
                    }
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_OWNER_KIND,
                    ) => ConditionField::PreviousOwnerKind,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_OWNER_KIND,
                    ) => ConditionField::CurrentOwnerKind,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_ASSIGNEE_ID,
                    ) => ConditionField::PreviousAssigneeId,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_ASSIGNEE_ID,
                    ) => ConditionField::CurrentAssigneeId,
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_TEAM_ID) => {
                        ConditionField::PreviousTeamId
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_CURRENT_TEAM_ID) => {
                        ConditionField::CurrentTeamId
                    }
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_IMPORT_OUTCOME) => {
                        ConditionField::ImportOutcome
                    }
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_SUCCEEDED_ROWS,
                    ) => ConditionField::ImportSucceededRows,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_INVALID_ROWS,
                    ) => ConditionField::ImportInvalidRows,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_TOTAL_ROWS,
                    ) => ConditionField::ImportTotalRows,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_CHECKPOINT,
                    ) => ConditionField::ImportCheckpoint,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_UNPROCESSED_ROWS,
                    ) => ConditionField::ImportUnprocessedRows,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_INVALID_RATE_BPS,
                    ) => ConditionField::ImportInvalidRateBps,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_SUCCESS_RATE_BPS,
                    ) => ConditionField::ImportSuccessRateBps,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_UTC_WEEKDAY,
                    ) => ConditionField::ScheduleUtcWeekday,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_UTC_HOUR,
                    ) => ConditionField::ScheduleUtcHour,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_LOCAL_WEEKDAY,
                    ) => ConditionField::ScheduleLocalWeekday,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_LOCAL_HOUR,
                    ) => ConditionField::ScheduleLocalHour,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_PRIORITY,
                    ) => ConditionField::SourceTaskPriority,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_DESCRIPTION_LENGTH,
                    ) => ConditionField::SourceTaskDescriptionLength,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_HAS_REMINDER,
                    ) => ConditionField::SourceTaskHasReminder,
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_RELATED_DEAL_STATUS,
                    ) => ConditionField::RelatedDealStatus,
                    buffa::EnumValue::Known(Field::AUTOMATION_CONDITION_FIELD_INTERACTION_KIND) => {
                        ConditionField::InteractionKind
                    }
                    buffa::EnumValue::Known(
                        Field::AUTOMATION_CONDITION_FIELD_TELEGRAM_DIRECTION,
                    ) => ConditionField::TelegramDirection,
                    _ => return Err(invalid()),
                };
                let operator = match predicate.operator {
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_EQUAL) => {
                        ConditionOperator::Equal
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_NOT_EQUAL) => {
                        ConditionOperator::NotEqual
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_AT_LEAST) => {
                        ConditionOperator::AtLeast
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_AT_MOST) => {
                        ConditionOperator::AtMost
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_IS_MISSING) => {
                        ConditionOperator::IsMissing
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_IS_PRESENT) => {
                        ConditionOperator::IsPresent
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_IS_TRUE) => {
                        ConditionOperator::IsTrue
                    }
                    buffa::EnumValue::Known(Op::AUTOMATION_CONDITION_OPERATOR_IS_FALSE) => {
                        ConditionOperator::IsFalse
                    }
                    _ => return Err(invalid()),
                };
                predicates.push(ConditionPredicate {
                    field,
                    operator,
                    text_operand: predicate.text_operand.clone(),
                    integer_operand: predicate.integer_operand,
                    negate: predicate.negate,
                });
            }
            groups.push(ConditionGroup {
                all_of: predicates,
                task_action: group
                    .task_action
                    .as_option()
                    .map(|action| {
                        use buffa::EnumValue::Known;
                        use task_wire::TaskPriority as Priority;
                        let priority = match action.priority {
                            Known(Priority::TASK_PRIORITY_UNSPECIFIED) => None,
                            Known(Priority::TASK_PRIORITY_LOW) => Some(ConditionTaskPriority::Low),
                            Known(Priority::TASK_PRIORITY_NORMAL) => {
                                Some(ConditionTaskPriority::Normal)
                            }
                            Known(Priority::TASK_PRIORITY_HIGH) => {
                                Some(ConditionTaskPriority::High)
                            }
                            Known(Priority::TASK_PRIORITY_URGENT) => {
                                Some(ConditionTaskPriority::Urgent)
                            }
                            _ => return Err(invalid()),
                        };
                        Ok(ConditionTaskAction {
                            subject: action.subject.clone(),
                            priority,
                            due_after_seconds: (action.due_after_seconds != 0)
                                .then_some(action.due_after_seconds),
                        })
                    })
                    .transpose()?,
                source: group.source.as_option().map(|source| ConditionGroupSource {
                    rule_id: source.rule_id.clone(),
                    version: source.version,
                    group_number: source.group_number,
                }),
            });
        }
        let conditions = RuleConditions { any_of: groups };
        conditions
            .validate()
            .map_err(|error| ConnectError::invalid_argument(error.code))?;
        serde_json::to_string(&conditions)
            .map_err(|_| ConnectError::internal("AUTOMATION_CONDITION_ENCODING_FAILED"))
    }
    fn conditions(
        value: &str,
    ) -> std::result::Result<Option<auto_wire::AutomationConditions>, ConnectError> {
        use auto_wire::{AutomationConditionField as Field, AutomationConditionOperator as Op};
        let conditions = RuleConditions::decode(value)
            .map_err(|_| ConnectError::internal("AUTOMATION_CONDITION_ENCODING_FAILED"))?;
        Ok(
            conditions.map(|conditions| auto_wire::AutomationConditions {
                any_of: conditions
                    .any_of
                    .into_iter()
                    .map(|group| auto_wire::AutomationConditionGroup {
                        task_action: group
                            .task_action
                            .map(|action| auto_wire::AutomationConditionTaskAction {
                                subject: action.subject,
                                due_after_seconds: action.due_after_seconds.unwrap_or_default(),
                                priority: match action.priority {
                                    None => task_wire::TaskPriority::TASK_PRIORITY_UNSPECIFIED,
                                    Some(ConditionTaskPriority::Low) => {
                                        task_wire::TaskPriority::TASK_PRIORITY_LOW
                                    }
                                    Some(ConditionTaskPriority::Normal) => {
                                        task_wire::TaskPriority::TASK_PRIORITY_NORMAL
                                    }
                                    Some(ConditionTaskPriority::High) => {
                                        task_wire::TaskPriority::TASK_PRIORITY_HIGH
                                    }
                                    Some(ConditionTaskPriority::Urgent) => {
                                        task_wire::TaskPriority::TASK_PRIORITY_URGENT
                                    }
                                }
                                .into(),
                                ..Default::default()
                            })
                            .into(),
                        source: group
                            .source
                            .map(|source| auto_wire::AutomationConditionGroupSource {
                                rule_id: source.rule_id,
                                version: source.version,
                                group_number: source.group_number,
                                ..Default::default()
                            })
                            .into(),
                        all_of: group
                            .all_of
                            .into_iter()
                            .map(|predicate| auto_wire::AutomationConditionPredicate {
                                field: match predicate.field {
                                    ConditionField::AccountId => {
                                        Field::AUTOMATION_CONDITION_FIELD_ACCOUNT_ID
                                    }
                                    ConditionField::DealId => {
                                        Field::AUTOMATION_CONDITION_FIELD_DEAL_ID
                                    }
                                    ConditionField::SourceVersion => {
                                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_VERSION
                                    }
                                    ConditionField::DealEventAction => {
                                        Field::AUTOMATION_CONDITION_FIELD_DEAL_EVENT_ACTION
                                    }
                                    ConditionField::PreviousStageId => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_STAGE_ID
                                    }
                                    ConditionField::CurrentStageId => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_STAGE_ID
                                    }
                                    ConditionField::PreviousStatus => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_STATUS
                                    }
                                    ConditionField::CurrentStatus => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_STATUS
                                    }
                                    ConditionField::PreviousHealthBand => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_HEALTH_BAND
                                    }
                                    ConditionField::CurrentHealthBand => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_HEALTH_BAND
                                    }
                                    ConditionField::PreviousHealthScore => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_HEALTH_SCORE
                                    }
                                    ConditionField::CurrentHealthScore => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_HEALTH_SCORE
                                    }
                                    ConditionField::HealthScoreDelta => {
                                        Field::AUTOMATION_CONDITION_FIELD_HEALTH_SCORE_DELTA
                                    }
                                    ConditionField::PreviousQueueId => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_QUEUE_ID
                                    }
                                    ConditionField::CurrentQueueId => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_QUEUE_ID
                                    }
                                    ConditionField::PreviousOwnerKind => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_OWNER_KIND
                                    }
                                    ConditionField::CurrentOwnerKind => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_OWNER_KIND
                                    }
                                    ConditionField::InteractionKind => {
                                        Field::AUTOMATION_CONDITION_FIELD_INTERACTION_KIND
                                    }
                                    ConditionField::TelegramDirection => {
                                        Field::AUTOMATION_CONDITION_FIELD_TELEGRAM_DIRECTION
                                    }
                                    ConditionField::SourceTaskPriority => {
                                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_PRIORITY
                                    }
                                    ConditionField::SourceTaskDescriptionLength => {
                                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_DESCRIPTION_LENGTH
                                    }
                                    ConditionField::SourceTaskHasReminder => {
                                        Field::AUTOMATION_CONDITION_FIELD_SOURCE_TASK_HAS_REMINDER
                                    }
                                    ConditionField::RelatedDealStatus => {
                                        Field::AUTOMATION_CONDITION_FIELD_RELATED_DEAL_STATUS
                                    }
                                    ConditionField::PreviousAssigneeId => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_ASSIGNEE_ID
                                    }
                                    ConditionField::CurrentAssigneeId => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_ASSIGNEE_ID
                                    }
                                    ConditionField::PreviousTeamId => {
                                        Field::AUTOMATION_CONDITION_FIELD_PREVIOUS_TEAM_ID
                                    }
                                    ConditionField::CurrentTeamId => {
                                        Field::AUTOMATION_CONDITION_FIELD_CURRENT_TEAM_ID
                                    }
                                    ConditionField::ImportOutcome => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_OUTCOME
                                    }
                                    ConditionField::ImportSucceededRows => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_SUCCEEDED_ROWS
                                    }
                                    ConditionField::ImportInvalidRows => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_INVALID_ROWS
                                    }
                                    ConditionField::ImportTotalRows => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_TOTAL_ROWS
                                    }
                                    ConditionField::ImportCheckpoint => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_CHECKPOINT
                                    }
                                    ConditionField::ImportUnprocessedRows => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_UNPROCESSED_ROWS
                                    }
                                    ConditionField::ImportInvalidRateBps => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_INVALID_RATE_BPS
                                    }
                                    ConditionField::ImportSuccessRateBps => {
                                        Field::AUTOMATION_CONDITION_FIELD_IMPORT_SUCCESS_RATE_BPS
                                    }
                                    ConditionField::ScheduleUtcWeekday => {
                                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_UTC_WEEKDAY
                                    }
                                    ConditionField::ScheduleUtcHour => {
                                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_UTC_HOUR
                                    }
                                    ConditionField::ScheduleLocalWeekday => {
                                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_LOCAL_WEEKDAY
                                    }
                                    ConditionField::ScheduleLocalHour => {
                                        Field::AUTOMATION_CONDITION_FIELD_SCHEDULE_LOCAL_HOUR
                                    }
                                }
                                .into(),
                                operator: match predicate.operator {
                                    ConditionOperator::Equal => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_EQUAL
                                    }
                                    ConditionOperator::NotEqual => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_NOT_EQUAL
                                    }
                                    ConditionOperator::AtLeast => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_AT_LEAST
                                    }
                                    ConditionOperator::AtMost => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_AT_MOST
                                    }
                                    ConditionOperator::IsMissing => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_IS_MISSING
                                    }
                                    ConditionOperator::IsPresent => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_IS_PRESENT
                                    }
                                    ConditionOperator::IsTrue => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_IS_TRUE
                                    }
                                    ConditionOperator::IsFalse => {
                                        Op::AUTOMATION_CONDITION_OPERATOR_IS_FALSE
                                    }
                                }
                                .into(),
                                text_operand: predicate.text_operand,
                                integer_operand: predicate.integer_operand,
                                negate: predicate.negate,
                                ..Default::default()
                            })
                            .collect(),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            }),
        )
    }
    fn source_identity(
        source_type: buffa::EnumValue<auto_wire::AutomationTrigger>,
        source_id: &str,
        legacy_interaction_id: &str,
    ) -> std::result::Result<(String, String), ConnectError> {
        if source_id.is_empty() {
            if legacy_interaction_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_SOURCE_ID_REQUIRED",
                ));
            }
            return Ok((
                "interaction_created".into(),
                legacy_interaction_id.to_owned(),
            ));
        }
        let kind = match source_type {
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_INTERACTION_CREATED,
            ) => "interaction_created",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_OVERDUE,
            ) => "task_overdue",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CREATED,
            ) => "deal_created",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CHANGED,
            ) => "deal_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_CASE_ASSIGNMENT_CHANGED,
            ) => "case_assignment_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_HEALTH_THRESHOLD_CROSSED,
            ) => "health_threshold_crossed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_ASSIGNMENT_CHANGED,
            ) => "task_assignment_changed",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_SCHEDULE_DUE,
            ) => "schedule_due",
            buffa::EnumValue::Known(
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_IMPORT_FINISHED,
            ) => "import_finished",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ACTIVITIES_AUTOMATION_SOURCE_TYPE_REQUIRED",
                ));
            }
        };
        Ok((kind.into(), source_id.to_owned()))
    }
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("D1 unavailable"))
    }
    fn approval_mode(
        value: &str,
    ) -> std::result::Result<auto_wire::AutomationApprovalMode, ConnectError> {
        use auto_wire::AutomationApprovalMode as Mode;
        match value {
            "none" => Ok(Mode::AUTOMATION_APPROVAL_MODE_UNSPECIFIED),
            "single" => Ok(Mode::AUTOMATION_APPROVAL_MODE_SINGLE),
            "serial" => Ok(Mode::AUTOMATION_APPROVAL_MODE_SERIAL),
            "parallel" => Ok(Mode::AUTOMATION_APPROVAL_MODE_PARALLEL),
            _ => Err(ConnectError::internal("AUTOMATION_APPROVAL_MODE_INVALID")),
        }
    }
    fn approval_decision(
        value: Option<&str>,
    ) -> std::result::Result<auto_wire::AutomationApprovalDecision, ConnectError> {
        use auto_wire::AutomationApprovalDecision as Decision;
        match value {
            None => Ok(Decision::AUTOMATION_APPROVAL_DECISION_UNSPECIFIED),
            Some("approve") => Ok(Decision::AUTOMATION_APPROVAL_DECISION_APPROVE),
            Some("reject") => Ok(Decision::AUTOMATION_APPROVAL_DECISION_REJECT),
            Some("delegate") => Ok(Decision::AUTOMATION_APPROVAL_DECISION_DELEGATE),
            _ => Err(ConnectError::internal(
                "AUTOMATION_APPROVAL_DECISION_INVALID",
            )),
        }
    }
    fn approval_evidence(
        row: &automation::ApprovalDecisionRow,
    ) -> std::result::Result<auto_wire::AutomationApprovalDecisionEvidence, ConnectError> {
        Ok(auto_wire::AutomationApprovalDecisionEvidence {
            slot: i32::try_from(row.slot)
                .map_err(|_| ConnectError::internal("AUTOMATION_APPROVAL_SLOT_INVALID"))?,
            actor: row.actor.clone(),
            decision: Self::approval_decision(Some(&row.decision))?.into(),
            decided_at_unix_millis: row.decided_at_unix_millis,
            original_request_id: row.request_id.clone(),
            delegate_email: row.delegate_email.clone(),
            action_number: row.action_number,
            ..Default::default()
        })
    }
    fn approval_gate(
        row: &automation::ApprovalGateRow,
    ) -> std::result::Result<auto_wire::AutomationApprovalGate, ConnectError> {
        use auto_wire::AutomationApprovalGateStatus as Status;
        let status = match row.gate_status.as_str() {
            "waiting_approval" => Status::AUTOMATION_APPROVAL_GATE_STATUS_WAITING_APPROVAL,
            "waiting_time" => Status::AUTOMATION_APPROVAL_GATE_STATUS_WAITING_TIME,
            "ready" => Status::AUTOMATION_APPROVAL_GATE_STATUS_READY,
            "rejected" => Status::AUTOMATION_APPROVAL_GATE_STATUS_REJECTED,
            "expired" => Status::AUTOMATION_APPROVAL_GATE_STATUS_EXPIRED,
            "authority_missing" => Status::AUTOMATION_APPROVAL_GATE_STATUS_AUTHORITY_MISSING,
            "superseded" => Status::AUTOMATION_APPROVAL_GATE_STATUS_SUPERSEDED,
            "cancelled" => Status::AUTOMATION_APPROVAL_GATE_STATUS_CANCELLED,
            "committed" => Status::AUTOMATION_APPROVAL_GATE_STATUS_COMMITTED,
            "reconciling" => Status::AUTOMATION_APPROVAL_GATE_STATUS_RECONCILING,
            "source_stale" => Status::AUTOMATION_APPROVAL_GATE_STATUS_SOURCE_STALE,
            _ => {
                return Err(ConnectError::internal(
                    "AUTOMATION_APPROVAL_GATE_STATUS_INVALID",
                ));
            }
        };
        Ok(auto_wire::AutomationApprovalGate {
            mode: Self::approval_mode(&row.mode)?.into(),
            first_approver: row.first_approver.clone(),
            second_approver: row.second_approver.clone(),
            join_any: row.join_any == 1,
            first_delegate: row.first_delegate.clone(),
            second_delegate: row.second_delegate.clone(),
            escalation_slot: row.escalation_slot,
            escalation_approver: row.escalation_approver.clone(),
            escalation_due_unix_millis: row.escalation_due_unix_millis,
            escalated_at_unix_millis: row.escalated_at_unix_millis,
            first_decision: Self::approval_decision(row.first_decision.as_deref())?.into(),
            second_decision: Self::approval_decision(row.second_decision.as_deref())?.into(),
            not_before_unix_millis: row.not_before_unix_millis,
            expires_at_unix_millis: row.expires_at_unix_millis,
            status: status.into(),
            pinned_subject: row.pinned_subject.clone(),
            pinned_assignee_email: row.pinned_assignee_email.clone(),
            pinned_owner_team_id: row.pinned_owner_team_id.clone(),
            pinned_due_at_unix_nanos: row.pinned_due_at_unix_nanos,
            pinned_due_after_seconds: row.pinned_due_after_seconds,
            pinned_task_priority: match row.pinned_task_priority.as_str() {
                "low" => task_wire::TaskPriority::TASK_PRIORITY_LOW,
                "normal" => task_wire::TaskPriority::TASK_PRIORITY_NORMAL,
                "high" => task_wire::TaskPriority::TASK_PRIORITY_HIGH,
                "urgent" => task_wire::TaskPriority::TASK_PRIORITY_URGENT,
                _ => return Err(ConnectError::internal("AUTOMATION_TASK_PRIORITY_INVALID")),
            }
            .into(),
            pinned_reminder_after_seconds: row.pinned_reminder_after_seconds,
            ..Default::default()
        })
    }
    fn draft_wire(row: &automation::DraftRow) -> Result<auto_wire::AutomationDraft, ConnectError> {
        Ok(auto_wire::AutomationDraft {
            candidate: Some(Self::rule(&row.candidate()?)?).into(),
            draft_version: row.draft_version,
            base_version: row.base_version,
            current_published_version: row.current_version,
            current_retired: row.current_retired == 1,
            saved_by: row.actor.clone(),
            ..Default::default()
        })
    }

    fn rule(
        row: &automation::RuleRow,
    ) -> std::result::Result<auto_wire::AutomationRule, ConnectError> {
        let trigger = match row.trigger.as_str() {
            "interaction_created" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_INTERACTION_CREATED
            }
            "task_overdue" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_OVERDUE,
            "deal_created" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CREATED,
            "deal_changed" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CHANGED,
            "case_assignment_changed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_CASE_ASSIGNMENT_CHANGED
            }
            "health_threshold_crossed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_HEALTH_THRESHOLD_CROSSED
            }
            "task_assignment_changed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_ASSIGNMENT_CHANGED
            }
            "schedule_due" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_SCHEDULE_DUE,
            "import_finished" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_IMPORT_FINISHED,
            _ => {
                return Err(ConnectError::internal(
                    "ACTIVITIES_AUTOMATION_TRIGGER_INVALID",
                ));
            }
        };
        Ok(auto_wire::AutomationRule {
            rule_id: row.rule_id.clone(),
            version: row.version,
            definition_digest: automation::definition_digest(row)?,
            trigger: trigger.into(),
            enabled: row.enabled == 1,
            retired: row.retired == 1,
            task_priority: match row.task_priority {
                0 => task_wire::TaskPriority::TASK_PRIORITY_HIGH,
                1 => task_wire::TaskPriority::TASK_PRIORITY_LOW,
                2 => task_wire::TaskPriority::TASK_PRIORITY_NORMAL,
                4 => task_wire::TaskPriority::TASK_PRIORITY_URGENT,
                _ => return Err(ConnectError::internal("AUTOMATION_TASK_PRIORITY_INVALID")),
            }
            .into(),
            task_subject: row.task_subject.clone(),
            assignee_email: row.assignee_email.clone(),
            owner_team_id: row.owner_team_id.clone(),
            action_source_rule_id: row.action_source_rule_id.clone(),
            action_source_version: row.action_source_version,
            omit_primary_task: row.omit_primary_task == 1,
            draft_actions: automation::draft_actions(&row.draft_actions_json)?
                .into_iter()
                .map(|node| {
                    use task_wire::TaskPriority as Wire;
                    auto_wire::AutomationSimulationTaskNode {
                        kind: Self::action_kind_wire(node.kind).into(),
                        key: node.key,
                        depends_on: node.depends_on,
                        subject: node.subject,
                        target_action_key: node.target_action_key.unwrap_or_default(),
                        existing_task: node
                            .existing_task
                            .map(|target| auto_wire::AutomationExistingTaskTarget {
                                task_id: target.task_id,
                                version: target.version,
                                ..Default::default()
                            })
                            .into(),
                        advance_stage: node.advance_stage.as_ref().map(Self::advance_stage_wire).into(),
                        enroll_cadence: node.enroll_cadence.as_ref().map(Self::enroll_cadence_wire).into(),
                        change_cadence: node.change_cadence.as_ref().map(Self::change_cadence_wire).into(),
                        create_document: node.create_document.as_ref().map(Self::create_document_wire).into(),
                        queue_purpose_contact: node.queue_purpose_contact.as_ref().map(Self::queue_purpose_contact_wire).into(),
                        publish_outbound: node.publish_outbound.as_ref().map(Self::publish_outbound_wire).into(),
                        send_web_chat: node.send_web_chat.as_ref().map(Self::send_web_chat_wire).into(),
                        change_document: node.change_document.as_ref().map(Self::change_document_wire).into(),
                        escalate_sla: node.escalate_sla.as_ref().map(Self::sla_definition_wire).into(),
                        approve_quote: node
                            .approve_quote
                            .as_ref()
                            .map(Self::approve_quote_wire)
                            .into(),
                        create_order: node
                            .create_order
                            .as_ref()
                            .map(Self::create_order_wire)
                            .into(),
                        apply_project_template: node
                            .apply_project_template
                            .as_ref()
                            .map(Self::project_template_wire)
                            .into(),
                        description_patch: node.description_patch,
                        clear_due: node.clear_due,
                        priority: match node.priority {
                            None => Wire::TASK_PRIORITY_UNSPECIFIED,
                            Some(ConditionTaskPriority::Low) => Wire::TASK_PRIORITY_LOW,
                            Some(ConditionTaskPriority::Normal) => Wire::TASK_PRIORITY_NORMAL,
                            Some(ConditionTaskPriority::High) => Wire::TASK_PRIORITY_HIGH,
                            Some(ConditionTaskPriority::Urgent) => Wire::TASK_PRIORITY_URGENT,
                        }
                        .into(),
                        due_after_seconds: node.due_after_seconds.unwrap_or_default(),
                        retry_delay_seconds: node.retry_delay_seconds.unwrap_or_default(),
                        retry_attempt_limit: node.retry_attempt_limit.unwrap_or_default(),
                        reminder_after_seconds: node.reminder_after_seconds,
                        wait_for_completion: node.wait_for_completion,
                        completion_join_any: node.completion_join_any,
                        start_after_seconds: node.start_after_seconds.unwrap_or_default(),
                        assignee_email: node.assignee_email.unwrap_or_default(),
                        owner_team_id: node.owner_team_id.unwrap_or_default(),
                        approval_policy: node
                            .approval_policy
                            .as_ref()
                            .map(Self::node_approval_wire)
                            .into(),
                        ..Default::default()
                    }
                })
                .collect(),
            process_metadata: automation::ProcessMetadata::decode(&row.process_metadata_json)?
                .map(|value| auto_wire::AutomationProcessMetadata {
                    workspace_version: value.workspace_version,
                    text_label: value.text_label,
                    text_value: value.text_value,
                    number_label: value.number_label,
                    number_value: value.number_value,
                    ..Default::default()
                })
                .into(),
            due_after_seconds: row.due_after_seconds,
            reminder_after_seconds: row.reminder_after_seconds,
            conditions: Self::conditions(&row.conditions_json)?.into(),
            wait_after_seconds: row.wait_after_seconds,
            overdue_grace_seconds: row.overdue_grace_seconds,
            retry_attempt_limit: row.retry_attempt_limit,
            retry_delay_seconds: row.retry_delay_seconds,
            wait_calendar_id: row.wait_calendar_id.clone(),
            wait_calendar_version: row.wait_calendar_version,
            schedule_account_id: row.schedule_account_id.clone(),
            import_account_id: row.import_account_id.clone(),
            schedule_start_millis: row.schedule_start_millis,
            schedule_interval_seconds: row.schedule_interval_seconds,
            schedule_calendar_frequency: match row.schedule_calendar_frequency {
                0 => auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_UNSPECIFIED,
                1 => auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_DAILY,
                2 => auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_WEEKLY,
                3 => auto_wire::AutomationCalendarFrequency::AUTOMATION_CALENDAR_FREQUENCY_MONTHLY,
                _ => return Err(ConnectError::internal("AUTOMATION_SCHEDULE_CALENDAR_INVALID")),
            }
            .into(),
            schedule_calendar_interval: row.schedule_calendar_interval,
            schedule_calendar_count: row.schedule_calendar_count,
            schedule_timezone: row.schedule_timezone.clone(),
            schedule_local_start: row.schedule_local_start.clone(),
            approval_policy: if row.approval_mode == "none" {
                None
            } else {
                Some(auto_wire::AutomationApprovalPolicy {
                    mode: Self::approval_mode(&row.approval_mode)?.into(),
                    first_approver: row.first_approver.clone(),
                    second_approver: row.second_approver.clone(),
                    delay_seconds: row.approval_delay_seconds,
                    expiry_seconds: row.approval_expiry_seconds,
                    join_any: row.approval_join_any == 1,
                    escalation_slot: row.approval_escalation_slot,
                    escalation_approver: row.approval_escalation_approver.clone(),
                    escalation_after_seconds: row.approval_escalation_after_seconds,
                    ..Default::default()
                })
            }
            .into(),
            ..Default::default()
        })
    }
    fn step_event(
        row: &automation::StepEventRow,
    ) -> std::result::Result<auto_wire::AutomationStepEvent, ConnectError> {
        use auto_wire::AutomationStepKind as Kind;
        let kind = match row.kind.as_str() {
            "claimed" => Kind::AUTOMATION_STEP_KIND_CLAIMED,
            "waiting_time" => Kind::AUTOMATION_STEP_KIND_WAITING_TIME,
            "wait_released" => Kind::AUTOMATION_STEP_KIND_WAIT_RELEASED,
            "started" => Kind::AUTOMATION_STEP_KIND_STARTED,
            "lease_expired" => Kind::AUTOMATION_STEP_KIND_LEASE_EXPIRED,
            "rejected" => Kind::AUTOMATION_STEP_KIND_REJECTED,
            "retryable" => Kind::AUTOMATION_STEP_KIND_RETRYABLE,
            "unknown" => Kind::AUTOMATION_STEP_KIND_UNKNOWN,
            "committed" => Kind::AUTOMATION_STEP_KIND_COMMITTED,
            "cancelled" => Kind::AUTOMATION_STEP_KIND_CANCELLED,
            "source_stale" => Kind::AUTOMATION_STEP_KIND_SOURCE_STALE,
            "condition_false" => Kind::AUTOMATION_STEP_KIND_CONDITION_FALSE,
            "condition_unknown" => Kind::AUTOMATION_STEP_KIND_CONDITION_UNKNOWN,
            "approval_delegated" => Kind::AUTOMATION_STEP_KIND_APPROVAL_DELEGATED,
            "approval_escalated" => Kind::AUTOMATION_STEP_KIND_APPROVAL_ESCALATED,
            "approval_expired" => Kind::AUTOMATION_STEP_KIND_APPROVAL_EXPIRED,
            "approval_granted" => Kind::AUTOMATION_STEP_KIND_APPROVAL_GRANTED,
            "approval_rejected" => Kind::AUTOMATION_STEP_KIND_APPROVAL_REJECTED,
            "recovery_authorized" => Kind::AUTOMATION_STEP_KIND_RECOVERY_AUTHORIZED,
            _ => return Err(ConnectError::internal("AUTOMATION_STEP_KIND_INVALID")),
        };
        Ok(auto_wire::AutomationStepEvent {
            kind: kind.into(),
            attempt: row.attempt,
            request_id: row.request_id.clone(),
            at_unix_millis: row.at_unix_millis,
            error_code: row.error_code.clone(),
            action_number: row.action_number,
            ..Default::default()
        })
    }

    fn run(
        row: &automation::RunRow,
    ) -> std::result::Result<auto_wire::AutomationRun, ConnectError> {
        let status = match row.status.as_str() {
            "pending" if row.condition_outcome != "matched" => {
                auto_wire::AutomationRunStatus::AUTOMATION_RUN_STATUS_NO_ACTION
            }
            "pending" if row.cancel_request_id.is_some() => {
                auto_wire::AutomationRunStatus::AUTOMATION_RUN_STATUS_CANCELLED
            }
            "pending" => auto_wire::AutomationRunStatus::AUTOMATION_RUN_STATUS_PENDING,
            "committed" => auto_wire::AutomationRunStatus::AUTOMATION_RUN_STATUS_COMMITTED,
            _ => {
                return Err(ConnectError::internal(
                    "ACTIVITIES_AUTOMATION_RUN_STATUS_INVALID",
                ));
            }
        };
        use auto_wire::AutomationRunDisposition as WireDisposition;
        use automation::RunDisposition;
        let disposition = match row.disposition()? {
            RunDisposition::Committed => WireDisposition::AUTOMATION_RUN_DISPOSITION_COMMITTED,
            RunDisposition::RetryReady => WireDisposition::AUTOMATION_RUN_DISPOSITION_RETRY_READY,
            RunDisposition::ConditionFalse => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_CONDITION_FALSE
            }
            RunDisposition::ConditionUnknown => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_CONDITION_UNKNOWN
            }
            RunDisposition::AuthorityMissing => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_AUTHORITY_MISSING
            }
            RunDisposition::WaitingAssignee => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_ASSIGNEE
            }
            RunDisposition::ModulePaused => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_MODULE_PAUSED
            }
            RunDisposition::RuleSuperseded => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_RULE_SUPERSEDED
            }
            RunDisposition::ReconcileReceipt => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_RECONCILE_RECEIPT
            }
            RunDisposition::Failed => WireDisposition::AUTOMATION_RUN_DISPOSITION_FAILED,
            RunDisposition::WaitingCapacity => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_CAPACITY
            }
            RunDisposition::WaitingRateLimit => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_RATE_LIMIT
            }
            RunDisposition::WaitingTime => WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_TIME,
            RunDisposition::Executing => WireDisposition::AUTOMATION_RUN_DISPOSITION_EXECUTING,
            RunDisposition::Backoff => WireDisposition::AUTOMATION_RUN_DISPOSITION_BACKOFF,
            RunDisposition::AttemptsExhausted => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_ATTEMPTS_EXHAUSTED
            }
            RunDisposition::Cancelled => WireDisposition::AUTOMATION_RUN_DISPOSITION_CANCELLED,
            RunDisposition::SourceStale => WireDisposition::AUTOMATION_RUN_DISPOSITION_SOURCE_STALE,
            RunDisposition::WaitingHuman => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_HUMAN
            }
            RunDisposition::WaitingActionTime => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_ACTION_TIME
            }
            RunDisposition::ApprovalBlocked => {
                WireDisposition::AUTOMATION_RUN_DISPOSITION_APPROVAL_BLOCKED
            }
        };
        let source_type = match row.source_type.as_str() {
            "interaction_created" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_INTERACTION_CREATED
            }
            "task_overdue" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_OVERDUE,
            "deal_created" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CREATED,
            "deal_changed" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_DEAL_CHANGED,
            "case_assignment_changed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_CASE_ASSIGNMENT_CHANGED
            }
            "health_threshold_crossed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_HEALTH_THRESHOLD_CROSSED
            }
            "task_assignment_changed" => {
                auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_TASK_ASSIGNMENT_CHANGED
            }
            "schedule_due" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_SCHEDULE_DUE,
            "import_finished" => auto_wire::AutomationTrigger::AUTOMATION_TRIGGER_IMPORT_FINISHED,
            _ => {
                return Err(ConnectError::internal(
                    "ACTIVITIES_AUTOMATION_TRIGGER_INVALID",
                ));
            }
        };
        let condition_evidence = row.condition_evidence()?;
        let condition_evidence_available = condition_evidence.is_some();
        let condition_evidence = condition_evidence
            .unwrap_or_default()
            .into_iter()
            .map(|group| auto_wire::AutomationConditionGroupEvidence {
                predicate_outcomes: group
                    .into_iter()
                    .map(|outcome| {
                        use auto_wire::AutomationConditionOutcome as Outcome;
                        match outcome {
                            ConditionOutcome::Matched => {
                                Outcome::AUTOMATION_CONDITION_OUTCOME_MATCHED
                            }
                            ConditionOutcome::False => Outcome::AUTOMATION_CONDITION_OUTCOME_FALSE,
                            ConditionOutcome::Unknown => {
                                Outcome::AUTOMATION_CONDITION_OUTCOME_UNKNOWN
                            }
                        }
                        .into()
                    })
                    .collect(),
                ..Default::default()
            })
            .collect();
        #[derive(serde::Deserialize)]
        struct ImportResult {
            outcome: String,
            total_rows: i64,
            succeeded_rows: i64,
            invalid_rows: i64,
            checkpoint: i64,
        }
        let import_result = row
            .import_result_json
            .as_deref()
            .map(|value| {
                let result: ImportResult = serde_json::from_str(value)
                    .map_err(|_| ConnectError::internal("AUTOMATION_IMPORT_RESULT_INVALID"))?;
                Ok::<_, ConnectError>(auto_wire::AutomationImportResult {
                    outcome: result.outcome,
                    total_rows: result.total_rows,
                    succeeded_rows: result.succeeded_rows,
                    invalid_rows: result.invalid_rows,
                    checkpoint: result.checkpoint,
                    ..Default::default()
                })
            })
            .transpose()?;
        // Resolve the original immutable action identities once. The existing
        // gate governs exactly these effects; never infer a decision from a
        // Task receipt or expose a whole-run vote as an independent vote.
        let actions = row.action_evidence()?;
        let approval_gate = row
            .approval_gate()?
            .as_ref()
            .map(Self::approval_gate)
            .transpose()?
            .map(|mut gate| {
                gate.covered_task_ids = actions
                    .iter()
                    .map(|action| action.effect_key.clone())
                    .collect();
                gate
            });
        let quota_usage = |used, limit| auto_wire::AutomationQuotaUsage {
            used,
            limit,
            reached: used >= limit,
            ..Default::default()
        };
        let quota_snapshot = matches!(
            disposition,
            WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_CAPACITY
                | WireDisposition::AUTOMATION_RUN_DISPOSITION_WAITING_RATE_LIMIT
        )
        .then(|| auto_wire::AutomationQuotaSnapshot {
            rule_active: Some(quota_usage(
                row.rule_active_attempts,
                automation::MAX_RULE_ACTIVE_ATTEMPTS,
            ))
            .into(),
            tenant_active: Some(quota_usage(
                row.tenant_active_attempts,
                automation::MAX_TENANT_ACTIVE_ATTEMPTS,
            ))
            .into(),
            rule_recent: Some(quota_usage(
                row.rule_recent_attempts,
                automation::MAX_RULE_ATTEMPTS_PER_MINUTE,
            ))
            .into(),
            tenant_recent: Some(quota_usage(
                row.tenant_recent_attempts,
                automation::MAX_TENANT_ATTEMPTS_PER_MINUTE,
            ))
            .into(),
            ..Default::default()
        });
        use auto_wire::AutomationServiceScope as WireServiceScope;
        let service_initiation = (row.source_type == "interaction_created"
            && row.requested_by.starts_with("service:")
            && row.manual_initiator_version > 0)
            .then(|| auto_wire::AutomationServiceInitiation {
                member_version: row.manual_initiator_version,
                scope: WireServiceScope::AUTOMATION_SERVICE_SCOPE_INTERACTION_SINGLE_TASK.into(),
                ..Default::default()
            });
        Ok(auto_wire::AutomationRun {
            service_initiation: service_initiation.into(),
            quota_snapshot: quota_snapshot.into(),
            import_result: import_result.into(),
            condition_evidence_available,
            condition_evidence,
            rule_id: row.rule_id.clone(),
            rule_version: row.rule_version,
            source_event_id: row.source_event_id.clone(),
            interaction_id: row.interaction_id.clone(),
            source_type: source_type.into(),
            source_id: row.source_id.clone(),
            source_record_id: if !row.source_import_job_id.is_empty() {
                row.source_import_job_id.clone()
            } else if !row.source_overdue_task_id.is_empty() {
                row.source_overdue_task_id.clone()
            } else if !row.source_task_assignment_id.is_empty() {
                row.source_task_assignment_id.clone()
            } else if !row.source_health_id.is_empty() {
                row.source_health_id.clone()
            } else if !row.source_case_id.is_empty() {
                row.source_case_id.clone()
            } else if row.source_deal_id.is_empty() {
                row.source_id.clone()
            } else {
                row.source_deal_id.clone()
            },
            source_deal_action: row.source_deal_action.clone(),
            source_previous_record_id: row.source_health_previous_id.clone(),
            source_version: row.source_version,
            last_error_code: row.last_error_code.clone().unwrap_or_default(),
            task_id: row.task_id.clone(),
            omit_primary_task: row.omit_primary_task == 1,
            status: status.into(),
            requested_by: row.requested_by.clone(),
            original_request_id: row.original_request_id.clone(),
            original_intent_digest: if row.run_request_digest.len() == 64
                && row
                    .run_request_digest
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            {
                row.run_request_digest.clone()
            } else {
                String::new()
            },
            task_request_id: row.task_request_id.clone().unwrap_or_default(),
            created_at_unix_millis: row.created_at_unix_millis,
            completed_at_unix_millis: row.completed_at_unix_millis.unwrap_or_default(),
            completion_duration_millis: row
                .completed_at_unix_millis
                .filter(|&completed| {
                    row.status == "committed"
                        && row.created_at_unix_millis > 0
                        && completed >= row.created_at_unix_millis
                })
                .map(|completed| completed - row.created_at_unix_millis),
            disposition: disposition.into(),
            attempt_count: row.attempt_count,
            wait_until_unix_millis: row.wait_until_unix_millis,
            wait_released_at_unix_millis: row.wait_released_at_unix_millis,
            wait_calendar_id: row.wait_calendar_id.clone(),
            wait_calendar_version: row.wait_calendar_version,
            step_history: row
                .step_history()?
                .iter()
                .map(Self::step_event)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            action_evidence: {
                use auto_wire::AutomationActionAdmissionOutcome as WireOutcome;
                use auto_wire::AutomationActionPhase as WirePhase;
                use auto_wire::AutomationActionStopReason as WireStopReason;
                use automation::{ActionAdmissionOutcome, ActionPhase, ActionStopReason};
                use crm_activities::TaskPriority;
                use task_wire::TaskPriority as WirePriority;
                let mut confirmed = std::collections::BTreeSet::new();
                let mut evidence = Vec::new();
                for action in actions {
                    let dependencies_confirmed = action
                        .depends_on_task_ids
                        .iter()
                        .all(|id| confirmed.contains(id));
                    let action_phase = row.action_phase(&action, dependencies_confirmed)?;
                    let phase = match action_phase {
                        ActionPhase::Waiting => WirePhase::AUTOMATION_ACTION_PHASE_WAITING,
                        ActionPhase::WaitingDependency => {
                            WirePhase::AUTOMATION_ACTION_PHASE_WAITING_DEPENDENCY
                        }
                        ActionPhase::WaitingTime => WirePhase::AUTOMATION_ACTION_PHASE_WAITING_TIME,
                        ActionPhase::Admitted => WirePhase::AUTOMATION_ACTION_PHASE_ADMITTED,
                        ActionPhase::ReconcileReceipt => {
                            WirePhase::AUTOMATION_ACTION_PHASE_RECONCILE_RECEIPT
                        }
                        ActionPhase::Confirmed => WirePhase::AUTOMATION_ACTION_PHASE_CONFIRMED,
                        ActionPhase::Stopped(_) => WirePhase::AUTOMATION_ACTION_PHASE_STOPPED,
                    };
                    let stop_reason = match action_phase {
                        ActionPhase::Stopped(reason) => match reason {
                            ActionStopReason::OwnerRejected => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_OWNER_REJECTED
                            }
                            ActionStopReason::ApprovalTerminal => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_APPROVAL_TERMINAL
                            }
                            ActionStopReason::RunCancelled => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_RUN_CANCELLED
                            }
                            ActionStopReason::RunFailed => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_RUN_FAILED
                            }
                            ActionStopReason::RunBudgetExhausted => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_RUN_BUDGET_EXHAUSTED
                            }
                            ActionStopReason::RuleSuperseded => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_RULE_SUPERSEDED
                            }
                            ActionStopReason::SourceStale => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_SOURCE_STALE
                            }
                            ActionStopReason::ActionBudgetExhausted => {
                                WireStopReason::AUTOMATION_ACTION_STOP_REASON_ACTION_BUDGET_EXHAUSTED
                            }
                        },
                        _ => WireStopReason::AUTOMATION_ACTION_STOP_REASON_UNSPECIFIED,
                    };
                    if phase == WirePhase::AUTOMATION_ACTION_PHASE_CONFIRMED {
                        confirmed.insert(action.effect_key.clone());
                    }
                    let intent = action.task_intent()?;
                    let due_after_seconds = action.due_delay_seconds;
                    let admissions = action
                        .admissions
                        .iter()
                        .map(|admission| {
                            let outcome = match admission.outcome {
                                ActionAdmissionOutcome::InFlight => {
                                    WireOutcome::AUTOMATION_ACTION_ADMISSION_OUTCOME_IN_FLIGHT
                                }
                                ActionAdmissionOutcome::ReceiptObserved => {
                                    WireOutcome::AUTOMATION_ACTION_ADMISSION_OUTCOME_RECEIPT_OBSERVED
                                }
                                ActionAdmissionOutcome::Confirmed => {
                                    WireOutcome::AUTOMATION_ACTION_ADMISSION_OUTCOME_CONFIRMED
                                }
                                ActionAdmissionOutcome::Failed => {
                                    WireOutcome::AUTOMATION_ACTION_ADMISSION_OUTCOME_FAILED
                                }
                                ActionAdmissionOutcome::Unknown => {
                                    WireOutcome::AUTOMATION_ACTION_ADMISSION_OUTCOME_UNKNOWN
                                }
                            };
                            auto_wire::AutomationActionAdmission {
                                run_attempt: admission.run_attempt,
                                request_id: admission.request_id.clone(),
                                actor: admission.actor.clone(),
                                admitted_at_unix_millis: admission.admitted_at_unix_millis,
                                failure_kind: admission.failure_kind.clone(),
                                error_code: admission.error_code.clone(),
                                failed_at_unix_millis: admission.failed_at_unix_millis,
                                retry_not_before_unix_millis: admission
                                    .retry_not_before_unix_millis,
                                outcome: outcome.into(),
                                ..Default::default()
                            }
                        })
                        .collect();
                    let action_approval_gate = action
                        .approval_gate
                        .as_ref()
                        .map(Self::approval_gate)
                        .transpose()?
                        .map(|mut gate| {
                            gate.covered_task_ids = vec![action.effect_key.clone()];
                            gate
                        });
                    let approval_gate_status = action_approval_gate
                        .as_ref()
                        .or(approval_gate.as_ref())
                        .map_or_else(Default::default, |gate| gate.status);
                    evidence.push(auto_wire::AutomationActionEvidence {
                        advance_stage: action
                            .advance_stage()?
                            .as_ref()
                            .map(Self::advance_stage_wire)
                            .into(),
                        change_cadence: action
                            .change_cadence()?
                            .as_ref()
                            .map(Self::change_cadence_wire)
                            .into(),
                        create_document: action
                            .create_document()?
                            .as_ref()
                            .map(Self::create_document_wire)
                            .into(),
                        queue_purpose_contact: action
                            .queue_purpose_contact()?
                            .as_ref()
                            .map(Self::queue_purpose_contact_wire)
                            .into(),
                        publish_outbound: action
                            .publish_outbound()?
                            .as_ref()
                            .map(Self::publish_outbound_wire)
                            .into(),
                        send_web_chat: action
                            .send_web_chat()?
                            .as_ref()
                            .map(Self::send_web_chat_wire)
                            .into(),
                        change_document: action
                            .change_document()?
                            .as_ref()
                            .map(Self::change_document_wire)
                            .into(),
                        enroll_cadence: action
                            .enroll_cadence()?
                            .as_ref()
                            .map(Self::enroll_cadence_wire)
                            .into(),
                        escalate_sla: action
                            .escalate_sla()?
                            .as_ref()
                            .map(Self::escalate_sla_wire)
                            .into(),
                        approve_quote: action
                            .approve_quote()?
                            .as_ref()
                            .map(Self::approve_quote_wire)
                            .into(),
                        create_order: action
                            .create_order()?
                            .as_ref()
                            .map(Self::create_order_wire)
                            .into(),
                        apply_project_template: action
                            .apply_project_template()?
                            .as_ref()
                            .map(Self::planned_project_template_wire)
                            .into(),
                        action_number: action.action_number,
                        kind: Self::action_kind_wire(action.action_kind).into(),
                        resource_id: action.resource_id,
                        expected_resource_version: action.expected_resource_version,
                        capability_version: action.capability_version,
                        wait_for_completion: action.wait_for_completion == 1,
                        completion_join_any: action.completion_join_any == 1,
                        completion_pending: action.completion_pending == 1,
                        start_not_before_unix_millis: action.start_not_before_unix_millis,
                        confirmed_input_digest: action.confirmed_input_digest.unwrap_or_default(),
                        confirmed_at_unix_millis: action.confirmed_at_unix_millis,
                        unfinished_predecessor_ids: action.unfinished_predecessor_ids,
                        capability_method: action.action_kind.capability_method().to_owned(),
                        task_id: action.effect_key,
                        depends_on_task_ids: action.depends_on_task_ids,
                        task_subject: intent.subject,
                        description_patch: action.description_patch,
                        clear_due: action.clear_due == 1,
                        assignee_email: intent.assignee_email.unwrap_or_default(),
                        owner_team_id: intent.owner_team_id.unwrap_or_default(),
                        task_priority: match TaskPriority::from(intent.priority) {
                            TaskPriority::Low => WirePriority::TASK_PRIORITY_LOW,
                            TaskPriority::Normal => WirePriority::TASK_PRIORITY_NORMAL,
                            TaskPriority::High => WirePriority::TASK_PRIORITY_HIGH,
                            TaskPriority::Urgent => WirePriority::TASK_PRIORITY_URGENT,
                        }
                        .into(),
                        due_after_seconds,
                        reminder_after_seconds: action.reminder_after_seconds,
                        retry_delay_seconds: action.retry_delay_seconds,
                        attempt_limit: action.attempt_limit,
                        retry_not_before_unix_millis: action.retry_not_before_unix_millis,
                        approval_gate_status,
                        action_approval_gate: action_approval_gate.into(),
                        can_recover: action.can_recover == 1,
                        recovery: action
                            .recovery
                            .map(|grant| auto_wire::AutomationActionRecovery {
                                actor: grant.actor,
                                reason: grant.reason,
                                original_request_id: grant.request_id,
                                authorized_at_unix_millis: grant.authorized_at_unix_millis,
                                ..Default::default()
                            })
                            .into(),
                        attempt_count: action.effect_attempt_count,
                        receipt_observed: action.receipt_request_id.is_some(),
                        confirmed_request_id: action.confirmed_request_id.unwrap_or_default(),
                        phase: phase.into(),
                        stop_reason: stop_reason.into(),
                        admissions,
                        ..Default::default()
                    });
                }
                evidence
            },
            attempt_limit: row.attempt_limit,
            next_attempt_at_unix_millis: row.next_attempt_at_unix_millis,
            lease_until_unix_millis: row.lease_until_unix_millis,
            can_cancel: row.can_cancel(),
            cancelled_by: row.cancelled_by.clone().unwrap_or_default(),
            cancel_request_id: row.cancel_request_id.clone().unwrap_or_default(),
            cancelled_at_unix_millis: row.cancelled_at_unix_millis.unwrap_or_default(),
            approval_gate: approval_gate.into(),
            ..Default::default()
        })
    }
}
