//! Original Activities automation rule and manual execution D1 boundary.
//! No new authorization plane: Connect's compiled policy requires a signed
//! enrolled administrator. The single Task owner writes the actual Task,
//! original receipt and audit. This module only owns rule/run provenance.
use super::d1_write::{self, Confirmation};
use super::diagnostics::{self, AutomationFailureStage};
use super::{access, activity_interactions, activity_tasks, bind, now_nanos};
use connectrpc::{ConnectError, ErrorCode};
use crm_activities::automation::{
    AssignmentChangeFacts, AutomationRule, AutomationSource, AutomationTrigger, ConditionField,
    ConditionOperator, ConditionOutcome, DealChangeFacts, ExistingTaskTarget, HealthChangeFacts,
    ImportResultFacts, PlannedAutomationTask, PlannedTaskEffect, RelatedDealStatus, RuleConditions,
    ScheduleLocalFacts, TaskActionNode, overdue_threshold_reached,
};
use crm_activities::automation_approvals::{ApprovalMode, ApprovalPolicy};
use crm_activities::{TaskOwner, TaskPriority, TaskStatus, TeamId};
use crm_module_sdk::{ActorId, RecordId};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

pub(super) const MAX_ATTEMPTS: i64 = 5;
// A separate immutable operator receipt may authorize one additional attempt.
const MAX_RECOVERY_ATTEMPTS: i64 = MAX_ATTEMPTS + 1;
const MAX_SCHEDULED_BATCH: u32 = 50;
// One native Task action per attempt. Limit concurrent active leases across
// all revisions of a rule and all rules of a tenant, not durable intentions.
pub(super) const MAX_RULE_ACTIVE_ATTEMPTS: i64 = 4;
pub(super) const MAX_TENANT_ACTIVE_ATTEMPTS: i64 = 16;
// Rolling minute of durable starts, including failed attempts and all revisions.
pub(super) const MAX_RULE_ATTEMPTS_PER_MINUTE: i64 = 120;
pub(super) const MAX_TENANT_ATTEMPTS_PER_MINUTE: i64 = 480;
pub(super) const AUTOMATION_ACTOR: &str = "service:crm-automation";

fn default_approval_mode() -> String {
    "none".into()
}
fn no_approval(value: &str) -> bool {
    value == "none"
}
fn zero(value: &i64) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct RuleRow {
    pub rule_id: String,
    pub version: i64,
    pub trigger: String,
    pub enabled: i64,
    #[serde(default, skip_serializing_if = "zero")]
    pub retired: i64,
    #[serde(default, skip_serializing_if = "zero")]
    pub task_priority: i64,
    pub task_subject: String,
    pub assignee_email: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_team_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub action_source_rule_id: String,
    #[serde(default, skip_serializing_if = "zero")]
    pub action_source_version: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub process_metadata_json: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub draft_actions_json: String,
    #[serde(default, skip_serializing_if = "zero")]
    pub omit_primary_task: i64,
    pub due_after_seconds: i64,
    #[serde(default, skip_serializing_if = "zero")]
    pub reminder_after_seconds: i64,
    #[serde(default = "default_approval_mode")]
    pub approval_mode: String,
    #[serde(default)]
    pub first_approver: String,
    #[serde(default)]
    pub second_approver: String,
    #[serde(default)]
    pub approval_delay_seconds: i64,
    #[serde(default)]
    pub approval_expiry_seconds: i64,
    #[serde(default)]
    pub approval_join_any: i64,
    #[serde(default)]
    pub approval_escalation_slot: i64,
    #[serde(default)]
    pub approval_escalation_approver: String,
    #[serde(default)]
    pub approval_escalation_after_seconds: i64,
    #[serde(default)]
    pub conditions_json: String,
    #[serde(default)]
    pub wait_after_seconds: i64,
    #[serde(default)]
    pub overdue_grace_seconds: i64,
    #[serde(default)]
    pub retry_attempt_limit: i64,
    #[serde(default)]
    pub retry_delay_seconds: i64,
    #[serde(default)]
    pub wait_calendar_id: String,
    #[serde(default)]
    pub wait_calendar_version: i64,
    #[serde(default)]
    pub schedule_account_id: String,
    #[serde(default)]
    pub schedule_start_millis: i64,
    #[serde(default)]
    pub schedule_interval_seconds: i64,
    #[serde(default)]
    pub schedule_calendar_frequency: i64,
    #[serde(default)]
    pub schedule_calendar_interval: i64,
    #[serde(default)]
    pub schedule_calendar_count: i64,
    #[serde(default)]
    pub schedule_timezone: String,
    #[serde(default)]
    pub schedule_local_start: String,
    #[serde(default)]
    pub import_account_id: String,
}
#[derive(Clone, Serialize)]
pub(super) struct RuleInput {
    pub rule_id: String,
    pub trigger: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub retired: bool,
    #[serde(skip_serializing_if = "zero")]
    pub task_priority: i64,
    pub task_subject: String,
    pub assignee_email: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub owner_team_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub action_source_rule_id: String,
    #[serde(skip_serializing_if = "zero")]
    pub action_source_version: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub process_metadata_json: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub draft_actions_json: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub omit_primary_task: bool,
    pub due_after_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub reminder_after_seconds: i64,
    // Default omission preserves the exact pre-F2 digest for historical retries.
    #[serde(skip_serializing_if = "no_approval")]
    pub approval_mode: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub first_approver: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub second_approver: String,
    #[serde(skip_serializing_if = "zero")]
    pub approval_delay_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub approval_expiry_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub approval_join_any: i64,
    #[serde(skip_serializing_if = "zero")]
    pub approval_escalation_slot: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub approval_escalation_approver: String,
    #[serde(skip_serializing_if = "zero")]
    pub approval_escalation_after_seconds: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub conditions_json: String,
    #[serde(skip_serializing_if = "zero")]
    pub wait_after_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub overdue_grace_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub retry_attempt_limit: i64,
    #[serde(skip_serializing_if = "zero")]
    pub retry_delay_seconds: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub wait_calendar_id: String,
    #[serde(skip_serializing_if = "zero")]
    pub wait_calendar_version: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub schedule_account_id: String,
    #[serde(skip_serializing_if = "zero")]
    pub schedule_start_millis: i64,
    #[serde(skip_serializing_if = "zero")]
    pub schedule_interval_seconds: i64,
    #[serde(skip_serializing_if = "zero")]
    pub schedule_calendar_frequency: i64,
    #[serde(skip_serializing_if = "zero")]
    pub schedule_calendar_interval: i64,
    #[serde(skip_serializing_if = "zero")]
    pub schedule_calendar_count: i64,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub schedule_timezone: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub schedule_local_start: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub import_account_id: String,
}
pub(super) struct RuleSaved {
    pub rule: RuleRow,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}
#[derive(Deserialize)]
struct SourceRow {
    event_id: String,
    #[serde(default)]
    source_version: i64,
}
#[derive(Clone, Deserialize)]
pub(super) struct ApprovalGateRow {
    pub mode: String,
    pub first_approver: String,
    pub second_approver: String,
    pub join_any: i64,
    pub first_delegate: String,
    pub second_delegate: String,
    pub escalation_slot: i64,
    pub escalation_approver: String,
    pub escalation_due_unix_millis: i64,
    pub escalated_at_unix_millis: i64,
    pub first_decision: Option<String>,
    pub second_decision: Option<String>,
    pub not_before_unix_millis: i64,
    pub expires_at_unix_millis: i64,
    pub gate_status: String,
    pub pinned_subject: String,
    pub pinned_assignee_email: String,
    pub pinned_owner_team_id: String,
    pub pinned_due_at_unix_nanos: Option<i64>,
    pub pinned_due_after_seconds: i64,
    pub pinned_task_priority: String,
    pub pinned_reminder_after_seconds: i64,
}

#[derive(Clone, Deserialize)]
pub(super) struct ApprovalDecisionRow {
    pub run_seq: i64,
    pub action_number: i32,
    pub slot: i64,
    pub actor: String,
    pub decision: String,
    pub digest: String,
    pub request_id: String,
    pub decided_at_unix_millis: i64,
    pub delegate_email: String,
}

#[derive(Clone, Deserialize)]
pub(super) struct RunRow {
    pub seq: i64,
    pub rule_id: String,
    pub rule_version: i64,
    pub source_event_id: String,
    pub source_type: String,
    pub source_id: String,
    pub source_deal_id: String,
    pub source_case_id: String,
    pub source_health_id: String,
    pub source_health_previous_id: String,
    pub source_task_assignment_id: String,
    pub source_import_job_id: String,
    pub import_result_json: Option<String>,
    pub source_overdue_task_id: String,
    source_overdue_episode: i64,
    pub source_deal_action: String,
    pub source_version: i64,
    pub interaction_id: String,
    pub source_stale: i64,
    overdue_stale_ready: i64,
    pub condition_outcome: String,
    pub manual_initiator_version: i64,
    condition_evidence_json: String,
    pub wait_until_unix_millis: i64,
    pub wait_released_at_unix_millis: i64,
    pub wait_calendar_id: String,
    pub wait_calendar_version: i64,
    pub attempt_limit: i64,
    action_budget_exhausted: i64,
    claim_rejected: i64,
    graph_rejected: i64,
    graph_approval_blocked: i64,
    graph_human_blocked: i64,
    graph_time_blocked: i64,
    retry_delay_seconds: i64,
    pub failure_kind: String,
    step_history_json: String,
    action_evidence_json: String,
    pub last_error_code: Option<String>,
    pub task_id: String,
    pub task_intent: String,
    graph_task_intents_json: String,
    pub omit_primary_task: i64,
    task_due_delay_seconds: i64,
    task_due_anchor_millis: i64,
    reminder_after_seconds: i64,
    pub status: String,
    pub requested_by: String,
    pub original_request_id: String,
    pub run_request_digest: String,
    pub task_request_id: Option<String>,
    pub created_at_unix_millis: i64,
    pub completed_at_unix_millis: Option<i64>,
    reconcile_ready: i64,
    rule_current: i64,
    module_paused: i64,
    publisher_authorized: i64,
    assignee_active: i64,
    pub attempt_count: i64,
    pub next_attempt_at_unix_millis: i64,
    coordination_next_attempt_at_unix_millis: i64,
    pub lease_until_unix_millis: i64,
    lease_request_id: Option<String>,
    lease_active: i64,
    pub tenant_active_attempts: i64,
    pub rule_active_attempts: i64,
    pub tenant_recent_attempts: i64,
    pub rule_recent_attempts: i64,
    backoff_active: i64,
    cancel_ready: i64,
    cancel_key: Option<String>,
    pub cancel_request_id: Option<String>,
    pub cancelled_by: Option<String>,
    pub cancelled_at_unix_millis: Option<i64>,
    approval_status: Option<String>,
    approval_gate_json: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RunDisposition {
    Committed,
    RetryReady,
    WaitingAssignee,
    RuleSuperseded,
    ModulePaused,
    AuthorityMissing,
    ConditionFalse,
    ConditionUnknown,
    ReconcileReceipt,
    Executing,
    Backoff,
    AttemptsExhausted,
    Cancelled,
    SourceStale,
    ApprovalBlocked,
    WaitingTime,
    Failed,
    WaitingCapacity,
    WaitingRateLimit,
    WaitingHuman,
    WaitingActionTime,
}
#[derive(Deserialize)]
pub(super) struct StepEventRow {
    pub action_number: i32,
    pub kind: String,
    pub attempt: i64,
    pub request_id: String,
    pub at_unix_millis: i64,
    pub error_code: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ActionPhase {
    Waiting,
    WaitingDependency,
    WaitingTime,
    Admitted,
    ReconcileReceipt,
    Confirmed,
    Stopped(ActionStopReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ActionStopReason {
    OwnerRejected,
    ApprovalTerminal,
    RunCancelled,
    RunFailed,
    RunBudgetExhausted,
    RuleSuperseded,
    SourceStale,
    ActionBudgetExhausted,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum ActionAdmissionOutcome {
    InFlight,
    ReceiptObserved,
    Confirmed,
    Failed,
    Unknown,
}

#[derive(Clone, Deserialize)]
pub(super) struct ActionAdmissionRow {
    pub run_attempt: i64,
    pub request_id: String,
    pub actor: String,
    pub admitted_at_unix_millis: i64,
    pub outcome: ActionAdmissionOutcome,
    pub failure_kind: String,
    pub error_code: String,
    pub failed_at_unix_millis: i64,
    pub retry_not_before_unix_millis: i64,
}

#[derive(Clone, Deserialize)]
pub(super) struct ActionRecoveryRow {
    pub actor: String,
    pub reason: String,
    pub request_id: String,
    pub authorized_at_unix_millis: i64,
}

/// The persisted kind is permanently bound to this owner contract.
pub(super) use crm_activities::automation::TaskActionKind as ActionKind;

#[derive(Clone, Deserialize)]
pub(super) struct ActionEvidenceRow {
    pub action_number: i32,
    pub action_kind: ActionKind,
    pub capability_version: i32,
    pub effect_key: String,
    pub resource_id: String,
    pub expected_resource_version: i64,
    existing_task: Option<ExistingTaskTarget>,
    pub description_patch: Option<String>,
    pub clear_due: i64,
    pub depends_on_task_ids: Vec<String>,
    pub wait_for_completion: i64,
    pub completion_join_any: i64,
    pub completion_pending: i64,
    pub unfinished_predecessor_ids: Vec<String>,
    pub due_delay_seconds: i64,
    pub reminder_after_seconds: i64,
    pub retry_delay_seconds: i64,
    pub attempt_limit: i64,
    pub retry_not_before_unix_millis: i64,
    retry_due: i64,
    start_due: i64,
    pub start_not_before_unix_millis: i64,
    approval_status: String,
    pub approval_gate: Option<ApprovalGateRow>,
    pub can_recover: i64,
    pub recovery: Option<ActionRecoveryRow>,
    intent_json: String,
    attempt_count: i64,
    pub effect_attempt_count: i64,
    pub admissions: Vec<ActionAdmissionRow>,
    last_started_run_attempt: i64,
    lease_request_id: Option<String>,
    lease_until_unix_millis: i64,
    next_attempt_at_unix_millis: i64,
    due_anchor_millis: i64,
    action_due_anchor_millis: i64,
    failure_kind: String,
    last_error_code: Option<String>,
    pub receipt_request_id: Option<String>,
    pub confirmed_request_id: Option<String>,
    pub confirmed_input_digest: Option<String>,
    pub confirmed_at_unix_millis: i64,
}

#[derive(Deserialize)]
pub(super) struct ActionTaskIntent {
    pub subject: String,
    pub priority: activity_tasks::Priority,
    pub assignee_email: Option<String>,
    pub owner_team_id: Option<String>,
}

// Each owner keeps its original digest representation. Web Chat uses the
// existing domain-prefixed SHA-256 command digest, not a bare hexadecimal hash.
fn valid_confirmed_digest(kind: ActionKind, digest: &str) -> bool {
    let hash = if kind == ActionKind::SendWebChat {
        super::web_chat::command_digest_hash(digest)
    } else {
        Some(digest)
    };
    hash.is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

impl ActionEvidenceRow {
    fn approval_ready(&self) -> bool {
        matches!(self.approval_status.as_str(), "none" | "ready")
    }

    fn approval_terminal(&self) -> bool {
        matches!(
            self.approval_status.as_str(),
            "rejected" | "expired" | "superseded" | "cancelled" | "source_stale"
        )
    }

    fn rejected(&self) -> bool {
        self.admissions
            .iter()
            .any(|admission| admission.failure_kind == "rejected")
    }

    fn receipt_has_admission(&self) -> bool {
        self.receipt_request_id.as_ref().is_none_or(|receipt| {
            self.admissions
                .iter()
                .filter(|admission| &admission.request_id == receipt)
                .count()
                == 1
        })
    }

    pub(super) fn advance_stage(
        &self,
    ) -> Result<Option<crm_activities::automation::AdvanceStageAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            advance_stage: Option<crm_activities::automation::AdvanceStageAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.advance_stage.is_some() != (self.action_kind == ActionKind::AdvanceStage) {
            return Err(storage());
        }
        Ok(intent.advance_stage)
    }

    pub(super) fn enroll_cadence(
        &self,
    ) -> Result<Option<crm_activities::automation::EnrollCadenceAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            enroll_cadence: Option<crm_activities::automation::EnrollCadenceAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.enroll_cadence.is_some() != (self.action_kind == ActionKind::EnrollCadence) {
            return Err(storage());
        }
        Ok(intent.enroll_cadence)
    }

    pub(super) fn change_cadence(
        &self,
    ) -> Result<Option<crm_activities::automation::ChangeCadenceAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            change_cadence: Option<crm_activities::automation::ChangeCadenceAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.change_cadence.is_some() != (self.action_kind == ActionKind::ChangeCadence) {
            return Err(storage());
        }
        Ok(intent.change_cadence)
    }

    pub(super) fn create_document(
        &self,
    ) -> Result<Option<crm_activities::automation::CreateDocumentAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            create_document: Option<crm_activities::automation::CreateDocumentAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.create_document.is_some() != (self.action_kind == ActionKind::CreateDocument) {
            return Err(storage());
        }
        Ok(intent.create_document)
    }

    pub(super) fn queue_purpose_contact(
        &self,
    ) -> Result<Option<crm_activities::automation::QueuePurposeContactAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            queue_purpose_contact: Option<crm_activities::automation::QueuePurposeContactAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.queue_purpose_contact.is_some()
            != (self.action_kind == ActionKind::QueuePurposeContact)
        {
            return Err(storage());
        }
        Ok(intent.queue_purpose_contact)
    }

    pub(super) fn publish_outbound(
        &self,
    ) -> Result<Option<crm_activities::automation::PublishOutboundAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            publish_outbound: Option<crm_activities::automation::PublishOutboundAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.publish_outbound.is_some() != (self.action_kind == ActionKind::PublishOutbound) {
            return Err(storage());
        }
        Ok(intent.publish_outbound)
    }

    pub(super) fn send_web_chat(
        &self,
    ) -> Result<Option<crm_activities::automation::SendWebChatAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            send_web_chat: Option<crm_activities::automation::SendWebChatAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.send_web_chat.is_some() != (self.action_kind == ActionKind::SendWebChat) {
            return Err(storage());
        }
        Ok(intent.send_web_chat)
    }

    pub(super) fn change_document(
        &self,
    ) -> Result<Option<crm_activities::automation::ChangeDocumentAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            change_document: Option<crm_activities::automation::ChangeDocumentAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.change_document.is_some() != self.action_kind.is_document_change() {
            return Err(storage());
        }
        Ok(intent.change_document)
    }

    pub(super) fn escalate_sla(
        &self,
    ) -> Result<Option<crm_activities::automation::EscalateSlaAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            escalate_sla: Option<crm_activities::automation::EscalateSlaAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.escalate_sla.is_some() != (self.action_kind == ActionKind::EscalateSla) {
            return Err(storage());
        }
        Ok(intent.escalate_sla)
    }

    pub(super) fn approve_quote(
        &self,
    ) -> Result<Option<crm_activities::automation::ApproveQuoteAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            approve_quote: Option<crm_activities::automation::ApproveQuoteAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.approve_quote.is_some() != (self.action_kind == ActionKind::ApproveQuote) {
            return Err(storage());
        }
        Ok(intent.approve_quote)
    }

    pub(super) fn create_order(
        &self,
    ) -> Result<Option<crm_activities::automation::CreateOrderAction>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            create_order: Option<crm_activities::automation::CreateOrderAction>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.create_order.is_some() != (self.action_kind == ActionKind::CreateOrder) {
            return Err(storage());
        }
        Ok(intent.create_order)
    }

    pub(super) fn apply_project_template(
        &self,
    ) -> Result<Option<crm_activities::automation::PlannedProjectTemplate>, ConnectError> {
        #[derive(Deserialize)]
        struct Intent {
            apply_project_template: Option<crm_activities::automation::PlannedProjectTemplate>,
        }
        let intent: Intent = serde_json::from_str(&self.intent_json).map_err(|_| storage())?;
        if intent.apply_project_template.is_some()
            != (self.action_kind == ActionKind::ApplyProjectTemplate)
        {
            return Err(storage());
        }
        Ok(intent.apply_project_template)
    }

    pub(super) fn task_intent(&self) -> Result<ActionTaskIntent, ConnectError> {
        serde_json::from_str(&self.intent_json).map_err(|_| storage())
    }

    fn create_task_input(&self) -> Result<activity_tasks::CreateInput, ConnectError> {
        if self.action_kind != ActionKind::CreateTask
            || self.capability_version != self.action_kind.capability_version()
        {
            return Err(ConnectError::failed_precondition(
                "ACTIVITIES_AUTOMATION_CAPABILITY_UNSUPPORTED",
            ));
        }
        serde_json::from_str(&self.intent_json).map_err(|_| storage())
    }
}

impl RunRow {
    pub(super) fn action_evidence(&self) -> Result<Vec<ActionEvidenceRow>, ConnectError> {
        let actions: Vec<ActionEvidenceRow> = serde_json::from_str(&self.action_evidence_json)
            .map_err(|error| {
                diagnostics::automation_failure(
                    AutomationFailureStage::ActionEvidenceDecode,
                    &error.to_string(),
                );
                storage()
            })?;
        let intents: Vec<serde_json::Value> = serde_json::from_str(&self.graph_task_intents_json)
            .map_err(|error| {
            diagnostics::automation_failure(
                AutomationFailureStage::GraphIntentsDecode,
                &error.to_string(),
            );
            storage()
        })?;
        let graph = !intents.is_empty();
        let primary = self.omit_primary_task == 0;
        let offset = usize::from(!primary);
        if !(0..=1).contains(&self.omit_primary_task) {
            return Err(storage());
        }
        let valid = if self.condition_outcome != "matched" {
            actions.is_empty() && !graph
        } else {
            intents.len() <= 15
                && actions.len() == intents.len() + usize::from(primary)
                && !actions.is_empty()
                && (self.status != "committed"
                    || actions
                        .first()
                        .is_some_and(|action| action.confirmed_request_id == self.task_request_id))
                && actions.iter().enumerate().all(|(index, action)| {
                    action.action_number as usize == index + 1 + offset
                        && action.capability_version == action.action_kind.capability_version()
                        && (match action.action_kind {
                            ActionKind::CreateTask => {
                                action.resource_id == action.effect_key
                                    && action.expected_resource_version == 0
                            }
                            ActionKind::AdvanceStage => {
                                action.action_number > 1
                                    && matches!(
                                        self.source_type.as_str(),
                                        "deal_created" | "deal_changed"
                                    )
                                    && action.effect_key != action.resource_id
                                    && action.resource_id
                                        == if self.source_type == "deal_changed" {
                                            self.source_deal_id.as_str()
                                        } else {
                                            self.source_id.as_str()
                                        }
                                    && action.expected_resource_version == self.source_version
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.advance_stage().is_ok_and(|value| {
                                        value.is_some_and(|value| value.validate().is_ok())
                                    })
                            }
                            ActionKind::EnrollCadence => {
                                action.action_number > 1
                                    && self.manual_initiator_version == 0
                                    && action.resource_id == action.effect_key
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.enroll_cadence().is_ok_and(|value| {
                                        value.is_some_and(|value| value.validate().is_ok())
                                    })
                            }
                            ActionKind::ChangeCadence => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key != action.resource_id
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.change_cadence().is_ok_and(|value| {
                                        value.is_some_and(|target| {
                                            target.validate().is_ok()
                                                && target.enrollment_id == action.resource_id
                                                && target.enrollment_version
                                                    == action.expected_resource_version
                                        })
                                    })
                            }
                            ActionKind::CreateDocument => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key == action.resource_id
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.create_document().is_ok_and(|value| {
                                        value.is_some_and(|target| target.validate().is_ok())
                                    })
                            }
                            ActionKind::CreateOrder => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key == action.resource_id
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.create_order().is_ok_and(|value| {
                                        value.is_some_and(|target| target.validate().is_ok())
                                    })
                            }
                            ActionKind::QueuePurposeContact => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key == action.resource_id
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.queue_purpose_contact().is_ok_and(|value| {
                                        value.is_some_and(|target| target.validate().is_ok())
                                    })
                            }
                            ActionKind::PublishOutbound => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key == action.resource_id
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.publish_outbound().is_ok_and(|value| {
                                        value.is_some_and(|target| target.validate().is_ok())
                                    })
                            }
                            ActionKind::SendWebChat => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key == action.resource_id
                                    && action.expected_resource_version == 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.send_web_chat().is_ok_and(|value| {
                                        value.is_some_and(|target| target.validate().is_ok())
                                    })
                            }
                            ActionKind::IssueDocument
                            | ActionKind::CancelDocumentDraft
                            | ActionKind::VoidDocument => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key != action.resource_id
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.change_document().is_ok_and(|value| {
                                        value.is_some_and(|target| {
                                            target.validate(action.action_kind).is_ok()
                                                && target.document_id == action.resource_id
                                                && target.document_version
                                                    == action.expected_resource_version
                                        })
                                    })
                            }
                            ActionKind::ApproveQuote => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key != action.resource_id
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.approve_quote().is_ok_and(|value| {
                                        value.is_some_and(|value| {
                                            value.validate().is_ok()
                                                && value.quote_id == action.resource_id
                                                && value.quote_version
                                                    == action.expected_resource_version
                                        })
                                    })
                            }
                            ActionKind::ApplyProjectTemplate => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key != action.resource_id
                                    && action.expected_resource_version > 0
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.apply_project_template().is_ok_and(|value| {
                                        value.is_some_and(|value| {
                                            value.validate_occurrence(
                                                self.source_version,
                                                &action.effect_key,
                                            ) && value.target.project_id == action.resource_id
                                        })
                                    })
                            }
                            ActionKind::EscalateSla => {
                                action.action_number > 1
                                    && self.source_type == "schedule_due"
                                    && self.manual_initiator_version == 0
                                    && action.effect_key != action.resource_id
                                    && action.due_delay_seconds == 0
                                    && action.reminder_after_seconds == 0
                                    && action.escalate_sla().is_ok_and(|value| {
                                        value.is_some_and(|value| {
                                            value.validate().is_ok()
                                                && value.case_id == action.resource_id
                                                && value.case_version
                                                    == action.expected_resource_version
                                        })
                                    })
                            }
                            ActionKind::UpdateTask
                            | ActionKind::ScheduleReminder
                            | ActionKind::CompleteTask => {
                                action.action_number > 1
                                    && action.effect_key != action.resource_id
                                    && (if let Some(target) = &action.existing_task {
                                        let mut prior =
                                            actions[..index].iter().filter(|previous| {
                                                previous.existing_task.as_ref() == Some(target)
                                            });
                                        action.resource_id == target.task_id
                                            && action.expected_resource_version
                                                == target.version + prior.clone().count() as i64
                                            && prior.next_back().is_none_or(|previous| {
                                                action
                                                    .depends_on_task_ids
                                                    .contains(&previous.effect_key)
                                            })
                                    } else if (self.source_type == "task_overdue"
                                        && action.resource_id == self.source_overdue_task_id)
                                        || (self.source_type == "task_assignment_changed"
                                            && action.resource_id == self.source_task_assignment_id)
                                    {
                                        index + 1 == actions.len()
                                            && action.expected_resource_version
                                                == self.source_version
                                            && actions[..index].iter().all(|prior| {
                                                action
                                                    .depends_on_task_ids
                                                    .contains(&prior.effect_key)
                                            })
                                    } else {
                                        actions[..index].iter().any(|prior| {
                                            prior.action_kind == ActionKind::CreateTask
                                                && prior.resource_id == action.resource_id
                                        }) && action.expected_resource_version
                                            == 1 + actions[..index]
                                                .iter()
                                                .filter(|prior| {
                                                    matches!(
                                                        prior.action_kind,
                                                        ActionKind::UpdateTask
                                                            | ActionKind::ScheduleReminder
                                                            | ActionKind::CompleteTask
                                                    ) && prior.resource_id == action.resource_id
                                                })
                                                .count()
                                                as i64
                                            && actions[..index]
                                                .iter()
                                                .rfind(|prior| {
                                                    prior.resource_id == action.resource_id
                                                })
                                                .is_some_and(|prior| {
                                                    action
                                                        .depends_on_task_ids
                                                        .contains(&prior.effect_key)
                                                })
                                    })
                                    && (0..=1).contains(&action.clear_due)
                                    && (action.clear_due == 0 || action.due_delay_seconds == 0)
                                    && (if action.action_kind == ActionKind::ScheduleReminder {
                                        (1..=31_536_000).contains(&action.reminder_after_seconds)
                                    } else {
                                        action.reminder_after_seconds == 0
                                    })
                            }
                        })
                        && (0..=1).contains(&action.wait_for_completion)
                        && (0..=1).contains(&action.completion_join_any)
                        && (0..=1).contains(&action.completion_pending)
                        && (action.completion_join_any == 0
                            || (action.wait_for_completion == 1
                                && action.depends_on_task_ids.len() >= 2))
                        && (action.completion_pending == 1)
                            == (action.wait_for_completion == 1
                                && if action.completion_join_any == 1 {
                                    action.unfinished_predecessor_ids.len()
                                        == action.depends_on_task_ids.len()
                                } else {
                                    !action.unfinished_predecessor_ids.is_empty()
                                })
                        && (action.wait_for_completion == 1
                            || action.unfinished_predecessor_ids.is_empty())
                        && action
                            .unfinished_predecessor_ids
                            .iter()
                            .all(|id| action.depends_on_task_ids.contains(id))
                        && (action.action_kind == ActionKind::ScheduleReminder
                            || (0..=action.due_delay_seconds)
                                .contains(&action.reminder_after_seconds))
                        && (action.action_number != 1
                            || action.reminder_after_seconds == self.reminder_after_seconds)
                        && (1..=3600).contains(&action.retry_delay_seconds)
                        && (action.action_number != 1
                            || action.retry_delay_seconds == self.retry_delay_seconds)
                        && action.attempt_count == self.attempt_count
                        && (1..=MAX_RECOVERY_ATTEMPTS).contains(&action.attempt_limit)
                        && (action.recovery.is_some() || action.attempt_limit <= MAX_ATTEMPTS)
                        && (0..=1).contains(&action.can_recover)
                        && action.recovery.as_ref().is_none_or(|grant| {
                            action.can_recover == 0
                                && !grant.actor.is_empty()
                                && !grant.reason.is_empty()
                                && !grant.request_id.is_empty()
                                && grant.authorized_at_unix_millis > 0
                        })
                        && action.attempt_limit <= self.attempt_limit
                        && (0..=1).contains(&action.retry_due)
                        && (0..=1).contains(&action.start_due)
                        && (action.start_not_before_unix_millis == 0
                            || (action.action_number > 1
                                && (1_000..=31_536_000_000).contains(
                                    &(action.start_not_before_unix_millis
                                        - self.created_at_unix_millis),
                                )))
                        && action.retry_not_before_unix_millis >= 0
                        && action.approval_gate.as_ref().is_none_or(|gate| {
                            action.action_number > 1 && gate.gate_status == action.approval_status
                        })
                        && action.effect_attempt_count >= 0
                        && action.effect_attempt_count <= action.attempt_limit
                        && action.effect_attempt_count <= self.attempt_count
                        && (if graph {
                            action.admissions.len() as i64 == action.effect_attempt_count
                                && action.admissions.iter().all(|admission| {
                                    admission.run_attempt > 0
                                        && admission.run_attempt <= self.attempt_count
                                        && !admission.request_id.is_empty()
                                        && !admission.actor.is_empty()
                                        && admission.admitted_at_unix_millis > 0
                                        && (if admission.failure_kind.is_empty() {
                                            admission.outcome != ActionAdmissionOutcome::Failed
                                                && admission.error_code.is_empty()
                                                && admission.failed_at_unix_millis == 0
                                                && admission.retry_not_before_unix_millis == 0
                                        } else {
                                            matches!(
                                                admission.failure_kind.as_str(),
                                                "rejected" | "retryable" | "unknown"
                                            ) && admission.outcome == ActionAdmissionOutcome::Failed
                                                && !admission.error_code.is_empty()
                                                && admission.failed_at_unix_millis
                                                    >= admission.admitted_at_unix_millis
                                                && admission.retry_not_before_unix_millis
                                                    >= admission.failed_at_unix_millis
                                                && action.receipt_request_id.as_deref()
                                                    != Some(admission.request_id.as_str())
                                        })
                                })
                                && action
                                    .admissions
                                    .windows(2)
                                    .all(|pair| pair[0].run_attempt < pair[1].run_attempt)
                                && action
                                    .admissions
                                    .last()
                                    .map_or(0, |admission| admission.run_attempt)
                                    == action.last_started_run_attempt
                                && action.last_started_run_attempt >= action.effect_attempt_count
                                && action.last_started_run_attempt <= self.attempt_count
                                && action.receipt_has_admission()
                        } else {
                            action.effect_attempt_count == self.attempt_count
                                && action.last_started_run_attempt == 0
                                && action.admissions.is_empty()
                        })
                        && action.lease_request_id == self.lease_request_id
                        && action.lease_until_unix_millis == self.lease_until_unix_millis
                        && action.next_attempt_at_unix_millis
                            == self.coordination_next_attempt_at_unix_millis
                        && action.due_anchor_millis == self.task_due_anchor_millis
                        && action.action_due_anchor_millis >= 0
                        && (action.action_number == 1
                            || (action.effect_attempt_count == 0)
                                == (action.action_due_anchor_millis == 0))
                        && action.failure_kind == self.failure_kind
                        && action.last_error_code == self.last_error_code
                        && (action.confirmed_request_id.is_none()
                            || action.confirmed_request_id == action.receipt_request_id)
                        && match &action.confirmed_input_digest {
                            Some(digest) => {
                                action.confirmed_request_id.is_some()
                                    && valid_confirmed_digest(action.action_kind, digest)
                                    && action.confirmed_at_unix_millis >= 0
                            }
                            None => {
                                action.confirmed_request_id.is_none()
                                    && action.confirmed_at_unix_millis == 0
                            }
                        }
                        && (self.status != "committed" || action.confirmed_request_id.is_some())
                        && (graph
                            || self.status == "committed"
                            || action.confirmed_request_id.is_none())
                        && (if primary && index == 0 {
                            action.effect_key == self.task_id
                                && action.due_delay_seconds == self.task_due_delay_seconds
                                && action.depends_on_task_ids.is_empty()
                                && action.intent_json == self.task_intent
                                && (self.status != "committed"
                                    || action.confirmed_request_id == self.task_request_id)
                        } else {
                            intents[index - usize::from(primary)]
                                .get("id")
                                .and_then(|id| id.as_str())
                                == Some(action.effect_key.as_str())
                                && serde_json::from_str::<serde_json::Value>(&action.intent_json)
                                    .is_ok_and(|intent| {
                                        intent == intents[index - usize::from(primary)]
                                    })
                                && action.depends_on_task_ids.iter().all(|id| {
                                    actions[..index].iter().any(|prior| {
                                        prior.effect_key == *id
                                            && (action.receipt_request_id.is_none()
                                                || prior.confirmed_request_id.is_some())
                                    })
                                })
                        })
                })
        };
        if !valid {
            diagnostics::automation_failure(
                AutomationFailureStage::ActionEvidenceValidate,
                "ACTIVITIES_AUTOMATION_ACTION_EVIDENCE_MISMATCH",
            );
            return Err(ConnectError::unavailable(
                "ACTIVITIES_AUTOMATION_ACTION_EVIDENCE_MISMATCH",
            ));
        }
        Ok(actions)
    }

    pub(super) fn action_phase(
        &self,
        action: &ActionEvidenceRow,
        dependencies_confirmed: bool,
    ) -> Result<ActionPhase, ConnectError> {
        if action.confirmed_request_id.is_some() {
            return Ok(ActionPhase::Confirmed);
        }
        if action.receipt_request_id.is_some() {
            return Ok(ActionPhase::ReconcileReceipt);
        }
        let disposition = self.disposition()?;
        if action.rejected() {
            return Ok(ActionPhase::Stopped(ActionStopReason::OwnerRejected));
        }
        if action.approval_terminal() {
            return Ok(ActionPhase::Stopped(ActionStopReason::ApprovalTerminal));
        }
        let run_stop = match disposition {
            RunDisposition::Cancelled => Some(ActionStopReason::RunCancelled),
            RunDisposition::Failed => Some(ActionStopReason::RunFailed),
            RunDisposition::AttemptsExhausted => Some(ActionStopReason::RunBudgetExhausted),
            RunDisposition::RuleSuperseded => Some(ActionStopReason::RuleSuperseded),
            RunDisposition::SourceStale => Some(ActionStopReason::SourceStale),
            _ => None,
        };
        if let Some(reason) = run_stop {
            // Distinguish the effect that exhausted its own budget from
            // other effects stopped by the coordination disposition.
            if reason == ActionStopReason::RunBudgetExhausted
                && action.effect_attempt_count >= action.attempt_limit
            {
                return Ok(ActionPhase::Stopped(
                    ActionStopReason::ActionBudgetExhausted,
                ));
            }
            return Ok(ActionPhase::Stopped(reason));
        }
        if self.graph_task_intents_json != "[]"
            && action.effect_attempt_count >= action.attempt_limit
            && !(self.lease_active == 1
                && action.admissions.last().is_some_and(|admission| {
                    admission.run_attempt == self.attempt_count
                        && admission.outcome == ActionAdmissionOutcome::InFlight
                }))
        {
            return Ok(ActionPhase::Stopped(
                ActionStopReason::ActionBudgetExhausted,
            ));
        }
        if !dependencies_confirmed || action.completion_pending == 1 {
            return Ok(ActionPhase::WaitingDependency);
        }
        if action.start_due == 0 && action.approval_ready() {
            return Ok(ActionPhase::WaitingTime);
        }
        if disposition == RunDisposition::Executing
            && (self.graph_task_intents_json == "[]"
                || action.admissions.last().is_some_and(|admission| {
                    admission.run_attempt == self.attempt_count
                        && admission.outcome == ActionAdmissionOutcome::InFlight
                }))
        {
            return Ok(ActionPhase::Admitted);
        }
        Ok(ActionPhase::Waiting)
    }

    pub(super) fn condition_evidence(
        &self,
    ) -> Result<Option<Vec<Vec<ConditionOutcome>>>, ConnectError> {
        if self.condition_evidence_json.is_empty() {
            return Ok(None);
        }
        serde_json::from_str(&self.condition_evidence_json)
            .map(Some)
            .map_err(|_| storage())
    }
    pub(super) fn step_history(&self) -> Result<Vec<StepEventRow>, ConnectError> {
        serde_json::from_str(&self.step_history_json).map_err(|_| storage())
    }
    pub(super) fn approval_gate(&self) -> Result<Option<ApprovalGateRow>, ConnectError> {
        self.approval_gate_json
            .as_deref()
            .map(|value| serde_json::from_str(value).map_err(|_| storage()))
            .transpose()
    }
    pub(super) fn can_cancel(&self) -> bool {
        self.cancel_ready == 1
    }

    fn capacity_full(&self) -> bool {
        self.tenant_active_attempts >= MAX_TENANT_ACTIVE_ATTEMPTS
            || self.rule_active_attempts >= MAX_RULE_ACTIVE_ATTEMPTS
    }

    fn rate_limit_full(&self) -> bool {
        self.tenant_recent_attempts >= MAX_TENANT_ATTEMPTS_PER_MINUTE
            || self.rule_recent_attempts >= MAX_RULE_ATTEMPTS_PER_MINUTE
    }

    pub(super) fn disposition(&self) -> Result<RunDisposition, ConnectError> {
        match self.status.as_str() {
            "committed" => Ok(RunDisposition::Committed),
            "pending" if self.cancel_request_id.is_some() => Ok(RunDisposition::Cancelled),
            "pending" if self.condition_outcome == "false" => Ok(RunDisposition::ConditionFalse),
            "pending" if self.condition_outcome == "unknown" => {
                Ok(RunDisposition::ConditionUnknown)
            }
            "pending" if self.reconcile_ready == 1 => Ok(RunDisposition::ReconcileReceipt),
            "pending" if self.source_stale == 1 => Ok(RunDisposition::SourceStale),
            "pending"
                if self.claim_rejected == 1
                    || (self.graph_rejected == 1 && self.lease_active == 0) =>
            {
                Ok(RunDisposition::Failed)
            }
            "pending" if self.module_paused == 1 => Ok(RunDisposition::ModulePaused),
            "pending" if self.rule_current != 1 => Ok(RunDisposition::RuleSuperseded),
            "pending" if self.publisher_authorized != 1 => Ok(RunDisposition::AuthorityMissing),
            "pending" if self.assignee_active != 1 => Ok(RunDisposition::WaitingAssignee),
            "pending"
                if self
                    .approval_status
                    .as_deref()
                    .is_some_and(|status| status != "ready") =>
            {
                Ok(RunDisposition::ApprovalBlocked)
            }
            "pending"
                if self.wait_until_unix_millis > 0 && self.wait_released_at_unix_millis == 0 =>
            {
                Ok(RunDisposition::WaitingTime)
            }
            "pending" if self.lease_active == 1 => Ok(RunDisposition::Executing),
            "pending"
                if self.attempt_count >= self.attempt_limit
                    || self.action_budget_exhausted == 1 =>
            {
                Ok(RunDisposition::AttemptsExhausted)
            }
            "pending" if self.graph_approval_blocked == 1 => Ok(RunDisposition::ApprovalBlocked),
            "pending" if self.graph_human_blocked == 1 => Ok(RunDisposition::WaitingHuman),
            "pending" if self.graph_time_blocked == 1 => Ok(RunDisposition::WaitingActionTime),
            "pending" if self.backoff_active == 1 => Ok(RunDisposition::Backoff),
            "pending" if self.capacity_full() => Ok(RunDisposition::WaitingCapacity),
            "pending" if self.rate_limit_full() => Ok(RunDisposition::WaitingRateLimit),
            "pending" => Ok(RunDisposition::RetryReady),
            _ => Err(ConnectError::internal(
                "ACTIVITIES_AUTOMATION_RUN_STATUS_INVALID",
            )),
        }
    }
}
pub(super) struct RunSaved {
    pub run: RunRow,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

fn storage() -> ConnectError {
    ConnectError::unavailable("ACTIVITIES_AUTOMATION_D1_UNAVAILABLE")
}
fn invalid(code: &'static str) -> ConnectError {
    ConnectError::invalid_argument(code)
}

pub(super) fn rule_id(value: &str) -> Result<RecordId, ConnectError> {
    if value != value.trim() || value.contains('/') {
        return Err(invalid("ACTIVITIES_AUTOMATION_RULE_ID_INVALID"));
    }
    RecordId::try_new(value.to_owned())
        .map_err(|_| invalid("ACTIVITIES_AUTOMATION_RULE_ID_INVALID"))
}

// Use the original lockfile-pinned IANA resolver. No host timezone, browser
// resolution, or new date library. Reject ambiguous and nonexistent times.
fn resolve_schedule_local(local: &str, zone: &str) -> Result<i64, ConnectError> {
    use crm_core_contracts::{LocalTimeResolution, UtcInstant};
    let invalid_local = || invalid("AUTOMATION_SCHEDULE_LOCAL_TIME_INVALID");
    if local.len() != 19
        || !local.is_ascii()
        || local
            .as_bytes()
            .iter()
            .enumerate()
            .any(|(index, byte)| match index {
                4 | 7 => *byte != b'-',
                10 => *byte != b'T',
                13 | 16 => *byte != b':',
                _ => !byte.is_ascii_digit(),
            })
        || zone.is_empty()
        || zone.len() > 128
        || zone.trim() != zone
        || zone.chars().any(char::is_control)
    {
        return Err(invalid_local());
    }
    let instant = UtcInstant::resolve_local(
        local.parse().map_err(|_| invalid_local())?,
        zone,
        LocalTimeResolution::Reject,
    )
    .map_err(|_| invalid_local())?;
    let millis = instant.unix_nanos() / 1_000_000;
    if !(1..=8_000_000_000_000).contains(&millis) {
        return Err(invalid_local());
    }
    Ok(millis)
}

// The original Activities finite civil-date policy is the sole date calculator.
// Resolve each local date separately so the wall clock remains stable over DST.
fn calendar_occurrence_dates(
    input: &RuleInput,
) -> Result<Vec<(i64, crm_core_contracts::CalendarDate)>, ConnectError> {
    use crm_activities::{TaskRecurrence, TaskRecurrenceFrequency};
    use crm_core_contracts::CalendarDate;
    let invalid_series = || invalid("AUTOMATION_SCHEDULE_CALENDAR_INVALID");
    let local = !input.schedule_timezone.is_empty() || !input.schedule_local_start.is_empty();
    let frequency = match input.schedule_calendar_frequency {
        0 if input.schedule_calendar_interval == 0
            && input.schedule_calendar_count == 0
            && !local =>
        {
            return Ok(Vec::new());
        }
        1 => TaskRecurrenceFrequency::Daily,
        2 => TaskRecurrenceFrequency::Weekly,
        3 => TaskRecurrenceFrequency::Monthly,
        _ => return Err(invalid_series()),
    };
    if input.trigger != "schedule_due" || input.schedule_interval_seconds != 0 {
        return Err(invalid_series());
    }
    let recurrence = TaskRecurrence::try_new(
        frequency,
        u16::try_from(input.schedule_calendar_interval).map_err(|_| invalid_series())?,
        u16::try_from(input.schedule_calendar_count).map_err(|_| invalid_series())?,
    )
    .map_err(|_| invalid_series())?;
    let anchor = if local {
        if resolve_schedule_local(&input.schedule_local_start, &input.schedule_timezone)?
            != input.schedule_start_millis
        {
            return Err(invalid_series());
        }
        let start = &input.schedule_local_start;
        CalendarDate::try_new(
            start[..4].parse().map_err(|_| invalid_series())?,
            start[5..7].parse().map_err(|_| invalid_series())?,
            start[8..10].parse().map_err(|_| invalid_series())?,
        )
        .map_err(|_| invalid_series())?
    } else {
        CalendarDate::from_utc_unix_nanos(
            input
                .schedule_start_millis
                .checked_mul(1_000_000)
                .ok_or_else(invalid_series)?,
        )
        .map_err(|_| invalid_series())?
    };
    recurrence
        .dates(anchor)
        .map_err(|_| invalid_series())?
        .into_iter()
        .map(|date| {
            if local {
                let date_time = format!(
                    "{:04}-{:02}-{:02}T{}",
                    date.year(),
                    date.month(),
                    date.day(),
                    &input.schedule_local_start[11..]
                );
                return resolve_schedule_local(&date_time, &input.schedule_timezone)
                    .map(|millis| (millis, date));
            }
            anchor
                .days_until(date)
                .checked_mul(86_400_000)
                .and_then(|offset| input.schedule_start_millis.checked_add(offset))
                .filter(|millis| (1..=8_000_000_000_000).contains(millis))
                .map(|millis| (millis, date))
                .ok_or_else(invalid_series)
        })
        .collect()
}

fn calendar_occurrences(input: &RuleInput) -> Result<Vec<i64>, ConnectError> {
    Ok(calendar_occurrence_dates(input)?
        .into_iter()
        .map(|(millis, _)| millis)
        .collect())
}

fn schedule_local_facts(
    input: &RuleInput,
    occurrence_millis: i64,
) -> Result<Option<ScheduleLocalFacts>, ConnectError> {
    if input.schedule_timezone.is_empty() {
        return Ok(None);
    }
    use crm_core_contracts::CalendarDate;
    let invalid_series = || invalid("AUTOMATION_SCHEDULE_CALENDAR_INVALID");
    let date = calendar_occurrence_dates(input)?
        .into_iter()
        .find(|(millis, _)| *millis == occurrence_millis)
        .map(|(_, date)| date)
        .ok_or_else(invalid_series)?;
    let epoch = CalendarDate::try_new(1970, 1, 1).map_err(|_| invalid_series())?;
    // The local anchor time is already validated by calendar_occurrence_dates.
    let hour = input.schedule_local_start[11..13]
        .parse::<i64>()
        .map_err(|_| invalid_series())?;
    Ok(Some(ScheduleLocalFacts {
        weekday: (epoch.days_until(date) + 3).rem_euclid(7) + 1,
        hour,
    }))
}

fn task_priority(code: i64) -> Result<TaskPriority, ConnectError> {
    match code {
        0 => Ok(TaskPriority::High),
        1 => Ok(TaskPriority::Low),
        2 => Ok(TaskPriority::Normal),
        4 => Ok(TaskPriority::Urgent),
        _ => Err(invalid("AUTOMATION_TASK_PRIORITY_INVALID")),
    }
}

fn action_priority(priority: TaskPriority) -> activity_tasks::Priority {
    match priority {
        TaskPriority::Low => activity_tasks::Priority::Low,
        TaskPriority::Normal => activity_tasks::Priority::Normal,
        TaskPriority::High => activity_tasks::Priority::High,
        TaskPriority::Urgent => activity_tasks::Priority::Urgent,
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProcessMetadata {
    pub workspace_version: i64,
    pub text_label: String,
    pub text_value: String,
    pub number_label: String,
    pub number_value: Option<i64>,
}

impl ProcessMetadata {
    pub(super) fn validate(&self) -> Result<(), ConnectError> {
        if !(1..=9_007_199_254_740_991).contains(&self.workspace_version)
            || (self.text_label.is_empty() && self.number_label.is_empty())
            || self.text_label.is_empty() != self.text_value.is_empty()
            || self.text_value.trim() != self.text_value
            || self.text_value.chars().count() > 240
            || self.text_value.chars().any(char::is_control)
            || self.number_label.is_empty() != self.number_value.is_none()
            || self
                .number_value
                .is_some_and(|number| !(0..=1_000_000).contains(&number))
        {
            return Err(invalid("AUTOMATION_PROCESS_METADATA_INVALID"));
        }
        Ok(())
    }

    pub(super) fn decode(value: &str) -> Result<Option<Self>, ConnectError> {
        if value.is_empty() {
            return Ok(None);
        }
        let metadata: Self = serde_json::from_str(value)
            .map_err(|_| invalid("AUTOMATION_PROCESS_METADATA_INVALID"))?;
        metadata.validate()?;
        Ok(Some(metadata))
    }
}

pub(super) fn check(input: &RuleInput, version: i64) -> Result<AutomationRule, ConnectError> {
    let _ = ProcessMetadata::decode(&input.process_metadata_json)?;
    if input.retired && input.enabled {
        return Err(invalid("AUTOMATION_RETIRED_RULE_MUST_BE_DISABLED"));
    }
    let trigger = match input.trigger.as_str() {
        "interaction_created" => AutomationTrigger::InteractionCreated,
        "deal_created" => AutomationTrigger::DealCreated,
        "deal_changed" => AutomationTrigger::DealChanged,
        "case_assignment_changed" => AutomationTrigger::CaseAssignmentChanged,
        "health_threshold_crossed" => AutomationTrigger::HealthThresholdCrossed,
        "task_assignment_changed" => AutomationTrigger::TaskAssignmentChanged,
        "task_overdue" => AutomationTrigger::TaskOverdue,
        "schedule_due" => AutomationTrigger::ScheduleDue,
        "import_finished" => AutomationTrigger::ImportFinished,
        _ => return Err(invalid("ACTIVITIES_AUTOMATION_TRIGGER_NOT_ENABLED")),
    };
    if version <= 0
        || input.due_after_seconds < 0
        || input.due_after_seconds > 31_536_000
        || !(0..=input.due_after_seconds).contains(&input.reminder_after_seconds)
        || !(0..=31_536_000).contains(&input.wait_after_seconds)
        || !(0..=31_536_000).contains(&input.overdue_grace_seconds)
        || (input.overdue_grace_seconds > 0 && trigger != AutomationTrigger::TaskOverdue)
        || !(0..=MAX_ATTEMPTS).contains(&input.retry_attempt_limit)
        || !(0..=1).contains(&input.approval_join_any)
        || !(0..=3600).contains(&input.retry_delay_seconds)
        || (input.wait_calendar_id.is_empty() != (input.wait_calendar_version == 0))
        || input.wait_calendar_version < 0
        || (!input.wait_calendar_id.is_empty() && input.wait_after_seconds == 0)
        || input.wait_calendar_id.trim() != input.wait_calendar_id
        || input.wait_calendar_id.len() > 200
        || input.wait_calendar_id.chars().any(char::is_control)
        || (input.assignee_email.is_empty() == input.owner_team_id.is_empty())
        || input.assignee_email.starts_with("team:")
        || input.assignee_email.starts_with("service:")
        || input.assignee_email.trim() != input.assignee_email
        || (input.action_source_rule_id.is_empty() != (input.action_source_version == 0))
        || !(0..=9_007_199_254_740_991).contains(&input.action_source_version)
    {
        return Err(invalid("ACTIVITIES_AUTOMATION_RULE_INVALID"));
    }
    if trigger == AutomationTrigger::ScheduleDue {
        if RecordId::try_new(input.schedule_account_id.clone()).is_err()
            || !(1..=8_000_000_000_000).contains(&input.schedule_start_millis)
            || !(0..=31_536_000).contains(&input.schedule_interval_seconds)
        {
            return Err(invalid("AUTOMATION_SCHEDULE_INVALID"));
        }
    } else if !input.schedule_account_id.is_empty()
        || input.schedule_start_millis != 0
        || input.schedule_interval_seconds != 0
    {
        return Err(invalid("AUTOMATION_SCHEDULE_INVALID"));
    }
    if (trigger == AutomationTrigger::ImportFinished
        && RecordId::try_new(input.import_account_id.clone()).is_err())
        || (trigger != AutomationTrigger::ImportFinished && !input.import_account_id.is_empty())
    {
        return Err(invalid("AUTOMATION_IMPORT_ACCOUNT_INVALID"));
    }
    let _ = calendar_occurrences(input)?;
    let approval = ApprovalPolicy {
        mode: ApprovalMode::from_code(&input.approval_mode).map_err(|e| invalid_code(e.code))?,
        first_approver: input.first_approver.clone(),
        second_approver: input.second_approver.clone(),
        delay_seconds: input.approval_delay_seconds,
        expiry_seconds: input.approval_expiry_seconds,
        join_any: input.approval_join_any == 1,
    };
    approval.validate(true).map_err(|e| invalid_code(e.code))?;
    approval
        .validate_escalation(
            input.approval_escalation_slot,
            &input.approval_escalation_approver,
            input.approval_escalation_after_seconds,
        )
        .map_err(|e| invalid_code(e.code))?;
    let owner = if input.owner_team_id.is_empty() {
        TaskOwner::Actor(
            ActorId::try_new(input.assignee_email.clone())
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_INVALID"))?,
        )
    } else {
        TaskOwner::Team(
            TeamId::try_new(input.owner_team_id.clone())
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_INVALID"))?,
        )
    };
    let value = AutomationRule {
        rule_id: rule_id(&input.rule_id)?,
        version,
        trigger,
        task_subject: input.task_subject.clone(),
        target: owner,
        priority: task_priority(input.task_priority)?,
        due_after_seconds: (input.due_after_seconds > 0).then_some(input.due_after_seconds),
        enabled: input.enabled,
        conditions: RuleConditions::decode(&input.conditions_json)
            .map_err(|error| invalid_code(error.code))?,
    };
    value.validate().map_err(|e| invalid_code(e.code))?;
    if input.schedule_timezone.is_empty()
        && value.conditions.as_ref().is_some_and(|conditions| {
            conditions.any_of.iter().any(|group| {
                group.all_of.iter().any(|predicate| {
                    matches!(
                        predicate.field,
                        ConditionField::ScheduleLocalWeekday | ConditionField::ScheduleLocalHour
                    )
                })
            })
        })
    {
        return Err(invalid("AUTOMATION_SCHEDULE_LOCAL_CONDITION_ZONE_REQUIRED"));
    }
    if value.conditions.as_ref().is_some_and(|conditions| {
        conditions.any_of.iter().any(|group| {
            group.task_action.as_ref().is_some_and(|action| {
                action
                    .due_after_seconds
                    .is_some_and(|seconds| seconds < input.reminder_after_seconds)
            })
        })
    }) {
        return Err(invalid("ACTIVITIES_AUTOMATION_BRANCH_DEADLINE_INVALID"));
    }
    Ok(value)
}
fn invalid_code(code: String) -> ConnectError {
    ConnectError::invalid_argument(code)
}

pub(super) fn wire_input(row: &RuleRow) -> RuleInput {
    RuleInput {
        rule_id: row.rule_id.clone(),
        trigger: row.trigger.clone(),
        enabled: row.enabled == 1,
        retired: row.retired == 1,
        task_priority: row.task_priority,
        task_subject: row.task_subject.clone(),
        assignee_email: row.assignee_email.clone(),
        owner_team_id: row.owner_team_id.clone(),
        action_source_rule_id: row.action_source_rule_id.clone(),
        action_source_version: row.action_source_version,
        process_metadata_json: row.process_metadata_json.clone(),
        draft_actions_json: row.draft_actions_json.clone(),
        omit_primary_task: row.omit_primary_task == 1,
        due_after_seconds: row.due_after_seconds,
        reminder_after_seconds: row.reminder_after_seconds,
        approval_mode: row.approval_mode.clone(),
        first_approver: row.first_approver.clone(),
        second_approver: row.second_approver.clone(),
        approval_delay_seconds: row.approval_delay_seconds,
        approval_expiry_seconds: row.approval_expiry_seconds,
        approval_join_any: row.approval_join_any,
        approval_escalation_slot: row.approval_escalation_slot,
        approval_escalation_approver: row.approval_escalation_approver.clone(),
        approval_escalation_after_seconds: row.approval_escalation_after_seconds,
        conditions_json: row.conditions_json.clone(),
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
        schedule_calendar_frequency: row.schedule_calendar_frequency,
        schedule_calendar_interval: row.schedule_calendar_interval,
        schedule_calendar_count: row.schedule_calendar_count,
        schedule_timezone: row.schedule_timezone.clone(),
        schedule_local_start: row.schedule_local_start.clone(),
    }
}
pub(super) fn definition_digest(row: &RuleRow) -> Result<String, ConnectError> {
    let bytes = serde_json::to_vec(&("crm.automation.definition/v1", wire_input(row)))
        .map_err(|_| storage())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

pub(super) fn verify_definition_digest(row: &RuleRow, expected: &str) -> Result<(), ConnectError> {
    if !expected.is_empty() && definition_digest(row)? != expected {
        return Err(invalid("AUTOMATION_DEFINITION_DIGEST_MISMATCH"));
    }
    Ok(())
}

fn digest(
    input: &RuleInput,
    version: Option<i64>,
    draft_version: Option<i64>,
) -> Result<String, ConnectError> {
    let intent = match draft_version {
        Some(draft) => json!(["publish_automation_draft", input, version, draft]),
        None => json!(["put_automation_rule", input, version]),
    };
    let bytes = serde_json::to_vec(&intent).map_err(|_| storage())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
async fn receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> worker::Result<Option<d1_write::Receipt>> {
    bind(db,
        "SELECT digest,state,original_request_id FROM crm_activity_automation_rule_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)])?
        .first::<d1_write::Receipt>(None).await
}
fn saved_receipt(
    value: d1_write::Receipt,
    expected_digest: &str,
    rule: &str,
    replayed: bool,
) -> Result<RuleSaved, ConnectError> {
    if value.digest != expected_digest {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    let stored: RuleRow = serde_json::from_str(&value.state).map_err(|_| storage())?;
    if stored.rule_id != rule {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    Ok(RuleSaved {
        rule: stored,
        replayed,
        original_request_id: value.original_request_id,
    })
}
pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<RuleRow>, ConnectError> {
    bind(
        db,
        concat!(
            "SELECT id AS rule_id,version,CASE WHEN import_account_id<>'' THEN 'import_finished' WHEN schedule_start_millis>0 THEN 'schedule_due' WHEN is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN is_deal_changed=1 THEN 'deal_changed' ELSE trigger_kind END AS trigger,enabled,retired,task_priority,task_subject,",
            "CASE WHEN owner_team_id='' THEN assignee_email ELSE '' END AS assignee_email,owner_team_id,action_source_rule_id,action_source_version,process_metadata_json,draft_actions_json,omit_primary_task,due_after_seconds,reminder_after_seconds,approval_mode,first_approver,second_approver,",
            "approval_delay_seconds,approval_expiry_seconds,approval_join_any,approval_escalation_slot,approval_escalation_approver,approval_escalation_after_seconds,conditions_json,wait_after_seconds,overdue_grace_seconds,retry_attempt_limit,retry_delay_seconds,wait_calendar_id,wait_calendar_version,schedule_account_id,schedule_start_millis,schedule_interval_seconds,schedule_calendar_frequency,schedule_calendar_interval,schedule_calendar_count,schedule_timezone,schedule_local_start,import_account_id FROM crm_activity_automation_rules",
            " WHERE tenant=? AND id=?"
        ),
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )
    .map_err(|_| storage())?
    .first::<RuleRow>(None)
    .await
    .map_err(|_| storage())
}
/// Read the original immutable publication, never the current mutable rule.
pub(super) async fn get_version(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: i64,
) -> Result<Option<RuleRow>, ConnectError> {
    if version <= 0 {
        return Err(invalid("ACTIVITIES_AUTOMATION_RULE_VERSION_INVALID"));
    }
    #[derive(Deserialize)]
    struct VersionState {
        state: String,
    }
    let stored = bind(
        db,
        "SELECT state FROM crm_activity_automation_rule_versions WHERE tenant=? AND rule_id=? AND version=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_f64(version as f64),
        ],
    )
    .map_err(|_| storage())?
    .first::<VersionState>(None)
    .await
    .map_err(|_| storage())?;
    stored
        .map(|saved| {
            let rule: RuleRow = serde_json::from_str(&saved.state).map_err(|_| storage())?;
            if rule.rule_id != id || rule.version != version {
                return Err(storage());
            }
            Ok(rule)
        })
        .transpose()
}
pub(super) async fn get_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<d1_write::Receipt>, ConnectError> {
    receipt(db, tenant, key).await.map_err(|_| storage())
}
pub(super) fn draft_actions(
    value: &str,
) -> Result<Vec<crm_activities::automation::TaskActionNode>, ConnectError> {
    if value.is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(value).map_err(|_| invalid("ACTIVITIES_AUTOMATION_ACTION_INVALID"))
}

/// Both a saved graph and a transient simulation must pass the same checks,
/// even if the representative source does not produce an executable plan.
pub(super) fn normalize_task_nodes(
    actions: &[crm_activities::automation::TaskActionNode],
    input: &RuleInput,
) -> Result<Vec<crm_activities::automation::TaskActionNode>, ConnectError> {
    let conditions =
        RuleConditions::decode(&input.conditions_json).map_err(|error| invalid_code(error.code))?;
    let shortest_due = conditions
        .iter()
        .flat_map(|conditions| &conditions.any_of)
        .filter_map(|group| group.task_action.as_ref()?.due_after_seconds)
        .fold(input.due_after_seconds, i64::min);
    let mut ordered =
        crm_activities::automation::ordered_task_nodes(!input.omit_primary_task, actions)
            .map_err(|error| invalid_code(error.code))?
            .into_iter()
            .cloned()
            .collect::<Vec<_>>();
    if ordered.iter().any(|node| {
        matches!(
            node.escalate_sla.as_ref(),
            Some(crm_activities::automation::SlaEscalationDefinition::Policy(
                _
            ))
        )
    }) && (!input.omit_primary_task || ordered.len() != 1 || conditions.is_some())
    {
        return Err(invalid(
            "ACTIVITIES_AUTOMATION_SLA_POLICY_REQUIRES_STANDALONE_RULE",
        ));
    }
    for node in &mut ordered {
        node.depends_on.sort_unstable();
        if node.kind == ActionKind::AdvanceStage
            && !matches!(input.trigger.as_str(), "deal_created" | "deal_changed")
        {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_ADVANCE_STAGE_SOURCE_REQUIRED",
            ));
        }
        if node.kind == ActionKind::ChangeCadence
            && (input.trigger != "schedule_due"
                || input.schedule_interval_seconds != 0
                || input.schedule_calendar_frequency != 0
                || !input.omit_primary_task)
        {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_CHANGE_CADENCE_ONE_OFF_REQUIRED",
            ));
        }
        if (node.kind == ActionKind::CreateDocument
            || node.kind == ActionKind::QueuePurposeContact
            || node.kind == ActionKind::PublishOutbound
            || node.kind == ActionKind::SendWebChat
            || node.kind.is_document_change())
            && (input.trigger != "schedule_due"
                || input.schedule_interval_seconds != 0
                || input.schedule_calendar_frequency != 0
                || !input.omit_primary_task)
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_ONE_OFF_REQUIRED"));
        }
        if node.kind == ActionKind::CreateOrder
            && (input.trigger != "schedule_due"
                || input.schedule_interval_seconds != 0
                || input.schedule_calendar_frequency != 0
                || !input.omit_primary_task)
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ORDER_ONE_OFF_REQUIRED"));
        }
        if node.kind == ActionKind::ApproveQuote
            && (input.trigger != "schedule_due"
                || input.schedule_interval_seconds != 0
                || input.schedule_calendar_frequency != 0
                || !input.omit_primary_task
                || input.approval_mode != "none")
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_ONE_OFF_REQUIRED"));
        }
        if node.kind == ActionKind::ApplyProjectTemplate && input.trigger != "schedule_due" {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_SOURCE_REQUIRED",
            ));
        }
        if node.kind == ActionKind::EscalateSla && input.trigger != "schedule_due" {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_ESCALATE_SLA_SOURCE_REQUIRED",
            ));
        }
        if node.kind == ActionKind::EnrollCadence && input.trigger == "interaction_created" {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_ENROLL_CADENCE_SOURCE_REQUIRED",
            ));
        }
        if let Some(email) = &node.assignee_email {
            let canonical = super::access_members::email(email)
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_INVALID"))?;
            if canonical != *email {
                return Err(invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_INVALID"));
            }
        }
        if !node.kind.is_create_task() {
            if node.target_action_key.as_deref()
                == Some(crm_activities::automation::SOURCE_TASK_TARGET)
                && !matches!(
                    input.trigger.as_str(),
                    "task_overdue" | "task_assignment_changed"
                )
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_TASK_REQUIRED"));
            }
            continue;
        }
        let reminder = node
            .reminder_after_seconds
            .unwrap_or(input.reminder_after_seconds);
        let due = node.due_after_seconds.unwrap_or(shortest_due);
        if reminder > due {
            return Err(invalid("ACTIVITIES_AUTOMATION_BRANCH_DEADLINE_INVALID"));
        }
    }
    Ok(ordered)
}

fn normalize_rule(input: &mut RuleInput, version: i64) -> Result<AutomationRule, ConnectError> {
    if input.omit_primary_task || !input.draft_actions_json.is_empty() {
        let actions = draft_actions(&input.draft_actions_json)?;
        let ordered = normalize_task_nodes(&actions, input)?;
        input.draft_actions_json = if ordered.is_empty() {
            String::new()
        } else {
            serde_json::to_string(&ordered).map_err(|_| storage())?
        };
    }
    if !input.schedule_timezone.is_empty() || !input.schedule_local_start.is_empty() {
        let start = resolve_schedule_local(&input.schedule_local_start, &input.schedule_timezone)?;
        if input.schedule_start_millis != 0 && input.schedule_start_millis != start {
            return Err(invalid("AUTOMATION_SCHEDULE_LOCAL_TIME_INVALID"));
        }
        input.schedule_start_millis = start;
    }
    check(input, version)
}

fn uses_primary_owner(input: &RuleInput) -> Result<bool, ConnectError> {
    Ok(!input.omit_primary_task
        || draft_actions(&input.draft_actions_json)?
            .iter()
            .any(|node| {
                node.kind.is_create_task()
                    && node.assignee_email.is_none()
                    && node.owner_team_id.is_none()
            }))
}

async fn owner_active(
    db: &D1Database,
    tenant: &str,
    email: &str,
    team: &str,
) -> Result<bool, ConnectError> {
    if team.is_empty() {
        super::access_members::valid_assignee(db, tenant, email)
            .await
            .map_err(|_| storage())
    } else {
        super::access_teams::eligible(db, tenant, team)
            .await
            .map_err(|_| storage())
    }
}

/// Read-only dependency validation shared by draft simulation and publication.
async fn validate_dependencies(
    db: &D1Database,
    tenant: &str,
    input: &RuleInput,
) -> Result<(), ConnectError> {
    validate_existing_targets(db, tenant, input).await?;
    let metadata = ProcessMetadata::decode(&input.process_metadata_json)?;
    if let Some(metadata) = &metadata {
        let schema = super::access_workspace::read(db, tenant, Some(metadata.workspace_version))
            .await
            .map_err(|_| storage())?
            .ok_or_else(|| invalid("AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH"))?;
        if metadata.text_label != schema.values.process_text_field
            || metadata.number_label != schema.values.process_number_field
        {
            return Err(invalid("AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH"));
        }
        if !schema.values.accepts_process_text(&metadata.text_value) {
            return Err(invalid("AUTOMATION_PROCESS_TEXT_LENGTH_INVALID"));
        }
        if !schema.values.accepts_process_number(metadata.number_value) {
            return Err(invalid("AUTOMATION_PROCESS_NUMBER_RANGE_INVALID"));
        }
    }
    // Existing published rules keep their immutable schema. Only a new
    // enabled publication must satisfy the current tenant configuration.
    // Disabling or retiring an old rule must never be blocked by a new field.
    if input.enabled {
        let current = super::access_workspace::read(db, tenant, None)
            .await
            .map_err(|_| storage())?
            .ok_or_else(storage)?;
        if metadata.as_ref().map_or("", |m| m.text_label.as_str())
            != current.values.process_text_field
            || metadata.as_ref().map_or("", |m| m.number_label.as_str())
                != current.values.process_number_field
        {
            return Err(invalid("AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH"));
        }
        if !current
            .values
            .accepts_process_text(metadata.as_ref().map_or("", |m| m.text_value.as_str()))
        {
            return Err(invalid("AUTOMATION_PROCESS_TEXT_LENGTH_INVALID"));
        }
        if !current
            .values
            .accepts_process_number(metadata.as_ref().and_then(|m| m.number_value))
        {
            return Err(invalid("AUTOMATION_PROCESS_NUMBER_RANGE_INVALID"));
        }
    }
    if let Some(conditions) =
        RuleConditions::decode(&input.conditions_json).map_err(|error| invalid_code(error.code))?
    {
        conditions
            .validate_definition_budget()
            .map_err(|error| invalid_code(error.code))?;
        for group in &conditions.any_of {
            let Some(source) = &group.source else {
                continue;
            };
            let invalid_source = || invalid("ACTIVITIES_AUTOMATION_GROUP_SOURCE_INVALID");
            if source.rule_id == input.rule_id {
                return Err(invalid_source());
            }
            let original = get_version(db, tenant, &source.rule_id, source.version)
                .await?
                .ok_or_else(invalid_source)?;
            if original.trigger != input.trigger {
                return Err(invalid_source());
            }
            let source_conditions = RuleConditions::decode(&original.conditions_json)
                .map_err(|_| invalid_source())?
                .ok_or_else(invalid_source)?;
            let original_group = source_conditions
                .any_of
                .get((source.group_number - 1) as usize)
                .ok_or_else(invalid_source)?;
            if original_group.source.is_some() || original_group.all_of != group.all_of {
                return Err(invalid_source());
            }
        }
    }
    if !input.action_source_rule_id.is_empty() {
        let invalid_source = || invalid("AUTOMATION_ACTION_SOURCE_INVALID");
        if input.action_source_rule_id == input.rule_id {
            return Err(invalid_source());
        }
        rule_id(&input.action_source_rule_id).map_err(|_| invalid_source())?;
        let original = get_version(
            db,
            tenant,
            &input.action_source_rule_id,
            input.action_source_version,
        )
        .await?
        .ok_or_else(invalid_source)?;
        let pinned = draft_actions(&original.draft_actions_json)?;
        let composed = draft_actions(&input.draft_actions_json)?;
        // The imported graph is an immutable prefix. Continuations join all
        // its original effects; no new run or mutable runtime lookup.
        let extends_source = composed.starts_with(&pinned)
            && composed[pinned.len()..].iter().all(|node| {
                (input.omit_primary_task || node.depends_on.iter().any(|key| key == "primary"))
                    && pinned
                        .iter()
                        .all(|original| node.depends_on.contains(&original.key))
            });
        if !original.action_source_rule_id.is_empty()
            || original.omit_primary_task != i64::from(input.omit_primary_task)
            || original.task_subject != input.task_subject
            || original.task_priority != input.task_priority
            || original.assignee_email != input.assignee_email
            || original.owner_team_id != input.owner_team_id
            || original.due_after_seconds != input.due_after_seconds
            || original.reminder_after_seconds != input.reminder_after_seconds
            || original.retry_attempt_limit != input.retry_attempt_limit
            || original.retry_delay_seconds != input.retry_delay_seconds
            || !extends_source
        {
            return Err(invalid_source());
        }
    }
    if input.enabled
        && uses_primary_owner(input)?
        && !owner_active(db, tenant, &input.assignee_email, &input.owner_team_id).await?
    {
        return Err(invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_NOT_ACTIVE"));
    }
    if matches!(input.trigger.as_str(), "schedule_due" | "import_finished") {
        let destination = if input.trigger == "import_finished" {
            &input.import_account_id
        } else {
            &input.schedule_account_id
        };
        let exists = bind(
            db,
            "SELECT id FROM crm_account_records WHERE tenant=? AND id=?",
            &[JsValue::from_str(tenant), JsValue::from_str(destination)],
        )
        .map_err(|_| storage())?
        .first::<serde_json::Value>(None)
        .await
        .map_err(|_| storage())?;
        if exists.is_none() {
            return Err(invalid(if input.trigger == "import_finished" {
                "AUTOMATION_IMPORT_ACCOUNT_NOT_FOUND"
            } else {
                "AUTOMATION_SCHEDULE_ACCOUNT_NOT_FOUND"
            }));
        }
    }
    // Resolve only the exact immutable revision through the existing Support
    // calendar owner. Never rebind a published rule to a later calendar.
    if !input.wait_calendar_id.is_empty() {
        let calendar = super::support_sla::get_calendar(
            db,
            tenant,
            &input.wait_calendar_id,
            Some(input.wait_calendar_version),
        )
        .await
        .map_err(|_| storage())?
        .ok_or_else(|| invalid("AUTOMATION_WAIT_CALENDAR_NOT_FOUND"))?;
        if (input.enabled && !calendar.calendar.active)
            || calendar.calculation_version != crm_support::sla::CALCULATION_VERSION
            || calendar.calendar.validate().is_err()
        {
            return Err(invalid("AUTOMATION_WAIT_CALENDAR_INVALID"));
        }
    }
    if input.enabled {
        for node in draft_actions(&input.draft_actions_json)? {
            if (node.assignee_email.is_some() || node.owner_team_id.is_some())
                && !owner_active(
                    db,
                    tenant,
                    node.assignee_email.as_deref().unwrap_or_default(),
                    node.owner_team_id.as_deref().unwrap_or_default(),
                )
                .await?
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_NOT_ACTIVE"));
            }
            if let Some(policy) = &node.approval_policy {
                for email in policy.approvers() {
                    if !super::access_members::get(db, tenant, email)
                        .await
                        .map_err(|_| storage())?
                        .is_some_and(|member| member.active == 1 && member.role == "admin")
                    {
                        return Err(invalid("ACTIVITIES_AUTOMATION_APPROVER_NOT_ACTIVE"));
                    }
                }
            }
        }
    }
    if input.enabled && input.approval_mode != "none" {
        for email in [
            &input.first_approver,
            &input.second_approver,
            &input.approval_escalation_approver,
        ] {
            if !email.is_empty()
                && !super::access_members::get(db, tenant, email)
                    .await
                    .map_err(|_| storage())?
                    .is_some_and(|member| member.active == 1 && member.role == "admin")
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_APPROVER_NOT_ACTIVE"));
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub(super) struct DraftRow {
    pub rule_id: String,
    pub draft_version: i64,
    pub base_version: i64,
    pub current_version: i64,
    pub current_retired: i64,
    pub actor: String,
    pub request_id: String,
    state: String,
    digest: String,
}

impl DraftRow {
    pub(super) fn candidate(&self) -> Result<RuleRow, ConnectError> {
        let rule: RuleRow = serde_json::from_str(&self.state).map_err(|_| storage())?;
        if rule.rule_id != self.rule_id || rule.version != self.base_version + 1 {
            return Err(storage());
        }
        Ok(rule)
    }
}

pub(super) async fn preview_draft(
    db: &D1Database,
    principal: &access::Actor,
    mut input: RuleInput,
    base: i64,
) -> Result<(RuleRow, Option<RuleRow>), ConnectError> {
    if principal.role != "admin" || principal.scope_grant_id.is_some() {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_DRAFT_ADMIN_REQUIRED",
        ));
    }
    if !(0..9_007_199_254_740_991).contains(&base) {
        return Err(invalid("AUTOMATION_DRAFT_VERSION_INVALID"));
    }
    let tenant = &principal.tenant;
    let id = rule_id(&input.rule_id)?;
    let current = get(db, tenant, id.as_str()).await?;
    if input.retired || current.as_ref().is_some_and(|row| row.retired == 1) {
        return Err(invalid("AUTOMATION_RULE_RETIRED"));
    }
    if current.as_ref().map_or(0, |row| row.version) != base {
        return Err(ConnectError::aborted(
            "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT",
        ));
    }
    normalize_rule(&mut input, base + 1)?;
    validate_dependencies(db, tenant, &input).await?;
    Ok((draft_candidate(input, base + 1), current))
}

fn draft_candidate(input: RuleInput, version: i64) -> RuleRow {
    RuleRow {
        rule_id: input.rule_id,
        version,
        trigger: input.trigger,
        enabled: i64::from(input.enabled),
        retired: i64::from(input.retired),
        task_priority: input.task_priority,
        task_subject: input.task_subject,
        assignee_email: input.assignee_email,
        owner_team_id: input.owner_team_id,
        action_source_rule_id: input.action_source_rule_id,
        action_source_version: input.action_source_version,
        process_metadata_json: input.process_metadata_json,
        draft_actions_json: input.draft_actions_json,
        omit_primary_task: i64::from(input.omit_primary_task),
        due_after_seconds: input.due_after_seconds,
        reminder_after_seconds: input.reminder_after_seconds,
        approval_mode: input.approval_mode,
        first_approver: input.first_approver,
        second_approver: input.second_approver,
        approval_delay_seconds: input.approval_delay_seconds,
        approval_expiry_seconds: input.approval_expiry_seconds,
        approval_join_any: input.approval_join_any,
        approval_escalation_slot: input.approval_escalation_slot,
        approval_escalation_approver: input.approval_escalation_approver,
        approval_escalation_after_seconds: input.approval_escalation_after_seconds,
        conditions_json: input.conditions_json,
        wait_after_seconds: input.wait_after_seconds,
        overdue_grace_seconds: input.overdue_grace_seconds,
        retry_attempt_limit: input.retry_attempt_limit,
        retry_delay_seconds: input.retry_delay_seconds,
        wait_calendar_id: input.wait_calendar_id,
        wait_calendar_version: input.wait_calendar_version,
        schedule_account_id: input.schedule_account_id,
        schedule_start_millis: input.schedule_start_millis,
        schedule_interval_seconds: input.schedule_interval_seconds,
        schedule_calendar_frequency: input.schedule_calendar_frequency,
        schedule_calendar_interval: input.schedule_calendar_interval,
        schedule_calendar_count: input.schedule_calendar_count,
        schedule_timezone: input.schedule_timezone,
        schedule_local_start: input.schedule_local_start,
        import_account_id: input.import_account_id,
    }
}

const DRAFT_SELECT: &str = "SELECT d.rule_id,d.draft_version,d.base_version,d.actor,d.request_id,d.state,d.digest,COALESCE(r.version,0) AS current_version,COALESCE(r.retired,0) AS current_retired FROM crm_activity_automation_draft_versions d LEFT JOIN crm_activity_automation_rules r ON r.tenant=d.tenant AND r.id=d.rule_id";

pub(super) async fn get_draft(
    db: &D1Database,
    tenant: &str,
    rule: &str,
    version: Option<i64>,
) -> Result<Option<DraftRow>, ConnectError> {
    rule_id(rule)?;
    if version.is_some_and(|v| !(1..=9_007_199_254_740_991).contains(&v)) {
        return Err(invalid("AUTOMATION_DRAFT_VERSION_INVALID"));
    }
    bind(
        db,
        &format!("{DRAFT_SELECT} WHERE d.tenant=?1 AND d.rule_id=?2 AND (?3 IS NULL OR d.draft_version=?3) ORDER BY d.draft_version DESC LIMIT 1"),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(rule),
            version.map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        ],
    )
    .map_err(|_| storage())?
    .first::<DraftRow>(None)
    .await
    .map_err(|_| storage())
}

pub(super) async fn draft_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> worker::Result<Option<DraftRow>> {
    bind(
        db,
        &format!("{DRAFT_SELECT} WHERE d.tenant=? AND d.idem_key=?"),
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<DraftRow>(None)
    .await
}

#[derive(Clone, Copy)]
pub(super) enum DraftBaseFilter {
    All,
    Current,
    Stale,
    Archived,
}

impl DraftBaseFilter {
    const fn predicate(self) -> &'static str {
        match self {
            Self::All => "1=1",
            Self::Current => "COALESCE(r.retired,0)=0 AND d.base_version=COALESCE(r.version,0)",
            Self::Stale => "COALESCE(r.retired,0)=0 AND d.base_version<>COALESCE(r.version,0)",
            Self::Archived => "COALESCE(r.retired,0)=1",
        }
    }
}

pub(super) async fn list_drafts(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: u32,
    base_state: DraftBaseFilter,
    search: &str,
) -> Result<Vec<DraftRow>, ConnectError> {
    bind(
        db,
        &format!(
            "{DRAFT_SELECT} WHERE d.tenant=?1 AND d.rule_id>?2 AND d.draft_version=(SELECT MAX(x.draft_version) FROM crm_activity_automation_draft_versions x WHERE x.tenant=d.tenant AND x.rule_id=d.rule_id) AND (?4='' OR instr(d.rule_id,?4)>0 OR instr(json_extract(d.state,'$.task_subject'),?4)>0) AND {} ORDER BY d.rule_id LIMIT ?3",
            base_state.predicate()
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(after),
            JsValue::from_f64(size as f64),
            JsValue::from_str(search),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<DraftRow>()
    .map_err(|_| storage())
}

fn checked_draft_receipt(row: DraftRow, hash: &str, rule: &str) -> Result<DraftRow, ConnectError> {
    if row.digest != hash || row.rule_id != rule {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    row.candidate()?;
    Ok(row)
}

pub(super) struct DraftSaveGuard<'a> {
    pub base: i64,
    pub expected: Option<i64>,
    pub definition_digest: &'a str,
}

pub(super) async fn save_draft(
    db: &D1Database,
    principal: &access::Actor,
    mut input: RuleInput,
    guard: DraftSaveGuard<'_>,
    key: &str,
    request_id: &str,
) -> Result<(DraftRow, bool), ConnectError> {
    let DraftSaveGuard {
        base,
        expected,
        definition_digest,
    } = guard;
    if !(0..9_007_199_254_740_991).contains(&base)
        || expected.is_some_and(|v| !(1..9_007_199_254_740_991).contains(&v))
    {
        return Err(invalid("AUTOMATION_DRAFT_VERSION_INVALID"));
    }
    let tenant = &principal.tenant;
    let version = expected.unwrap_or(0) + 1;
    normalize_rule(&mut input, base + 1)?;
    let rule = input.rule_id.clone();
    let candidate = draft_candidate(input, base + 1);
    verify_definition_digest(&candidate, definition_digest)?;
    let state = serde_json::to_string(&candidate).map_err(|_| storage())?;
    let encoded = serde_json::to_vec(&json!([
        "save_automation_draft",
        principal.identity,
        base,
        expected,
        &state
    ]))
    .map_err(|_| storage())?;
    let hash = format!("{:x}", Sha256::digest(encoded));
    if let Some(prior) = draft_receipt(db, tenant, key)
        .await
        .map_err(|_| storage())?
    {
        return Ok((checked_draft_receipt(prior, &hash, &rule)?, true));
    }
    if candidate.retired == 1
        || get(db, tenant, &rule)
            .await?
            .is_some_and(|row| row.retired == 1)
    {
        return Err(invalid("AUTOMATION_RULE_RETIRED"));
    }
    validate_dependencies(db, tenant, &wire_input(&candidate)).await?;
    let write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_draft_versions(tenant,rule_id,draft_version,base_version,state,actor,request_id,idem_key,digest)",
            " SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9",
            " WHERE COALESCE((SELECT MAX(draft_version) FROM crm_activity_automation_draft_versions WHERE tenant=?1 AND rule_id=?2),0)=?3-1",
            " AND COALESCE((SELECT version FROM crm_activity_automation_rules WHERE tenant=?1 AND id=?2),0)=?4",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_rules WHERE tenant=?1 AND id=?2 AND retired=1)",
            " AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?6 AND active=1 AND role='admin')",
            " ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&rule),
            JsValue::from_f64(version as f64),
            JsValue::from_f64(base as f64),
            JsValue::from_str(&state),
            JsValue::from_str(&principal.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    match d1_write::confirm(
        write,
        draft_receipt(db, tenant, key),
        "AUTOMATION_DRAFT_VERSION_CONFLICT",
        "AUTOMATION_DRAFT_COMMIT_UNCONFIRMED",
    )
    .await
    .map_err(|error| super::diagnostics::mutation_error("SaveAutomationDraft", request_id, error))?
    {
        Confirmation::Applied => {
            let saved = draft_receipt(db, tenant, key)
                .await
                .map_err(|_| storage())?
                .ok_or_else(|| ConnectError::unavailable("AUTOMATION_DRAFT_RECEIPT_MISSING"))?;
            Ok((checked_draft_receipt(saved, &hash, &rule)?, false))
        }
        Confirmation::Replayed(saved) => Ok((checked_draft_receipt(saved, &hash, &rule)?, true)),
    }
}

pub(super) async fn put(
    db: &D1Database,
    principal: &access::Actor,
    mut input: RuleInput,
    key: &str,
    expected: Option<i64>,
    request_id: &str,
    draft_version: Option<i64>,
) -> Result<RuleSaved, ConnectError> {
    let tenant = &principal.tenant;
    let next_version = match expected {
        Some(current) => current.checked_add(1),
        None => Some(1),
    }
    .filter(|version| *version > 0)
    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_RULE_VERSION_INVALID"))?;
    let _checked = normalize_rule(&mut input, next_version)?;
    let hash = digest(&input, expected, draft_version)?;
    let schedule_occurrences_json =
        serde_json::to_string(&calendar_occurrences(&input)?).map_err(|_| storage())?;
    if let Some(prior) = receipt(db, tenant, key).await.map_err(|_| storage())? {
        return saved_receipt(prior, &hash, &input.rule_id, true);
    }
    // Preserve the original receipt/CAS contract for graph drafts. A stale
    // draft is a version conflict even when its effects cannot be published.
    // The graph gate is still before any mutation; the ordinary publication
    // path retains its atomic D1 CAS.
    if !input.draft_actions_json.is_empty() {
        let current = get(db, tenant, &input.rule_id).await?;
        if current.as_ref().map(|row| row.version) != expected {
            return Err(ConnectError::aborted(
                "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT",
            ));
        }
        let nodes = draft_actions(&input.draft_actions_json)?;
        let supported = matches!(
            input.trigger.as_str(),
            "interaction_created"
                | "deal_created"
                | "deal_changed"
                | "case_assignment_changed"
                | "task_assignment_changed"
                | "health_threshold_crossed"
                | "schedule_due"
                | "import_finished"
                | "task_overdue"
        ) && nodes.iter().all(|node| {
            !node.kind.is_create_task()
                || node.due_after_seconds.is_none()
                || input.due_after_seconds > 0
        });
        if !supported {
            return Err(invalid("AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED"));
        }
    }
    if input.retired && (expected.is_none() || draft_version.is_some()) {
        return Err(invalid("AUTOMATION_RETIRE_EXISTING_RULE_ONLY"));
    }
    if get(db, tenant, &input.rule_id)
        .await?
        .is_some_and(|row| row.retired == 1)
    {
        return Err(invalid("AUTOMATION_RULE_RETIRED"));
    }
    validate_dependencies(db, tenant, &input).await?;
    let insert = expected.is_none();
    let is_deal_changed = input.trigger == "deal_changed";
    let is_case_assignment_changed = input.trigger == "case_assignment_changed";
    let is_health_threshold_crossed = input.trigger == "health_threshold_crossed";
    let is_task_assignment_changed = input.trigger == "task_assignment_changed";
    let stored_trigger = if is_deal_changed
        || is_case_assignment_changed
        || is_health_threshold_crossed
        || is_task_assignment_changed
        || input.trigger == "schedule_due"
        || input.trigger == "import_finished"
    {
        "deal_created"
    } else {
        &input.trigger
    };
    let sql = if insert {
        concat!(
            "INSERT INTO crm_activity_automation_rules",
            "(tenant,id,version,trigger,trigger_kind,is_deal_changed,is_case_assignment_changed,is_health_threshold_crossed,is_task_assignment_changed,enabled,task_priority,task_subject,assignee_email,owner_team_id,action_source_rule_id,action_source_version,process_metadata_json,draft_actions_json,omit_primary_task,",
            "due_after_seconds,reminder_after_seconds,approval_mode,first_approver,second_approver,",
            "approval_delay_seconds,approval_expiry_seconds,approval_join_any,approval_escalation_slot,approval_escalation_approver,approval_escalation_after_seconds,conditions_json,wait_after_seconds,overdue_grace_seconds,retry_attempt_limit,retry_delay_seconds,wait_calendar_id,wait_calendar_version,schedule_account_id,schedule_start_millis,schedule_interval_seconds,schedule_calendar_frequency,schedule_calendar_interval,schedule_calendar_count,schedule_timezone,schedule_local_start,schedule_occurrences_json,import_account_id,published_at_unix_nanos,published_after_deal_event_rowid,published_after_case_event_rowid,published_after_health_rowid,published_after_task_receipt_rowid,published_after_import_result_seq,",
            "idem_key,idem_digest,request_id,actor)",
            " VALUES(?,?,1,'interaction_created',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,",
            " CAST(strftime('%s','now') AS INTEGER)*1000000000+",
            " CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000,",
            " COALESCE((SELECT MAX(rowid) FROM crm_sales_deal_events WHERE tenant=?),0),",
            " COALESCE((SELECT MAX(rowid) FROM crm_support_case_events WHERE tenant=?),0),",
            " COALESCE((SELECT MAX(rowid) FROM crm_customer_success_health_snapshots WHERE tenant=?),0),",
            " COALESCE((SELECT MAX(rowid) FROM crm_activity_task_receipts WHERE tenant=?),0),",
            " COALESCE((SELECT MAX(seq) FROM crm_activity_automation_import_results WHERE tenant=?),0),?,?,?,?)",
            " ON CONFLICT(tenant,id) DO NOTHING"
        )
    } else {
        concat!(
            "UPDATE crm_activity_automation_rules SET version=version+1,",
            "trigger='interaction_created',trigger_kind=?,is_deal_changed=?,is_case_assignment_changed=?,is_health_threshold_crossed=?,is_task_assignment_changed=?,enabled=?,retired=?,task_priority=?,task_subject=?,assignee_email=?,owner_team_id=?,action_source_rule_id=?,action_source_version=?,process_metadata_json=?,draft_actions_json=?,omit_primary_task=?,",
            "due_after_seconds=?,reminder_after_seconds=?,approval_mode=?,first_approver=?,second_approver=?,",
            "approval_delay_seconds=?,approval_expiry_seconds=?,approval_join_any=?,approval_escalation_slot=?,approval_escalation_approver=?,approval_escalation_after_seconds=?,conditions_json=?,wait_after_seconds=?,overdue_grace_seconds=?,retry_attempt_limit=?,retry_delay_seconds=?,wait_calendar_id=?,wait_calendar_version=?,schedule_account_id=?,schedule_start_millis=?,schedule_interval_seconds=?,schedule_calendar_frequency=?,schedule_calendar_interval=?,schedule_calendar_count=?,schedule_timezone=?,schedule_local_start=?,schedule_occurrences_json=?,import_account_id=?,published_at_unix_nanos=",
            "CAST(strftime('%s','now') AS INTEGER)*1000000000+",
            "CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000,",
            "published_after_deal_event_rowid=COALESCE((SELECT MAX(rowid) FROM crm_sales_deal_events WHERE tenant=?),0),",
            "published_after_case_event_rowid=COALESCE((SELECT MAX(rowid) FROM crm_support_case_events WHERE tenant=?),0),",
            "published_after_health_rowid=COALESCE((SELECT MAX(rowid) FROM crm_customer_success_health_snapshots WHERE tenant=?),0),",
            "published_after_task_receipt_rowid=COALESCE((SELECT MAX(rowid) FROM crm_activity_task_receipts WHERE tenant=?),0),",
            "published_after_import_result_seq=COALESCE((SELECT MAX(seq) FROM crm_activity_automation_import_results WHERE tenant=?),0),",
            "idem_key=?,idem_digest=?,request_id=?,actor=?",
            " WHERE tenant=? AND id=? AND version=? AND retired=0"
        )
    };
    let fields = if insert {
        vec![
            JsValue::from_str(tenant),
            JsValue::from_str(&input.rule_id),
            JsValue::from_str(stored_trigger),
            JsValue::from_f64(if is_deal_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if is_case_assignment_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if is_health_threshold_crossed {
                1.0
            } else {
                0.0
            }),
            JsValue::from_f64(if is_task_assignment_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if input.enabled { 1.0 } else { 0.0 }),
            JsValue::from_f64(input.task_priority as f64),
            JsValue::from_str(&input.task_subject),
            JsValue::from_str(if input.owner_team_id.is_empty() {
                &input.assignee_email
            } else {
                "team:"
            }),
            JsValue::from_str(&input.owner_team_id),
            JsValue::from_str(&input.action_source_rule_id),
            JsValue::from_f64(input.action_source_version as f64),
            JsValue::from_str(&input.process_metadata_json),
            JsValue::from_str(&input.draft_actions_json),
            JsValue::from_f64(if input.omit_primary_task { 1.0 } else { 0.0 }),
            JsValue::from_f64(input.due_after_seconds as f64),
            JsValue::from_f64(input.reminder_after_seconds as f64),
            JsValue::from_str(&input.approval_mode),
            JsValue::from_str(&input.first_approver),
            JsValue::from_str(&input.second_approver),
            JsValue::from_f64(input.approval_delay_seconds as f64),
            JsValue::from_f64(input.approval_expiry_seconds as f64),
            JsValue::from_f64(input.approval_join_any as f64),
            JsValue::from_f64(input.approval_escalation_slot as f64),
            JsValue::from_str(&input.approval_escalation_approver),
            JsValue::from_f64(input.approval_escalation_after_seconds as f64),
            JsValue::from_str(&input.conditions_json),
            JsValue::from_f64(input.wait_after_seconds as f64),
            JsValue::from_f64(input.overdue_grace_seconds as f64),
            JsValue::from_f64(input.retry_attempt_limit as f64),
            JsValue::from_f64(input.retry_delay_seconds as f64),
            JsValue::from_str(&input.wait_calendar_id),
            JsValue::from_f64(input.wait_calendar_version as f64),
            JsValue::from_str(&input.schedule_account_id),
            JsValue::from_f64(input.schedule_start_millis as f64),
            JsValue::from_f64(input.schedule_interval_seconds as f64),
            JsValue::from_f64(input.schedule_calendar_frequency as f64),
            JsValue::from_f64(input.schedule_calendar_interval as f64),
            JsValue::from_f64(input.schedule_calendar_count as f64),
            JsValue::from_str(&input.schedule_timezone),
            JsValue::from_str(&input.schedule_local_start),
            JsValue::from_str(&schedule_occurrences_json),
            JsValue::from_str(&input.import_account_id),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(request_id),
            JsValue::from_str(&principal.identity),
        ]
    } else {
        vec![
            JsValue::from_str(stored_trigger),
            JsValue::from_f64(if is_deal_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if is_case_assignment_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if is_health_threshold_crossed {
                1.0
            } else {
                0.0
            }),
            JsValue::from_f64(if is_task_assignment_changed { 1.0 } else { 0.0 }),
            JsValue::from_f64(if input.enabled { 1.0 } else { 0.0 }),
            JsValue::from_f64(if input.retired { 1.0 } else { 0.0 }),
            JsValue::from_f64(input.task_priority as f64),
            JsValue::from_str(&input.task_subject),
            JsValue::from_str(if input.owner_team_id.is_empty() {
                &input.assignee_email
            } else {
                "team:"
            }),
            JsValue::from_str(&input.owner_team_id),
            JsValue::from_str(&input.action_source_rule_id),
            JsValue::from_f64(input.action_source_version as f64),
            JsValue::from_str(&input.process_metadata_json),
            JsValue::from_str(&input.draft_actions_json),
            JsValue::from_f64(if input.omit_primary_task { 1.0 } else { 0.0 }),
            JsValue::from_f64(input.due_after_seconds as f64),
            JsValue::from_f64(input.reminder_after_seconds as f64),
            JsValue::from_str(&input.approval_mode),
            JsValue::from_str(&input.first_approver),
            JsValue::from_str(&input.second_approver),
            JsValue::from_f64(input.approval_delay_seconds as f64),
            JsValue::from_f64(input.approval_expiry_seconds as f64),
            JsValue::from_f64(input.approval_join_any as f64),
            JsValue::from_f64(input.approval_escalation_slot as f64),
            JsValue::from_str(&input.approval_escalation_approver),
            JsValue::from_f64(input.approval_escalation_after_seconds as f64),
            JsValue::from_str(&input.conditions_json),
            JsValue::from_f64(input.wait_after_seconds as f64),
            JsValue::from_f64(input.overdue_grace_seconds as f64),
            JsValue::from_f64(input.retry_attempt_limit as f64),
            JsValue::from_f64(input.retry_delay_seconds as f64),
            JsValue::from_str(&input.wait_calendar_id),
            JsValue::from_f64(input.wait_calendar_version as f64),
            JsValue::from_str(&input.schedule_account_id),
            JsValue::from_f64(input.schedule_start_millis as f64),
            JsValue::from_f64(input.schedule_interval_seconds as f64),
            JsValue::from_f64(input.schedule_calendar_frequency as f64),
            JsValue::from_f64(input.schedule_calendar_interval as f64),
            JsValue::from_f64(input.schedule_calendar_count as f64),
            JsValue::from_str(&input.schedule_timezone),
            JsValue::from_str(&input.schedule_local_start),
            JsValue::from_str(&schedule_occurrences_json),
            JsValue::from_str(&input.import_account_id),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(request_id),
            JsValue::from_str(&principal.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(&input.rule_id),
            JsValue::from_f64(expected.unwrap_or_default() as f64),
        ]
    };
    let write = bind(db, sql, &fields).map_err(|_| storage())?.run().await;
    match d1_write::confirm(
        write,
        receipt(db, tenant, key),
        if insert {
            "ACTIVITIES_AUTOMATION_RULE_EXISTS"
        } else {
            "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT"
        },
        "ACTIVITIES_AUTOMATION_RULE_COMMIT_UNCONFIRMED",
    )
    .await
    .map_err(|error| super::diagnostics::mutation_error("PutAutomationRule", request_id, error))?
    {
        Confirmation::Applied => {
            let committed = receipt(db, tenant, key)
                .await
                .map_err(|_| storage())?
                .ok_or_else(|| ConnectError::unavailable("AUTOMATION_RULE_RECEIPT_MISSING"))?;
            saved_receipt(committed, &hash, &input.rule_id, false)
        }
        Confirmation::Replayed(prior) => saved_receipt(prior, &hash, &input.rule_id, true),
    }
}
#[derive(Clone, Copy)]
pub(super) enum RuleLifecycleFilter {
    All,
    Active,
    Disabled,
    Retired,
}

impl RuleLifecycleFilter {
    const fn predicate(self) -> &'static str {
        match self {
            Self::All => "1=1",
            Self::Active => "enabled=1 AND retired=0",
            Self::Disabled => "enabled=0 AND retired=0",
            Self::Retired => "retired=1",
        }
    }
}

pub(super) async fn list_rules(
    db: &D1Database,
    tenant: &str,
    after: &str,
    limit: u32,
    lifecycle: RuleLifecycleFilter,
    search: &str,
) -> Result<Vec<RuleRow>, ConnectError> {
    bind(
        db,
        &format!(
            concat!(
                "SELECT id AS rule_id,version,CASE WHEN import_account_id<>'' THEN 'import_finished' WHEN schedule_start_millis>0 THEN 'schedule_due' WHEN is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN is_deal_changed=1 THEN 'deal_changed' ELSE trigger_kind END AS trigger,enabled,retired,task_priority,task_subject,",
                "CASE WHEN owner_team_id='' THEN assignee_email ELSE '' END AS assignee_email,owner_team_id,action_source_rule_id,action_source_version,process_metadata_json,draft_actions_json,omit_primary_task,due_after_seconds,reminder_after_seconds,approval_mode,first_approver,second_approver,",
                "approval_delay_seconds,approval_expiry_seconds,approval_join_any,approval_escalation_slot,approval_escalation_approver,approval_escalation_after_seconds,conditions_json,wait_after_seconds,overdue_grace_seconds,retry_attempt_limit,retry_delay_seconds,wait_calendar_id,wait_calendar_version,schedule_account_id,schedule_start_millis,schedule_interval_seconds,schedule_calendar_frequency,schedule_calendar_interval,schedule_calendar_count,schedule_timezone,schedule_local_start,import_account_id FROM crm_activity_automation_rules",
                " WHERE tenant=?1 AND id>?2 AND (?4='' OR instr(id,?4)>0 OR instr(task_subject,?4)>0)",
                " AND {} ORDER BY id LIMIT ?3"
            ),
            lifecycle.predicate()
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(after),
            JsValue::from_f64(limit as f64),
            JsValue::from_str(search),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<RuleRow>()
    .map_err(|_| storage())
}
#[derive(Deserialize)]
pub(super) struct MetadataImpact {
    pub rule_id: String,
    pub rule_version: i64,
    pub text_label_mismatch: i64,
    pub number_label_mismatch: i64,
    pub number_range_mismatch: i64,
    pub text_length_mismatch: i64,
    pub total: i64,
}

/// Original rule owner projects the candidate schema against active heads.
/// Match the current-schema publication fence, not runtime eligibility.
/// One bounded read with an exact count; never expose stored field values.
pub(super) async fn metadata_impact(
    db: &D1Database,
    tenant: &str,
    candidate: &super::access_workspace::Values,
    after_rule_id: &str,
    page_size: u32,
) -> Result<Vec<MetadataImpact>, ConnectError> {
    bind(
        db,
        concat!(
            "WITH compared AS (SELECT id AS rule_id,version AS rule_version,",
            " COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.text_label'),'')<>?2 AS text_label_mismatch,",
            " COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.number_label'),'')<>?3 AS number_label_mismatch,",
            " COALESCE(json_extract(NULLIF(process_metadata_json,''),'$.number_value') NOT BETWEEN ?4 AND ?5,0) AS number_range_mismatch,",
            " COALESCE(length(json_extract(NULLIF(process_metadata_json,''),'$.text_value'))>?8,0) AS text_length_mismatch",
            " FROM crm_activity_automation_rules WHERE tenant=?1 AND enabled=1)",
            ", mismatched AS (SELECT * FROM compared",
            " WHERE text_label_mismatch=1 OR number_label_mismatch=1 OR number_range_mismatch=1 OR text_length_mismatch=1)",
            " SELECT COALESCE(p.rule_id,'') AS rule_id,COALESCE(p.rule_version,0) AS rule_version,",
            " COALESCE(p.text_label_mismatch,0) AS text_label_mismatch,",
            " COALESCE(p.number_label_mismatch,0) AS number_label_mismatch,",
            " COALESCE(p.number_range_mismatch,0) AS number_range_mismatch,",
            " COALESCE(p.text_length_mismatch,0) AS text_length_mismatch,t.total",
            " FROM (SELECT COUNT(*) AS total FROM mismatched) t",
            " LEFT JOIN (SELECT * FROM mismatched WHERE rule_id>?6 ORDER BY rule_id LIMIT ?7) p ON 1",
            " ORDER BY p.rule_id"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&candidate.process_text_field),
            JsValue::from_str(&candidate.process_number_field),
            JsValue::from_f64(f64::from(candidate.process_number_min.unwrap_or(0))),
            JsValue::from_f64(f64::from(candidate.process_number_max.unwrap_or(1_000_000))),
            JsValue::from_str(after_rule_id),
            JsValue::from_f64(f64::from(page_size + 1)),
            JsValue::from_f64(f64::from(candidate.process_text_max_length.unwrap_or(240))),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<MetadataImpact>()
    .map_err(|_| storage())
}

async fn source(
    db: &D1Database,
    tenant: &str,
    interaction_id: &str,
) -> Result<SourceRow, ConnectError> {
    bind(
        db,
        concat!(
            "SELECT event_id,source_version FROM crm_activity_automation_source_events",
            " WHERE tenant=? AND source_id=?",
            " AND event_type='crm.activities.interaction_created.v1'"
        ),
        &[JsValue::from_str(tenant), JsValue::from_str(interaction_id)],
    )
    .map_err(|_| storage())?
    .first::<SourceRow>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_SOURCE_NOT_FOUND"))
}
// One indexed D1 statement projects current facts for each claimed run.
// A receipt candidate takes precedence over revoked authority; only the
// original Task owner may validate its digest and reconcile the actual commit.
const RUN_SELECT: &str = concat!(
    "SELECT a.seq,a.rule_id,a.rule_version,a.source_event_id,",
    "CASE WHEN a.source_import_job_id<>'' THEN 'import_finished' WHEN a.source_schedule_millis>0 THEN 'schedule_due' WHEN a.source_task_assignment_id<>'' THEN 'task_assignment_changed' WHEN a.source_health_id<>'' THEN 'health_threshold_crossed' WHEN a.source_case_id<>'' THEN 'case_assignment_changed' WHEN a.source_deal_id<>'' THEN 'deal_changed' ELSE a.source_type END AS source_type,",
    "a.source_id,a.source_deal_id,a.source_deal_action,a.source_case_id,a.source_health_id,a.source_health_previous_id,a.source_task_assignment_id,a.source_import_job_id,",
    "(SELECT json_object('outcome',e.outcome,'total_rows',e.total_rows,'succeeded_rows',e.succeeded_rows,'invalid_rows',e.invalid_rows,'checkpoint',e.checkpoint) FROM crm_activity_automation_import_results e WHERE e.tenant=a.tenant AND e.job_id=a.source_import_job_id AND e.version=a.source_version) AS import_result_json,",
    "a.source_overdue_task_id,a.source_overdue_episode,a.source_version,COALESCE(a.interaction_id,'') AS interaction_id,a.source_stale,a.condition_outcome,a.manual_initiator_version,a.condition_evidence_json,a.wait_until_unix_millis,a.wait_released_at_unix_millis,",
    "a.last_error_code,a.failure_kind,a.task_id,a.task_intent,a.graph_task_intents_json,a.omit_primary_task,a.task_due_delay_seconds,a.task_due_anchor_millis,a.status,a.requested_by,",
    "COALESCE((SELECT json_extract(v.state,'$.reminder_after_seconds') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),0) AS reminder_after_seconds,",
    "COALESCE((SELECT json_extract(v.state,'$.wait_calendar_id') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),'') AS wait_calendar_id,",
    "COALESCE((SELECT json_extract(v.state,'$.wait_calendar_version') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),0) AS wait_calendar_version,",
    "(SELECT b.round_limit FROM crm_activity_automation_run_budget b",
    " WHERE b.tenant=a.tenant AND b.run_seq=a.seq) AS attempt_limit,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b WHERE b.tenant=a.tenant AND b.run_seq=a.seq",
    " AND b.receipt_exists=0 AND b.attempts>=b.attempt_limit)",
    " AND (a.graph_task_intents_json='[]' OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq))",
    " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_human_wait h",
    " WHERE h.tenant=a.tenant AND h.run_seq=a.seq) AS action_budget_exhausted,",
    "(SELECT r.claim_rejected FROM crm_activity_automation_run_rejection r",
    " WHERE r.tenant=a.tenant AND r.run_seq=a.seq) AS claim_rejected,",
    "(SELECT r.graph_rejected FROM crm_activity_automation_run_rejection r",
    " WHERE r.tenant=a.tenant AND r.run_seq=a.seq) AS graph_rejected,",
    "(a.graph_task_intents_json<>'[]' AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.approval_ready=0)",
    " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.approval_ready=1)) AS graph_approval_blocked,",
    "(EXISTS(SELECT 1 FROM crm_activity_automation_action_human_wait h",
    " WHERE h.tenant=a.tenant AND h.run_seq=a.seq) AND NOT EXISTS(",
    " SELECT 1 FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq)) AS graph_human_blocked,",
    "COALESCE((SELECT d.start_not_before_unix_millis>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))",
    " AND d.start_not_before_unix_millis>=d.retry_not_before_unix_millis",
    " FROM crm_activity_automation_action_budget_ready d WHERE d.tenant=a.tenant AND d.run_seq=a.seq",
    " AND d.approval_ready=1 ORDER BY d.eligible_not_before_unix_millis,d.action_number LIMIT 1),0) AS graph_time_blocked,",
    "COALESCE((SELECT NULLIF(json_extract(v.state,'$.retry_delay_seconds'),0) FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),5) AS retry_delay_seconds,",
    "(SELECT json_group_array(json_object('kind',h.kind,'attempt',h.attempt,'request_id',h.request_id,",
    "'at_unix_millis',h.at_unix_millis,'error_code',h.error_code,'action_number',h.action_number)) FROM (",
    " SELECT kind,attempt,request_id,at_unix_millis,error_code,action_number FROM crm_activity_automation_step_history",
    " WHERE tenant=a.tenant AND run_seq=a.seq ORDER BY seq) h) AS step_history_json,",
    "(SELECT json_group_array(json_object('action_number',e.action_number,'action_kind',e.action_kind,",
    "'capability_version',e.capability_version,",
    "'effect_key',e.effect_key,'resource_id',COALESCE(json_extract(e.intent_json,'$.resource_id'),e.effect_key),",
    "'expected_resource_version',COALESCE(json_extract(e.intent_json,'$.expected_resource_version'),0),",
    "'intent_json',e.intent_json,'attempt_count',e.attempt_count,",
    "'existing_task',json((SELECT json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),",
    " '$['||(e.action_number-2)||'].existing_task') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version AND e.action_number>1)),",
    "'description_patch',(SELECT json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),",
    " '$['||(e.action_number-2)||'].description_patch') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version AND e.action_number>1),",
    "'clear_due',COALESCE((SELECT json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),",
    " '$['||(e.action_number-2)||'].clear_due') FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version AND e.action_number>1),0),",
    "'due_delay_seconds',CASE WHEN e.action_number=1 THEN a.task_due_delay_seconds ELSE COALESCE((SELECT",
    " json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(e.action_number-2)||'].due_after_seconds')",
    " FROM crm_activity_automation_rule_versions v WHERE v.tenant=a.tenant",
    " AND v.rule_id=a.rule_id AND v.version=a.rule_version),CASE WHEN e.action_kind<>'create_task' THEN 0 ELSE a.task_due_delay_seconds END) END,",
    "'reminder_after_seconds',CASE WHEN e.action_kind IN ('update_task','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0 ELSE COALESCE((SELECT COALESCE(CASE WHEN e.action_number>1 THEN",
    " json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(e.action_number-2)||'].reminder_after_seconds') END,",
    " json_extract(v.state,'$.reminder_after_seconds')) FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),0) END,",
    "'retry_delay_seconds',COALESCE((SELECT COALESCE(CASE WHEN e.action_number>1 THEN",
    " json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(e.action_number-2)||'].retry_delay_seconds') END,",
    " NULLIF(json_extract(v.state,'$.retry_delay_seconds'),0)) FROM crm_activity_automation_rule_versions v",
    " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),5),",
    "'attempt_limit',(SELECT b.attempt_limit FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'retry_not_before_unix_millis',(SELECT CASE WHEN b.receipt_exists=0 AND b.rejected=0",
    " AND b.attempts<b.attempt_limit AND a.status='pending' AND a.cancel_request_id IS NULL AND a.source_stale=0",
    " AND (a.graph_task_intents_json<>'[]' OR (a.failure_kind<>'rejected' AND a.lease_until_unix_millis<=unixepoch('now')*1000))",
    " THEN b.retry_not_before_unix_millis ELSE 0 END FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'can_recover',EXISTS(SELECT 1 FROM crm_activity_automation_operator_recovery_ready r",
    " WHERE r.tenant=e.tenant AND r.run_seq=e.run_seq AND r.action_number=e.action_number),",
    "'recovery',json((SELECT json_object('actor',q.recovery_actor,'reason',q.recovery_reason,",
    " 'request_id',q.recovery_request_id,'authorized_at_unix_millis',q.recovery_at_unix_millis)",
    " FROM crm_activity_automation_run_requests q WHERE q.tenant=a.tenant AND q.rule_id=a.rule_id",
    " AND q.source_event_id=a.source_event_id AND q.recovery_action_number=e.action_number)),",
    "'retry_due',(SELECT b.retry_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'start_due',(SELECT b.start_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'start_not_before_unix_millis',(SELECT b.start_not_before_unix_millis FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'approval_status',(SELECT b.approval_status FROM crm_activity_automation_action_budget b",
    " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number),",
    "'approval_gate',json((SELECT json_object(",
    "'mode',g.mode,'first_approver',g.first_approver,'second_approver',g.second_approver,",
    "'join_any',g.join_any,'first_delegate',g.first_delegate,'second_delegate',g.second_delegate,",
    "'escalation_slot',g.escalation_slot,'escalation_approver',g.escalation_approver,",
    "'escalation_due_unix_millis',g.escalation_due_unix_millis,'escalated_at_unix_millis',g.escalated_at_unix_millis,",
    "'first_decision',g.first_decision,'second_decision',g.second_decision,",
    "'not_before_unix_millis',g.not_before_unix_millis,'expires_at_unix_millis',g.expires_at_unix_millis,",
    "'gate_status',g.gate_status,'pinned_subject',json_extract(e.intent_json,'$.subject'),",
    "'pinned_assignee_email',COALESCE(json_extract(e.intent_json,'$.assignee_email'),''),",
    "'pinned_owner_team_id',COALESCE(json_extract(e.intent_json,'$.owner_team_id'),''),",
    "'pinned_due_at_unix_nanos',json_extract(e.intent_json,'$.due_at_unix_nanos'),",
    "'pinned_due_after_seconds',COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),",
    " '$['||(e.action_number-2)||'].due_after_seconds'),CASE WHEN e.action_kind<>'create_task' THEN 0 ELSE a.task_due_delay_seconds END),",
    "'pinned_task_priority',json_extract(e.intent_json,'$.priority'),",
    "'pinned_reminder_after_seconds',CASE WHEN e.action_kind IN ('update_task','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0 ELSE COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),",
    " '$['||(e.action_number-2)||'].reminder_after_seconds'),json_extract(v.state,'$.reminder_after_seconds'),0) END)",
    " FROM crm_activity_automation_approval_state g JOIN crm_activity_automation_rule_versions v",
    " ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version",
    " WHERE g.tenant=e.tenant AND g.run_seq=e.run_seq AND g.action_number=e.action_number)),",
    "'depends_on_task_ids',json((SELECT json_group_array(d.predecessor_key) FROM (",
    " SELECT predecessor_key FROM crm_activity_automation_action_dependencies",
    " WHERE tenant=e.tenant AND run_seq=e.run_seq AND action_number=e.action_number",
    " ORDER BY dependency_key) d)),",
    "'wait_for_completion',EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies d",
    " WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number",
    " AND d.wait_for_completion=1),",
    "'completion_join_any',EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies d",
    " WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number",
    " AND d.completion_join_any=1),",
    "'completion_pending',COALESCE((SELECT d.completion_pending FROM crm_activity_automation_action_dependency_state d",
    " WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number),0),",
    "'unfinished_predecessor_ids',json((SELECT json_group_array(d.predecessor_key) FROM (",
    " SELECT predecessor_key FROM crm_activity_automation_action_dependencies",
    " WHERE tenant=e.tenant AND run_seq=e.run_seq AND action_number=e.action_number",
    " AND wait_for_completion=1 AND task_completed=0 ORDER BY dependency_key) d)),",
    "'effect_attempt_count',CASE WHEN a.graph_task_intents_json='[]' THEN e.attempt_count ELSE",
    " (SELECT COUNT(*) FROM crm_activity_automation_action_admissions d WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number) END,",
    "'last_started_run_attempt',COALESCE((SELECT MAX(d.run_attempt) FROM crm_activity_automation_action_admissions d",
    " WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number),0),",
    "'admissions',json((SELECT json_group_array(json_object('run_attempt',d.run_attempt,'request_id',d.request_id,",
    " 'actor',d.actor,'admitted_at_unix_millis',d.admitted_at_unix_millis,",
    " 'outcome',d.outcome,'failure_kind',d.failure_kind,'error_code',d.error_code,",
    " 'failed_at_unix_millis',d.failed_at_unix_millis,'retry_not_before_unix_millis',d.retry_not_before_unix_millis)) FROM (",
    " SELECT * FROM crm_activity_automation_admission_evidence j",
    " WHERE j.tenant=e.tenant AND j.run_seq=e.run_seq AND j.action_number=e.action_number ORDER BY j.run_attempt) d)),",
    "'lease_request_id',e.lease_request_id,'lease_until_unix_millis',e.lease_until_unix_millis,",
    "'next_attempt_at_unix_millis',e.next_attempt_at_unix_millis,'due_anchor_millis',e.due_anchor_millis,",
    "'action_due_anchor_millis',CASE WHEN e.action_number=1 THEN e.due_anchor_millis ELSE COALESCE(",
    " (SELECT d.admitted_at_unix_millis FROM crm_activity_automation_action_admissions d",
    " WHERE d.tenant=e.tenant AND d.run_seq=e.run_seq AND d.action_number=e.action_number",
    " ORDER BY d.run_attempt LIMIT 1),0) END,",
    "'failure_kind',e.failure_kind,'last_error_code',e.last_error_code,",
    "'receipt_request_id',e.receipt_request_id,'confirmed_request_id',e.confirmed_request_id,",
    "'confirmed_input_digest',e.confirmed_input_digest,'confirmed_at_unix_millis',e.confirmed_at_unix_millis))",
    " FROM (SELECT * FROM crm_activity_automation_action_evidence",
    " WHERE tenant=a.tenant AND run_seq=a.seq ORDER BY action_number) e) AS action_evidence_json,",
    "a.original_request_id,COALESCE(a.run_request_digest,'') AS run_request_digest,a.task_request_id,",
    "a.created_at_unix_millis,a.completed_at_unix_millis,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r WHERE r.tenant=a.tenant AND r.run_seq=a.seq) AS reconcile_ready,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_overdue_stale_ready r WHERE r.tenant=a.tenant AND r.run_seq=a.seq) AS overdue_stale_ready,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r WHERE r.tenant=a.tenant",
    " AND r.rule_id=a.rule_id AND r.version=a.rule_version) AS rule_current,",
    "COALESCE((SELECT w.automation_paused FROM crm_access_workspace_versions w",
    " WHERE w.tenant=a.tenant ORDER BY w.version DESC LIMIT 1),0) AS module_paused,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v WHERE v.tenant=a.tenant",
    " AND v.rule_id=a.rule_id AND v.version=a.rule_version)",
    " AND (a.manual_initiator_version=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m",
    " WHERE m.tenant=a.tenant AND m.run_seq=a.seq)) AS publisher_authorized,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner e WHERE e.tenant=a.tenant",
    " AND e.run_seq=a.seq)",
    " AS assignee_active,a.attempt_count,a.next_attempt_at_unix_millis AS coordination_next_attempt_at_unix_millis,",
    " CASE WHEN a.graph_task_intents_json='[]' THEN a.next_attempt_at_unix_millis ELSE COALESCE(",
    " (SELECT MIN(d.eligible_not_before_unix_millis) FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.approval_ready=1),0) END AS next_attempt_at_unix_millis,",
    "a.lease_until_unix_millis,a.lease_request_id,",
    "(a.lease_until_unix_millis>unixepoch('now')*1000) AS lease_active,",
    "(SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=a.tenant",
    " AND q.status='pending' AND q.cancel_request_id IS NULL AND q.lease_until_unix_millis>unixepoch('now')*1000) AS tenant_active_attempts,",
    "(SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=a.tenant AND q.rule_id=a.rule_id",
    " AND q.status='pending' AND q.cancel_request_id IS NULL AND q.lease_until_unix_millis>unixepoch('now')*1000) AS rule_active_attempts,",
    "(SELECT COUNT(*) FROM crm_activity_automation_step_history h WHERE h.tenant=a.tenant",
    " AND h.kind='started' AND h.at_unix_millis>unixepoch('now')*1000-60000) AS tenant_recent_attempts,",
    "(SELECT COUNT(*) FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs q",
    " ON q.tenant=h.tenant AND q.seq=h.run_seq WHERE h.tenant=a.tenant AND q.rule_id=a.rule_id",
    " AND h.kind='started' AND h.at_unix_millis>unixepoch('now')*1000-60000) AS rule_recent_attempts,",
    "(CASE WHEN a.graph_task_intents_json='[]' THEN a.next_attempt_at_unix_millis ELSE COALESCE(",
    " (SELECT MIN(d.eligible_not_before_unix_millis) FROM crm_activity_automation_action_budget_ready d",
    " WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.approval_ready=1),0) END>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))) AS backoff_active,",
    "EXISTS(SELECT 1 FROM crm_activity_automation_cancel_ready c WHERE c.tenant=a.tenant",
    " AND c.run_seq=a.seq) AS cancel_ready,",
    "a.cancel_key,a.cancel_request_id,a.cancelled_by,a.cancelled_at_unix_millis,",
    "g.gate_status AS approval_status,CASE WHEN g.run_seq IS NULL THEN NULL ELSE json_object(",
    "'mode',g.mode,'first_approver',g.first_approver,'second_approver',g.second_approver,",
    "'join_any',g.join_any,'first_delegate',g.first_delegate,'second_delegate',g.second_delegate,",
    "'escalation_slot',g.escalation_slot,'escalation_approver',g.escalation_approver,",
    "'escalation_due_unix_millis',g.escalation_due_unix_millis,'escalated_at_unix_millis',g.escalated_at_unix_millis,",
    "'first_decision',g.first_decision,'second_decision',g.second_decision,",
    "'not_before_unix_millis',g.not_before_unix_millis,'expires_at_unix_millis',g.expires_at_unix_millis,",
    "'gate_status',g.gate_status,'pinned_subject',json_extract(a.task_intent,'$.subject'),",
    "'pinned_assignee_email',COALESCE(json_extract(a.task_intent,'$.assignee_email'),''),",
    "'pinned_owner_team_id',COALESCE(json_extract(a.task_intent,'$.owner_team_id'),''),",
    "'pinned_due_at_unix_nanos',json_extract(a.task_intent,'$.due_at_unix_nanos'),",
    "'pinned_due_after_seconds',a.task_due_delay_seconds,",
    "'pinned_task_priority',json_extract(a.task_intent,'$.priority'),",
    "'pinned_reminder_after_seconds',COALESCE((SELECT json_extract(v.state,'$.reminder_after_seconds')",
    " FROM crm_activity_automation_rule_versions v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id",
    " AND v.version=a.rule_version),0)) END AS approval_gate_json",
    " FROM crm_activity_automation_runs a LEFT JOIN crm_activity_automation_approval_state g",
    " ON g.tenant=a.tenant AND g.run_seq=a.seq AND g.action_number=0"
);

async fn read_run(
    db: &D1Database,
    tenant: &str,
    rule_id: &str,
    event_id: &str,
) -> Result<Option<RunRow>, ConnectError> {
    bind(
        db,
        &format!("{RUN_SELECT} WHERE a.tenant=? AND a.rule_id=? AND a.source_event_id=?"),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(rule_id),
            JsValue::from_str(event_id),
        ],
    )
    .map_err(|_| storage())?
    .first::<RunRow>(None)
    .await
    .map_err(|error| {
        diagnostics::automation_failure(AutomationFailureStage::RunRead, &error.to_string());
        storage()
    })
}
// Shared visibility and status mapping for paged history and aggregate reads.
fn run_filter() -> String {
    let access = activity_interactions::interaction_access();
    format!(
        "a.tenant=? AND (a.source_type<>'interaction_created' OR EXISTS (\
         SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=a.tenant AND i.id=a.source_id AND {access})) \
         AND (?='' OR a.rule_id=?) AND (? IS NULL OR a.rule_version=?) \
         AND (? IS NULL OR a.created_at_unix_millis>=?) \
         AND (? IS NULL OR a.created_at_unix_millis<?) \
         AND (?='' OR CASE WHEN a.status='pending' AND a.condition_outcome<>'matched' THEN 'no_action' \
           WHEN a.status='pending' AND a.cancel_request_id IS NOT NULL THEN 'cancelled' ELSE a.status END=?) \
         AND (?=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_step_history h WHERE h.tenant=a.tenant \
           AND h.run_seq=a.seq AND h.kind IN ('rejected','retryable','unknown'))) \
         AND (?='' OR ? IN (a.source_id,a.source_event_id,a.source_deal_id,a.source_case_id, \
           a.source_health_id,a.source_task_assignment_id,a.source_import_job_id,a.source_overdue_task_id, \
           a.task_id,a.original_request_id,a.task_request_id) \
         OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=a.tenant AND i.run_seq=a.seq AND i.effect_key=?) \
         OR EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.request_id=?) \
         OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_owner_receipts r \
           ON r.tenant=i.tenant AND r.key=i.effect_key WHERE i.tenant=a.tenant AND i.run_seq=a.seq AND r.original_request_id=?)) \
         AND (?=0 OR (a.status='pending' AND a.cancel_request_id IS NULL AND a.condition_outcome='matched' \
           AND EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r WHERE r.tenant=a.tenant AND r.run_seq=a.seq))) \
         AND (?=0 OR (a.status='pending' AND a.cancel_request_id IS NULL AND a.condition_outcome='matched' \
           AND a.lease_until_unix_millis<=unixepoch('now')*1000 \
           AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r WHERE r.tenant=a.tenant AND r.run_seq=a.seq) \
           AND (EXISTS(SELECT 1 FROM crm_activity_automation_run_rejection r \
             WHERE r.tenant=a.tenant AND r.run_seq=a.seq AND (r.claim_rejected=1 OR r.graph_rejected=1)) OR a.attempt_count>=(SELECT b.round_limit FROM crm_activity_automation_run_budget b \
             WHERE b.tenant=a.tenant AND b.run_seq=a.seq) \
             OR EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b WHERE b.tenant=a.tenant AND b.run_seq=a.seq \
               AND b.receipt_exists=0 AND b.attempts>=b.attempt_limit) \
             AND (a.graph_task_intents_json='[]' OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d \
               WHERE d.tenant=a.tenant AND d.run_seq=a.seq)) \
             AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_human_wait h \
               WHERE h.tenant=a.tenant AND h.run_seq=a.seq)))) \
         AND (?=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_admission_evidence d \
           WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.outcome='unknown')) \
         AND (?=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g \
           WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.gate_status='waiting_approval' \
           AND ((COALESCE(NULLIF(g.first_delegate,''),g.first_approver)=? AND g.first_decision IS NULL) \
             OR (COALESCE(NULLIF(g.second_delegate,''),g.second_approver)=? AND g.second_approver<>'' \
               AND g.second_decision IS NULL AND (g.mode='parallel' OR g.first_decision='approve')))))"
    )
}

pub(super) struct RunFilter<'a> {
    pub rule_id: &'a str,
    pub rule_version: Option<i64>,
    pub created_from: Option<i64>,
    pub created_before: Option<i64>,
    pub status: &'a str,
    pub with_history_errors: bool,
    pub lookup_id: &'a str,
    pub needs_reconciliation: bool,
    pub stopped_failures_only: bool,
    pub with_unknown_admissions: bool,
    pub awaiting_my_approval: bool,
}

fn run_filter_bindings(principal: &access::Actor, filter: &RunFilter<'_>) -> Vec<JsValue> {
    let approval_actor = if principal.role == "admin"
        && principal.scope_grant_id.is_none()
        && !principal.identity.starts_with("service:")
    {
        principal.identity.as_str()
    } else {
        ""
    };
    vec![
        JsValue::from_str(&principal.tenant),
        JsValue::from_str(&principal.identity),
        JsValue::from_str(filter.rule_id),
        JsValue::from_str(filter.rule_id),
        filter
            .rule_version
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        filter
            .rule_version
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        filter
            .created_from
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        filter
            .created_from
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        filter
            .created_before
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        filter
            .created_before
            .map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        JsValue::from_str(filter.status),
        JsValue::from_str(filter.status),
        JsValue::from_f64(if filter.with_history_errors { 1.0 } else { 0.0 }),
        JsValue::from_str(filter.lookup_id),
        JsValue::from_str(filter.lookup_id),
        JsValue::from_str(filter.lookup_id),
        JsValue::from_str(filter.lookup_id),
        JsValue::from_str(filter.lookup_id),
        JsValue::from_f64(if filter.needs_reconciliation {
            1.0
        } else {
            0.0
        }),
        JsValue::from_f64(if filter.stopped_failures_only {
            1.0
        } else {
            0.0
        }),
        JsValue::from_f64(if filter.with_unknown_admissions {
            1.0
        } else {
            0.0
        }),
        JsValue::from_f64(if filter.awaiting_my_approval {
            1.0
        } else {
            0.0
        }),
        JsValue::from_str(approval_actor),
        JsValue::from_str(approval_actor),
    ]
}

#[derive(Deserialize)]
pub(super) struct RunSummary {
    pub total: i64,
    pub committed: i64,
    pub cancelled: i64,
    pub no_action: i64,
    pub pending: i64,
    pub attempts: i64,
    pub with_current_error: i64,
    pub history_error_events: i64,
    pub runs_with_history_errors: i64,
    pub committed_after_history_error: i64,
    pub planned_actions: i64,
    pub confirmed_actions: i64,
    pub action_attempts: i64,
    pub action_failure_events: i64,
    pub unknown_action_admissions: i64,
    pub completion_samples: i64,
    pub mean_completion_millis: i64,
    pub max_completion_millis: i64,
    pub oldest_pending_created_at_unix_millis: Option<i64>,
}

pub(super) async fn summarize_runs(
    db: &D1Database,
    principal: &access::Actor,
    criteria: &RunFilter<'_>,
) -> Result<RunSummary, ConnectError> {
    let filter = run_filter();
    bind(
        db,
        &format!(
            "WITH visible AS (SELECT a.*, CASE WHEN a.status='pending' AND a.condition_outcome<>'matched' THEN 'no_action' \
             WHEN a.status='pending' AND a.cancel_request_id IS NOT NULL THEN 'cancelled' ELSE a.status END AS visible_status \
             ,(SELECT COUNT(*) FROM crm_activity_automation_step_history h WHERE h.tenant=a.tenant AND h.run_seq=a.seq \
             AND h.kind IN ('rejected','retryable','unknown')) AS history_errors \
             FROM crm_activity_automation_runs a WHERE {filter}) \
             SELECT COUNT(*) AS total,COALESCE(SUM(visible_status='committed'),0) AS committed, \
             COALESCE(SUM(visible_status='cancelled'),0) AS cancelled,COALESCE(SUM(visible_status='no_action'),0) AS no_action, \
             COALESCE(SUM(visible_status='pending'),0) AS pending,COALESCE(SUM(attempt_count),0) AS attempts, \
             COALESCE(SUM(COALESCE(last_error_code,'')<>''),0) AS with_current_error, \
             COALESCE(SUM(history_errors),0) AS history_error_events, \
             COALESCE(SUM(history_errors>0),0) AS runs_with_history_errors, \
             COALESCE(SUM(visible_status='committed' AND history_errors>0),0) AS committed_after_history_error, \
             COALESCE(SUM((SELECT COUNT(*) FROM crm_activity_automation_action_intents i WHERE i.tenant=visible.tenant AND i.run_seq=visible.seq)),0) AS planned_actions, \
             COALESCE(SUM((SELECT COUNT(*) FROM crm_activity_automation_action_confirmations c WHERE c.tenant=visible.tenant AND c.run_seq=visible.seq)),0) AS confirmed_actions, \
             COALESCE(SUM(CASE WHEN graph_task_intents_json='[]' THEN attempt_count ELSE \
               (SELECT COUNT(*) FROM crm_activity_automation_action_admissions d WHERE d.tenant=visible.tenant AND d.run_seq=visible.seq) END),0) AS action_attempts, \
             COALESCE(SUM(CASE WHEN graph_task_intents_json='[]' THEN history_errors ELSE \
               (SELECT COUNT(*) FROM crm_activity_automation_action_failures f WHERE f.tenant=visible.tenant AND f.run_seq=visible.seq) END),0) AS action_failure_events, \
             COALESCE(SUM((SELECT COUNT(*) FROM crm_activity_automation_admission_evidence d WHERE d.tenant=visible.tenant \
               AND d.run_seq=visible.seq AND d.outcome='unknown')),0) AS unknown_action_admissions, \
             COUNT(CASE WHEN visible_status='committed' AND created_at_unix_millis>0 AND completed_at_unix_millis>=created_at_unix_millis THEN 1 END) AS completion_samples, \
             COALESCE(CAST(AVG(CASE WHEN visible_status='committed' AND created_at_unix_millis>0 AND completed_at_unix_millis>=created_at_unix_millis \
                 THEN completed_at_unix_millis-created_at_unix_millis END) AS INTEGER),0) AS mean_completion_millis, \
             COALESCE(MAX(CASE WHEN visible_status='committed' AND created_at_unix_millis>0 AND completed_at_unix_millis>=created_at_unix_millis \
                 THEN completed_at_unix_millis-created_at_unix_millis END),0) AS max_completion_millis, \
             MIN(CASE WHEN visible_status='pending' THEN created_at_unix_millis END) AS oldest_pending_created_at_unix_millis FROM visible"
        ),
        &run_filter_bindings(principal, criteria),
    )
    .map_err(|_| storage())?
    .first::<RunSummary>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(storage)
}

pub(super) async fn list_runs(
    db: &D1Database,
    principal: &access::Actor,
    criteria: &RunFilter<'_>,
    after: i64,
    limit: u32,
) -> Result<Vec<RunRow>, ConnectError> {
    let filter = run_filter();
    let mut bindings = run_filter_bindings(principal, criteria);
    bindings.push(JsValue::from_f64(after as f64));
    bindings.push(JsValue::from_f64(limit as f64));
    bind(
        db,
        &format!("{RUN_SELECT} WHERE {filter} AND a.seq>? ORDER BY a.seq LIMIT ?"),
        &bindings,
    )
    .map_err(|error| {
        diagnostics::automation_failure(AutomationFailureStage::ListPrepare, &error.to_string());
        storage()
    })?
    .all()
    .await
    .map_err(|error| {
        diagnostics::automation_failure(AutomationFailureStage::ListQuery, &error.to_string());
        storage()
    })?
    .results::<RunRow>()
    .map_err(|error| {
        diagnostics::automation_failure(AutomationFailureStage::ListDecode, &error.to_string());
        storage()
    })
}
#[derive(Deserialize)]
struct RunRequest {
    rule_id: String,
    source_event_id: String,
    digest: String,
    recovery_action_number: i32,
    recovery_request_id: String,
}

async fn run_request(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<RunRequest>, ConnectError> {
    bind(
        db,
        "SELECT rule_id,source_event_id,digest,recovery_action_number,recovery_request_id FROM crm_activity_automation_run_requests WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )
    .map_err(|_| storage())?
    .first::<RunRequest>(None)
    .await
    .map_err(|_| storage())
}

async fn verify_run_request(
    db: &D1Database,
    tenant: &str,
    key: &str,
    rule: &str,
    event: &str,
    digest: &str,
) -> Result<bool, ConnectError> {
    if decision_receipt(db, tenant, key).await?.is_some() {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    match run_request(db, tenant, key).await? {
        None => Ok(false),
        Some(saved) => {
            if saved.rule_id == rule && saved.source_event_id == event && saved.digest == digest {
                Ok(true)
            } else {
                Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"))
            }
        }
    }
}

// Use the original assignment receipt, not the current Task revision or
// a synthetic owner snapshot supplied by a caller. The event view proves
// identity, account and adjacent owner transition.
#[derive(Deserialize)]
struct AssignmentTaskSnapshot {
    state: String,
    previous_assignment: Option<String>,
    current_assignment: Option<String>,
    previous_assignee: Option<String>,
    current_assignee: Option<String>,
    previous_team: Option<String>,
    current_team: Option<String>,
}

impl AssignmentTaskSnapshot {
    fn facts(&self) -> AssignmentChangeFacts<'_> {
        AssignmentChangeFacts {
            previous: self.previous_assignment.as_deref(),
            current: self.current_assignment.as_deref(),
            previous_assignee: self.previous_assignee.as_deref(),
            current_assignee: self.current_assignee.as_deref(),
            previous_team: self.previous_team.as_deref(),
            current_team: self.current_team.as_deref(),
        }
    }

    fn task(&self) -> Result<crm_activities::Task, ConnectError> {
        activity_tasks::decode(&self.state).map_err(|_| storage())
    }
}

async fn assignment_task_snapshot(
    db: &D1Database,
    tenant: &str,
    task_id: &str,
    account_id: &str,
    version: i64,
) -> Result<Option<AssignmentTaskSnapshot>, ConnectError> {
    bind(
        db,
        concat!(
            "SELECT r.state,e.previous_assignment,e.current_assignment,",
            "e.previous_assignee,e.current_assignee,e.previous_team,e.current_team",
            " FROM crm_activity_automation_task_assignment_events e",
            " JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.rowid=e.event_rowid",
            " WHERE e.tenant=? AND e.task_id=? AND e.account_id=? AND e.version=?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(task_id),
            JsValue::from_str(account_id),
            JsValue::from_f64(version as f64),
        ],
    )
    .map_err(|_| storage())?
    .first::<AssignmentTaskSnapshot>(None)
    .await
    .map_err(|_| storage())
}

#[derive(Deserialize)]
struct ExistingTaskSnapshot {
    account_id: String,
    state: String,
}

async fn existing_task_snapshot(
    db: &D1Database,
    tenant: &str,
    target: &ExistingTaskTarget,
) -> Result<ExistingTaskSnapshot, ConnectError> {
    bind(
        db,
        concat!(
            "SELECT t.account_id,r.state FROM crm_activity_task_records t ",
            "JOIN crm_activity_task_receipts r ON r.tenant=t.tenant ",
            "AND json_extract(r.state,'$.task_id')=t.id ",
            "WHERE t.tenant=? AND t.id=? AND json_extract(r.state,'$.version')=?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&target.task_id),
            JsValue::from_f64(target.version as f64),
        ],
    )
    .map_err(|_| storage())?
    .first::<ExistingTaskSnapshot>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TARGET_REVISION_NOT_FOUND"))
}

async fn validate_existing_targets(
    db: &D1Database,
    tenant: &str,
    input: &RuleInput,
) -> Result<(), ConnectError> {
    // All possible matching condition branches must stay inside the target's
    // account. Schedule and import already bind their destination account.
    let conditions =
        RuleConditions::decode(&input.conditions_json).map_err(|error| invalid_code(error.code))?;
    for node in draft_actions(&input.draft_actions_json)? {
        if let Some(target) = &node.create_order {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::orders::validate_automation_target(db, tenant, target).await?;
            }
        }
        if let Some(target) = &node.approve_quote {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                let author =
                    super::sales_quotes::validate_automation_target(db, tenant, target).await?;
                let policy = node
                    .approval_policy
                    .as_ref()
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_QUOTE_APPROVAL_REQUIRED"))?;
                if policy.approvers().any(|approver| approver == author) {
                    return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_SELF_REVIEW"));
                }
            }
        }
        if let Some(target) = &node.apply_project_template {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::projects::automation_target_version(db, tenant, target).await?;
            }
        }
        if let Some(escalate) = &node.escalate_sla {
            if input.trigger != "schedule_due" || input.schedule_account_id != escalate.account_id()
            {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                match escalate {
                    crm_activities::automation::SlaEscalationDefinition::Exact(action) => {
                        super::support_sla::validate_automation_target(db, tenant, action).await?;
                    }
                    crm_activities::automation::SlaEscalationDefinition::Policy(policy) => {
                        super::support_sla::validate_automation_policy(db, tenant, policy).await?;
                    }
                }
            }
        }
        if let Some(target) = &node.change_cadence {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::cadence_enrollments::validate_lifecycle_target(db, tenant, target).await?;
            }
        }
        if let Some(target) = &node.create_document {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::documents::validate_automation_target(db, tenant, target).await?;
            }
        }
        if let Some(target) = &node.queue_purpose_contact {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::purpose_contact::validate_workflow_target(db, tenant, target).await?;
            }
        }
        if let Some(target) = &node.publish_outbound {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::customer_data_operations_jobs::validate_workflow_publication(
                    db, tenant, target,
                )
                .await?;
            }
        }
        if let Some(target) = &node.send_web_chat {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::web_chat::validate_workflow_target(db, tenant, target)
                    .await
                    .map_err(super::web_chat::workflow_error)?;
            }
        }
        if let Some(target) = &node.change_document {
            if input.trigger != "schedule_due" || input.schedule_account_id != target.account_id {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::documents::validate_automation_change(db, tenant, node.kind, target).await?;
            }
        }
        if let Some(enroll) = &node.enroll_cadence {
            if (input.trigger == "health_threshold_crossed") != enroll.risk_playbook.is_some() {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_CADENCE_RISK_PLAYBOOK_REQUIRED",
                ));
            }
            let scoped = match input.trigger.as_str() {
                "schedule_due" => input.schedule_account_id == enroll.account_id,
                "import_finished" => input.import_account_id == enroll.account_id,
                _ => conditions.as_ref().is_some_and(|conditions| {
                    !conditions.any_of.is_empty()
                        && conditions.any_of.iter().all(|group| {
                            group.all_of.iter().any(|predicate| {
                                predicate.field == ConditionField::AccountId
                                    && predicate.operator == ConditionOperator::Equal
                                    && !predicate.negate
                                    && predicate.text_operand.as_deref()
                                        == Some(enroll.account_id.as_str())
                            })
                        })
                }),
            };
            if !scoped {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
                ));
            }
            if input.enabled {
                super::cadence_enrollments::validate_automation_target(db, tenant, enroll).await?;
            }
        }
        if let Some(advance) = &node.advance_stage
            && input.enabled
        {
            let pipeline = super::sales_pipelines::get(db, tenant, &advance.pipeline_id)
                .await
                .map_err(|_| storage())?
                .filter(|pipeline| !pipeline.archived)
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_TARGET_NOT_FOUND"))?;
            if !pipeline
                .stage(&advance.stage_id)
                .is_some_and(|stage| !stage.archived)
            {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_ADVANCE_STAGE_TARGET_NOT_FOUND",
                ));
            }
        }
        let Some(target) = node.existing_task.as_ref() else {
            continue;
        };
        let snapshot = existing_task_snapshot(db, tenant, target).await?;
        let scoped = match input.trigger.as_str() {
            "schedule_due" => input.schedule_account_id == snapshot.account_id,
            "import_finished" => input.import_account_id == snapshot.account_id,
            _ => conditions.as_ref().is_some_and(|conditions| {
                !conditions.any_of.is_empty()
                    && conditions.any_of.iter().all(|group| {
                        group.all_of.iter().any(|predicate| {
                            predicate.field == ConditionField::AccountId
                                && predicate.operator == ConditionOperator::Equal
                                && !predicate.negate
                                && predicate.text_operand.as_deref()
                                    == Some(snapshot.account_id.as_str())
                        })
                    })
            }),
        };
        if !scoped {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
            ));
        }
        let task = activity_tasks::decode(&snapshot.state).map_err(|_| storage())?;
        if node.kind.requires_open_task() && task.status() == TaskStatus::Completed {
            return Err(invalid("ACTIVITIES_TASK_ALREADY_COMPLETED"));
        }
    }
    Ok(())
}

async fn bind_existing_tasks(
    db: &D1Database,
    tenant: &str,
    plan: &mut PlannedAutomationTask,
    nodes: &[TaskActionNode],
) -> Result<(), ConnectError> {
    if plan.condition_outcome != ConditionOutcome::Matched {
        return Ok(());
    }
    for node in nodes {
        let Some(target) = node.existing_task.as_ref() else {
            continue;
        };
        if plan.existing_tasks.contains_key(&target.task_id) {
            continue;
        }
        let snapshot = existing_task_snapshot(db, tenant, target).await?;
        if snapshot.account_id != plan.account_id {
            return Err(invalid(
                "ACTIVITIES_AUTOMATION_TARGET_ACCOUNT_SCOPE_REQUIRED",
            ));
        }
        let task = activity_tasks::decode(&snapshot.state).map_err(|_| storage())?;
        plan.existing_tasks.insert(target.task_id.clone(), task);
    }
    Ok(())
}

/// Resolve the rule with original Support facts before building the admitted graph.
pub(super) async fn bind_sla_policy(
    db: &D1Database,
    tenant: &str,
    plan: &mut PlannedAutomationTask,
    nodes: &mut [TaskActionNode],
) -> Result<(), ConnectError> {
    use crm_activities::automation::SlaEscalationDefinition;
    if plan.condition_outcome != ConditionOutcome::Matched {
        return Ok(());
    }
    for node in nodes {
        if let Some(SlaEscalationDefinition::Policy(policy)) = &node.escalate_sla {
            if let Some(action) =
                super::support_sla::select_automation_case(db, tenant, policy).await?
            {
                node.escalate_sla = Some(SlaEscalationDefinition::Exact(action));
            } else {
                plan.condition_outcome = ConditionOutcome::False;
            }
        }
    }
    Ok(())
}

/// Resolve a Project revision at planning time, not rule publication.
/// The identical read is used by simulation and the actual scheduled claim.
pub(super) async fn bind_project_template_effects(
    db: &D1Database,
    tenant: &str,
    effects: &mut [PlannedTaskEffect],
) -> Result<(), ConnectError> {
    for effect in effects {
        if let Some(template) = &effect.apply_project_template {
            effect.expected_resource_version =
                super::projects::automation_target_version(db, tenant, &template.target).await?;
        }
    }
    Ok(())
}

fn targets_source_task(nodes: &[crm_activities::automation::TaskActionNode]) -> bool {
    nodes.iter().any(|node| {
        node.target_action_key.as_deref() == Some(crm_activities::automation::SOURCE_TASK_TARGET)
    })
}

/// Simulation accepts only immutable representative reads and synthetic facts.
pub(super) enum PreviewSource<'a> {
    Interaction(&'a str),
    Overdue(&'a str),
    Schedule(i64),
    Import {
        job_id: &'a str,
        source_version: i64,
        facts: ImportResultFacts<'a>,
    },
    Synthetic(AutomationSource<'a>),
    DealCreated {
        deal_id: &'a str,
        account_id: &'a str,
        source_version: i64,
    },
    DealChanged {
        deal_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: DealChangeFacts<'a>,
    },
}

pub(super) struct RulePreview {
    pub rule: RuleInput,
    pub version: i64,
    pub draft: bool,
    pub plan: Option<crm_activities::automation::PlannedAutomationTask>,
    pub synthetic: bool,
    pub current_revision: bool,
    pub publisher_authorized: bool,
    pub assignee_active: bool,
    pub approvers_active: bool,
}

// Same signed tenant scope as Sales GetDeal. Only follow the link on the
// original visible Interaction; never take a related identifier from the caller.
async fn related_deal_fact(
    db: &D1Database,
    principal: &access::Actor,
    rule: &AutomationRule,
    interaction: &crm_activities::interactions::Interaction,
) -> Result<Option<(RelatedDealStatus, i64)>, ConnectError> {
    if !rule.conditions.as_ref().is_some_and(|conditions| {
        conditions.any_of.iter().any(|group| {
            group
                .all_of
                .iter()
                .any(|predicate| predicate.field == ConditionField::RelatedDealStatus)
        })
    }) {
        return Ok(None);
    }
    if principal.scope_grant_id.is_some() || !matches!(principal.role.as_str(), "admin" | "viewer")
    {
        return Ok(None);
    }
    let Some(id) = interaction.deal_id.as_deref() else {
        return Ok(None);
    };
    let Some(deal) = super::sales_deals::load(db, &principal.tenant, id)
        .await
        .map_err(|_| storage())?
    else {
        return Ok(None);
    };
    if !deal.account().is_some_and(|reference| {
        reference.resource_type == "crm.customer-accounts"
            && reference.resource_id == interaction.account_id
    }) {
        return Ok(None);
    }
    let status = match deal.status() {
        crm_sales::DealStatus::Open => RelatedDealStatus::Open,
        crm_sales::DealStatus::Won => RelatedDealStatus::Won,
        crm_sales::DealStatus::Lost => RelatedDealStatus::Lost,
    };
    Ok(Some((status, deal.version())))
}

pub(super) async fn simulate(
    db: &D1Database,
    principal: &access::Actor,
    rule_name: &str,
    version: i64,
    source: PreviewSource<'_>,
    draft_input: Option<RuleInput>,
) -> Result<RulePreview, ConnectError> {
    let tenant = &principal.tenant;
    let id = rule_id(rule_name)?;
    let draft = draft_input.is_some();
    let (rule, version, domain) = if let Some(mut input) = draft_input {
        if principal.role != "admin" || principal.scope_grant_id.is_some() {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_DRAFT_ADMIN_REQUIRED",
            ));
        }
        if input.rule_id != rule_name || version < 0 {
            return Err(invalid("ACTIVITIES_AUTOMATION_RULE_INVALID"));
        }
        let current = get(db, tenant, id.as_str()).await?;
        if input.retired || current.as_ref().is_some_and(|row| row.retired == 1) {
            return Err(invalid("AUTOMATION_RULE_RETIRED"));
        }
        if current.as_ref().map_or(0, |row| row.version) != version {
            return Err(ConnectError::aborted(
                "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT",
            ));
        }
        let next = version
            .checked_add(1)
            .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_RULE_VERSION_INVALID"))?;
        let domain = normalize_rule(&mut input, next)?;
        validate_dependencies(db, tenant, &input).await?;
        (input, next, domain)
    } else {
        let row = get_version(db, tenant, id.as_str(), version)
            .await?
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RULE_NOT_FOUND"))?;
        let input = wire_input(&row);
        let domain = check(&input, version)?;
        (input, version, domain)
    };
    let now = now_nanos();
    let mut synthetic = !matches!(
        &source,
        PreviewSource::Interaction(_) | PreviewSource::Overdue(_)
    );
    let mut plan = match source {
        PreviewSource::Interaction(interaction_id) => {
            crm_activities::interactions::validate_identifier(interaction_id)
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
            let original = activity_interactions::get_visible(db, principal, interaction_id)
                .await
                .map_err(|_| storage())?
                .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_SOURCE_NOT_FOUND"))?;
            let related = related_deal_fact(db, principal, &domain, &original).await?;
            domain.plan_with_related_deal(
                AutomationSource::InteractionCreated(&original),
                now,
                related.map(|(status, _)| status),
            )
        }
        PreviewSource::Synthetic(AutomationSource::TaskAssignmentChanged {
            task_id,
            account_id,
            source_version,
            ..
        }) if targets_source_task(&draft_actions(&rule.draft_actions_json)?) => {
            // A real mutation target cannot be combined with invented event
            // facts. Use the same immutable assignment evidence as dispatch.
            let snapshot =
                assignment_task_snapshot(db, tenant, task_id, account_id, source_version)
                    .await?
                    .ok_or_else(|| {
                        ConnectError::not_found("ACTIVITIES_AUTOMATION_SOURCE_NOT_FOUND")
                    })?;
            let task = snapshot.task()?;
            synthetic = false;
            domain
                .plan(
                    AutomationSource::TaskAssignmentChanged {
                        task_id,
                        account_id,
                        source_version,
                        facts: snapshot.facts(),
                    },
                    now,
                )
                .map(|mut plan| {
                    if let Some(plan) = plan.as_mut() {
                        plan.source_task = Some(task);
                    }
                    plan
                })
        }
        PreviewSource::Synthetic(source) => domain.plan(source, now),
        PreviewSource::Import {
            job_id,
            source_version,
            facts,
        } => domain.plan(
            AutomationSource::ImportFinished {
                job_id,
                account_id: &rule.import_account_id,
                source_version,
                facts,
            },
            now,
        ),
        PreviewSource::Schedule(occurrence_millis) => {
            let start = rule.schedule_start_millis;
            let interval = rule.schedule_interval_seconds * 1000;
            let valid_occurrence = rule.trigger == "schedule_due"
                && start > 0
                && occurrence_millis >= start
                && occurrence_millis <= 8_000_000_000_000
                && if rule.schedule_calendar_frequency > 0 {
                    calendar_occurrences(&rule)?.contains(&occurrence_millis)
                } else {
                    occurrence_millis == start
                        || (interval > 0 && (occurrence_millis - start) % interval == 0)
                };
            if valid_occurrence {
                let occurrence_id = format!("schedule-{occurrence_millis}");
                // Hypothetical evaluation, not a dispatch or a receipt claim.
                domain.plan(
                    AutomationSource::ScheduleDue {
                        occurrence_id: &occurrence_id,
                        account_id: &rule.schedule_account_id,
                        occurrence_millis,
                        local: schedule_local_facts(&rule, occurrence_millis)?,
                    },
                    now.max(occurrence_millis * 1_000_000),
                )
            } else {
                Ok(None)
            }
        }
        PreviewSource::Overdue(task_id) => {
            crm_activities::interactions::validate_identifier(task_id)
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
            let task = activity_tasks::stored(db, tenant, task_id)
                .await
                .map_err(|_| storage())?
                .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_SOURCE_NOT_FOUND"))?;
            let generated_by_automation = bind(
                db,
                concat!(
                    "SELECT task_id FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?",
                    " UNION ALL SELECT effect_key FROM crm_activity_automation_action_intents",
                    " WHERE tenant=? AND effect_key=? AND action_number>1 LIMIT 1"
                ),
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(task_id),
                    JsValue::from_str(tenant),
                    JsValue::from_str(task_id),
                ],
            )
            .map_err(|_| storage())?
            .first::<serde_json::Value>(None)
            .await
            .map_err(|_| storage())?
            .is_some();
            let mut plan = if overdue_threshold_reached(
                task.due_at_unix_nanos(),
                rule.overdue_grace_seconds,
                now,
            ) {
                domain
                    .plan(
                        AutomationSource::TaskOverdue {
                            task: &task,
                            generated_by_automation,
                        },
                        now,
                    )
                    .map_err(|error| invalid_code(error.code))?
            } else {
                None
            };
            if let Some(plan) = plan.as_mut() {
                #[derive(Deserialize)]
                struct EpisodeIdentity {
                    episode: i64,
                    used_raw_id: i64,
                    existing_source_id: Option<String>,
                }
                let identity = bind(
                    db,
                    concat!(
                        "SELECT t.episode, EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
                        " WHERE a.tenant=t.tenant AND a.rule_id=? AND a.source_type='task_overdue' AND a.source_id=t.id) used_raw_id,",
                        " (SELECT a.source_id FROM crm_activity_automation_runs a WHERE a.tenant=t.tenant",
                        " AND a.rule_id=? AND a.source_type='task_overdue' AND ((a.source_overdue_task_id=t.id",
                        " AND a.source_overdue_episode=t.episode) OR (a.source_overdue_episode=0 AND a.source_id=t.id",
                        " AND a.source_version BETWEEN t.episode AND t.version)) ORDER BY a.seq LIMIT 1) existing_source_id",
                        " FROM crm_activity_automation_overdue_episodes t WHERE t.tenant=? AND t.id=? AND t.version=?"
                    ),
                    &[
                        JsValue::from_str(id.as_str()),
                        JsValue::from_str(id.as_str()),
                        JsValue::from_str(tenant),
                        JsValue::from_str(task_id),
                        JsValue::from_f64(task.version() as f64),
                    ],
                )
                .map_err(|_| storage())?
                .first::<EpisodeIdentity>(None)
                .await
                .map_err(|_| storage())?
                .ok_or_else(|| ConnectError::aborted("AUTOMATION_SOURCE_CHANGED"))?;
                let source_id = match identity.existing_source_id {
                    Some(source_id) => source_id,
                    None => overdue_source_id(task_id, identity.episode, identity.used_raw_id != 0)?,
                };
                plan.task_id = domain
                    .task_id_for_source(AutomationTrigger::TaskOverdue, &source_id)
                    .map_err(|error| invalid_code(error.code))?;
                plan.idempotency_key = plan.task_id.as_str().to_owned();
                plan.source_id = source_id;
            }
            Ok(plan)
        }
        PreviewSource::DealCreated {
            deal_id,
            account_id,
            source_version,
        } => domain.plan(
            AutomationSource::DealCreated {
                deal_id,
                account_id,
                source_version,
            },
            now,
        ),
        PreviewSource::DealChanged {
            deal_id,
            account_id,
            source_version,
            facts,
        } => domain.plan(
            AutomationSource::DealChanged {
                deal_id,
                account_id,
                source_version,
                facts,
            },
            now,
        ),
    }
    .map_err(|error| invalid_code(error.code))?;
    if let Some(plan) = plan.as_mut() {
        bind_existing_tasks(db, tenant, plan, &draft_actions(&rule.draft_actions_json)?).await?;
    }
    let current_revision = !draft
        && get(db, tenant, id.as_str())
            .await?
            .is_some_and(|current| current.version == version);
    let publisher_authorized = if draft {
        // The signed admin is only a prospective publisher, not a publication.
        true
    } else {
        bind(
            db,
            "SELECT version FROM crm_activity_automation_rule_authority WHERE tenant=? AND rule_id=? AND version=?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(id.as_str()),
                JsValue::from_f64(version as f64),
            ],
        )
        .map_err(|_| storage())?
        .first::<serde_json::Value>(None)
        .await
        .map_err(|_| storage())?
        .is_some()
    };
    let mut assignee_active = !uses_primary_owner(&rule)?
        || owner_active(db, tenant, &rule.assignee_email, &rule.owner_team_id).await?;
    let mut approvers_active = true;
    for node in draft_actions(&rule.draft_actions_json)? {
        if (node.assignee_email.is_some() || node.owner_team_id.is_some())
            && !owner_active(
                db,
                tenant,
                node.assignee_email.as_deref().unwrap_or_default(),
                node.owner_team_id.as_deref().unwrap_or_default(),
            )
            .await?
        {
            assignee_active = false;
        }
        if let Some(policy) = &node.approval_policy {
            for email in policy.approvers() {
                if !super::access_members::get(db, tenant, email)
                    .await
                    .map_err(|_| storage())?
                    .is_some_and(|member| member.active == 1 && member.role == "admin")
                {
                    approvers_active = false;
                }
            }
        }
    }
    if rule.approval_mode != "none" {
        for email in [
            &rule.first_approver,
            &rule.second_approver,
            &rule.approval_escalation_approver,
        ] {
            if !email.is_empty()
                && !super::access_members::get(db, tenant, email)
                    .await
                    .map_err(|_| storage())?
                    .is_some_and(|member| member.active == 1 && member.role == "admin")
            {
                approvers_active = false;
            }
        }
    }
    Ok(RulePreview {
        rule,
        version,
        draft,
        plan,
        synthetic,
        current_revision,
        publisher_authorized,
        assignee_active,
        approvers_active,
    })
}

pub(super) async fn execute_interaction(
    db: &D1Database,
    principal: &access::Actor,
    rule_name: &str,
    interaction_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<RunSaved, ConnectError> {
    let tenant = &principal.tenant;
    let rule_id = rule_id(rule_name)?;
    crm_activities::interactions::validate_identifier(interaction_id)
        .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
    let original = activity_interactions::get_visible(db, principal, interaction_id)
        .await
        .map_err(|_| storage())?
        .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_SOURCE_NOT_FOUND"))?;
    let integration_actor = principal.identity.starts_with("service:");
    // A signed service Admin is not a human approver. Its independent start
    // scope is a single immediate Task from an ordinary visible Interaction.
    // Telegram has its own reader grants and stays in the existing human path.
    if integration_actor
        && (principal.role != "admin"
            || principal.scope_grant_id.is_some()
            || principal.identity == AUTOMATION_ACTOR
            || original.telegram_source.is_some())
    {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_SERVICE_START_SCOPE_DENIED",
        ));
    }
    let source = source(db, tenant, interaction_id).await?;
    let request_digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&json!([
                "run_interaction_automation",
                rule_name,
                interaction_id,
                expected_version
            ]))
            .map_err(|_| storage())?
        )
    );
    verify_run_request(
        db,
        tenant,
        key,
        rule_id.as_str(),
        &source.event_id,
        &request_digest,
    )
    .await?;
    let mut existing = read_run(db, tenant, rule_id.as_str(), &source.event_id).await?;
    if existing.is_none() {
        if super::access_workspace::read(db, tenant, None)
            .await
            .map_err(|_| storage())?
            .is_some_and(|settings| settings.values.automation_paused != 0)
        {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_MODULE_PAUSED",
            ));
        }
        let rule = get(db, tenant, rule_id.as_str())
            .await?
            .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RULE_NOT_FOUND"))?;
        if rule.version != expected_version || rule.enabled != 1 {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_RULE_NOT_ENABLED_OR_STALE",
            ));
        }
        if integration_actor
            && (rule.trigger != "interaction_created"
                || rule.wait_after_seconds != 0
                || rule.approval_mode != "none"
                || !rule.draft_actions_json.is_empty()
                || rule.omit_primary_task != 0)
        {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_SERVICE_START_SCOPE_DENIED",
            ));
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let now = now_nanos();
        let related = related_deal_fact(db, principal, &domain, &original).await?;
        let mut plan = domain
            .plan_with_related_deal(
                AutomationSource::InteractionCreated(&original),
                now,
                related.map(|(status, _)| status),
            )
            .map_err(|error| ConnectError::invalid_argument(error.code))?
            .ok_or_else(|| {
                ConnectError::failed_precondition("ACTIVITIES_AUTOMATION_NOT_ELIGIBLE")
            })?;
        let graph = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &graph).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &graph)
            .map_err(|error| invalid_code(error.code))?;
        let condition_outcome = plan.condition_outcome;
        let (wait_until, scheduling_error) =
            scheduled_wait(db, tenant, &rule, now, condition_outcome).await?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(if original.telegram_source.is_some() {
                "Автоматически создано из взаимодействия".to_owned()
            } else {
                format!("Автоматически создано из взаимодействия {}", interaction_id)
            }),
            account_id: plan.account_id,
            deal_id: plan.deal_id,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        let snapshot = serde_json::to_string(&input).map_err(|_| storage())?;
        let graph_intents = graph_intents(&input, &effects)?;
        let evidence = serde_json::to_string(&plan.condition_evidence).map_err(|_| storage())?;
        let write = bind(
            db,
            concat!(
                "INSERT INTO crm_activity_automation_runs",
                "(tenant,rule_id,rule_version,source_event_id,source_type,source_id,source_version,interaction_id,task_id,",
                "task_intent,run_request_key,run_request_digest,status,condition_outcome,condition_evidence_json,",
                "requested_by,original_request_id,created_at_unix_millis,wait_until_unix_millis,failure_kind,last_error_code,manual_initiator_version,task_due_delay_seconds,graph_task_intents_json,omit_primary_task)",
                " SELECT ?,r.id,r.version,s.event_id,'interaction_created',s.source_id,s.source_version,s.source_id,?,?,?,?,'pending',?,?,?,?,?,?,?,?,",
                " CASE WHEN r.wait_after_seconds>0 OR r.approval_mode<>'none' OR r.draft_actions_json<>'' OR u.email LIKE 'service:%' THEN COALESCE(u.version,0) ELSE 0 END,?,?,r.omit_primary_task",
                " FROM crm_activity_automation_rules r",
                " JOIN crm_activity_automation_source_events s ON s.tenant=r.tenant",
                " LEFT JOIN crm_users u ON u.tenant_id=r.tenant AND u.email=? AND u.active=1 AND u.role='admin'",
                " WHERE r.tenant=? AND r.id=? AND r.version=? AND r.enabled=1",
                " AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v",
                " WHERE v.tenant=r.tenant AND v.rule_id=r.id AND v.version=r.version)",
                " AND s.source_id=? AND s.event_type='crm.activities.interaction_created.v1'",
                " AND (?=0 OR EXISTS(SELECT 1 FROM crm_sales_deal_records d",
                " WHERE d.tenant=r.tenant AND d.id=? AND d.version=?))",
                " ON CONFLICT DO NOTHING"
            ),
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(&input.id),
                JsValue::from_str(&snapshot),
                JsValue::from_str(key),
                JsValue::from_str(&request_digest),
                JsValue::from_str(condition_outcome.code()),
                JsValue::from_str(&evidence),
                JsValue::from_str(&principal.identity),
                JsValue::from_str(request_id),
                JsValue::from_f64(js_sys::Date::now()),
                JsValue::from_f64(wait_until as f64),
                JsValue::from_str(if scheduling_error.is_some() {
                    "rejected"
                } else {
                    ""
                }),
                scheduling_error
                    .map(JsValue::from_str)
                    .unwrap_or(JsValue::NULL),
                JsValue::from_f64(plan.due_after_seconds.unwrap_or_default() as f64),
                JsValue::from_str(&graph_intents),
                JsValue::from_str(&principal.identity),
                JsValue::from_str(tenant),
                JsValue::from_str(rule_id.as_str()),
                JsValue::from_f64(expected_version as f64),
                JsValue::from_str(interaction_id),
                JsValue::from_f64(related.map_or(0, |(_, version)| version) as f64),
                JsValue::from_str(original.deal_id.as_deref().unwrap_or_default()),
                JsValue::from_f64(related.map_or(0, |(_, version)| version) as f64),
            ],
        )
        .map_err(|_| storage())?
        .run()
        .await;
        // The result of an unacknowledged claim is always resolved by the
        // tenant+rule+event UNIQUE row; no blind duplicate Task attempt.
        existing = read_run(db, tenant, rule_id.as_str(), &source.event_id).await?;
        if existing.is_none() {
            verify_run_request(
                db,
                tenant,
                key,
                rule_id.as_str(),
                &source.event_id,
                &request_digest,
            )
            .await?;
            if related.is_some()
                && related_deal_fact(db, principal, &domain, &original).await? != related
            {
                return Err(ConnectError::aborted(
                    "ACTIVITIES_AUTOMATION_RELATED_DEAL_STALE",
                ));
            }
            return Err(match write {
                Ok(result) if result.success() => {
                    ConnectError::aborted("ACTIVITIES_AUTOMATION_RULE_STALE")
                }
                _ => ConnectError::unavailable("ACTIVITIES_AUTOMATION_CLAIM_UNCONFIRMED"),
            });
        }
    }
    let row = existing.ok_or_else(storage)?;
    if integration_actor
        && (row.requested_by != principal.identity || row.manual_initiator_version <= 0)
    {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_SERVICE_START_SCOPE_DENIED",
        ));
    }
    if row
        .action_evidence()?
        .iter()
        .any(|action| !action.action_kind.is_create_task())
        && (principal.role != "admin"
            || principal.identity.starts_with("service:")
            || principal.scope_grant_id.is_some())
    {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_TASK_UPDATE_HUMAN_ADMIN_REQUIRED",
        ));
    }
    if row.status == "pending" && expected_version != row.rule_version {
        return Err(ConnectError::failed_precondition(
            "ACTIVITIES_AUTOMATION_PINNED_RULE_VERSION_REQUIRED",
        ));
    }
    // A new key may replay the logical run, but must durably bind to
    // this exact request before any Task execution or success response.
    if !verify_run_request(
        db,
        tenant,
        key,
        &row.rule_id,
        &row.source_event_id,
        &request_digest,
    )
    .await?
    {
        let _write = bind(
            db,
            "INSERT INTO crm_activity_automation_run_requests(tenant,key,rule_id,source_event_id,digest) VALUES(?,?,?,?,?) ON CONFLICT(tenant,key) DO NOTHING",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(key),
                JsValue::from_str(&row.rule_id),
                JsValue::from_str(&row.source_event_id),
                JsValue::from_str(&request_digest),
            ],
        )
        .map_err(|_| storage())?
        .run()
        .await;
        if !verify_run_request(
            db,
            tenant,
            key,
            &row.rule_id,
            &row.source_event_id,
            &request_digest,
        )
        .await?
        {
            return Err(ConnectError::unavailable(
                "AUTOMATION_RUN_REQUEST_UNCONFIRMED",
            ));
        }
    }
    execute_claimed(
        db,
        row,
        ExecutionContext {
            env: None,
            tenant,
            actor: &principal.identity,
            request_id,
            now: super::now_nanos(),
            system_actor: false,
            principal: Some(principal),
            rpc_method: "RunInteractionAutomation",
        },
    )
    .await
}

struct ExecutionContext<'a> {
    env: Option<&'a worker::Env>,
    tenant: &'a str,
    actor: &'a str,
    request_id: &'a str,
    now: i64,
    system_actor: bool,
    principal: Option<&'a access::Actor>,
    rpc_method: &'static str,
}

// Reconcile receipts first, then stop only unconfirmed work from a stale
// overdue episode. A live lease cannot be invalidated by a concurrent tick.
async fn stop_stale_overdue(
    db: &D1Database,
    row: &RunRow,
    context: &ExecutionContext<'_>,
) -> Result<Option<RunSaved>, ConnectError> {
    if row.overdue_stale_ready != 1 {
        return Ok(None);
    }
    // Same predicate as the scheduler selection. A fresh lease, receipt
    // or source change between the read and CAS prevents invalidation.
    let _write = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET source_stale=1,",
            "last_error_code='AUTOMATION_TASK_SOURCE_STALE'",
            " WHERE tenant=? AND seq=? AND lease_request_id IS ?",
            " AND lease_until_unix_millis=? AND attempt_count=? AND next_attempt_at_unix_millis=?",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_stale_ready r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant AND r.run_seq=crm_activity_automation_runs.seq)"
        ),
        &[
            JsValue::from_str(context.tenant),
            JsValue::from_f64(row.seq as f64),
            row.lease_request_id
                .as_deref()
                .map(JsValue::from_str)
                .unwrap_or(JsValue::NULL),
            JsValue::from_f64(row.lease_until_unix_millis as f64),
            JsValue::from_f64(row.attempt_count as f64),
            JsValue::from_f64(row.coordination_next_attempt_at_unix_millis as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let stale = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if stale.source_stale != 1 {
        if stale.status == "committed" || stale.cancel_request_id.is_some() {
            return Ok(Some(RunSaved {
                original_request_id: stale.task_request_id.clone(),
                replayed: stale.status == "committed",
                run: stale,
            }));
        }
        return Err(ConnectError::aborted("AUTOMATION_SOURCE_STALE_FENCE_LOST"));
    }
    Ok(Some(RunSaved {
        run: stale,
        replayed: false,
        original_request_id: None,
    }))
}

// One execution path owns both manual Interaction and autonomous sources.
// The only difference is the trusted actor supplied to the original Task owner.
async fn execute_claimed(
    db: &D1Database,
    mut row: RunRow,
    context: ExecutionContext<'_>,
) -> Result<RunSaved, ConnectError> {
    if row.graph_task_intents_json != "[]" && row.status == "pending" {
        // Reconcile observed receipts before attempting any new effect.
        for action in row.action_evidence()? {
            if action.confirmed_request_id.is_none() && action.receipt_request_id.is_some() {
                match execute_graph_action(db, &row, &action, &context).await? {
                    GraphActionOutcome::Confirmed => {}
                    GraphActionOutcome::Failed(error) => return Err(error),
                }
            }
        }
        row = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
            .await?
            .ok_or_else(storage)?;
        if row
            .action_evidence()?
            .iter()
            .all(|action| action.confirmed_request_id.is_some())
        {
            return commit_graph(db, &row, &context, true).await;
        }
    }
    // Observe terminal source invalidation before checking permission,
    // retry, human wait, approval or capacity for the next effect.
    if let Some(stale) = stop_stale_overdue(db, &row, &context).await? {
        return Ok(stale);
    }
    match row.disposition()? {
        RunDisposition::Committed => {
            return Ok(RunSaved {
                original_request_id: row.task_request_id.clone(),
                run: row,
                replayed: true,
            });
        }
        RunDisposition::ModulePaused => {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_MODULE_PAUSED",
            ));
        }
        RunDisposition::RuleSuperseded => {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_RULE_DISABLED",
            ));
        }
        RunDisposition::WaitingTime if context.now / 1_000_000 < row.wait_until_unix_millis => {
            return Ok(RunSaved {
                original_request_id: Some(row.original_request_id.clone()),
                replayed: row.original_request_id != context.request_id,
                run: row,
            });
        }
        RunDisposition::WaitingTime => {}
        RunDisposition::ConditionFalse | RunDisposition::ConditionUnknown => {
            return Ok(RunSaved {
                original_request_id: Some(row.original_request_id.clone()),
                replayed: row.original_request_id != context.request_id,
                run: row,
            });
        }
        RunDisposition::AuthorityMissing => {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_RULE_PUBLISHER_AUTHORITY_MISSING",
            ));
        }
        RunDisposition::WaitingAssignee => {
            return Err(ConnectError::invalid_argument(
                "ACTIVITIES_ASSIGNEE_NOT_ENROLLED",
            ));
        }
        RunDisposition::Executing => {
            return Err(ConnectError::aborted("AUTOMATION_RUN_EXECUTING"));
        }
        RunDisposition::Backoff => {
            return Err(ConnectError::failed_precondition("AUTOMATION_RUN_BACKOFF"));
        }
        RunDisposition::WaitingCapacity => {
            return Err(ConnectError::aborted("AUTOMATION_ATTEMPT_CAPACITY"));
        }
        RunDisposition::WaitingRateLimit => {
            return Err(ConnectError::aborted("AUTOMATION_ATTEMPT_RATE_LIMIT"));
        }
        RunDisposition::Failed => {
            return Err(ConnectError::failed_precondition("AUTOMATION_RUN_REJECTED"));
        }
        RunDisposition::AttemptsExhausted => {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_RUN_ATTEMPTS_EXHAUSTED",
            ));
        }
        RunDisposition::Cancelled => {
            return Err(ConnectError::failed_precondition(
                "AUTOMATION_RUN_CANCELLED",
            ));
        }
        RunDisposition::SourceStale => {
            return Err(ConnectError::failed_precondition("AUTOMATION_SOURCE_STALE"));
        }
        RunDisposition::ApprovalBlocked
        | RunDisposition::WaitingHuman
        | RunDisposition::WaitingActionTime => {
            // Claim is durable, but a wait/decline/expiry is never a Task attempt.
            return Ok(RunSaved {
                original_request_id: (row.manual_initiator_version > 0)
                    .then(|| row.original_request_id.clone()),
                replayed: row.manual_initiator_version > 0
                    && row.original_request_id != context.request_id,
                run: row,
            });
        }
        RunDisposition::RetryReady | RunDisposition::ReconcileReceipt => {}
    }
    if row.graph_task_intents_json != "[]" {
        acquire_attempt(
            db,
            context.tenant,
            &row,
            context.actor,
            context.request_id,
            context.now,
        )
        .await?;
        // The acquired lease and action evidence must come from the same
        // fresh run, not the snapshot observed before acquisition.
        row = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
            .await?
            .ok_or_else(storage)?;
        let actions = row.action_evidence()?;
        let mut confirmed = actions
            .iter()
            .filter(|action| action.confirmed_request_id.is_some())
            .map(|action| action.effect_key.clone())
            .collect::<std::collections::BTreeSet<_>>();
        let action_count = actions.len();
        let mut first_failure = None;
        for action in actions {
            if confirmed.contains(&action.effect_key)
                || action.effect_attempt_count >= action.attempt_limit
                || action.rejected()
                || !action.approval_ready()
                || action.completion_pending == 1
                || action.retry_due != 1
                || action.start_due != 1
                || !action
                    .depends_on_task_ids
                    .iter()
                    .all(|id| confirmed.contains(id))
            {
                continue;
            }
            match execute_graph_action(db, &row, &action, &context).await {
                Ok(GraphActionOutcome::Confirmed) => {
                    confirmed.insert(action.effect_key);
                }
                Ok(GraphActionOutcome::Failed(error)) => {
                    first_failure.get_or_insert(error);
                }
                Err(error) => {
                    // A durable owner receipt is enough to retire this round,
                    // not to admit its successors. Reconciliation must still
                    // confirm the receipt before the graph can advance.
                    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
                        .await?
                        .ok_or_else(storage)?;
                    let evidence = fresh.action_evidence()?;
                    let in_flight =
                        evidence
                            .iter()
                            .flat_map(|saved| &saved.admissions)
                            .any(|admission| {
                                admission.run_attempt == row.attempt_count
                                    && admission.request_id == context.request_id
                                    && admission.outcome == ActionAdmissionOutcome::InFlight
                            });
                    if fresh.status == "pending"
                        && fresh.attempt_count == row.attempt_count
                        && fresh.lease_request_id.as_deref() == Some(context.request_id)
                        && fresh.lease_active == 1
                        && evidence.iter().any(|saved| {
                            saved.action_number == action.action_number
                                && saved.receipt_request_id.as_deref() == Some(context.request_id)
                        })
                        && !in_flight
                    {
                        release_graph_attempt(db, &row, &context).await?;
                    }
                    return Err(error);
                }
            }
        }
        if let Some(error) = first_failure {
            release_graph_attempt(db, &row, &context).await?;
            return Err(error);
        }
        if confirmed.len() != action_count {
            // Other branches can be waiting for their own retry deadline or
            // blocked permanently by an exhausted predecessor. Release the
            // coordination lease without inventing a failed business effect.
            release_graph_attempt(db, &row, &context).await?;
            let pending = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
                .await?
                .ok_or_else(storage)?;
            if matches!(
                pending.disposition()?,
                RunDisposition::ApprovalBlocked
                    | RunDisposition::WaitingHuman
                    | RunDisposition::WaitingActionTime
                    | RunDisposition::RetryReady
            ) {
                return Ok(RunSaved {
                    original_request_id: (pending.manual_initiator_version > 0)
                        .then(|| pending.original_request_id.clone()),
                    replayed: pending.manual_initiator_version > 0
                        && pending.original_request_id != context.request_id,
                    run: pending,
                });
            }
            return Err(ConnectError::failed_precondition(
                match pending.disposition()? {
                    RunDisposition::Failed => "AUTOMATION_RUN_REJECTED",
                    RunDisposition::AttemptsExhausted => "AUTOMATION_RUN_ATTEMPTS_EXHAUSTED",
                    _ => "AUTOMATION_RUN_BACKOFF",
                },
            ));
        }
        return commit_graph(db, &row, &context, false).await;
    }
    let actions = row.action_evidence()?;
    let action = actions.first().ok_or_else(storage)?;
    let mut input = action.create_task_input()?;
    if input.id != row.task_id {
        return Err(ConnectError::unavailable(
            "ACTIVITIES_AUTOMATION_INTENT_MISMATCH",
        ));
    }
    let has_receipt = bind(
        db,
        "SELECT key FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
        &[
            JsValue::from_str(context.tenant),
            JsValue::from_str(&row.task_id),
        ],
    )
    .map_err(|_| storage())?
    .first::<serde_json::Value>(None)
    .await
    .map_err(|_| storage())?
    .is_some();
    let mut due_anchor = row.task_due_anchor_millis;
    if !has_receipt {
        due_anchor = acquire_attempt(
            db,
            context.tenant,
            &row,
            context.actor,
            context.request_id,
            context.now,
        )
        .await?;
    }
    if row.task_due_delay_seconds > 0 {
        if due_anchor <= 0 {
            return Err(storage());
        }
        input.due_at_unix_nanos = Some(
            crm_activities::automation::deadline_from_attempt(
                due_anchor,
                row.task_due_delay_seconds,
            )
            .map_err(|error| invalid_code(error.code))?,
        );
    }
    if row.reminder_after_seconds > 0 {
        input.reminder_at_unix_nanos = Some(
            crm_activities::automation::deadline_from_attempt(
                due_anchor,
                row.reminder_after_seconds,
            )
            .map_err(|error| invalid_code(error.code))?,
        );
    }
    let result = if context.system_actor {
        activity_tasks::create_automation_typed(
            input,
            &row.task_id,
            db,
            context.tenant,
            context.actor,
            context.request_id,
        )
        .await
    } else {
        activity_tasks::create_typed(
            input,
            &row.task_id,
            db,
            context.tenant,
            context.actor,
            context.request_id,
        )
        .await
    };
    let outcome = match result {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => {
            if !has_receipt {
                let code = task_failure_code(&error);
                let kind = task_failure_kind(&error);
                release_attempt(
                    db,
                    context.tenant,
                    &row,
                    context.request_id,
                    &code,
                    kind,
                    &row.task_id,
                )
                .await?;
            }
            return Err(error.connect(context.rpc_method, context.request_id));
        }
        Err(_) => {
            if !has_receipt {
                release_attempt(
                    db,
                    context.tenant,
                    &row,
                    context.request_id,
                    "AUTOMATION_TASK_OWNER_UNAVAILABLE",
                    "unknown",
                    &row.task_id,
                )
                .await?;
            }
            return Err(storage());
        }
    };
    if outcome.task.task_id().as_str() != row.task_id {
        return Err(ConnectError::unavailable(
            "AUTOMATION_TASK_RECEIPT_MISMATCH",
        ));
    }
    let task_trace = outcome.original_request_id.clone();
    let done = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET status='committed',",
            "task_request_id=?,completed_at_unix_millis=?,lease_until_unix_millis=0,",
            "next_attempt_at_unix_millis=0,last_error_code=NULL,failure_kind='' WHERE tenant=?",
            " AND rule_id=? AND source_event_id=? AND status='pending'",
            " AND cancel_request_id IS NULL AND source_stale=0 AND (?=1 OR lease_request_id=?)"
        ),
        &[
            task_trace
                .as_deref()
                .map(JsValue::from_str)
                .unwrap_or(JsValue::NULL),
            JsValue::from_f64(js_sys::Date::now()),
            JsValue::from_str(context.tenant),
            JsValue::from_str(&row.rule_id),
            JsValue::from_str(&row.source_event_id),
            JsValue::from_f64(if has_receipt { 1.0 } else { 0.0 }),
            JsValue::from_str(context.request_id),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let completed = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if completed.status != "committed" {
        return Err(match done {
            Ok(_) => ConnectError::unavailable("AUTOMATION_RUN_RECEIPT_NOT_CONFIRMED"),
            Err(_) => ConnectError::unavailable("AUTOMATION_RUN_WRITE_UNCONFIRMED"),
        });
    }
    Ok(RunSaved {
        run: completed,
        replayed: outcome.replayed,
        original_request_id: task_trace,
    })
}

// Claim one actual effect admission under the already acquired run lease.
// Replaying an original receipt does not count as another attempt.
async fn admit_graph_action(
    db: &D1Database,
    row: &RunRow,
    action: &ActionEvidenceRow,
    context: &ExecutionContext<'_>,
) -> Result<ActionEvidenceRow, ConnectError> {
    let _write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_action_admissions(tenant,run_seq,action_number,run_attempt,request_id,actor)",
            " SELECT e.tenant,e.run_seq,e.action_number,e.attempt_count,e.lease_request_id,e.lease_actor",
            " FROM crm_activity_automation_action_execution e JOIN crm_activity_automation_action_intents i",
            " ON i.tenant=e.tenant AND i.run_seq=e.run_seq AND i.action_number=e.action_number",
            " WHERE e.tenant=? AND e.run_seq=? AND e.action_number=? AND e.lease_request_id=? AND e.lease_actor=?",
            " AND e.lease_until_unix_millis>unixepoch('now')*1000 AND i.effect_key=?",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b",
            " WHERE b.tenant=e.tenant AND b.run_seq=e.run_seq AND b.action_number=e.action_number",
            " AND b.attempts<b.attempt_limit AND b.rejected=0 AND b.approval_status IN ('none','ready')",
            " AND b.retry_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))",
            " AND b.start_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts r",
            " WHERE r.tenant=e.tenant AND r.key=i.effect_key)",
            " ON CONFLICT(tenant,run_seq,action_number,run_attempt) DO NOTHING"
        ),
        &[
            JsValue::from_str(context.tenant),
            JsValue::from_f64(row.seq as f64),
            JsValue::from_f64(action.action_number as f64),
            JsValue::from_str(context.request_id),
            JsValue::from_str(context.actor),
            JsValue::from_str(&action.effect_key),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let saved = fresh
        .action_evidence()?
        .into_iter()
        .find(|saved| {
            saved.action_number == action.action_number && saved.effect_key == action.effect_key
        })
        .ok_or_else(storage)?;
    if saved.receipt_request_id.is_some()
        || (fresh.lease_request_id.as_deref() == Some(context.request_id)
            && fresh.lease_active == 1
            && fresh.cancel_request_id.is_none()
            && fresh.status == "pending"
            && saved.admissions.last().is_some_and(|admission| {
                admission.run_attempt == fresh.attempt_count
                    && admission.request_id == context.request_id
                    && admission.outcome == ActionAdmissionOutcome::InFlight
            }))
    {
        Ok(saved)
    } else {
        Err(ConnectError::aborted("AUTOMATION_ACTION_NOT_ACQUIRED"))
    }
}

enum GraphActionOutcome {
    Confirmed,
    Failed(ConnectError),
}

/// The bounded graph uses the original Task owner and a shared run lease.
/// Each effect is admitted only after its predecessors are confirmed.
/// Failed business effects are durable before an independent sibling runs.
async fn execute_graph_action(
    db: &D1Database,
    row: &RunRow,
    action: &ActionEvidenceRow,
    context: &ExecutionContext<'_>,
) -> Result<GraphActionOutcome, ConnectError> {
    let admitted;
    let action = if action.receipt_request_id.is_none() {
        admitted = admit_graph_action(db, row, action, context).await?;
        &admitted
    } else {
        action
    };
    let result = if action.action_kind == ActionKind::CreateOrder {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_ORDER_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::orders::create_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| {
            (
                saved.order.order_id,
                Some(
                    saved
                        .original_request_id
                        .unwrap_or_else(|| context.request_id.to_owned()),
                ),
            )
        })
        .map_err(activity_tasks::MutationFailure::Write))
    } else if action.action_kind == ActionKind::ApproveQuote {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_QUOTE_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::sales_quotes::approve_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.event.quote_id, Some(saved.event.request_id)))
        .map_err(activity_tasks::MutationFailure::Write))
    } else if action.action_kind == ActionKind::ApplyProjectTemplate {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_PROJECT_TEMPLATE_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::projects::apply_template_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.value.id, Some(saved.original_request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_PROJECT_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::EscalateSla {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_ESCALATE_SLA_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        super::support_sla::escalate_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|result| {
            result
                .map(|(case, saved)| (case.id, Some(saved.original_request_id)))
                .map_err(activity_tasks::MutationFailure::Write)
        })
    } else if action.action_kind == ActionKind::CreateDocument {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_DOCUMENT_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::documents::create_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.value.id, Some(saved.original_request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_DOCUMENT_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::QueuePurposeContact {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_CONTACT_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::purpose_contact::queue_workflow(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.intent_id, Some(saved.request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_CONTACT_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::PublishOutbound {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_PUBLICATION_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::customer_data_operations_jobs::publish_workflow(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (action.effect_key.clone(), Some(saved.original_request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_PUBLICATION_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::SendWebChat {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_WEB_CHAT_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        let env = context.env.ok_or_else(storage)?;
        Ok(super::web_chat::queue_workflow_reply(
            env,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.resource_id, Some(saved.original_request_id)))
        .map_err(|error| {
            let error = super::web_chat::workflow_error(error);
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_WEB_CHAT_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind.is_document_change() {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_DOCUMENT_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::documents::change_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
            action.action_kind,
        )
        .await
        .map(|saved| (saved.value.id, Some(saved.original_request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_DOCUMENT_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::ChangeCadence {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_CHANGE_CADENCE_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::cadence_enrollments::change_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.enrollment_id, Some(saved.request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_CADENCE_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::EnrollCadence {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_ENROLL_CADENCE_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        Ok(super::cadence_enrollments::enroll_automation(
            db,
            context.tenant,
            &action.effect_key,
            context.request_id,
        )
        .await
        .map(|saved| (saved.enrollment_id, Some(saved.request_id)))
        .map_err(|error| {
            activity_tasks::MutationFailure::domain(
                error
                    .message
                    .unwrap_or_else(|| "AUTOMATION_CADENCE_OWNER_FAILED".into()),
                error.code,
            )
        }))
    } else if action.action_kind == ActionKind::AdvanceStage {
        if !context.system_actor {
            return Err(ConnectError::permission_denied(
                "AUTOMATION_ADVANCE_STAGE_SYSTEM_ADMISSION_REQUIRED",
            ));
        }
        super::sales_deals::advance_automation_typed(
            &action.effect_key,
            db,
            context.tenant,
            &action.resource_id,
            context.actor,
            context.request_id,
        )
        .await
        .map(|result| {
            result
                .map(|outcome| {
                    (
                        outcome.saved.deal.deal_id().as_str().to_owned(),
                        outcome.saved.original_request_id,
                    )
                })
                .map_err(activity_tasks::MutationFailure::Write)
        })
    } else {
        let task_result = if !action.action_kind.is_create_task() {
            let principal = if context.system_actor {
                None
            } else {
                Some(
                    context
                        .principal
                        .filter(|actor| {
                            actor.role == "admin"
                                && !actor.identity.starts_with("service:")
                                && actor.scope_grant_id.is_none()
                        })
                        .ok_or_else(|| {
                            ConnectError::permission_denied(
                                "AUTOMATION_TASK_UPDATE_HUMAN_ADMIN_REQUIRED",
                            )
                        })?,
                )
            };
            activity_tasks::mutate_automation_typed(
                &action.effect_key,
                db,
                context.tenant,
                &action.resource_id,
                principal,
                context.request_id,
            )
            .await
        } else {
            let mut input = action.create_task_input()?;
            if input.id != action.effect_key {
                return Err(storage());
            }
            // The primary retains its original run anchor. Additional effects pin
            // their own first admission, so human waits do not age their deadlines.
            let anchor = action.action_due_anchor_millis;
            let due_delay_seconds = action.due_delay_seconds;
            if due_delay_seconds > 0 {
                input.due_at_unix_nanos = Some(
                    crm_activities::automation::deadline_from_attempt(anchor, due_delay_seconds)
                        .map_err(|error| invalid_code(error.code))?,
                );
            }
            if action.reminder_after_seconds > 0 {
                input.reminder_at_unix_nanos = Some(
                    crm_activities::automation::deadline_from_attempt(
                        anchor,
                        action.reminder_after_seconds,
                    )
                    .map_err(|error| invalid_code(error.code))?,
                );
            }
            if context.system_actor {
                activity_tasks::create_automation_typed(
                    input,
                    &action.effect_key,
                    db,
                    context.tenant,
                    context.actor,
                    context.request_id,
                )
                .await
            } else {
                activity_tasks::create_typed(
                    input,
                    &action.effect_key,
                    db,
                    context.tenant,
                    context.actor,
                    context.request_id,
                )
                .await
            }
        };
        task_result.map(|result| {
            result.map(|outcome| {
                (
                    outcome.task.task_id().as_str().to_owned(),
                    outcome.original_request_id,
                )
            })
        })
    };
    let (resource_id, original_request_id) = match result {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(error)) => {
            if action.receipt_request_id.is_none() {
                let code = task_failure_code(&error);
                let kind = task_failure_kind(&error);
                record_graph_failure(db, row, action, context, &code, kind).await?;
                return Ok(GraphActionOutcome::Failed(
                    error.connect(context.rpc_method, context.request_id),
                ));
            }
            return Err(error.connect(context.rpc_method, context.request_id));
        }
        Err(_) => {
            if action.receipt_request_id.is_none() {
                record_graph_failure(
                    db,
                    row,
                    action,
                    context,
                    match action.action_kind {
                        ActionKind::AdvanceStage
                        | ActionKind::EnrollCadence
                        | ActionKind::ChangeCadence
                        | ActionKind::ApproveQuote => "AUTOMATION_SALES_OWNER_UNAVAILABLE",
                        ActionKind::CreateDocument
                        | ActionKind::IssueDocument
                        | ActionKind::CancelDocumentDraft
                        | ActionKind::VoidDocument => "AUTOMATION_DOCUMENT_OWNER_UNAVAILABLE",
                        ActionKind::QueuePurposeContact => "AUTOMATION_CONTACT_OWNER_UNAVAILABLE",
                        ActionKind::PublishOutbound => "AUTOMATION_PUBLICATION_OWNER_UNAVAILABLE",
                        ActionKind::SendWebChat => "AUTOMATION_WEB_CHAT_OWNER_UNAVAILABLE",
                        ActionKind::EscalateSla => "AUTOMATION_SUPPORT_OWNER_UNAVAILABLE",
                        ActionKind::ApplyProjectTemplate => "AUTOMATION_PROJECT_OWNER_UNAVAILABLE",
                        ActionKind::CreateOrder => "AUTOMATION_ORDER_OWNER_UNAVAILABLE",
                        _ => "AUTOMATION_TASK_OWNER_UNAVAILABLE",
                    },
                    "unknown",
                )
                .await?;
                return Ok(GraphActionOutcome::Failed(storage()));
            }
            return Err(storage());
        }
    };
    if resource_id != action.resource_id {
        return Err(storage());
    }
    let Some(trace) = original_request_id else {
        // The owner legitimately returned Unchanged. Never invent a receipt
        // or consume recovery attempts for an effect that did not occur.
        if action.receipt_request_id.is_none() {
            record_graph_failure(
                db,
                row,
                action,
                context,
                "AUTOMATION_TASK_MUTATION_NO_EFFECT",
                "rejected",
            )
            .await?;
            return Ok(GraphActionOutcome::Failed(
                ConnectError::failed_precondition("AUTOMATION_TASK_MUTATION_NO_EFFECT"),
            ));
        }
        return Err(storage());
    };
    let _write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_action_confirmations",
            "(tenant,run_seq,action_number,receipt_request_id,confirmed_at_unix_millis)",
            " VALUES(?,?,?,?,CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(context.tenant),
            JsValue::from_f64(row.seq as f64),
            JsValue::from_f64(action.action_number as f64),
            JsValue::from_str(&trace),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if !fresh.action_evidence()?.iter().any(|saved| {
        saved.action_number == action.action_number
            && saved.confirmed_request_id.as_deref() == Some(trace.as_str())
    }) {
        return Err(ConnectError::unavailable(
            "AUTOMATION_ACTION_CONFIRMATION_UNCONFIRMED",
        ));
    }
    Ok(GraphActionOutcome::Confirmed)
}

async fn record_graph_failure(
    db: &D1Database,
    row: &RunRow,
    action: &ActionEvidenceRow,
    context: &ExecutionContext<'_>,
    error_code: &str,
    failure_kind: &str,
) -> Result<(), ConnectError> {
    let _write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_action_failures",
            "(tenant,run_seq,action_number,run_attempt,failure_kind,error_code,failed_at_unix_millis,retry_not_before_unix_millis)",
            " VALUES(?,?,?,?,?,?,(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)),(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))+?)",
            " ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(context.tenant),
            JsValue::from_f64(row.seq as f64),
            JsValue::from_f64(action.action_number as f64),
            JsValue::from_f64(row.attempt_count as f64),
            JsValue::from_str(failure_kind),
            JsValue::from_str(error_code),
            JsValue::from_f64(
                ((action.retry_delay_seconds * 1000)
                    << (action.effect_attempt_count - 1).max(0)) as f64,
            ),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let actions = fresh.action_evidence()?;
    if fresh.lease_request_id.as_deref() != Some(context.request_id)
        || fresh.lease_active != 1
        || !actions.iter().any(|saved| {
            saved.action_number == action.action_number
                && saved.admissions.iter().any(|admission| {
                    admission.run_attempt == row.attempt_count
                        && admission.request_id == context.request_id
                        && admission.outcome == ActionAdmissionOutcome::Failed
                        && admission.failure_kind == failure_kind
                        && admission.error_code == error_code
                })
        })
    {
        return Err(ConnectError::unavailable(
            "AUTOMATION_ACTION_FAILURE_UNCONFIRMED",
        ));
    }
    Ok(())
}

// The round retains its shared lease while ready siblings execute. On
// release, derive the aggregate failure from the durable action journal.
async fn release_graph_attempt(
    db: &D1Database,
    row: &RunRow,
    context: &ExecutionContext<'_>,
) -> Result<(), ConnectError> {
    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let actions = fresh.action_evidence()?;
    let failures = actions
        .iter()
        .flat_map(|action| &action.admissions)
        .filter(|admission| {
            admission.run_attempt == row.attempt_count
                && admission.request_id == context.request_id
                && admission.outcome == ActionAdmissionOutcome::Failed
        })
        .collect::<Vec<_>>();
    // Derived from all still eligible nodes, not just this round's failures.
    let retry_at = fresh.next_attempt_at_unix_millis;
    let failure = failures
        .iter()
        .max_by_key(|admission| match admission.failure_kind.as_str() {
            "rejected" => 2,
            "unknown" => 1,
            _ => 0,
        });
    let failure_kind = failure.map_or("", |admission| admission.failure_kind.as_str());
    let error_code = failure.map(|admission| admission.error_code.as_str());
    let _write = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,",
            "last_error_code=?,failure_kind=?,next_attempt_at_unix_millis=?",
            " WHERE tenant=? AND seq=? AND attempt_count=? AND lease_request_id=?",
            " AND status='pending' AND cancel_request_id IS NULL AND source_stale=0",
            " AND lease_until_unix_millis>unixepoch('now')*1000"
        ),
        &[
            error_code.map(JsValue::from_str).unwrap_or(JsValue::NULL),
            JsValue::from_str(failure_kind),
            JsValue::from_f64(retry_at as f64),
            JsValue::from_str(context.tenant),
            JsValue::from_f64(row.seq as f64),
            JsValue::from_f64(row.attempt_count as f64),
            JsValue::from_str(context.request_id),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let released = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if released.attempt_count == row.attempt_count
        && released.lease_request_id.as_deref() == Some(context.request_id)
        && released.lease_until_unix_millis == 0
        && released.failure_kind == failure_kind
        && released.last_error_code.as_deref() == error_code
        && released.coordination_next_attempt_at_unix_millis == retry_at
    {
        return Ok(());
    }
    Err(ConnectError::unavailable(
        "AUTOMATION_GRAPH_RELEASE_UNCONFIRMED",
    ))
}

async fn commit_graph(
    db: &D1Database,
    row: &RunRow,
    context: &ExecutionContext<'_>,
    replayed: bool,
) -> Result<RunSaved, ConnectError> {
    let fresh = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let actions = fresh.action_evidence()?;
    if actions
        .iter()
        .any(|action| action.confirmed_request_id.is_none())
    {
        return Err(ConnectError::unavailable(
            "AUTOMATION_ACTION_CONFIRMATION_UNCONFIRMED",
        ));
    }
    let trace = actions
        .first()
        .and_then(|action| action.confirmed_request_id.clone())
        .ok_or_else(storage)?;
    if fresh.status != "committed" {
        let _write = bind(
            db,
            concat!(
                "UPDATE crm_activity_automation_runs SET status='committed',task_request_id=?,",
                "completed_at_unix_millis=?,lease_until_unix_millis=0,next_attempt_at_unix_millis=0,",
                "last_error_code=NULL,failure_kind='' WHERE tenant=? AND seq=? AND status='pending'",
                " AND cancel_request_id IS NULL AND source_stale=0"
            ),
            &[
                JsValue::from_str(&trace),
                JsValue::from_f64(js_sys::Date::now()),
                JsValue::from_str(context.tenant),
                JsValue::from_f64(row.seq as f64),
            ],
        )
        .map_err(|_| storage())?
        .run()
        .await;
    }
    let completed = read_run(db, context.tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if completed.status != "committed" {
        return Err(ConnectError::unavailable(
            "AUTOMATION_RUN_RECEIPT_NOT_CONFIRMED",
        ));
    }
    completed.action_evidence()?;
    Ok(RunSaved {
        run: completed,
        replayed,
        original_request_id: Some(trace),
    })
}

#[derive(Deserialize)]
struct TenantRef {
    id: String,
}
#[derive(Deserialize)]
struct ScheduledCursor {
    after_tenant: String,
}
#[derive(Deserialize)]
struct ScheduledRunRef {
    rule_id: String,
    source_event_id: String,
}
#[derive(Deserialize)]
struct ScheduledDealSource {
    rule_id: String,
    rule_version: i64,
    source_position: i64,
    source_id: String,
    source_version: i64,
    account_id: String,
    action: String,
    previous_stage_id: Option<String>,
    stage_id: String,
    previous_status: Option<String>,
    status: String,
}
#[derive(Deserialize)]
struct ScheduledAssignmentSource {
    rule_id: String,
    rule_version: i64,
    source_position: i64,
    source_id: String,
    source_version: i64,
    account_id: String,
    previous_assignment: Option<String>,
    current_assignment: Option<String>,
    previous_assignee: Option<String>,
    current_assignee: Option<String>,
    previous_team: Option<String>,
    current_team: Option<String>,
}
#[derive(Deserialize)]
struct ScheduledHealthSource {
    rule_id: String,
    rule_version: i64,
    source_position: i64,
    source_id: String,
    previous_snapshot_id: String,
    source_version: i64,
    account_id: String,
    previous_band: String,
    current_band: String,
    previous_score: i64,
    current_score: i64,
}
#[derive(Deserialize)]
struct ScheduledTaskSource {
    rule_id: String,
    rule_version: i64,
    episode: i64,
    used_raw_id: i64,
    source_id: String,
    source_version: i64,
    state: String,
}
#[derive(Default, Debug)]
pub(super) struct ScheduledSource<'a> {
    source_type: &'a str,
    source_id: &'a str,
    source_deal_id: &'a str,
    source_deal_action: &'a str,
    source_case_id: &'a str,
    source_health_id: &'a str,
    source_health_previous_id: &'a str,
    source_task_assignment_id: &'a str,
    source_import_job_id: &'a str,
    source_overdue_task_id: &'a str,
    source_overdue_episode: i64,
    source_position: i64,
    source_version: i64,
    checked_at_unix_nanos: i64,
    condition_outcome: ConditionOutcome,
    condition_evidence: &'a [Vec<ConditionOutcome>],
    due_after_seconds: i64,
    effects: &'a [PlannedTaskEffect],
}

#[derive(Default, Debug)]
pub(super) struct ScheduledSummary {
    pub recovered: u32,
    pub deals_created: u32,
    pub case_assignments: u32,
    pub health_threshold_crossings: u32,
    pub task_assignments: u32,
    pub tasks_overdue: u32,
    pub schedule_occurrences: u32,
    pub import_results: u32,
    pub failed: u32,
}

// A scheduled invocation has no caller JWT. Instead it first reads only the
// tenant directory, then creates one private system principal per tenant.
// Every business-data query below is bound to that single tenant. This is
// deliberately distinct from a user/Access Actor and cannot be supplied by RPC.
struct AutomationSystemActor {
    tenant: String,
}
impl AutomationSystemActor {
    fn for_tenant(tenant: String) -> Self {
        Self { tenant }
    }
    fn tenant(&self) -> &str {
        &self.tenant
    }
    fn identity(&self) -> &'static str {
        AUTOMATION_ACTOR
    }
}

fn scheduled_event_id(
    tenant: &str,
    rule_id: &str,
    rule_version: i64,
    source_type: &str,
    source_id: &str,
) -> Result<String, ConnectError> {
    let identity = serde_json::to_vec(&(tenant, rule_id, rule_version, source_type, source_id))
        .map_err(|_| storage())?;
    Ok(format!("crm.activities.a1:{:x}", Sha256::digest(identity)))
}

// The accepted Support calendar calculates business seconds across weekends,
// holidays and DST. Activities only pins its result in the existing run.
async fn scheduled_wait(
    db: &D1Database,
    tenant: &str,
    rule: &RuleRow,
    now: i64,
    outcome: ConditionOutcome,
) -> Result<(i64, Option<&'static str>), ConnectError> {
    if rule.wait_after_seconds == 0 || outcome != ConditionOutcome::Matched {
        return Ok((0, None));
    }
    if rule.wait_calendar_id.is_empty() {
        return Ok((now / 1_000_000 + rule.wait_after_seconds * 1000, None));
    }
    let calendar = super::support_sla::get_calendar(
        db,
        tenant,
        &rule.wait_calendar_id,
        Some(rule.wait_calendar_version),
    )
    .await
    .map_err(|_| storage())?;
    let Some(calendar) = calendar else {
        return Ok((0, Some("AUTOMATION_WAIT_CALENDAR_NOT_FOUND")));
    };
    if calendar.calculation_version != crm_support::sla::CALCULATION_VERSION {
        return Ok((0, Some("AUTOMATION_WAIT_CALENDAR_INVALID")));
    }
    // Round up to the accepted calendar's second precision, never earlier
    // than the original scheduled instant.
    let start = now.div_euclid(1_000_000_000) + i64::from(now.rem_euclid(1_000_000_000) != 0);
    match calendar
        .calendar
        .deadline(start, rule.wait_after_seconds)
        .ok()
        .and_then(|seconds| seconds.checked_mul(1000))
    {
        Some(deadline) => Ok((deadline, None)),
        None => Ok((0, Some("AUTOMATION_WAIT_CALENDAR_DEADLINE_INVALID"))),
    }
}

fn graph_intents(
    primary: &activity_tasks::CreateInput,
    effects: &[PlannedTaskEffect],
) -> Result<String, ConnectError> {
    let mut descriptions = std::collections::BTreeMap::new();
    let intents = effects
        .iter()
        .filter(|effect| effect.task_id.as_str() != primary.id)
        .map(|effect| {
            let mut value = serde_json::to_value(primary).map_err(|_| storage())?;
            value["id"] = json!(effect.task_id.as_str());
            value["subject"] = json!(effect.subject);
            if let Some(target) = &effect.create_order {
                value["create_order"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(quote) = &effect.approve_quote {
                value["approve_quote"] = serde_json::to_value(quote).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if let Some(template) = &effect.apply_project_template {
                value["apply_project_template"] =
                    serde_json::to_value(template).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if let Some(escalate_sla) = &effect.escalate_sla {
                value["escalate_sla"] =
                    serde_json::to_value(escalate_sla).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.create_document {
                value["create_document"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.queue_purpose_contact {
                value["queue_purpose_contact"] =
                    serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.publish_outbound {
                value["publish_outbound"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.send_web_chat {
                value["send_web_chat"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.change_document {
                value["change_document"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if let Some(target) = &effect.change_cadence {
                value["change_cadence"] = serde_json::to_value(target).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if let Some(enroll_cadence) = &effect.enroll_cadence {
                value["enroll_cadence"] =
                    serde_json::to_value(enroll_cadence).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(0);
                value["description"] = json!(null);
            } else if let Some(advance_stage) = &effect.advance_stage {
                value["advance_stage"] =
                    serde_json::to_value(advance_stage).map_err(|_| storage())?;
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
                value["description"] = json!(null);
            } else if !effect.kind.is_create_task() {
                let description = descriptions
                    .entry(effect.resource_id.as_str())
                    .or_insert_with(|| {
                        effect.source_task.as_ref().map_or_else(
                            || primary.description.clone(),
                            |task| task.description().map(str::to_owned),
                        )
                    });
                if let Some(patch) = &effect.description_patch {
                    *description = (!patch.is_empty()).then(|| patch.clone());
                }
                value["description"] = json!(description);
                value["resource_id"] = json!(effect.resource_id.as_str());
                value["expected_resource_version"] = json!(effect.expected_resource_version);
            }
            value["priority"] = json!(action_priority(effect.priority));
            let fields = value.as_object_mut().ok_or_else(storage)?;
            fields.remove("assignee_email");
            fields.remove("owner_team_id");
            match &effect.target {
                TaskOwner::Actor(actor) => {
                    fields.insert("assignee_email".into(), json!(actor.as_str()));
                }
                TaskOwner::Team(team) => {
                    fields.insert("owner_team_id".into(), json!(team.as_str()));
                }
            }
            Ok(value)
        })
        .collect::<Result<Vec<_>, ConnectError>>()?;
    serde_json::to_string(&intents).map_err(|_| storage())
}

fn overdue_source_id(
    task_id: &str,
    episode: i64,
    used_raw_id: bool,
) -> Result<String, ConnectError> {
    if !used_raw_id {
        return Ok(task_id.to_owned());
    }
    let identity = serde_json::to_vec(&(task_id, episode)).map_err(|_| storage())?;
    Ok(format!("overdue-{:x}", Sha256::digest(identity)))
}

async fn claim_scheduled_run(
    db: &D1Database,
    principal: &AutomationSystemActor,
    rule: &RuleRow,
    source: ScheduledSource<'_>,
    input: activity_tasks::CreateInput,
) -> Result<Option<RunRow>, ConnectError> {
    let ScheduledSource {
        source_type,
        source_id,
        source_deal_id,
        source_deal_action,
        source_case_id,
        source_health_id,
        source_health_previous_id,
        source_task_assignment_id,
        source_import_job_id,
        source_overdue_task_id,
        source_overdue_episode,
        source_position,
        source_version,
        checked_at_unix_nanos: now,
        condition_outcome,
        condition_evidence,
        due_after_seconds,
        effects,
    } = source;
    let tenant = principal.tenant();
    let event_id = scheduled_event_id(tenant, &rule.rule_id, rule.version, source_type, source_id)?;
    let stored_source_type = if matches!(
        source_type,
        "deal_changed"
            | "case_assignment_changed"
            | "health_threshold_crossed"
            | "task_assignment_changed"
            | "schedule_due"
            | "import_finished"
    ) {
        "deal_created"
    } else {
        source_type
    };
    let (wait_until, scheduling_error) =
        scheduled_wait(db, tenant, rule, now, condition_outcome).await?;
    let snapshot = serde_json::to_string(&input).map_err(|_| storage())?;
    let graph_intents = graph_intents(&input, effects)?;
    let evidence = serde_json::to_string(condition_evidence).map_err(|_| storage())?;
    let request_key_digest = format!("{:x}", Sha256::digest(event_id.as_bytes()));
    let request_key = format!("automation-scheduled-{}", &request_key_digest[..48]);
    let identity = (
        rule.rule_id.as_str(),
        rule.version,
        source_type,
        source_id,
        source_version,
        snapshot.as_str(),
    );
    let digest_bytes = if graph_intents == "[]" {
        serde_json::to_vec(&identity)
    } else {
        serde_json::to_vec(&(identity, graph_intents.as_str()))
    }
    .map_err(|_| storage())?;
    let request_digest = format!("{:x}", Sha256::digest(digest_bytes));
    let original_request_id = super::native_request_id().map_err(|_| storage())?;
    let write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_runs",
            "(tenant,rule_id,rule_version,source_event_id,source_type,source_id,source_version,",
            "source_deal_id,source_deal_action,source_case_id,source_health_id,source_health_previous_id,source_task_assignment_id,source_import_job_id,source_overdue_task_id,source_overdue_episode,source_schedule_millis,source_checked_at_unix_nanos,interaction_id,task_id,task_intent,run_request_key,run_request_digest,status,condition_outcome,condition_evidence_json,",
            "requested_by,original_request_id,created_at_unix_millis,wait_until_unix_millis,failure_kind,last_error_code,task_due_delay_seconds,graph_task_intents_json,omit_primary_task)",
            " SELECT ?,r.id,r.version,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CAST(? AS INTEGER),NULL,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?",
            " FROM crm_activity_automation_dispatch_versions r WHERE r.tenant=? AND r.id=?",
            " AND r.version=? AND r.trigger=? AND (",
            " (r.trigger='task_overdue' AND r.version=r.current_version)",
            " OR (r.trigger='schedule_due' AND ?>=r.start_position AND (r.version=r.current_version OR ?<r.end_position))",
            " OR (r.trigger NOT IN ('task_overdue','schedule_due') AND ?>r.start_position AND (r.version=r.current_version OR ?<=r.end_position)))",
            " ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&event_id),
            JsValue::from_str(stored_source_type),
            JsValue::from_str(source_id),
            JsValue::from_f64(source_version as f64),
            JsValue::from_str(source_deal_id),
            JsValue::from_str(source_deal_action),
            JsValue::from_str(source_case_id),
            JsValue::from_str(source_health_id),
            JsValue::from_str(source_health_previous_id),
            JsValue::from_str(source_task_assignment_id),
            JsValue::from_str(source_import_job_id),
            JsValue::from_str(source_overdue_task_id),
            JsValue::from_f64(source_overdue_episode as f64),
            JsValue::from_f64(if source_type == "schedule_due" {
                source_version as f64
            } else {
                0.0
            }),
            JsValue::from_str(&now.to_string()),
            JsValue::from_str(&input.id),
            JsValue::from_str(&snapshot),
            JsValue::from_str(&request_key),
            JsValue::from_str(&request_digest),
            JsValue::from_str(condition_outcome.code()),
            JsValue::from_str(&evidence),
            JsValue::from_str(principal.identity()),
            JsValue::from_str(&original_request_id),
            JsValue::from_f64(js_sys::Date::now()),
            JsValue::from_f64(wait_until as f64),
            JsValue::from_str(if scheduling_error.is_some() {
                "rejected"
            } else {
                ""
            }),
            scheduling_error
                .map(JsValue::from_str)
                .unwrap_or(JsValue::NULL),
            JsValue::from_f64(due_after_seconds as f64),
            JsValue::from_str(&graph_intents),
            JsValue::from_f64(rule.omit_primary_task as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(&rule.rule_id),
            JsValue::from_f64(rule.version as f64),
            JsValue::from_str(source_type),
            JsValue::from_f64(source_position as f64),
            JsValue::from_f64(source_position as f64),
            JsValue::from_f64(source_position as f64),
            JsValue::from_f64(source_position as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    if let Err(error) = &write {
        diagnostics::automation_failure(AutomationFailureStage::ClaimWrite, &error.to_string());
    }
    let row = read_run(db, tenant, &rule.rule_id, &event_id).await?;
    if row.is_none() {
        return match write {
            Ok(result) if result.success() => Ok(None),
            _ => Err(ConnectError::unavailable(
                "AUTOMATION_SCHEDULED_CLAIM_UNCONFIRMED",
            )),
        };
    }
    let row = row.ok_or_else(storage)?;
    if row.source_type != source_type
        || row.source_id != source_id
        || row.source_deal_id != source_deal_id
        || row.source_deal_action != source_deal_action
        || row.source_case_id != source_case_id
        || row.source_health_id != source_health_id
        || row.source_health_previous_id != source_health_previous_id
        || row.source_task_assignment_id != source_task_assignment_id
        || row.source_import_job_id != source_import_job_id
        || row.source_overdue_task_id != source_overdue_task_id
        || row.source_overdue_episode != source_overdue_episode
    {
        return Err(ConnectError::unavailable(
            "AUTOMATION_SCHEDULED_SOURCE_IDENTITY_MISMATCH",
        ));
    }
    Ok(Some(row))
}

// Include pending runs even if their rule was disabled: expiry, escalation
// and lost-ack receipt recovery still belong to the original scheduler.
// Current enabled rules also cover all eligible immutable rule revisions.
const SCHEDULED_TENANTS_WITH_WORK: &str = "SELECT t.id FROM crm_tenants t WHERE (\
    EXISTS(SELECT 1 FROM crm_activity_automation_rules r WHERE r.tenant=t.id AND r.enabled=1) OR \
    EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=t.id AND a.status='pending' AND a.cancel_request_id IS NULL))";

pub(super) async fn dispatch_scheduled(
    db: &D1Database,
    env: &worker::Env,
    now: i64,
) -> Result<ScheduledSummary, ConnectError> {
    let cursor = bind(
        db,
        "SELECT tenant AS after_tenant FROM crm_activity_automation_schedule_cursor WHERE id=1",
        &[],
    )
    .map_err(|_| storage())?
    .first::<ScheduledCursor>(None)
    .await
    .map_err(|_| storage())?;
    let mut after = cursor.map(|row| row.after_tenant).unwrap_or_default();
    let mut tenants = scheduled_tenants(db, &after).await?;
    if tenants.is_empty() && !after.is_empty() {
        // CAS prevents a concurrent invocation from rewinding a newer cursor.
        let _ = bind(
            db,
            "DELETE FROM crm_activity_automation_schedule_cursor WHERE id=1 AND tenant=?",
            &[JsValue::from_str(&after)],
        )
        .map_err(|_| storage())?
        .run()
        .await;
        after.clear();
        tenants = scheduled_tenants(db, &after).await?;
    }
    let mut total = ScheduledSummary::default();
    for tenant in tenants {
        let principal = AutomationSystemActor::for_tenant(tenant.id.clone());
        match dispatch_tenant(db, env, &principal, now).await {
            Ok(summary) => {
                total.recovered += summary.recovered;
                total.deals_created += summary.deals_created;
                total.case_assignments += summary.case_assignments;
                total.health_threshold_crossings += summary.health_threshold_crossings;
                total.task_assignments += summary.task_assignments;
                total.tasks_overdue += summary.tasks_overdue;
                total.schedule_occurrences += summary.schedule_occurrences;
                total.import_results += summary.import_results;
                total.failed += summary.failed;
            }
            Err(error) => {
                diagnostics::automation_failure(
                    AutomationFailureStage::ScheduledTenant,
                    error.message.as_deref().unwrap_or_default(),
                );
                total.failed += 1;
            }
        }
        // A missing row is the start of a traversal, not a fake tenant.
        // On a concurrent cursor move, neither branch can overwrite a newer row.
        let advance = if after.is_empty() {
            bind(
                db,
                "INSERT INTO crm_activity_automation_schedule_cursor(id,tenant) SELECT 1,id FROM crm_tenants WHERE id=? ON CONFLICT(id) DO NOTHING",
                &[JsValue::from_str(&tenant.id)],
            )
        } else {
            bind(
                db,
                "UPDATE crm_activity_automation_schedule_cursor SET tenant=? WHERE id=1 AND tenant=? AND EXISTS(SELECT 1 FROM crm_tenants WHERE id=?)",
                &[
                    JsValue::from_str(&tenant.id),
                    JsValue::from_str(&after),
                    JsValue::from_str(&tenant.id),
                ],
            )
        };
        let _ = advance.map_err(|_| storage())?.run().await;
        after = tenant.id;
    }
    if !after.is_empty() {
        let _ = bind(db, &format!("DELETE FROM crm_activity_automation_schedule_cursor WHERE id=1 AND tenant=? AND NOT EXISTS({SCHEDULED_TENANTS_WITH_WORK} AND t.id>?)"), &[JsValue::from_str(&after), JsValue::from_str(&after)])
            .map_err(|_| storage())?
            .run()
            .await;
    }
    Ok(total)
}

async fn scheduled_tenants(db: &D1Database, after: &str) -> Result<Vec<TenantRef>, ConnectError> {
    bind(
        db,
        &format!("{SCHEDULED_TENANTS_WITH_WORK} AND t.id>? ORDER BY t.id LIMIT ?"),
        &[
            JsValue::from_str(after),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<TenantRef>()
    .map_err(|_| storage())
}

async fn scheduled_rule(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: i64,
) -> Result<Option<RuleRow>, ConnectError> {
    if let Some(current) = get(db, tenant, id).await?
        && current.version == version
    {
        return Ok(Some(current));
    }
    get_version(db, tenant, id, version).await
}

async fn dispatch_tenant(
    db: &D1Database,
    env: &worker::Env,
    principal: &AutomationSystemActor,
    now: i64,
) -> Result<ScheduledSummary, ConnectError> {
    let tenant = principal.tenant();
    let mut summary = ScheduledSummary::default();
    // Record observed expiry separately from cancellation, with no Task
    // attempt. The original D1 gate remains the execution fence.
    let expiry_request_id = super::native_request_id().map_err(|_| storage())?;
    bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,action_number)",
            " SELECT g.tenant,g.run_seq,0,'approval_expired',?,",
            " CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER),g.action_number",
            " FROM crm_activity_automation_approval_state g",
            " JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq",
            " WHERE g.tenant=? AND g.gate_status='expired' AND a.status='pending' AND a.cancel_request_id IS NULL",
            " AND g.expires_at_unix_millis<=?",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_step_history h",
            " WHERE h.tenant=g.tenant AND h.run_seq=g.run_seq AND h.action_number=g.action_number AND h.kind='approval_expired')",
            " ORDER BY g.expires_at_unix_millis,g.run_seq LIMIT ? ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(&expiry_request_id),
            JsValue::from_str(tenant),
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await
    .map_err(|_| storage())?;
    // Only the existing native callback can transfer due, undecided slots.
    // The D1 guard rechecks exact authority and terminal state atomically.
    let escalation_request_id = super::native_request_id().map_err(|_| storage())?;
    bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_approval_escalations",
            "(tenant,run_seq,action_number,slot,approver,member_version,request_id,at_unix_millis)",
            " SELECT tenant,run_seq,action_number,escalation_slot,escalation_approver,escalation_member_version,?,",
            " CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)",
            " FROM crm_activity_automation_escalation_ready WHERE tenant=? AND escalation_due_unix_millis<=?",
            " ORDER BY escalation_due_unix_millis,run_seq LIMIT ? ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(&escalation_request_id),
            JsValue::from_str(tenant),
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await
    .map_err(|_| storage())?;
    // Recover durable pending runs before discovering new sources. A Task
    // receipt takes priority over lease expiry so a lost acknowledgement is
    // reconciled immediately without incrementing attempts or making a Task.
    // Skip temporarily saturated rules before taking the bounded batch; the
    // acquire UPDATE still enforces the same quotas atomically after selection.
    let pending = bind(
        db,
        concat!(
            "SELECT rule_id,source_event_id FROM crm_activity_automation_runs",
            " WHERE tenant=? AND (source_type IN ('deal_created','task_overdue') OR manual_initiator_version>0)",
            " AND status='pending' AND source_stale=0 AND cancel_request_id IS NULL AND condition_outcome='matched' AND (",
            " EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r",
            "  WHERE r.tenant=crm_activity_automation_runs.tenant AND r.run_seq=crm_activity_automation_runs.seq)",
            " OR EXISTS(SELECT 1 FROM crm_activity_automation_overdue_stale_ready r",
            "  WHERE r.tenant=crm_activity_automation_runs.tenant AND r.run_seq=crm_activity_automation_runs.seq)",
            " OR (attempt_count<(SELECT b.round_limit FROM crm_activity_automation_run_budget b",
            " WHERE b.tenant=crm_activity_automation_runs.tenant AND b.run_seq=crm_activity_automation_runs.seq)",
            " AND lease_until_unix_millis<=unixepoch('now')*1000",
            " AND ((graph_task_intents_json='[]' AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b",
            " WHERE b.tenant=crm_activity_automation_runs.tenant AND b.run_seq=crm_activity_automation_runs.seq",
            " AND b.receipt_exists=0 AND b.attempts>=b.attempt_limit))",
            " OR (graph_task_intents_json<>'[]' AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d",
            " WHERE d.tenant=crm_activity_automation_runs.tenant AND d.run_seq=crm_activity_automation_runs.seq",
            " AND d.approval_ready=1 AND d.eligible_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))))",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_rejection r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant AND r.run_seq=crm_activity_automation_runs.seq",
            " AND (r.claim_rejected=1 OR r.graph_rejected=1))",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=crm_activity_automation_runs.tenant",
            " AND q.status='pending' AND q.cancel_request_id IS NULL AND q.lease_until_unix_millis>unixepoch('now')*1000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=crm_activity_automation_runs.tenant",
            " AND q.rule_id=crm_activity_automation_runs.rule_id AND q.status='pending' AND q.cancel_request_id IS NULL",
            " AND q.lease_until_unix_millis>unixepoch('now')*1000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_step_history h",
            " WHERE h.tenant=crm_activity_automation_runs.tenant AND h.kind='started'",
            " AND h.at_unix_millis>unixepoch('now')*1000-60000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs q",
            " ON q.tenant=h.tenant AND q.seq=h.run_seq WHERE h.tenant=crm_activity_automation_runs.tenant",
            " AND q.rule_id=crm_activity_automation_runs.rule_id AND h.kind='started'",
            " AND h.at_unix_millis>unixepoch('now')*1000-60000)<?",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g",
            " WHERE g.tenant=crm_activity_automation_runs.tenant AND g.run_seq=crm_activity_automation_runs.seq",
            " AND g.action_number=0 AND g.gate_status<>'ready')",
            " AND (graph_task_intents_json<>'[]' OR next_attempt_at_unix_millis<=unixepoch('now')*1000)",
            " AND (manual_initiator_version=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m",
            " WHERE m.tenant=crm_activity_automation_runs.tenant AND m.run_seq=crm_activity_automation_runs.seq))",
            " AND wait_until_unix_millis<=?",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r",
            "  WHERE r.tenant=crm_activity_automation_runs.tenant",
            "   AND r.rule_id=crm_activity_automation_runs.rule_id",
            "   AND r.version=crm_activity_automation_runs.rule_version",
            "   AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v",
            "    WHERE v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.version)",
            "   AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner e WHERE e.tenant=r.tenant",
            "    AND e.run_seq=crm_activity_automation_runs.seq))))",
            " ORDER BY seq LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_TENANT_ACTIVE_ATTEMPTS as f64),
            JsValue::from_f64(MAX_RULE_ACTIVE_ATTEMPTS as f64),
            JsValue::from_f64(MAX_TENANT_ATTEMPTS_PER_MINUTE as f64),
            JsValue::from_f64(MAX_RULE_ATTEMPTS_PER_MINUTE as f64),
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledRunRef>()
    .map_err(|_| storage())?;
    for pending_run in pending {
        let Some(row) = read_run(
            db,
            tenant,
            &pending_run.rule_id,
            &pending_run.source_event_id,
        )
        .await?
        else {
            continue;
        };
        let request_id = super::native_request_id().map_err(|_| storage())?;
        match execute_claimed(
            db,
            row,
            ExecutionContext {
                env: Some(env),
                tenant,
                actor: principal.identity(),
                request_id: &request_id,
                now,
                system_actor: true,
                principal: None,
                rpc_method: "ScheduledAutomation",
            },
        )
        .await
        {
            Ok(_) => summary.recovered += 1,
            Err(error) => {
                diagnostics::automation_failure(
                    AutomationFailureStage::ScheduledEffect,
                    error.message.as_deref().unwrap_or_default(),
                );
                summary.failed += 1;
            }
        }
    }

    // Each tick consumes at most one next occurrence per rule. The persisted
    // run ledger itself is the cursor, including no-action or cancelled runs.
    #[derive(Deserialize)]
    struct DueSchedule {
        rule_id: String,
        rule_version: i64,
        occurrence_millis: i64,
    }
    let schedules = bind(
        db,
        concat!(
            "WITH candidates AS (SELECT r.id AS rule_id,r.version AS rule_version,",
            " r.schedule_start_millis AS start_ms,r.schedule_interval_seconds*1000 AS interval_ms,",
            " r.schedule_calendar_frequency AS calendar_frequency,r.schedule_occurrences_json AS calendar_occurrences,",
            " r.start_position AS published_ms,r.end_position AS end_ms,r.version=r.current_version AS is_current,",
            " (SELECT MAX(a.source_schedule_millis) FROM crm_activity_automation_runs a",
            " WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.rule_version=r.version AND a.source_schedule_millis>0) AS last_ms",
            " FROM crm_activity_automation_dispatch_versions r WHERE r.tenant=? AND r.trigger='schedule_due' AND r.schedule_start_millis>0",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v",
            " WHERE v.tenant=r.tenant AND v.rule_id=r.id AND v.version=r.version)),",
            " next AS (SELECT rule_id,rule_version,end_ms,is_current,CASE",
            " WHEN calendar_frequency>0 THEN (SELECT MIN(CAST(value AS INTEGER)) FROM json_each(calendar_occurrences)",
            " WHERE CAST(value AS INTEGER)>=published_ms AND (last_ms IS NULL OR CAST(value AS INTEGER)>last_ms))",
            " WHEN last_ms IS NOT NULL THEN CASE WHEN interval_ms>0 THEN last_ms+interval_ms END",
            " WHEN start_ms>=published_ms THEN start_ms",
            " WHEN interval_ms>0 THEN start_ms+((published_ms-start_ms+interval_ms-1)/interval_ms)*interval_ms",
            " END AS occurrence_millis FROM candidates)",
            " SELECT rule_id,rule_version,occurrence_millis FROM next",
            " WHERE occurrence_millis<=? AND occurrence_millis<=8000000000000 AND (is_current OR occurrence_millis<end_ms)",
            " ORDER BY occurrence_millis,rule_id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<DueSchedule>()
    .map_err(|_| storage())?;
    for candidate in schedules {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        if rule.version != candidate.rule_version || rule.enabled != 1 {
            continue;
        }
        let occurrence_id = format!("schedule-{}", candidate.occurrence_millis);
        let rule_input = wire_input(&rule);
        let domain = check(&rule_input, rule.version)?;
        let Some(mut plan) = domain
            .plan(
                AutomationSource::ScheduleDue {
                    occurrence_id: &occurrence_id,
                    account_id: &rule.schedule_account_id,
                    occurrence_millis: candidate.occurrence_millis,
                    local: schedule_local_facts(&rule_input, candidate.occurrence_millis)?,
                },
                now,
            )
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?
        else {
            continue;
        };
        let mut nodes = draft_actions(&rule.draft_actions_json)?;
        bind_sla_policy(db, tenant, &mut plan, &mut nodes).await?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let mut effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        bind_project_template_effects(db, tenant, &mut effects).await?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!("Создано по расписанию {}", occurrence_id)),
            account_id: plan.account_id,
            deal_id: None,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "schedule_due",
                source_id: &occurrence_id,
                source_version: candidate.occurrence_millis,
                source_position: candidate.occurrence_millis,
                checked_at_unix_nanos: now,
                condition_outcome: plan.condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
                ..Default::default()
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.schedule_occurrences += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // Deal lifecycle events are immutable and transactionally coupled to
    // original Deal mutations. The rule publication boundary prevents backfill.
    let deals = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,",
            " e.deal_id AS source_id,e.deal_version AS source_version,d.account_id,e.rowid AS source_position,",
            " e.action,e.previous_stage_id,e.stage_id,e.previous_status,e.status",
            " FROM crm_activity_automation_dispatch_versions r",
            " JOIN crm_sales_deal_events e ON e.tenant=r.tenant",
            " JOIN crm_sales_deal_records d ON d.tenant=e.tenant AND d.id=e.deal_id",
            " WHERE r.tenant=? AND ((r.trigger='deal_created' AND e.action='created') OR (r.trigger='deal_changed' AND e.action<>'created'))",
            " AND e.rowid>r.start_position AND (r.version=r.current_version OR e.rowid<=r.end_position)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
            "  WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.source_type='deal_created' AND a.rule_version=r.version",
            "   AND ((r.trigger='deal_created' AND a.source_deal_id='' AND a.source_id=e.deal_id)",
            "     OR (r.trigger='deal_changed' AND a.source_deal_id=e.deal_id AND a.source_version=e.deal_version)))",
            " ORDER BY e.rowid,r.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledDealSource>()
    .map_err(|_| storage())?;
    for candidate in deals {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        let changed = candidate.action != "created";
        let trigger = if changed {
            "deal_changed"
        } else {
            "deal_created"
        };
        if rule.version != candidate.rule_version || rule.trigger != trigger || rule.enabled != 1 {
            continue;
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let source = if changed {
            AutomationSource::DealChanged {
                deal_id: &candidate.source_id,
                account_id: &candidate.account_id,
                source_version: candidate.source_version,
                facts: DealChangeFacts {
                    action: &candidate.action,
                    previous_stage_id: candidate.previous_stage_id.as_deref(),
                    stage_id: &candidate.stage_id,
                    previous_status: candidate.previous_status.as_deref(),
                    status: &candidate.status,
                },
            }
        } else {
            AutomationSource::DealCreated {
                deal_id: &candidate.source_id,
                account_id: &candidate.account_id,
                source_version: candidate.source_version,
            }
        };
        let plan = domain
            .plan(source, now)
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?;
        let Some(mut plan) = plan else {
            continue;
        };
        let condition_outcome = plan.condition_outcome;
        let nodes = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Автоматически создано из сделки {}",
                candidate.source_id
            )),
            account_id: plan.account_id,
            deal_id: plan.deal_id,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: trigger,
                source_id: &plan.source_id,
                source_deal_id: if changed { &candidate.source_id } else { "" },
                source_deal_action: if changed { &candidate.action } else { "" },
                source_case_id: "",
                source_health_id: "",
                source_health_previous_id: "",
                source_task_assignment_id: "",
                source_import_job_id: "",
                source_overdue_task_id: "",
                source_overdue_episode: 0,
                source_position: candidate.source_position,
                source_version: candidate.source_version,
                checked_at_unix_nanos: now,
                condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.deals_created += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // Account-linked Case assignment changes use immutable Support owner
    // events and receipts; unchanged assignments and party-only Cases cannot
    // produce an unsupported account-scoped Task.
    let cases = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,",
            " e.case_id AS source_id,e.version AS source_version,e.account_id,e.event_rowid AS source_position,",
            " e.previous_assignment,e.current_assignment,e.previous_assignee,e.current_assignee,e.previous_team,e.current_team",
            " FROM crm_activity_automation_dispatch_versions r",
            " JOIN crm_activity_automation_case_assignment_events e ON e.tenant=r.tenant",
            " WHERE r.tenant=? AND r.trigger='case_assignment_changed'",
            " AND e.event_rowid>r.start_position AND (r.version=r.current_version OR e.event_rowid<=r.end_position)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
            "  WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.rule_version=r.version",
            "   AND a.source_case_id=e.case_id AND a.source_version=e.version)",
            " ORDER BY e.event_rowid,r.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledAssignmentSource>()
    .map_err(|_| storage())?;
    for candidate in cases {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        if rule.version != candidate.rule_version
            || rule.trigger != "case_assignment_changed"
            || rule.enabled != 1
        {
            continue;
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let Some(mut plan) = domain
            .plan(
                AutomationSource::CaseAssignmentChanged {
                    case_id: &candidate.source_id,
                    account_id: &candidate.account_id,
                    source_version: candidate.source_version,
                    facts: AssignmentChangeFacts {
                        previous: candidate.previous_assignment.as_deref(),
                        current: candidate.current_assignment.as_deref(),
                        previous_assignee: candidate.previous_assignee.as_deref(),
                        current_assignee: candidate.current_assignee.as_deref(),
                        previous_team: candidate.previous_team.as_deref(),
                        current_team: candidate.current_team.as_deref(),
                    },
                },
                now,
            )
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?
        else {
            continue;
        };
        let nodes = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Создано из назначения обращения {}",
                candidate.source_id
            )),
            account_id: plan.account_id,
            deal_id: None,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "case_assignment_changed",
                source_id: &plan.source_id,
                source_deal_id: "",
                source_deal_action: "",
                source_case_id: &candidate.source_id,
                source_health_id: "",
                source_health_previous_id: "",
                source_task_assignment_id: "",
                source_import_job_id: "",
                source_overdue_task_id: "",
                source_overdue_episode: 0,
                source_position: candidate.source_position,
                source_version: candidate.source_version,
                checked_at_unix_nanos: now,
                condition_outcome: plan.condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.case_assignments += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // A Task reassignment is derived only from adjacent original Task receipts.
    // Read-only calls, ordinary subject changes and repeated owner values
    // are not events, and the original Task owner remains the action owner.
    let task_assignments = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,",
            " e.task_id AS source_id,e.version AS source_version,e.account_id,e.event_rowid AS source_position,",
            " e.previous_assignment,e.current_assignment,e.previous_assignee,e.current_assignee,e.previous_team,e.current_team",
            " FROM crm_activity_automation_dispatch_versions r",
            " JOIN crm_activity_automation_task_assignment_events e ON e.tenant=r.tenant",
            " WHERE r.tenant=? AND r.trigger='task_assignment_changed'",
            " AND e.event_rowid>r.start_position AND (r.version=r.current_version OR e.event_rowid<=r.end_position)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts receipt",
            " JOIN crm_activity_automation_action_intents i ON i.tenant=receipt.tenant AND i.effect_key=receipt.key",
            " JOIN crm_activity_automation_runs origin ON origin.tenant=i.tenant AND origin.seq=i.run_seq",
            " WHERE receipt.tenant=e.tenant AND receipt.rowid=e.event_rowid AND origin.rule_id=r.id)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
            "  WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.rule_version=r.version",
            "   AND a.source_task_assignment_id=e.task_id AND a.source_version=e.version)",
            " ORDER BY e.event_rowid,r.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledAssignmentSource>()
    .map_err(|_| storage())?;
    for candidate in task_assignments {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        if rule.version != candidate.rule_version
            || rule.trigger != "task_assignment_changed"
            || rule.enabled != 1
        {
            continue;
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let Some(mut plan) = domain
            .plan(
                AutomationSource::TaskAssignmentChanged {
                    task_id: &candidate.source_id,
                    account_id: &candidate.account_id,
                    source_version: candidate.source_version,
                    facts: AssignmentChangeFacts {
                        previous: candidate.previous_assignment.as_deref(),
                        current: candidate.current_assignment.as_deref(),
                        previous_assignee: candidate.previous_assignee.as_deref(),
                        current_assignee: candidate.current_assignee.as_deref(),
                        previous_team: candidate.previous_team.as_deref(),
                        current_team: candidate.current_team.as_deref(),
                    },
                },
                now,
            )
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?
        else {
            continue;
        };
        let nodes = draft_actions(&rule.draft_actions_json)?;
        if targets_source_task(&nodes) {
            plan.source_task = Some(
                assignment_task_snapshot(
                    db,
                    tenant,
                    &candidate.source_id,
                    &candidate.account_id,
                    candidate.source_version,
                )
                .await?
                .ok_or_else(storage)?
                .task()?,
            );
        }
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Создано из назначения задачи {}",
                candidate.source_id
            )),
            account_id: plan.account_id,
            deal_id: None,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "task_assignment_changed",
                source_id: &plan.source_id,
                source_deal_id: "",
                source_deal_action: "",
                source_case_id: "",
                source_health_id: "",
                source_health_previous_id: "",
                source_task_assignment_id: &candidate.source_id,
                source_import_job_id: "",
                source_overdue_task_id: "",
                source_overdue_episode: 0,
                source_position: candidate.source_position,
                source_version: candidate.source_version,
                checked_at_unix_nanos: now,
                condition_outcome: plan.condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.task_assignments += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // Customer Success publishes immutable scores and bands. Only comparable
    // adjacent observations crossing an owner-defined band are events here.
    let health = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,",
            " e.snapshot_id AS source_id,e.previous_snapshot_id,e.version AS source_version,e.account_id,e.event_rowid AS source_position,",
            " e.previous_band,e.current_band,e.previous_score,e.current_score",
            " FROM crm_activity_automation_dispatch_versions r",
            " JOIN crm_activity_automation_health_threshold_events e ON e.tenant=r.tenant",
            " WHERE r.tenant=? AND r.trigger='health_threshold_crossed'",
            " AND e.event_rowid>r.start_position AND (r.version=r.current_version OR e.event_rowid<=r.end_position)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
            "  WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.rule_version=r.version",
            "   AND a.source_health_id=e.snapshot_id)",
            " ORDER BY e.event_rowid,r.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledHealthSource>()
    .map_err(|_| storage())?;
    for candidate in health {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        if rule.version != candidate.rule_version
            || rule.trigger != "health_threshold_crossed"
            || rule.enabled != 1
        {
            continue;
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let Some(mut plan) = domain
            .plan(
                AutomationSource::HealthThresholdCrossed {
                    snapshot_id: &candidate.source_id,
                    account_id: &candidate.account_id,
                    source_version: candidate.source_version,
                    facts: HealthChangeFacts {
                        previous_band: &candidate.previous_band,
                        current_band: &candidate.current_band,
                        previous_score: candidate.previous_score,
                        current_score: candidate.current_score,
                    },
                },
                now,
            )
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?
        else {
            continue;
        };
        let nodes = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Создано из изменения показателя здоровья клиента {}",
                candidate.source_id
            )),
            account_id: plan.account_id,
            deal_id: None,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "health_threshold_crossed",
                source_id: &plan.source_id,
                source_deal_id: "",
                source_deal_action: "",
                source_case_id: "",
                source_health_id: &candidate.source_id,
                source_health_previous_id: &candidate.previous_snapshot_id,
                source_task_assignment_id: "",
                source_import_job_id: "",
                source_overdue_task_id: "",
                source_overdue_episode: 0,
                source_position: candidate.source_position,
                source_version: candidate.source_version,
                checked_at_unix_nanos: now,
                condition_outcome: plan.condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => {
                    summary.health_threshold_crossings += 1
                }
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // Only the terminal owner receipt creates this immutable event.
    #[derive(Deserialize)]
    struct ImportSource {
        rule_id: String,
        rule_version: i64,
        source_position: i64,
        job_id: String,
        source_version: i64,
        outcome: String,
        total_rows: i64,
        succeeded_rows: i64,
        invalid_rows: i64,
        checkpoint: i64,
    }
    let imports = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,e.seq AS source_position,e.job_id,e.version AS source_version,",
            " e.outcome,e.total_rows,e.succeeded_rows,e.invalid_rows,e.checkpoint",
            " FROM crm_activity_automation_dispatch_versions r JOIN crm_activity_automation_import_results e ON e.tenant=r.tenant",
            " WHERE r.tenant=? AND r.trigger='import_finished' AND e.seq>r.start_position",
            " AND (r.version=r.current_version OR e.seq<=r.end_position)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.source_import_job_id=e.job_id)",
            " ORDER BY e.seq,r.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ImportSource>()
    .map_err(|_| storage())?;
    for candidate in imports {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        let domain = check(&wire_input(&rule), rule.version)?;
        let Some(mut plan) = domain
            .plan(
                AutomationSource::ImportFinished {
                    job_id: &candidate.job_id,
                    account_id: &rule.import_account_id,
                    source_version: candidate.source_version,
                    facts: ImportResultFacts {
                        outcome: &candidate.outcome,
                        total_rows: candidate.total_rows,
                        succeeded_rows: candidate.succeeded_rows,
                        invalid_rows: candidate.invalid_rows,
                        checkpoint: candidate.checkpoint,
                    },
                },
                now,
            )
            .map_err(|error| invalid_code(error.code))?
        else {
            continue;
        };
        let nodes = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Итог импорта {}: {}, успешно {}, отклонено {}, всего {}, обработано {}",
                candidate.job_id,
                candidate.outcome,
                candidate.succeeded_rows,
                candidate.invalid_rows,
                candidate.total_rows,
                candidate.checkpoint
            )),
            account_id: plan.account_id,
            deal_id: None,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "import_finished",
                source_id: &candidate.job_id,
                source_import_job_id: &candidate.job_id,
                source_version: candidate.source_version,
                source_position: candidate.source_position,
                checked_at_unix_nanos: now,
                condition_outcome: plan.condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
                ..Default::default()
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.import_results += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }

    // A Task is a due timer only while the exact current version remains open
    // and overdue. Exclude both primary and additional generated Task intents.
    let overdue = bind(
        db,
        concat!(
            "SELECT r.id AS rule_id,r.version AS rule_version,",
            " t.id AS source_id,t.version AS source_version,t.state,t.episode,",
            " EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.source_type='task_overdue' AND a.source_id=t.id) AS used_raw_id",
            " FROM crm_activity_automation_rules r",
            " JOIN crm_activity_automation_overdue_episodes t ON t.tenant=r.tenant",
            " WHERE r.tenant=? AND r.trigger_kind='task_overdue' AND r.enabled=1",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v",
            " WHERE v.tenant=r.tenant AND v.rule_id=r.id AND v.version=r.version)",
            " AND json_extract(t.state,'$.status')='open'",
            " AND json_type(t.state,'$.due_at_unix_nanos')='integer'",
            " AND t.due_nanos<=CAST(? AS INTEGER)-r.overdue_grace_seconds*1000000000",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs made",
            "  WHERE made.tenant=t.tenant AND made.task_id=t.id)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i",
            "  WHERE i.tenant=t.tenant AND i.effect_key=t.id AND i.action_number>1)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a",
            "  WHERE a.tenant=r.tenant AND a.rule_id=r.id AND a.source_type='task_overdue'",
            "   AND ((a.source_overdue_task_id=t.id AND a.source_overdue_episode=t.episode)",
            "    OR (a.source_overdue_episode=0 AND a.source_id=t.id AND a.source_version BETWEEN t.episode AND t.version)))",
            " ORDER BY CAST(json_extract(t.state,'$.due_at_unix_nanos') AS INTEGER),t.id LIMIT ?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&now.to_string()),
            JsValue::from_f64(MAX_SCHEDULED_BATCH as f64),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<ScheduledTaskSource>()
    .map_err(|_| storage())?;
    for candidate in overdue {
        let Some(rule) =
            scheduled_rule(db, tenant, &candidate.rule_id, candidate.rule_version).await?
        else {
            continue;
        };
        if rule.version != candidate.rule_version
            || rule.trigger != "task_overdue"
            || rule.enabled != 1
        {
            continue;
        }
        let task = activity_tasks::decode(&candidate.state).map_err(|_| storage())?;
        if !overdue_threshold_reached(task.due_at_unix_nanos(), rule.overdue_grace_seconds, now) {
            continue;
        }
        let domain = check(&wire_input(&rule), rule.version)?;
        let plan = domain
            .plan(
                AutomationSource::TaskOverdue {
                    task: &task,
                    generated_by_automation: false,
                },
                now,
            )
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?;
        let Some(plan) = plan else {
            continue;
        };
        let condition_outcome = plan.condition_outcome;
        let source_id = overdue_source_id(
            &candidate.source_id,
            candidate.episode,
            candidate.used_raw_id != 0,
        )?;
        let mut plan = plan;
        plan.task_id = domain
            .task_id_for_source(AutomationTrigger::TaskOverdue, &source_id)
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"))?;
        plan.idempotency_key = plan.task_id.as_str().to_owned();
        plan.source_id = source_id.clone();
        let nodes = draft_actions(&rule.draft_actions_json)?;
        bind_existing_tasks(db, tenant, &mut plan, &nodes).await?;
        let effects = plan
            .plan_effects(rule.omit_primary_task == 0, &nodes)
            .map_err(|error| invalid_code(error.code))?;
        let input = activity_tasks::CreateInput {
            id: plan.task_id.as_str().to_owned(),
            subject: plan.subject,
            description: Some(format!(
                "Автоматически создано из просроченной задачи {}",
                candidate.source_id
            )),
            account_id: plan.account_id,
            deal_id: plan.deal_id,
            assignee_email: (!rule.assignee_email.is_empty()).then(|| rule.assignee_email.clone()),
            owner_team_id: (!rule.owner_team_id.is_empty()).then(|| rule.owner_team_id.clone()),
            priority: action_priority(plan.priority),
            due_at_unix_nanos: None,
            reminder_at_unix_nanos: None,
        };
        if let Some(row) = claim_scheduled_run(
            db,
            principal,
            &rule,
            ScheduledSource {
                source_type: "task_overdue",
                source_id: &source_id,
                source_deal_id: "",
                source_deal_action: "",
                source_case_id: "",
                source_health_id: "",
                source_health_previous_id: "",
                source_task_assignment_id: "",
                source_import_job_id: "",
                source_overdue_task_id: &candidate.source_id,
                source_overdue_episode: candidate.episode,
                source_position: 0,
                source_version: candidate.source_version,
                checked_at_unix_nanos: now,
                condition_outcome,
                condition_evidence: &plan.condition_evidence,
                due_after_seconds: plan.due_after_seconds.unwrap_or_default(),
                effects: &effects,
            },
            input,
        )
        .await?
        {
            let request_id = super::native_request_id().map_err(|_| storage())?;
            match execute_claimed(
                db,
                row,
                ExecutionContext {
                    env: Some(env),
                    tenant,
                    actor: principal.identity(),
                    request_id: &request_id,
                    now,
                    system_actor: true,
                    principal: None,
                    rpc_method: "ScheduledAutomation",
                },
            )
            .await
            {
                Ok(saved) if saved.run.status == "committed" => summary.tasks_overdue += 1,
                Ok(_) => {}
                Err(error) => {
                    diagnostics::automation_failure(
                        AutomationFailureStage::ScheduledEffect,
                        error.message.as_deref().unwrap_or_default(),
                    );
                    summary.failed += 1;
                }
            }
        }
    }
    Ok(summary)
}

// The D1 clock and exact request id fence the original Task INSERT. A
// crashed worker leaves a bounded lease; a later attempt cannot be written
// by the expired worker even if its asynchronous D1 call resumes.
async fn acquire_attempt(
    db: &D1Database,
    tenant: &str,
    row: &RunRow,
    actor: &str,
    request_id: &str,
    now: i64,
) -> Result<i64, ConnectError> {
    let _write = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET attempt_count=attempt_count+1,",
            "task_due_anchor_millis=CASE WHEN task_due_delay_seconds>0 AND task_due_anchor_millis=0",
            " THEN CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)",
            " ELSE task_due_anchor_millis END,",
            "wait_released_at_unix_millis=CASE WHEN wait_until_unix_millis>0 AND wait_released_at_unix_millis=0 THEN ? ELSE wait_released_at_unix_millis END,",
            "lease_request_id=?,lease_actor=?,lease_until_unix_millis=unixepoch('now')*1000+60000,",
            "next_attempt_at_unix_millis=unixepoch('now')*1000+60000+",
            " CASE WHEN graph_task_intents_json='[]' THEN (?<<min(attempt_count,4)) ELSE 0 END",
            " WHERE tenant=? AND rule_id=? AND source_event_id=? AND status='pending'",
            " AND cancel_request_id IS NULL AND condition_outcome='matched' AND attempt_count<?",
            " AND wait_until_unix_millis<=?",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s",
            " WHERE s.tenant=crm_activity_automation_runs.tenant AND s.run_seq=crm_activity_automation_runs.seq)",
            " AND (json_extract(task_intent,'$.owner_team_id') IS NULL OR EXISTS(",
            " SELECT 1 FROM crm_activity_automation_eligible_owner e WHERE e.tenant=crm_activity_automation_runs.tenant",
            " AND e.run_seq=crm_activity_automation_runs.seq))",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant AND r.rule_id=crm_activity_automation_runs.rule_id",
            " AND r.version=crm_activity_automation_runs.rule_version)",
            " AND lease_until_unix_millis<=unixepoch('now')*1000",
            " AND ((graph_task_intents_json='[]' AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b",
            " WHERE b.tenant=crm_activity_automation_runs.tenant AND b.run_seq=crm_activity_automation_runs.seq",
            " AND b.receipt_exists=0 AND b.attempts>=b.attempt_limit))",
            " OR (graph_task_intents_json<>'[]' AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d",
            " WHERE d.tenant=crm_activity_automation_runs.tenant AND d.run_seq=crm_activity_automation_runs.seq",
            " AND d.approval_ready=1 AND d.eligible_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))))",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_rejection r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant AND r.run_seq=crm_activity_automation_runs.seq",
            " AND (r.claim_rejected=1 OR r.graph_rejected=1))",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=crm_activity_automation_runs.tenant",
            " AND q.status='pending' AND q.cancel_request_id IS NULL AND q.lease_until_unix_millis>unixepoch('now')*1000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_runs q WHERE q.tenant=crm_activity_automation_runs.tenant",
            " AND q.rule_id=crm_activity_automation_runs.rule_id AND q.status='pending' AND q.cancel_request_id IS NULL",
            " AND q.lease_until_unix_millis>unixepoch('now')*1000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_step_history h",
            " WHERE h.tenant=crm_activity_automation_runs.tenant AND h.kind='started'",
            " AND h.at_unix_millis>unixepoch('now')*1000-60000)<?",
            " AND (SELECT COUNT(*) FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs q",
            " ON q.tenant=h.tenant AND q.seq=h.run_seq WHERE h.tenant=crm_activity_automation_runs.tenant",
            " AND q.rule_id=crm_activity_automation_runs.rule_id AND h.kind='started'",
            " AND h.at_unix_millis>unixepoch('now')*1000-60000)<?",
            " AND (graph_task_intents_json<>'[]' OR next_attempt_at_unix_millis<=unixepoch('now')*1000) AND source_stale=0",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v",
            " WHERE v.tenant=crm_activity_automation_runs.tenant",
            " AND v.rule_id=crm_activity_automation_runs.rule_id",
            " AND v.version=crm_activity_automation_runs.rule_version)",
            " AND (manual_initiator_version=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m",
            " WHERE m.tenant=crm_activity_automation_runs.tenant AND m.run_seq=crm_activity_automation_runs.seq))",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g",
            " WHERE g.tenant=crm_activity_automation_runs.tenant AND g.run_seq=crm_activity_automation_runs.seq",
            " AND g.action_number=0 AND g.gate_status<>'ready')",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant",
            " AND r.run_seq=crm_activity_automation_runs.seq)"
        ),
        &[
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_str(request_id),
            JsValue::from_str(actor),
            JsValue::from_f64((row.retry_delay_seconds * 1000) as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(&row.rule_id),
            JsValue::from_str(&row.source_event_id),
            JsValue::from_f64(row.attempt_limit as f64),
            JsValue::from_f64((now / 1_000_000) as f64),
            JsValue::from_f64(MAX_TENANT_ACTIVE_ATTEMPTS as f64),
            JsValue::from_f64(MAX_RULE_ACTIVE_ATTEMPTS as f64),
            JsValue::from_f64(MAX_TENANT_ATTEMPTS_PER_MINUTE as f64),
            JsValue::from_f64(MAX_RULE_ATTEMPTS_PER_MINUTE as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let fresh = read_run(db, tenant, &row.rule_id, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if fresh.lease_request_id.as_deref() == Some(request_id)
        && fresh.lease_active == 1
        && fresh.cancel_request_id.is_none()
    {
        let actions = fresh.action_evidence()?;
        let action = actions.first().ok_or_else(storage)?;
        Ok(action.due_anchor_millis)
    } else if fresh.disposition()? == RunDisposition::WaitingCapacity {
        Err(ConnectError::aborted("AUTOMATION_ATTEMPT_CAPACITY"))
    } else if fresh.disposition()? == RunDisposition::WaitingRateLimit {
        Err(ConnectError::aborted("AUTOMATION_ATTEMPT_RATE_LIMIT"))
    } else {
        Err(ConnectError::aborted("AUTOMATION_ATTEMPT_NOT_ACQUIRED"))
    }
}

async fn release_attempt(
    db: &D1Database,
    tenant: &str,
    row: &RunRow,
    request_id: &str,
    error_code: &str,
    failure_kind: &str,
    effect_key: &str,
) -> Result<(), ConnectError> {
    // Single-effect runs retain their original lease and retry contract.
    let _write = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET lease_until_unix_millis=0,",
            "last_error_code=?,failure_kind=?,next_attempt_at_unix_millis=unixepoch('now')*1000+(?<<max(0,attempt_count-1))",
            " WHERE tenant=? AND rule_id=? AND source_event_id=? AND status='pending'",
            " AND graph_task_intents_json='[]' AND lease_request_id=? AND cancel_request_id IS NULL",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts t",
            " WHERE t.tenant=crm_activity_automation_runs.tenant AND t.key=?)",
            " AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r",
            " WHERE r.tenant=crm_activity_automation_runs.tenant",
            " AND r.run_seq=crm_activity_automation_runs.seq)"
        ),
        &[
            JsValue::from_str(error_code),
            JsValue::from_str(failure_kind),
            JsValue::from_f64((row.retry_delay_seconds * 1000) as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(&row.rule_id),
            JsValue::from_str(&row.source_event_id),
            JsValue::from_str(request_id),
            JsValue::from_str(effect_key),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    Ok(())
}

fn task_failure_kind(error: &activity_tasks::MutationFailure) -> &'static str {
    match error {
        activity_tasks::MutationFailure::Domain { kind, .. } => match kind {
            ErrorCode::Unavailable | ErrorCode::DeadlineExceeded | ErrorCode::ResourceExhausted => {
                "retryable"
            }
            _ => "rejected",
        },
        activity_tasks::MutationFailure::Write(super::diagnostics::MutationFailure::Rejected(
            error,
        )) => {
            if error.retryable {
                "retryable"
            } else {
                "rejected"
            }
        }
        activity_tasks::MutationFailure::Write(
            super::diagnostics::MutationFailure::CommitUnconfirmed { .. },
        ) => "unknown",
    }
}

fn task_failure_code(error: &activity_tasks::MutationFailure) -> String {
    match error {
        activity_tasks::MutationFailure::Domain { code, .. } => code.clone(),
        activity_tasks::MutationFailure::Write(super::diagnostics::MutationFailure::Rejected(
            error,
        )) => error.code.to_string(),
        activity_tasks::MutationFailure::Write(
            super::diagnostics::MutationFailure::CommitUnconfirmed { code, .. },
        ) => (*code).to_owned(),
    }
}

pub(super) struct RunIdentity<'a> {
    pub(super) rule_id: &'a str,
    pub(super) source_type: &'a str,
    pub(super) source_id: &'a str,
    pub(super) rule_version: i64,
}

pub(super) async fn recover_action(
    db: &D1Database,
    principal: &access::Actor,
    identity: RunIdentity<'_>,
    task_id: &str,
    reason: &str,
    key: &str,
    request_id: &str,
) -> Result<RunSaved, ConnectError> {
    if identity.rule_version < 1
        || reason.is_empty()
        || reason.chars().count() > 240
        || reason.trim() != reason
        || reason.chars().any(char::is_control)
    {
        return Err(invalid("AUTOMATION_OPERATOR_RECOVERY_INVALID"));
    }
    let tenant = &principal.tenant;
    let actor = &principal.identity;
    if actor.starts_with("service:") {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_OPERATOR_HUMAN_REQUIRED",
        ));
    }
    let run = get_run(
        db,
        principal,
        identity.rule_id,
        identity.source_type,
        identity.source_id,
        identity.rule_version,
    )
    .await?
    .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RUN_NOT_FOUND"))?;
    let action = run
        .action_evidence()?
        .into_iter()
        .find(|action| action.effect_key == task_id)
        .ok_or_else(|| ConnectError::failed_precondition("AUTOMATION_RECOVERY_INTENT_MISMATCH"))?;
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&json!([
                "recover_automation_action",
                run.rule_id,
                run.source_event_id,
                run.rule_version,
                action.action_number,
                action.effect_key,
                action.intent_json,
                actor,
                reason
            ]))
            .map_err(|_| storage())?
        )
    );
    let verify = |prior: &RunRequest| {
        if prior.rule_id == run.rule_id
            && prior.source_event_id == run.source_event_id
            && prior.digest == digest
            && prior.recovery_action_number == action.action_number
            && !prior.recovery_request_id.is_empty()
        {
            Ok(())
        } else {
            Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"))
        }
    };
    if decision_receipt(db, tenant, key).await?.is_some() {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    if let Some(prior) = run_request(db, tenant, key).await? {
        verify(&prior)?;
        return Ok(RunSaved {
            run,
            original_request_id: Some(prior.recovery_request_id),
            replayed: true,
        });
    }
    if action.can_recover != 1 {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_OPERATOR_RECOVERY_NOT_ALLOWED",
        ));
    }
    // The D1 trigger repeats every eligibility check under the write lock;
    // a receipt observed between the read and write forbids a new grant.
    let _write = bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_run_requests(tenant,key,rule_id,source_event_id,digest,",
            "recovery_action_number,recovery_request_id,recovery_actor,recovery_reason,recovery_at_unix_millis)",
            " VALUES(?,?,?,?,?,?,?,?,?,unixepoch('now')*1000) ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(&run.rule_id),
            JsValue::from_str(&run.source_event_id),
            JsValue::from_str(&digest),
            JsValue::from_f64(action.action_number as f64),
            JsValue::from_str(request_id),
            JsValue::from_str(actor),
            JsValue::from_str(reason),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    if let Some(prior) = run_request(db, tenant, key).await? {
        verify(&prior)?;
        let fresh = read_run(db, tenant, &run.rule_id, &run.source_event_id)
            .await?
            .ok_or_else(storage)?;
        return Ok(RunSaved {
            run: fresh,
            replayed: prior.recovery_request_id != request_id,
            original_request_id: Some(prior.recovery_request_id),
        });
    }
    let fresh = read_run(db, tenant, &run.rule_id, &run.source_event_id)
        .await?
        .ok_or_else(storage)?;
    if !fresh.action_evidence()?.iter().any(|candidate| {
        candidate.action_number == action.action_number && candidate.can_recover == 1
    }) {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_OPERATOR_RECOVERY_NOT_ALLOWED",
        ));
    }
    Err(ConnectError::unavailable(
        "AUTOMATION_OPERATOR_RECOVERY_UNCONFIRMED",
    ))
}

pub(super) async fn cancel(
    db: &D1Database,
    principal: &access::Actor,
    identity: RunIdentity<'_>,
    key: &str,
    request_id: &str,
) -> Result<RunSaved, ConnectError> {
    let RunIdentity {
        rule_id: rule,
        source_type,
        source_id,
        rule_version: expected_version,
    } = identity;
    let tenant = &principal.tenant;
    let row = get_run(
        db,
        principal,
        rule,
        source_type,
        source_id,
        expected_version,
    )
    .await?
    .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RUN_NOT_FOUND"))?;
    // Preserve the historical Interaction idempotency digest exactly;
    // new autonomous source kinds bind both their type and source id.
    let identity = if source_type == "interaction_created" {
        json!(["cancel_automation_run", rule, source_id, expected_version])
    } else {
        json!([
            "cancel_automation_run",
            rule,
            source_type,
            source_id,
            expected_version
        ])
    };
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&identity).map_err(|_| storage())?)
    );
    let replayed = verify_run_request(db, tenant, key, rule, &row.source_event_id, &digest).await?;
    if replayed && row.cancel_key.as_deref() == Some(key) {
        return Ok(RunSaved {
            original_request_id: row.cancel_request_id.clone(),
            run: row,
            replayed: true,
        });
    }
    if row.rule_version != expected_version || !row.can_cancel() {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_CANCEL_NOT_ALLOWED",
        ));
    }
    let _write = bind(
        db,
        concat!(
            "UPDATE crm_activity_automation_runs SET cancel_key=?,cancel_digest=?,",
            "cancel_request_id=?,cancelled_by=?,cancelled_at_unix_millis=unixepoch('now')*1000,",
            "lease_until_unix_millis=0,next_attempt_at_unix_millis=0",
            " WHERE tenant=? AND rule_id=? AND source_event_id=? AND status='pending'",
            " AND rule_version=? AND cancel_request_id IS NULL AND condition_outcome='matched'",
            " AND EXISTS(SELECT 1 FROM crm_activity_automation_cancel_ready c",
            " WHERE c.tenant=crm_activity_automation_runs.tenant",
            " AND c.run_seq=crm_activity_automation_runs.seq)"
        ),
        &[
            JsValue::from_str(key),
            JsValue::from_str(&digest),
            JsValue::from_str(request_id),
            JsValue::from_str(&principal.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(rule),
            JsValue::from_str(&row.source_event_id),
            JsValue::from_f64(expected_version as f64),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    let fresh = read_run(db, tenant, rule, &row.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let bound = verify_run_request(db, tenant, key, rule, &row.source_event_id, &digest).await?;
    if bound && fresh.cancel_key.as_deref() == Some(key) {
        let original = fresh.cancel_request_id.clone().ok_or_else(storage)?;
        return Ok(RunSaved {
            replayed: original != request_id,
            original_request_id: Some(original),
            run: fresh,
        });
    }
    if !fresh.can_cancel() {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_CANCEL_NOT_ALLOWED",
        ));
    }
    Err(ConnectError::unavailable("AUTOMATION_CANCEL_UNCONFIRMED"))
}

pub(super) struct ApprovalDecisionInput<'a> {
    pub rule_id: &'a str,
    pub rule_version: i64,
    pub source_type: &'a str,
    pub source_id: &'a str,
    pub task_id: &'a str,
    pub decision: &'a str,
    pub delegate_email: &'a str,
}
pub(super) struct ApprovalDecisionSaved {
    pub run: RunRow,
    pub decision: ApprovalDecisionRow,
    pub replayed: bool,
}

async fn decision_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<ApprovalDecisionRow>, ConnectError> {
    bind(
        db,
        concat!(
            "SELECT run_seq,action_number,slot,actor,decision,digest,request_id,decided_at_unix_millis,'' AS delegate_email",
            " FROM crm_activity_automation_approval_decisions WHERE tenant=? AND idem_key=?",
            " UNION ALL SELECT run_seq,action_number,slot,actor,'delegate',digest,request_id,decided_at_unix_millis,delegate_email",
            " FROM crm_activity_automation_approval_delegations WHERE tenant=? AND idem_key=?"
        ),
        &[
            JsValue::from_str(tenant), JsValue::from_str(key),
            JsValue::from_str(tenant), JsValue::from_str(key),
        ],
    )
    .map_err(|_| storage())?
    .first::<ApprovalDecisionRow>(None)
    .await
    .map_err(|_| storage())
}

pub(super) async fn confirmed_approval(
    db: &D1Database,
    tenant: &str,
    run: &RunRow,
    key: &str,
) -> Result<Option<ApprovalDecisionRow>, ConnectError> {
    Ok(decision_receipt(db, tenant, key)
        .await?
        .filter(|decision| decision.run_seq == run.seq))
}

pub(super) async fn decide_approval(
    db: &D1Database,
    principal: &access::Actor,
    input: ApprovalDecisionInput<'_>,
    key: &str,
    request_id: &str,
) -> Result<ApprovalDecisionSaved, ConnectError> {
    let delegating = input.decision == "delegate";
    if input.rule_version < 1
        || !matches!(input.decision, "approve" | "reject" | "delegate")
        || (delegating
            && (input.delegate_email.len() < 3
                || input.delegate_email.len() > 254
                || input.delegate_email.trim() != input.delegate_email
                || input
                    .delegate_email
                    .to_ascii_lowercase()
                    .starts_with("service:")
                || input.delegate_email.chars().any(char::is_control)))
        || (!delegating && !input.delegate_email.is_empty())
    {
        return Err(invalid("ACTIVITIES_AUTOMATION_APPROVAL_DECISION_INVALID"));
    }
    let tenant = &principal.tenant;
    let actor = &principal.identity;
    if actor.starts_with("service:") {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_HUMAN_APPROVER_REQUIRED",
        ));
    }
    if run_request(db, tenant, key).await?.is_some() {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    let run = get_run(
        db,
        principal,
        input.rule_id,
        input.source_type,
        input.source_id,
        input.rule_version,
    )
    .await?
    .ok_or_else(|| ConnectError::not_found("ACTIVITIES_AUTOMATION_RUN_NOT_FOUND"))?;
    let selected_action = if run.task_id == input.task_id {
        None
    } else {
        Some(
            run.action_evidence()?
                .into_iter()
                .find(|action| action.effect_key == input.task_id)
                .ok_or_else(|| {
                    ConnectError::failed_precondition("AUTOMATION_APPROVAL_INTENT_MISMATCH")
                })?,
        )
    };
    let action_number = selected_action
        .as_ref()
        .map_or(0, |action| action.action_number);
    let gate = match &selected_action {
        None => run.approval_gate()?,
        Some(action) => action.approval_gate.clone(),
    }
    .ok_or_else(|| ConnectError::failed_precondition("AUTOMATION_APPROVAL_GATE_NOT_CONFIGURED"))?;
    let first = if delegating || gate.first_delegate.is_empty() {
        &gate.first_approver
    } else {
        &gate.first_delegate
    };
    let second = if delegating || gate.second_delegate.is_empty() {
        &gate.second_approver
    } else {
        &gate.second_delegate
    };
    let slot = if actor == first {
        1
    } else if actor == second && gate.mode != "single" {
        2
    } else {
        return Err(ConnectError::permission_denied(
            "AUTOMATION_APPROVER_NOT_ASSIGNED",
        ));
    };
    // The pinned run identity and exact immutable Task payload bind the decision.
    let mut intent = json!([
        "decide_automation_approval",
        actor,
        run.rule_id,
        run.rule_version,
        run.source_event_id,
        run.task_id,
        run.task_intent,
        slot,
        input.decision
    ]);
    // Bind approval to the complete immutable graph, preserving the legacy
    // decision digest when there is only one Task.
    if run.graph_task_intents_json != "[]" {
        intent
            .as_array_mut()
            .ok_or_else(storage)?
            .push(json!(run.graph_task_intents_json));
    }
    if let Some(action) = &selected_action {
        intent.as_array_mut().ok_or_else(storage)?.push(json!([
            action_number,
            action.effect_key,
            action.intent_json
        ]));
    }
    if delegating {
        intent
            .as_array_mut()
            .ok_or_else(storage)?
            .push(json!(input.delegate_email));
    }
    let digest = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&intent).map_err(|_| storage())?)
    );
    let verify = |prior: &ApprovalDecisionRow| {
        if prior.digest == digest
            && prior.run_seq == run.seq
            && prior.action_number == action_number
            && prior.slot == slot
            && prior.actor == *actor
        {
            Ok(())
        } else {
            Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"))
        }
    };
    if let Some(prior) = decision_receipt(db, tenant, key).await? {
        verify(&prior)?;
        return Ok(ApprovalDecisionSaved {
            run,
            decision: prior,
            replayed: true,
        });
    }
    if gate.gate_status != "waiting_approval"
        || (delegating
            && ((slot == 1 && !gate.first_delegate.is_empty())
                || (slot == 2 && !gate.second_delegate.is_empty())))
        || (slot == 1 && gate.first_decision.is_some())
        || (slot == 2
            && (gate.second_decision.is_some()
                || (gate.mode == "serial" && gate.first_decision.as_deref() != Some("approve"))))
    {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED",
        ));
    }
    let _write = if delegating {
        if input.delegate_email == gate.first_approver
            || input.delegate_email == gate.second_approver
            || input.delegate_email == gate.first_delegate
            || input.delegate_email == gate.second_delegate
            || input.delegate_email == gate.escalation_approver
        {
            return Err(invalid("AUTOMATION_DELEGATE_NOT_DISTINCT"));
        }
        let member = bind(
            db,
            "SELECT version FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin'",
            &[JsValue::from_str(tenant), JsValue::from_str(input.delegate_email)],
        )
        .map_err(|_| storage())?
        .first::<serde_json::Value>(None)
        .await
        .map_err(|_| storage())?;
        let version = member
            .and_then(|value| value.get("version").and_then(serde_json::Value::as_i64))
            .ok_or_else(|| invalid("AUTOMATION_DELEGATE_NOT_ADMIN"))?;
        bind(
            db,
            concat!(
                "INSERT INTO crm_activity_automation_approval_delegations",
                "(tenant,run_seq,action_number,slot,actor,delegate_email,delegate_member_version,idem_key,digest,request_id,decided_at_unix_millis)",
                " VALUES(?,?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER)*1000+",
                "CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) ON CONFLICT DO NOTHING"
            ),
            &[
                JsValue::from_str(tenant),
                JsValue::from_f64(run.seq as f64),
                JsValue::from_f64(action_number as f64),
                JsValue::from_f64(slot as f64),
                JsValue::from_str(actor),
                JsValue::from_str(input.delegate_email),
                JsValue::from_f64(version as f64),
                JsValue::from_str(key),
                JsValue::from_str(&digest),
                JsValue::from_str(request_id),
            ],
        )
        .map_err(|_| storage())?
        .run()
        .await
    } else {
        bind(
        db,
        concat!(
            "INSERT INTO crm_activity_automation_approval_decisions",
            "(tenant,run_seq,action_number,slot,actor,decision,idem_key,digest,request_id,decided_at_unix_millis)",
            " VALUES(?,?,?,?,?,?,?,?,?,CAST(strftime('%s','now') AS INTEGER)*1000+",
            "CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_f64(run.seq as f64),
            JsValue::from_f64(action_number as f64),
            JsValue::from_f64(slot as f64),
            JsValue::from_str(actor),
            JsValue::from_str(input.decision),
            JsValue::from_str(key),
            JsValue::from_str(&digest),
            JsValue::from_str(request_id),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await
    };
    if let Some(prior) = decision_receipt(db, tenant, key).await? {
        verify(&prior)?;
        let replayed = prior.request_id != request_id;
        let fresh = read_run(db, tenant, &run.rule_id, &run.source_event_id)
            .await?
            .ok_or_else(storage)?;
        return Ok(ApprovalDecisionSaved {
            run: fresh,
            decision: prior,
            replayed,
        });
    }
    if run_request(db, tenant, key).await?.is_some() {
        return Err(ConnectError::aborted("IDEMPOTENCY_CONFLICT"));
    }
    let fresh = read_run(db, tenant, &run.rule_id, &run.source_event_id)
        .await?
        .ok_or_else(storage)?;
    let gate = if action_number == 0 {
        fresh.approval_gate()?
    } else {
        fresh
            .action_evidence()?
            .into_iter()
            .find(|action| action.action_number == action_number)
            .and_then(|action| action.approval_gate)
    }
    .ok_or_else(storage)?;
    if gate.gate_status != "waiting_approval"
        || (delegating
            && ((slot == 1 && !gate.first_delegate.is_empty())
                || (slot == 2 && !gate.second_delegate.is_empty())))
        || (slot == 1 && gate.first_decision.is_some())
        || (slot == 2 && gate.second_decision.is_some())
    {
        return Err(ConnectError::failed_precondition(
            "AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED",
        ));
    }
    Err(ConnectError::unavailable(
        "AUTOMATION_APPROVAL_COMMIT_UNCONFIRMED",
    ))
}

// Read-only recovery: a matching caller key and the original, atomic Task
// receipt are both required. A pending run is not a committed action.
pub(super) async fn get_run(
    db: &D1Database,
    principal: &access::Actor,
    rule: &str,
    source_type: &str,
    source_id: &str,
    expected_version: i64,
) -> Result<Option<RunRow>, ConnectError> {
    rule_id(rule)?;
    if !matches!(
        source_type,
        "interaction_created"
            | "deal_created"
            | "deal_changed"
            | "case_assignment_changed"
            | "health_threshold_crossed"
            | "task_assignment_changed"
            | "task_overdue"
            | "schedule_due"
            | "import_finished"
    ) {
        return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_TYPE_INVALID"));
    }
    RecordId::try_new(source_id.to_owned())
        .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
    let tenant = &principal.tenant;
    if source_type == "interaction_created"
        && activity_interactions::get_visible(db, principal, source_id)
            .await
            .map_err(|_| storage())?
            .is_none()
    {
        return Ok(None);
    }
    let Some(event) = bind(
        db,
        "SELECT source_event_id AS event_id FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? AND (CASE WHEN source_import_job_id<>'' THEN 'import_finished' WHEN source_schedule_millis>0 THEN 'schedule_due' WHEN source_task_assignment_id<>'' THEN 'task_assignment_changed' WHEN source_health_id<>'' THEN 'health_threshold_crossed' WHEN source_case_id<>'' THEN 'case_assignment_changed' WHEN source_deal_id<>'' THEN 'deal_changed' ELSE source_type END)=? AND source_id=? AND (?=0 OR rule_version=?) ORDER BY rule_version DESC LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(rule),
          JsValue::from_str(source_type), JsValue::from_str(source_id),
          JsValue::from_f64(expected_version as f64),JsValue::from_f64(expected_version as f64)],
    )
    .map_err(|_| storage())?
    .first::<SourceRow>(None)
    .await
    .map_err(|_| storage())?
    else {
        return Ok(None);
    };
    read_run(db, tenant, rule, &event.event_id).await
}
pub(super) async fn confirmed_request(
    db: &D1Database,
    tenant: &str,
    run: &RunRow,
    key: &str,
) -> Result<Option<String>, ConnectError> {
    if let Some(approval) = confirmed_approval(db, tenant, run, key).await? {
        return Ok(Some(approval.request_id));
    }
    if let Some(binding) = run_request(db, tenant, key).await?.filter(|binding| {
        binding.rule_id == run.rule_id
            && binding.source_event_id == run.source_event_id
            && binding.recovery_action_number > 0
    }) {
        return Ok(Some(binding.recovery_request_id));
    }
    if run.cancel_key.as_deref() == Some(key) && run.cancel_request_id.is_some() {
        let binding = run_request(db, tenant, key).await?;
        return Ok(binding
            .filter(|b| b.rule_id == run.rule_id && b.source_event_id == run.source_event_id)
            .and(run.cancel_request_id.clone()));
    }
    if run.condition_outcome != "matched"
        || (run.status == "pending" && run.manual_initiator_version > 0)
    {
        let binding = run_request(db, tenant, key).await?;
        return Ok(binding
            .filter(|b| b.rule_id == run.rule_id && b.source_event_id == run.source_event_id)
            .map(|_| run.original_request_id.clone()));
    }
    if run.status != "committed" {
        return Ok(None);
    }
    let Some(binding) = run_request(db, tenant, key).await? else {
        return Ok(None);
    };
    if binding.rule_id != run.rule_id || binding.source_event_id != run.source_event_id {
        return Ok(None);
    }
    // The first confirmed action owns the run's completion receipt, even
    // when the implicit primary Task was intentionally omitted. Validate
    // the entire graph against the original owner evidence before readback.
    let actions = run.action_evidence()?;
    Ok(run.task_request_id.clone().filter(|request| {
        actions.first().is_some_and(|action| {
            action.confirmed_request_id.as_deref() == Some(request.as_str())
                && action.receipt_request_id.as_deref() == Some(request.as_str())
        })
    }))
}

#[cfg(test)]
mod tests {
    use super::{ActionKind, valid_confirmed_digest};

    #[test]
    fn confirmed_digest_keeps_the_exact_owner_format() {
        let hash = "a".repeat(64);
        let web_chat = format!("web-chat-command-{hash}");
        assert!(valid_confirmed_digest(ActionKind::SendWebChat, &web_chat));
        assert!(valid_confirmed_digest(ActionKind::CreateTask, &hash));
        assert!(valid_confirmed_digest(ActionKind::PublishOutbound, &hash));
        assert!(!valid_confirmed_digest(ActionKind::SendWebChat, &hash));
        assert!(!valid_confirmed_digest(ActionKind::CreateTask, &web_chat));
        for invalid in [
            format!("other-command-{hash}"),
            format!("web-chat-command-{}", "a".repeat(63)),
            format!("web-chat-command-{}", "A".repeat(64)),
            format!("web-chat-command-{}", "g".repeat(64)),
        ] {
            assert!(!valid_confirmed_digest(ActionKind::SendWebChat, &invalid));
        }
    }
}
