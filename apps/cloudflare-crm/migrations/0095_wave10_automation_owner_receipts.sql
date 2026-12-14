-- Shared original-owner receipt binding for the existing Automation graph.
-- No stored copy of receipts or additional execution owner. A matching key in
-- another owner's receipt table is not proof of this action. Sales stage
-- moves require the exact original resource/version and immutable move event.
-- The existing graph admission includes typed Sales and Support actions.
-- Sales binds its original Deal, Cadence and Quote events in one owner projection.
-- D1 permits at most five SELECT terms per compound statement; compose by owner.
CREATE VIEW crm_sales_automation_owner_receipts AS
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 e.deal_id AS resource_id,e.deal_version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_sales_deal_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 JOIN crm_sales_deal_events e ON e.tenant=i.tenant
 AND e.deal_id=json_extract(i.intent_json,'$.resource_id')
 AND e.deal_version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND e.request_id=r.original_request_id AND e.action='moved'
 WHERE i.capability_version=2 AND i.action_kind='advance_stage'
 AND json_extract(r.state,'$.deal_id')=e.deal_id
 AND json_extract(r.state,'$.version')=e.deal_version
 AND json_extract(r.state,'$.stage.pipeline_id')=e.pipeline_id
 AND json_extract(r.state,'$.stage.stage_id')=e.stage_id
 AND json_extract(r.state,'$.status')='open'
 AND e.pipeline_id=json_extract(i.intent_json,'$.advance_stage.pipeline_id')
 AND e.stage_id=json_extract(i.intent_json,'$.advance_stage.stage_id')
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,e.command_digest AS digest,e.state,e.request_id AS original_request_id,
 e.enrollment_id AS resource_id,e.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_sales_cadence_enrollment_events e ON e.tenant=i.tenant AND e.idem_key=i.effect_key
 JOIN crm_sales_cadence_enrollments c ON c.tenant=e.tenant AND c.id=e.enrollment_id
 WHERE i.capability_version=2 AND i.action_kind='enroll_cadence'
 AND e.version=1 AND e.status='active' AND e.actor_identity='service:crm-automation'
 AND e.enrollment_id=i.effect_key AND e.enrollment_id=json_extract(i.intent_json,'$.resource_id')
 AND c.cadence_id=json_extract(i.intent_json,'$.enroll_cadence.cadence_id')
 AND c.cadence_version=json_extract(i.intent_json,'$.enroll_cadence.cadence_version')
 AND c.account_id=json_extract(i.intent_json,'$.enroll_cadence.account_id')
 AND c.party_id=json_extract(i.intent_json,'$.enroll_cadence.party_id')
 AND c.contact_point_id=json_extract(i.intent_json,'$.enroll_cadence.contact_point_id')
 AND e.assignee_identity=json_extract(i.intent_json,'$.enroll_cadence.assignee_identity')
 AND c.timezone=json_extract(i.intent_json,'$.enroll_cadence.timezone')
 AND c.deal_id IS json_extract(i.intent_json,'$.deal_id')
 AND c.campaign_id IS NULL AND c.segment_id IS NULL
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,e.idem_digest AS digest,e.snapshot AS state,
 e.request_id AS original_request_id,e.quote_id AS resource_id,e.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_sales_quote_events e ON e.tenant=i.tenant AND e.idem_key=i.effect_key
 WHERE i.capability_version=2 AND i.action_kind='approve_quote'
 AND e.action='approve' AND e.status='approved'
 AND e.quote_id=json_extract(i.intent_json,'$.resource_id')
 AND e.revision=json_extract(i.intent_json,'$.approve_quote.quote_revision')
 AND e.version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.request_id=e.request_id AND d.actor='service:crm-automation')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_approval_decisions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.actor=e.actor AND d.decision='approve');

CREATE VIEW crm_activity_automation_owner_receipts AS
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 json_extract(r.state,'$.task_id') AS resource_id,
 json_extract(r.state,'$.version') AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.capability_version=2 AND i.action_kind IN ('create_task','update_task','schedule_reminder','complete_task')
 UNION ALL
 SELECT tenant,key,digest,state,original_request_id,resource_id,resource_version
 FROM crm_sales_automation_owner_receipts
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 r.resource_id,e.case_version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_support_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key AND r.resource_kind='case'
 JOIN crm_support_sla_receipts s ON s.tenant=r.tenant AND s.key=r.key AND s.digest=r.digest
 AND s.resource_kind='case_sla' AND s.resource_id=r.resource_id AND s.original_request_id=r.original_request_id
 JOIN crm_support_case_sla_events e ON e.tenant=s.tenant AND e.case_id=s.resource_id AND e.version=s.version
 AND e.kind='escalate' AND e.actor='service:crm-automation' AND e.request_id=s.original_request_id
 JOIN crm_support_case_sla_events p ON p.tenant=e.tenant AND p.case_id=e.case_id AND p.version=e.version-1
 JOIN crm_support_case_events c ON c.tenant=e.tenant AND c.case_id=e.case_id AND c.version=e.case_version
 AND c.actor=e.actor AND c.request_id=e.request_id
 WHERE i.capability_version=2 AND i.action_kind='escalate_sla'
 AND r.resource_id=json_extract(i.intent_json,'$.resource_id')
 AND r.version=e.case_version AND e.case_version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND e.version=1+json_extract(i.intent_json,'$.escalate_sla.sla_version')
 AND p.policy_id=json_extract(i.intent_json,'$.escalate_sla.policy_id')
 AND p.policy_version=json_extract(i.intent_json,'$.escalate_sla.policy_version')
 AND p.calendar_id=json_extract(i.intent_json,'$.escalate_sla.calendar_id')
 AND p.calendar_version=json_extract(i.intent_json,'$.escalate_sla.calendar_version')
 AND e.reason=json_extract(i.intent_json,'$.escalate_sla.reason')
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 r.resource_id,r.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_projects_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key AND r.resource_kind='project'
 JOIN crm_projects_project_versions p ON p.tenant=r.tenant AND p.id=r.resource_id AND p.version=r.version
 AND p.request_id=r.original_request_id AND p.idem_key=r.key AND p.idem_digest=r.digest
 WHERE i.capability_version=2 AND i.action_kind='apply_project_template'
 AND p.actor='service:crm-automation' AND p.action='apply_template'
 AND r.resource_id=json_extract(i.intent_json,'$.resource_id')
 AND r.version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND json_extract(p.state,'$.account_id')=json_extract(i.intent_json,'$.account_id')
 AND EXISTS(SELECT 1 FROM json_each(p.state,'$.applications') a
 WHERE json_extract(a.value,'$.template_id')=json_extract(i.intent_json,'$.apply_project_template.target.template_id')
 AND json_extract(a.value,'$.template_version')=json_extract(i.intent_json,'$.apply_project_template.target.template_version')
 AND json_extract(a.value,'$.period_key')=json_extract(i.intent_json,'$.apply_project_template.period_key')
 AND json_extract(a.value,'$.application_id')=json_extract(i.intent_json,'$.apply_project_template.application_id'));

DROP TRIGGER crm_activity_automation_run_commit_guard;
CREATE TRIGGER crm_activity_automation_run_commit_guard
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.status='committed'
BEGIN
 SELECT CASE WHEN OLD.status<>'pending'
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.task_intent IS NOT OLD.task_intent
  OR NEW.run_request_key IS NOT OLD.run_request_key
  OR NEW.run_request_digest IS NOT OLD.run_request_digest
  OR NEW.requested_by IS NOT OLD.requested_by
  OR NEW.original_request_id IS NOT OLD.original_request_id
  OR NEW.interaction_id IS NOT OLD.interaction_id
  OR NEW.source_type IS NOT OLD.source_type
  OR NEW.source_id IS NOT OLD.source_id
  OR NEW.source_version IS NOT OLD.source_version
  OR NEW.source_checked_at_unix_nanos IS NOT OLD.source_checked_at_unix_nanos
  OR NEW.source_stale<>0
  OR NEW.last_error_code IS NOT NULL
  OR NEW.rule_version IS NOT OLD.rule_version
  OR NEW.source_event_id IS NOT OLD.source_event_id
  OR NEW.task_request_id IS NULL
  OR (NEW.graph_task_intents_json='[]' AND (
   NOT EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=NEW.tenant AND t.id=NEW.task_id)
   OR NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=NEW.tenant
    AND r.key=NEW.task_id AND r.original_request_id=NEW.task_request_id)))
  OR (NEW.graph_task_intents_json<>'[]' AND NOT EXISTS(
   SELECT 1 FROM crm_activity_automation_action_intents i
   JOIN crm_activity_automation_action_confirmations c ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number
   JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key AND r.original_request_id=c.receipt_request_id
   WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.seq AND i.action_number=1+NEW.omit_primary_task
   AND c.receipt_request_id=NEW.task_request_id
   AND (i.action_kind IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') OR EXISTS(SELECT 1 FROM crm_activity_task_records t
    WHERE t.tenant=i.tenant AND t.id=COALESCE(json_extract(i.intent_json,'$.resource_id'),i.effect_key)))))
 THEN RAISE(ABORT,'AUTOMATION_TASK_RECEIPT_REQUIRED') END;
END;

DROP TRIGGER crm_activity_automation_approval_decision_guard;
CREATE TRIGGER crm_activity_automation_approval_decision_guard
BEFORE INSERT ON crm_activity_automation_approval_decisions
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.action_number=NEW.action_number
 AND g.gate_status='waiting_approval'
 AND NEW.decided_at_unix_millis>=a.created_at_unix_millis
 AND NEW.decided_at_unix_millis<g.expires_at_unix_millis
 AND NEW.decided_at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND NEW.actor NOT LIKE 'service:%'
 AND ((NEW.slot=1 AND NEW.actor=COALESCE(NULLIF(g.first_delegate,''),g.first_approver) AND g.first_decision IS NULL)
 OR (NEW.slot=2 AND NEW.actor=COALESCE(NULLIF(g.second_delegate,''),g.second_approver) AND g.mode<>'single'
  AND g.second_decision IS NULL AND (g.mode='parallel' OR g.first_decision='approve')))
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts t WHERE t.tenant=a.tenant AND t.key=CASE WHEN NEW.action_number=0 THEN CASE WHEN a.omit_primary_task=1 THEN json_extract(a.graph_task_intents_json,'$[0].id') ELSE a.task_id END ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_delegations l WHERE l.tenant=NEW.tenant AND l.idem_key=NEW.idem_key)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED'); END;

DROP TRIGGER crm_activity_automation_action_confirmation_guard;
CREATE TRIGGER crm_activity_automation_action_confirmation_guard
BEFORE INSERT ON crm_activity_automation_action_confirmations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND r.original_request_id=NEW.receipt_request_id
 AND r.resource_id=COALESCE(json_extract(i.intent_json,'$.resource_id'),i.effect_key)
 AND r.resource_version=1+COALESCE(json_extract(i.intent_json,'$.expected_resource_version'),0)
 AND ((a.graph_task_intents_json='[]' AND a.status='committed'
 AND a.task_request_id=NEW.receipt_request_id AND a.completed_at_unix_millis=NEW.confirmed_at_unix_millis)
 OR (a.graph_task_intents_json<>'[]' AND a.status='pending' AND a.cancel_request_id IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.request_id=NEW.receipt_request_id))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_CONFIRMATION_INVALID'); END;

DROP VIEW crm_activity_automation_action_evidence;
CREATE VIEW crm_activity_automation_action_evidence AS
 SELECT i.tenant,i.run_seq,i.action_number,i.action_kind,i.capability_version,i.effect_key,i.intent_json,
 a.status AS run_status,a.cancel_request_id,e.attempt_count,
 e.lease_request_id,e.lease_until_unix_millis,e.next_attempt_at_unix_millis,
 e.due_anchor_millis,e.failure_kind,e.last_error_code,
 r.original_request_id AS receipt_request_id,
 c.receipt_request_id AS confirmed_request_id,
 CASE WHEN c.receipt_request_id=r.original_request_id THEN r.digest ELSE NULL END AS confirmed_input_digest,
 COALESCE(c.confirmed_at_unix_millis,0) AS confirmed_at_unix_millis
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e
 ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 LEFT JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number;

DROP VIEW crm_activity_automation_action_budget;
CREATE VIEW crm_activity_automation_action_budget AS
 SELECT i.tenant,i.run_seq,i.action_number,
 min(COALESCE(NULLIF(json_extract(v.state,'$.retry_attempt_limit'),0),5),
 COALESCE(CASE WHEN i.action_number>1 THEN
 json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].retry_attempt_limit') END,5))
 + EXISTS(SELECT 1 FROM crm_activity_automation_run_requests q
 WHERE q.tenant=a.tenant AND q.rule_id=a.rule_id AND q.source_event_id=a.source_event_id
 AND q.recovery_action_number=i.action_number) AS attempt_limit,
 CASE WHEN a.graph_task_intents_json='[]' THEN a.attempt_count ELSE
 (SELECT COUNT(*) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number) END AS attempts,
 EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key) AS receipt_exists,
 CASE WHEN a.graph_task_intents_json='[]' THEN a.next_attempt_at_unix_millis
 ELSE COALESCE((SELECT f.retry_not_before_unix_millis FROM crm_activity_automation_action_failures f
 WHERE f.tenant=i.tenant AND f.run_seq=i.run_seq AND f.action_number=i.action_number
 AND f.run_attempt=(SELECT MAX(j.run_attempt) FROM crm_activity_automation_action_admissions j
 WHERE j.tenant=i.tenant AND j.run_seq=i.run_seq AND j.action_number=i.action_number)),0)
 END AS retry_not_before_unix_millis,
 CASE WHEN i.action_number>1 AND COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),
 '$['||(i.action_number-2)||'].start_after_seconds'),0)>0
 THEN a.created_at_unix_millis+1000*json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),
 '$['||(i.action_number-2)||'].start_after_seconds') ELSE 0 END AS start_not_before_unix_millis,
 EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=i.tenant AND f.run_seq=i.run_seq AND f.action_number=i.action_number
 AND f.failure_kind='rejected') AS rejected,
 CASE WHEN i.action_number>1 AND json_type(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),
 '$['||(i.action_number-2)||'].approval_policy')='object'
 THEN COALESCE((SELECT g.gate_status FROM crm_activity_automation_approval_state g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number),'authority_missing')
 ELSE 'none' END AS approval_status
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 LEFT JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version;

DROP TRIGGER crm_activity_automation_action_admission_guard;
CREATE TRIGGER crm_activity_automation_action_admission_guard
BEFORE INSERT ON crm_activity_automation_action_admissions
BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND a.graph_task_intents_json<>'[]'
 AND (i.action_kind='create_task' OR NEW.actor='service:crm-automation' OR (a.manual_initiator_version>0 AND NEW.actor NOT LIKE 'service:%'
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')))
 AND a.status='pending' AND a.cancel_request_id IS NULL
 AND (a.failure_kind<>'rejected' OR EXISTS(
 SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=a.tenant AND f.run_seq=a.seq AND f.failure_kind='rejected'))
 AND a.source_stale=0 AND a.condition_outcome='matched'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s
 WHERE s.tenant=a.tenant AND s.run_seq=a.seq)
 AND a.attempt_count=NEW.run_attempt AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND NEW.admitted_at_unix_millis=CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key))
 THEN RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_FENCE') END;
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND i.action_number=NEW.action_number AND (COALESCE(json_extract(v.state,'$.approval_mode'),'none')='none'
 OR EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
 WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.action_number=0 AND g.gate_status='ready')))
 THEN RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_FENCE') END;
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b
 WHERE b.tenant=i.tenant AND b.run_seq=i.run_seq AND b.action_number=i.action_number
 AND b.attempts<b.attempt_limit AND b.rejected=0 AND b.approval_status IN ('none','ready')
 AND b.retry_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND b.start_not_before_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))))
 THEN RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_FENCE') END;
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies_ready d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number))
 THEN RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_FENCE') END;
END;

DROP VIEW crm_activity_automation_approval_state;
CREATE VIEW crm_activity_automation_approval_state AS
 SELECT g.*,d1.decision AS first_decision,d2.decision AS second_decision,
 COALESCE(l1.delegate_email,CASE WHEN x.slot=1 THEN x.approver END,'') AS first_delegate,
 COALESCE(l2.delegate_email,CASE WHEN x.slot=2 THEN x.approver END,'') AS second_delegate,
 COALESCE(x.at_unix_millis,0) AS escalated_at_unix_millis,
 CASE
  WHEN a.status='committed' THEN 'committed'
  WHEN g.action_number>0 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
   WHERE c.tenant=a.tenant AND c.run_seq=a.seq AND c.action_number=g.action_number) THEN 'committed'
  WHEN EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts t
   WHERE t.tenant=a.tenant AND t.key=CASE WHEN g.action_number=0 THEN
    CASE WHEN a.omit_primary_task=1 THEN json_extract(a.graph_task_intents_json,'$[0].id') ELSE a.task_id END ELSE i.effect_key END)
   AND (g.action_number>0 OR a.graph_task_intents_json='[]' OR NOT EXISTS(
    SELECT 1 FROM crm_activity_automation_action_confirmations c
    WHERE c.tenant=a.tenant AND c.run_seq=a.seq AND c.action_number=1+a.omit_primary_task)) THEN 'reconciling'
  WHEN a.cancel_request_id IS NOT NULL THEN 'cancelled'
  WHEN EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s
   WHERE s.tenant=a.tenant AND s.run_seq=a.seq) THEN 'source_stale'
  WHEN (g.join_any=0 AND (d1.decision='reject' OR d2.decision='reject'))
   OR (g.join_any=1 AND d1.decision='reject' AND d2.decision='reject') THEN 'rejected'
  WHEN (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))>=g.expires_at_unix_millis THEN 'expired'
  WHEN NOT EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r WHERE r.tenant=a.tenant
   AND r.rule_id=a.rule_id AND r.version=a.rule_version) THEN 'superseded'
  WHEN NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version) THEN 'authority_missing'
  WHEN a.manual_initiator_version>0 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m
   WHERE m.tenant=a.tenant AND m.run_seq=a.seq) THEN 'authority_missing'
  WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=g.tenant
   AND u.email=g.first_approver AND u.active=1 AND u.role='admin' AND u.version=g.first_member_version)
   OR (g.second_approver<>'' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=g.tenant
    AND u.email=g.second_approver AND u.active=1 AND u.role='admin' AND u.version=g.second_member_version)) THEN 'authority_missing'
  WHEN EXISTS(SELECT 1 FROM crm_activity_automation_approval_delegations l
   WHERE l.tenant=g.tenant AND l.run_seq=g.run_seq AND l.action_number=g.action_number
   AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=l.tenant
    AND u.email=l.delegate_email AND u.active=1 AND u.role='admin' AND u.version=l.delegate_member_version))
   THEN 'authority_missing'
  WHEN x.run_seq IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=x.tenant
   AND u.email=x.approver AND u.active=1 AND u.role='admin' AND u.version=x.member_version)
   THEN 'authority_missing'
  WHEN (g.join_any=0 AND (d1.decision IS NOT 'approve'
   OR (g.mode<>'single' AND d2.decision IS NOT 'approve')))
   OR (g.join_any=1 AND d1.decision IS NOT 'approve' AND d2.decision IS NOT 'approve') THEN 'waiting_approval'
  WHEN (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))<g.not_before_unix_millis THEN 'waiting_time'
  ELSE 'ready'
 END AS gate_status
 FROM crm_activity_automation_approval_gates g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 LEFT JOIN crm_activity_automation_action_intents i ON i.tenant=g.tenant AND i.run_seq=g.run_seq AND i.action_number=g.action_number
 LEFT JOIN crm_activity_automation_approval_decisions d1
  ON d1.tenant=g.tenant AND d1.run_seq=g.run_seq AND d1.action_number=g.action_number AND d1.slot=1
 LEFT JOIN crm_activity_automation_approval_decisions d2
  ON d2.tenant=g.tenant AND d2.run_seq=g.run_seq AND d2.action_number=g.action_number AND d2.slot=2
 LEFT JOIN crm_activity_automation_approval_delegations l1
  ON l1.tenant=g.tenant AND l1.run_seq=g.run_seq AND l1.action_number=g.action_number AND l1.slot=1
 LEFT JOIN crm_activity_automation_approval_delegations l2
  ON l2.tenant=g.tenant AND l2.run_seq=g.run_seq AND l2.action_number=g.action_number AND l2.slot=2
 LEFT JOIN crm_activity_automation_approval_escalations x
  ON x.tenant=g.tenant AND x.run_seq=g.run_seq AND x.action_number=g.action_number;

DROP TRIGGER crm_activity_automation_action_failure_guard;
CREATE TRIGGER crm_activity_automation_action_failure_guard
BEFORE INSERT ON crm_activity_automation_action_failures
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_admissions d
 JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq
 JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number
 WHERE d.tenant=NEW.tenant AND d.run_seq=NEW.run_seq AND d.action_number=NEW.action_number
 AND d.run_attempt=NEW.run_attempt AND d.run_attempt=a.attempt_count AND d.request_id=a.lease_request_id
 AND d.actor=a.lease_actor AND a.graph_task_intents_json<>'[]' AND a.status='pending'
 AND a.cancel_request_id IS NULL AND a.source_stale=0
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND NEW.failed_at_unix_millis=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND NEW.failed_at_unix_millis>=d.admitted_at_unix_millis
 AND NEW.retry_not_before_unix_millis=NEW.failed_at_unix_millis+(
 COALESCE((SELECT COALESCE(CASE WHEN d.action_number>1 THEN
 json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(d.action_number-2)||'].retry_delay_seconds') END,
 NULLIF(json_extract(v.state,'$.retry_delay_seconds'),0))
 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),5)*1000
 << max(0,(SELECT COUNT(*) FROM crm_activity_automation_action_admissions j
 WHERE j.tenant=d.tenant AND j.run_seq=d.run_seq AND j.action_number=d.action_number)-1))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_INVALID'); END;

DROP VIEW crm_activity_automation_admission_evidence;
CREATE VIEW crm_activity_automation_admission_evidence AS
 SELECT d.tenant,d.run_seq,d.action_number,d.run_attempt,d.request_id,d.actor,d.admitted_at_unix_millis,
 COALESCE(f.failure_kind,'') AS failure_kind,COALESCE(f.error_code,'') AS error_code,
 COALESCE(f.failed_at_unix_millis,0) AS failed_at_unix_millis,
 COALESCE(f.retry_not_before_unix_millis,0) AS retry_not_before_unix_millis,
 CASE WHEN c.receipt_request_id=d.request_id THEN 'confirmed'
 WHEN r.original_request_id=d.request_id THEN 'receipt_observed'
 WHEN f.run_attempt IS NOT NULL THEN 'failed'
 WHEN a.status='pending' AND a.cancel_request_id IS NULL AND a.source_stale=0
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND a.lease_request_id=d.request_id AND a.lease_actor=d.actor
 AND a.attempt_count=d.run_attempt THEN 'in_flight'
 ELSE 'unknown' END AS outcome
 FROM crm_activity_automation_action_admissions d
 JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq
 JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number
 LEFT JOIN crm_activity_automation_action_failures f
 ON f.tenant=d.tenant AND f.run_seq=d.run_seq AND f.action_number=d.action_number AND f.run_attempt=d.run_attempt
 LEFT JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=d.tenant AND c.run_seq=d.run_seq AND c.action_number=d.action_number;

DROP VIEW crm_activity_automation_cancel_ready;
CREATE VIEW crm_activity_automation_cancel_ready AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE a.status='pending' AND a.condition_outcome='matched'
 AND a.cancel_request_id IS NULL AND a.source_stale=0
 AND (
  (a.graph_task_intents_json='[]'
   AND NOT EXISTS(SELECT 1 FROM crm_activity_task_records t
    WHERE t.tenant=a.tenant AND t.id=a.task_id)
   AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts t
    WHERE t.tenant=a.tenant AND t.key=a.task_id))
  OR (a.graph_task_intents_json<>'[]'
   AND a.lease_until_unix_millis<=unixepoch('now')*1000
   AND EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
    WHERE i.tenant=a.tenant AND i.run_seq=a.seq
    AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
     WHERE c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number))
   AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
    WHERE i.tenant=a.tenant AND i.run_seq=a.seq
    AND (EXISTS(SELECT 1 FROM crm_activity_task_records t
      WHERE t.tenant=i.tenant AND t.id=i.effect_key)
     OR EXISTS(SELECT 1 FROM crm_activity_automation_owner_receipts r
      WHERE r.tenant=i.tenant AND r.key=i.effect_key))
    AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
     JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
      AND r.original_request_id=c.receipt_request_id
     WHERE c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number)))
 );


-- P303: reserved graph effects cannot enter another owner operation.
-- The service has no general Sales authority. The atomic owner write must
-- match the exact admitted action, original source CAS, and live publisher.
CREATE TRIGGER crm_sales_automation_insert_guard
BEFORE INSERT ON crm_sales_deal_records
WHEN NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-'
 AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE'); END;

CREATE TRIGGER crm_sales_automation_advance_guard
BEFORE UPDATE ON crm_sales_deal_records
WHEN (NEW.version<>OLD.version OR NEW.idem_key IS NOT OLD.idem_key) AND (
 NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-'
 AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key))
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND i.action_kind='advance_stage' AND i.capability_version=2 AND NEW.actor='service:crm-automation'
 AND a.manual_initiator_version=0 AND a.status='pending' AND a.cancel_request_id IS NULL
 AND a.source_stale=0 AND a.condition_outcome='matched'
 AND a.wait_released_at_unix_millis>=a.wait_until_unix_millis
 AND a.lease_actor=NEW.actor AND a.lease_request_id=NEW.request_id AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND d.actor=NEW.actor AND d.request_id=NEW.request_id);
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND json_extract(i.intent_json,'$.resource_id')=OLD.id
 AND json_extract(i.intent_json,'$.account_id')=OLD.account_id
 AND OLD.version=json_extract(i.intent_json,'$.expected_resource_version')
 AND OLD.version=a.source_version AND NEW.version=OLD.version+1
 AND NEW.account_id IS OLD.account_id AND NEW.id IS OLD.id
 AND NEW.last_action='sales_deals.advance'
 AND json_extract(OLD.state,'$.status')='open' AND json_extract(NEW.state,'$.status')='open'
 AND json_extract(OLD.state,'$.stage.pipeline_id')=json_extract(i.intent_json,'$.advance_stage.pipeline_id')
 AND json_extract(NEW.state,'$.stage.pipeline_id')=json_extract(i.intent_json,'$.advance_stage.pipeline_id')
 AND json_extract(NEW.state,'$.stage.stage_id')=json_extract(i.intent_json,'$.advance_stage.stage_id')
 AND NEW.last_reason_code IS json_extract(i.intent_json,'$.advance_stage.transition_reason_code'));
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f WHERE f.tenant=i.tenant AND f.run_seq=i.run_seq
 AND f.action_number=i.action_number AND f.run_attempt=a.attempt_count));
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq
 AND g.action_number IN (0,i.action_number) AND g.gate_status<>'ready')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies_ready g WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number));
END;


-- P337: bind the original Sales enrollment INSERT to the same admitted
-- effect and original publisher. A service identity never becomes an admin.
CREATE TRIGGER crm_sales_automation_cadence_insert_guard
BEFORE INSERT ON crm_sales_cadence_enrollments
WHEN NEW.actor_identity='service:crm-automation'
 OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-'
 AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR (length(NEW.id)=75 AND substr(NEW.id,1,11)='automation-'
 AND substr(NEW.id,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key IN (NEW.id,NEW.idem_key))
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND NEW.id=i.effect_key
 AND i.action_kind='enroll_cadence' AND i.capability_version=2
 AND NEW.actor_identity='service:crm-automation'
 AND NEW.publisher_identity=v.actor AND NEW.publisher_version=v.publisher_member_version
 AND a.manual_initiator_version=0 AND a.status='pending' AND a.cancel_request_id IS NULL
 AND a.source_stale=0 AND a.condition_outcome='matched'
 AND a.wait_released_at_unix_millis>=a.wait_until_unix_millis
 AND a.lease_actor=NEW.actor_identity AND a.lease_request_id=NEW.request_id
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND d.actor=NEW.actor_identity AND d.request_id=NEW.request_id);
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND json_extract(i.intent_json,'$.resource_id')=NEW.id
 AND json_extract(i.intent_json,'$.expected_resource_version')=0
 AND json_extract(i.intent_json,'$.account_id')=NEW.account_id
 AND json_extract(i.intent_json,'$.enroll_cadence.account_id')=NEW.account_id
 AND json_extract(i.intent_json,'$.enroll_cadence.cadence_id')=NEW.cadence_id
 AND json_extract(i.intent_json,'$.enroll_cadence.cadence_version')=NEW.cadence_version
 AND json_extract(i.intent_json,'$.enroll_cadence.party_id')=NEW.party_id
 AND json_extract(i.intent_json,'$.enroll_cadence.contact_point_id')=NEW.contact_point_id
 AND json_extract(i.intent_json,'$.enroll_cadence.assignee_identity')=NEW.assignee_identity
 AND json_extract(i.intent_json,'$.enroll_cadence.timezone')=NEW.timezone
 AND json_extract(i.intent_json,'$.deal_id') IS NEW.deal_id
 AND NEW.campaign_id IS NULL AND NEW.segment_id IS NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=i.tenant AND f.run_seq=i.run_seq AND f.action_number=i.action_number AND f.run_attempt=a.attempt_count));
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number IN (0,i.action_number) AND g.gate_status<>'ready')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies_ready g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number));
END;

-- The original Deal must remain open and attached to the same account at
-- the enrollment commit, not merely when Rust read it.
CREATE TRIGGER crm_sales_cadence_deal_admission_guard
BEFORE INSERT ON crm_sales_cadence_enrollments
WHEN NEW.deal_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_sales_deal_records d
 WHERE d.tenant=NEW.tenant AND d.id=NEW.deal_id AND d.account_id=NEW.account_id
 AND json_extract(d.state,'$.status')='open')
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_DEAL_ADMISSION_INVALID'); END;


-- Read-only live admission from the existing scheduler. An admission is
-- not a permission grant and cannot be supplied by an external caller.
CREATE VIEW crm_activity_automation_live_owner_admission AS
 SELECT i.tenant,i.effect_key,i.action_kind,i.intent_json,d.request_id,d.actor,
 a.rule_id,a.rule_version,a.source_schedule_millis
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count AND d.run_attempt=e.attempt_count
 WHERE ((((i.capability_version=2
 AND a.manual_initiator_version=0)
 AND (a.status='pending'
 AND a.cancel_request_id IS NULL))
 AND ((a.source_stale=0
 AND a.condition_outcome='matched')
 AND (a.wait_released_at_unix_millis>=a.wait_until_unix_millis
 AND (a.lease_actor='service:crm-automation'
 AND a.lease_request_id=d.request_id))))
 AND (((e.lease_actor=a.lease_actor
 AND e.lease_request_id=d.request_id)
 AND (d.actor=a.lease_actor
 AND (a.lease_until_unix_millis>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND e.lease_until_unix_millis>(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))))
 AND ((EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version))
 AND (NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number IN (0,i.action_number) AND g.gate_status<>'ready')
 AND (NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=i.tenant AND f.run_seq=i.run_seq AND f.action_number=i.action_number AND f.run_attempt=a.attempt_count)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies_ready g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number))))));

-- Retain all original lifecycle, assignment, policy, calendar and breach
-- history guards; only the narrow admitted service mutation is authorized.
DROP TRIGGER crm_support_case_update_guard;
CREATE TRIGGER crm_support_case_update_guard BEFORE UPDATE ON crm_support_cases BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.id<>OLD.id
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.party_id IS NOT OLD.party_id
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.account_id IS NOT OLD.account_id
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.subject<>OLD.subject
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.description<>OLD.description
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.created_at<>OLD.created_at
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.updated_at<OLD.updated_at
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NEW.version<>OLD.version+1
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.actor<>'service:crm-automation' AND NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'))
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN ((NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-' AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key))
 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_support_case_sla_current s ON s.tenant=i.tenant AND s.case_id=OLD.id
 WHERE ((((i.tenant=NEW.tenant
 AND i.effect_key=NEW.idem_key)
 AND (i.action_kind='escalate_sla'
 AND (i.source_schedule_millis>0
 AND i.actor=NEW.actor)))
 AND ((NEW.actor='service:crm-automation'
 AND i.request_id=NEW.request_id)
 AND (OLD.status<>'resolved'
 AND (NEW.status=OLD.status
 AND OLD.id=json_extract(i.intent_json,'$.escalate_sla.case_id')))))
 AND (((OLD.account_id=json_extract(i.intent_json,'$.escalate_sla.account_id')
 AND OLD.version=json_extract(i.intent_json,'$.escalate_sla.case_version'))
 AND (NEW.version=OLD.version+1
 AND (s.version=json_extract(i.intent_json,'$.escalate_sla.sla_version')
 AND s.policy_id=json_extract(i.intent_json,'$.escalate_sla.policy_id'))))
 AND ((s.policy_version=json_extract(i.intent_json,'$.escalate_sla.policy_version')
 AND s.calendar_id=json_extract(i.intent_json,'$.escalate_sla.calendar_id'))
 AND (s.calendar_version=json_extract(i.intent_json,'$.escalate_sla.calendar_version')
 AND (CASE json_extract(i.intent_json,'$.escalate_sla.clock')
 WHEN 'first_response' THEN json_type(s.snapshot,'$.snapshot.first_response.running_since')='integer'
 AND json_extract(s.snapshot,'$.snapshot.first_response.completed_at') IS NULL
 AND json_extract(s.snapshot,'$.snapshot.first_response.paused_at') IS NULL
 AND s.first_response_due<unixepoch('now')
 WHEN 'resolution' THEN json_type(s.snapshot,'$.snapshot.resolution.running_since')='integer'
 AND json_extract(s.snapshot,'$.snapshot.resolution.completed_at') IS NULL
 AND json_extract(s.snapshot,'$.snapshot.resolution.paused_at') IS NULL
 AND s.resolution_due<unixepoch('now')
 ELSE 0 END
 AND (
 (NEW.event_kind='priority' AND NEW.priority=json_extract(i.intent_json,'$.escalate_sla.target.priority')
 AND CASE NEW.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END
 >CASE OLD.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END)
 OR (NEW.event_kind='assign' AND NEW.queue_id=json_extract(i.intent_json,'$.escalate_sla.target.queue')
 AND NEW.queue_id<>OLD.queue_id AND NEW.assignee IS NULL)
 OR (NEW.event_kind='assign' AND NEW.assignee=json_extract(i.intent_json,'$.escalate_sla.target.assignee')
 AND NEW.assignee IS NOT OLD.assignee AND NEW.queue_id=OLD.queue_id AND NEW.team_id=OLD.team_id)))))))))
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN NOT ((NEW.event_kind='start' AND OLD.status='open' AND NEW.status='in_progress' AND NEW.reason='')
 OR (NEW.event_kind='resolve' AND OLD.status IN ('open','in_progress') AND NEW.status='resolved' AND length(trim(NEW.reason))>0)
 OR (NEW.event_kind='reopen' AND OLD.status='resolved' AND NEW.status='open' AND length(trim(NEW.reason))>0)
 OR (NEW.event_kind IN ('assign','priority','note') AND NEW.status=OLD.status AND NEW.reason=''))
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind<>'assign' AND (NEW.queue_id<>OLD.queue_id OR NEW.team_id<>OLD.team_id OR NEW.assignee IS NOT OLD.assignee))
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind<>'priority' AND NEW.priority<>OLD.priority)
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind='priority' AND NEW.priority=OLD.priority)
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind='note' AND length(trim(NEW.note_text))=0)
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind<>'note' AND NEW.note_text<>'')
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
 SELECT CASE WHEN (NEW.event_kind='assign' AND NOT EXISTS (SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1 AND q.team_id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND (NEW.assignee IS NULL OR EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') r JOIN crm_users u ON u.email=r.value AND u.tenant_id=t.tenant WHERE u.email=NEW.assignee AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))))
 THEN RAISE(ABORT,'SUPPORT_CASE_UPDATE_INVALID') END;
END;

DROP TRIGGER crm_support_case_sla_event_guard;
CREATE TRIGGER crm_support_case_sla_event_guard BEFORE INSERT ON crm_support_case_sla_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_case_sla_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id),1)
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version)
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (NEW.actor<>'service:crm-automation' AND NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_cases c JOIN crm_support_portal_case_authority g ON g.tenant=c.tenant AND g.case_id=c.id AND g.grant_id=c.portal_intake_grant_id
 WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=1 AND c.event_kind='create' AND NEW.kind='create'
 AND c.actor=NEW.actor AND c.request_id=NEW.request_id AND g.subject=NEW.actor AND g.allow_intake=1
 AND g.expires_at>NEW.occurred_at AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1)))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN ((NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-' AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key))
 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_support_case_sla_current s ON s.tenant=i.tenant AND s.case_id=NEW.case_id
 JOIN crm_support_cases c ON c.tenant=s.tenant AND c.id=s.case_id
 JOIN crm_support_receipts r ON r.tenant=c.tenant AND r.resource_id=c.id AND r.resource_kind='case'
 AND r.key=c.idem_key AND r.version=c.version AND r.digest=c.idem_digest AND r.original_request_id=c.request_id
 WHERE ((((i.tenant=NEW.tenant
 AND (i.effect_key=NEW.idem_key
 AND i.action_kind='escalate_sla'))
 AND (i.source_schedule_millis>0
 AND (i.actor=NEW.actor
 AND NEW.actor='service:crm-automation')))
 AND ((i.request_id=NEW.request_id
 AND (NEW.kind='escalate'
 AND NEW.reason=json_extract(i.intent_json,'$.escalate_sla.reason')))
 AND (NEW.case_id=json_extract(i.intent_json,'$.escalate_sla.case_id')
 AND (c.account_id=json_extract(i.intent_json,'$.escalate_sla.account_id')
 AND c.version=1+json_extract(i.intent_json,'$.escalate_sla.case_version')))))
 AND (((NEW.case_version=c.version
 AND (NEW.version=1+json_extract(i.intent_json,'$.escalate_sla.sla_version')
 AND c.actor=NEW.actor))
 AND (c.request_id=NEW.request_id
 AND (c.idem_key=NEW.idem_key
 AND c.idem_digest=NEW.idem_digest)))
 AND ((s.version=json_extract(i.intent_json,'$.escalate_sla.sla_version')
 AND (s.policy_id=json_extract(i.intent_json,'$.escalate_sla.policy_id')
 AND s.policy_version=json_extract(i.intent_json,'$.escalate_sla.policy_version')))
 AND (s.calendar_id=json_extract(i.intent_json,'$.escalate_sla.calendar_id')
 AND (s.calendar_version=json_extract(i.intent_json,'$.escalate_sla.calendar_version')
 AND CASE json_extract(i.intent_json,'$.escalate_sla.clock')
 WHEN 'first_response' THEN json_type(s.snapshot,'$.snapshot.first_response.running_since')='integer'
 AND json_extract(s.snapshot,'$.snapshot.first_response.completed_at') IS NULL
 AND json_extract(s.snapshot,'$.snapshot.first_response.paused_at') IS NULL
 AND s.first_response_due<unixepoch('now')
 WHEN 'resolution' THEN json_type(s.snapshot,'$.snapshot.resolution.running_since')='integer'
 AND json_extract(s.snapshot,'$.snapshot.resolution.completed_at') IS NULL
 AND json_extract(s.snapshot,'$.snapshot.resolution.paused_at') IS NULL
 AND s.resolution_due<unixepoch('now')
 ELSE 0 END)))))))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p JOIN crm_support_calendar_versions c
    ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
    WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
    AND p.calendar_id=NEW.calendar_id AND p.calendar_version=NEW.calendar_version AND c.calculation_version=NEW.calculation_version)
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND
    (e.case_version>NEW.case_version OR e.occurred_at>NEW.occurred_at))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p
      JOIN crm_support_calendar_versions c ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
        AND p.contractual_only=1 AND p.active=1 AND c.active=1
        AND p.priority=sc.priority
        AND p.id=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.policy_id')
        AND p.version=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.version')))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (NOT EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND (NEW.kind IN ('create','attach') OR NOT EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND e.policy_id=NEW.policy_id AND e.policy_version=NEW.policy_version))
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policies_current p JOIN crm_support_calendars_current c
      ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version AND p.active=1 AND c.active=1
      AND p.queue_id=sc.queue_id AND p.priority=sc.priority AND p.contractual_only=0))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (NEW.kind IN ('create','assign','priority','start','resolve','reopen','escalate') AND NOT EXISTS (
    SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
      AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
      AND (sc.event_kind=NEW.kind OR (NEW.kind='escalate' AND sc.event_kind IN ('assign','priority')))
      AND (NEW.kind<>'escalate' OR (sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest))))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (NEW.kind IN ('attach','pause','resume') AND EXISTS (
    SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
    AND NOT (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason)))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 SELECT CASE WHEN (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_case_sla_events p
    WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id)
    AND NOT EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 -- A new event must retain the first recorded breached deadline. A legacy
 -- current snapshot with negative remaining has an implicit breach at its due
 -- date; do not rewrite old rows or infer an earlier lost breach.
 SELECT CASE WHEN
   (NEW.first_response_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT 'integer')
   OR (NEW.resolution_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT 'integer')
   OR EXISTS(SELECT 1 FROM crm_support_case_sla_current p
      WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id
        AND (
          (COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
            CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
               CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END))
          OR
          (COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
            CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
               CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END))
        ))
 THEN RAISE(ABORT,'SUPPORT_SLA_BREACH_HISTORY_CONFLICT') END;
END;

-- The reserved effect key belongs to the exact original case and SLA
-- receipts. Other Support operations cannot steal it.
CREATE TRIGGER crm_support_automation_case_receipt_guard
BEFORE INSERT ON crm_support_receipts
WHEN ((length(NEW.key)=75 AND substr(NEW.key,1,11)='automation-' AND substr(NEW.key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_support_cases c ON c.tenant=i.tenant AND c.id=NEW.resource_id
 WHERE (((i.tenant=NEW.tenant
 AND i.effect_key=NEW.key)
 AND (i.action_kind='escalate_sla'
 AND (NEW.resource_kind='case'
 AND NEW.resource_id=json_extract(i.intent_json,'$.escalate_sla.case_id'))))
 AND ((NEW.version=1+json_extract(i.intent_json,'$.escalate_sla.case_version')
 AND (c.actor='service:crm-automation'
 AND c.request_id=NEW.original_request_id))
 AND (c.request_id=i.request_id
 AND (c.idem_key=NEW.key
 AND c.idem_digest=NEW.digest)))))
BEGIN SELECT RAISE(ABORT,'SUPPORT_SLA_AUTOMATION_EFFECT_FENCE'); END;

CREATE TRIGGER crm_support_automation_sla_receipt_guard
BEFORE INSERT ON crm_support_sla_receipts
WHEN ((length(NEW.key)=75 AND substr(NEW.key,1,11)='automation-' AND substr(NEW.key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_support_case_sla_events e ON e.tenant=i.tenant AND e.case_id=NEW.resource_id AND e.version=NEW.version
 WHERE (((i.tenant=NEW.tenant
 AND (i.effect_key=NEW.key
 AND i.action_kind='escalate_sla'))
 AND (NEW.resource_kind='case_sla'
 AND (NEW.resource_id=json_extract(i.intent_json,'$.escalate_sla.case_id')
 AND NEW.version=1+json_extract(i.intent_json,'$.escalate_sla.sla_version'))))
 AND ((e.actor='service:crm-automation'
 AND (e.kind='escalate'
 AND e.request_id=NEW.original_request_id))
 AND (e.request_id=i.request_id
 AND (e.idem_key=NEW.key
 AND e.idem_digest=NEW.digest)))))
BEGIN SELECT RAISE(ABORT,'SUPPORT_SLA_AUTOMATION_EFFECT_FENCE'); END;

-- Project retains the original append-only write, receipt and audit. Only an
-- admitted recurring template append may use the Automation identity/key.
DROP TRIGGER crm_projects_project_versions_guard;
CREATE TRIGGER crm_projects_project_versions_guard BEFORE INSERT ON crm_projects_project_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_project_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN
 (NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-' AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*'))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_projects_project_current p ON p.tenant=i.tenant AND p.id=NEW.id
 JOIN crm_projects_template_versions t ON t.tenant=i.tenant
 AND t.id=json_extract(i.intent_json,'$.apply_project_template.target.template_id')
 AND t.version=json_extract(i.intent_json,'$.apply_project_template.target.template_version')
 WHERE ((((i.tenant=NEW.tenant
 AND (i.effect_key=NEW.idem_key
 AND i.action_kind='apply_project_template'))
 AND (i.source_schedule_millis>0
 AND (i.actor=NEW.actor
 AND NEW.actor='service:crm-automation')))
 AND ((i.request_id=NEW.request_id
 AND (NEW.action='apply_template'
 AND NEW.id=json_extract(i.intent_json,'$.resource_id')))
 AND (p.version=json_extract(i.intent_json,'$.expected_resource_version')
 AND (NEW.version=p.version+1
 AND json_extract(p.state,'$.account_id')=json_extract(i.intent_json,'$.account_id')))))
 AND (((COALESCE(json_array_length(t.state,'$.case_fields'),0)=0
 AND (json_remove(NEW.state,'$.version','$.updated_at','$.applications','$.workstreams','$.milestones')=
     json_remove(p.state,'$.version','$.updated_at','$.applications','$.workstreams','$.milestones')
 AND json_extract(NEW.state,'$.updated_at')=NEW.occurred_at))
 AND (json_array_length(NEW.state,'$.applications')=1+json_array_length(p.state,'$.applications')
 AND (json_array_length(NEW.state,'$.workstreams')=json_array_length(p.state,'$.workstreams')+json_array_length(t.state,'$.workstreams')
 AND json_array_length(NEW.state,'$.milestones')=json_array_length(p.state,'$.milestones')+json_array_length(t.state,'$.milestones'))))
 AND ((NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.applications') a
 WHERE a.value IS NOT json_extract(NEW.state,'$.applications['||a.key||']')
 OR (json_extract(a.value,'$.template_id')=t.id AND json_extract(a.value,'$.period_key')=json_extract(i.intent_json,'$.apply_project_template.period_key')))
 AND (NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.workstreams') a WHERE a.value IS NOT json_extract(NEW.state,'$.workstreams['||a.key||']'))
 AND NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.milestones') a WHERE a.value IS NOT json_extract(NEW.state,'$.milestones['||a.key||']'))))
 AND (EXISTS(SELECT 1 FROM json_each(NEW.state,'$.applications') a WHERE a.key=json_array_length(p.state,'$.applications')
 AND json_extract(a.value,'$.template_id')=t.id AND json_extract(a.value,'$.template_version')=t.version
 AND json_extract(a.value,'$.period_key')=json_extract(i.intent_json,'$.apply_project_template.period_key')
 AND json_extract(a.value,'$.application_id')=json_extract(i.intent_json,'$.apply_project_template.application_id'))
 AND (NOT EXISTS(SELECT 1 FROM json_each(t.state,'$.workstreams') a
 JOIN json_each(NEW.state,'$.workstreams') b ON b.key=a.key+json_array_length(p.state,'$.workstreams')
 WHERE json_extract(b.value,'$.id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.id'))
 OR json_extract(b.value,'$.title') IS NOT json_extract(a.value,'$.title'))
 AND NOT EXISTS(SELECT 1 FROM json_each(t.state,'$.milestones') a
 JOIN json_each(NEW.state,'$.milestones') b ON b.key=a.key+json_array_length(p.state,'$.milestones')
 WHERE json_extract(b.value,'$.id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.id'))
 OR json_extract(b.value,'$.workstream_id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.workstream_id'))
 OR json_extract(b.value,'$.title') IS NOT json_extract(a.value,'$.title')
 OR json_extract(b.value,'$.owner') IS NOT json_extract(p.state,'$.details.owner')
 OR json_extract(b.value,'$.deadline') IS NOT NULL OR json_extract(b.value,'$.completed_at') IS NOT NULL
 OR json_extract(b.value,'$.customer_visible') IS NOT 0
 OR json_extract(b.value,'$.checklist') IS NOT json_extract(a.value,'$.checklist')
 OR json_array_length(b.value,'$.dependencies') IS NOT json_array_length(a.value,'$.dependencies')
 OR EXISTS(SELECT 1 FROM json_each(a.value,'$.dependencies') d
 WHERE json_extract(b.value,'$.dependencies['||d.key||']') IS NOT
 (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||d.value)))))))))
 THEN RAISE(ABORT,'PROJECTS_AUTOMATION_EFFECT_FENCE') END;
 SELECT CASE WHEN NEW.actor<>'service:crm-automation' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;

 -- Original Account and original Activity Task rows are authoritative.
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a
  WHERE a.tenant=NEW.tenant AND a.id=json_extract(NEW.state,'$.account_id'))
  OR (NEW.version=1 AND NEW.action<>'create')
  OR (NEW.version>1 AND NEW.action='create')
  OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM crm_projects_project_current p WHERE p.tenant=NEW.tenant AND p.id=NEW.id
   AND json_extract(p.state,'$.account_id')=json_extract(NEW.state,'$.account_id')
   AND json_extract(p.state,'$.kind')=json_extract(NEW.state,'$.kind')
   AND json_extract(p.state,'$.status') NOT IN ('completed','cancelled')))
  OR (json_extract(NEW.state,'$.kind')='internal_operations'
      AND json_extract(NEW.state,'$.details.customer_visible')=1)
 THEN RAISE(IGNORE) END;
 -- Check each owner when newly assigned or changed. Existing inactive staff
 -- references remain historical evidence, not an instruction to rewrite them.
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM (
    SELECT 'project' AS owner_scope, NEW.id AS scope_id, json_extract(NEW.state,'$.details.owner') AS owner
    UNION ALL SELECT 'milestone',json_extract(value,'$.id'),json_extract(value,'$.owner') FROM json_each(NEW.state,'$.milestones')
    UNION ALL SELECT 'record',json_extract(value,'$.id'),json_extract(value,'$.owner') FROM json_each(NEW.state,'$.records')
  ) o WHERE NOT (
    (json_extract(o.owner,'$.kind')='member' AND EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(o.owner,'$.id')
      AND u.active=1 AND u.email NOT LIKE 'service:%'))
    OR (json_extract(o.owner,'$.kind')='team' AND EXISTS(SELECT 1 FROM crm_access_teams t
      WHERE t.tenant=NEW.tenant AND t.id=json_extract(o.owner,'$.id') AND json_extract(t.state,'$.active')=1))
    OR EXISTS(SELECT 1 FROM crm_projects_project_current old
       WHERE old.tenant=NEW.tenant AND old.id=NEW.id AND (
       (o.owner_scope='project' AND json_extract(old.state,'$.details.owner')=o.owner)
       OR (o.owner_scope='milestone' AND EXISTS(SELECT 1 FROM json_each(old.state,'$.milestones') m
         WHERE json_extract(m.value,'$.id')=o.scope_id AND json_extract(m.value,'$.owner')=o.owner))
       OR (o.owner_scope='record' AND EXISTS(SELECT 1 FROM json_each(old.state,'$.records') r
         WHERE json_extract(r.value,'$.id')=o.scope_id AND json_extract(r.value,'$.owner')=o.owner))))
  )
 ) THEN RAISE(IGNORE) END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.tasks') link
  WHERE NOT EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=NEW.tenant
     AND t.id=json_extract(link.value,'$.task_id')
     AND t.account_id=json_extract(NEW.state,'$.account_id')
     AND t.version>=json_extract(link.value,'$.linked_version')
     AND (t.version=json_extract(link.value,'$.linked_version') OR EXISTS(
       SELECT 1 FROM crm_projects_project_current old,json_each(old.state,'$.tasks') existing
       WHERE old.tenant=NEW.tenant AND old.id=NEW.id AND existing.value=link.value)))
  OR NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=NEW.tenant
     AND r.original_request_id=json_extract(link.value,'$.original_request_id')
     AND json_extract(r.state,'$.task_id')=json_extract(link.value,'$.task_id')
     AND json_extract(r.state,'$.version')=json_extract(link.value,'$.linked_version'))
 ) THEN RAISE(IGNORE) END;
 -- Completion must use the live original Task state at the atomic commit.
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.milestones') m
  JOIN json_each(NEW.state,'$.tasks') link ON json_extract(m.value,'$.id')=json_extract(link.value,'$.milestone_id')
  JOIN crm_activity_task_records t ON t.tenant=NEW.tenant AND t.id=json_extract(link.value,'$.task_id')
  WHERE json_extract(m.value,'$.completed_at') IS NOT NULL AND json_extract(t.state,'$.status')<>'completed')
 THEN RAISE(IGNORE) END;
END;

CREATE TRIGGER crm_projects_automation_receipt_guard
BEFORE INSERT ON crm_projects_receipts
WHEN length(NEW.key)=75 AND substr(NEW.key,1,11)='automation-' AND substr(NEW.key,12) NOT GLOB '*[^0-9a-f]*'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_projects_project_versions p ON p.tenant=i.tenant AND p.id=NEW.resource_id AND p.version=NEW.version
 WHERE (((i.tenant=NEW.tenant
 AND (i.effect_key=NEW.key
 AND i.action_kind='apply_project_template'))
 AND (i.request_id=NEW.original_request_id
 AND (NEW.resource_kind='project'
 AND NEW.resource_id=json_extract(i.intent_json,'$.resource_id'))))
 AND ((NEW.version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND (p.actor='service:crm-automation'
 AND p.action='apply_template'))
 AND ((p.idem_key=NEW.key
 AND p.idem_digest=NEW.digest)
 AND (p.request_id=NEW.original_request_id
 AND p.state=NEW.state)))))
BEGIN SELECT RAISE(ABORT,'PROJECTS_AUTOMATION_EFFECT_FENCE'); END;

-- P348: original Case / risk evaluation / Task receipts are read-only source evidence.
CREATE VIEW crm_sales_cadence_followup_sources AS
 SELECT r.tenant,json_extract(r.state,'$.account_id') account_id,
 json_extract(r.state,'$.party_id') party_id,'support_case' kind,r.resource_id source_id,
 r.version source_version,'' snapshot_id,r.original_request_id,
 NULL task_id,NULL task_version,NULL task_request_id
 FROM crm_support_receipts r JOIN crm_support_case_events e
 ON e.tenant=r.tenant AND e.case_id=r.resource_id AND e.version=r.version AND e.request_id=r.original_request_id
 JOIN crm_support_cases c ON c.tenant=r.tenant AND c.id=r.resource_id
 WHERE r.resource_kind='case' AND json_extract(r.state,'$.account_id')=c.account_id
 AND json_extract(r.state,'$.party_id') IS c.party_id
 UNION ALL
 SELECT e.tenant,e.account_id,NULL,'risk_evaluation',e.playbook_id,e.playbook_version,e.snapshot_id,e.request_id,
 e.task_id,e.task_version,t.original_request_id
 FROM crm_customer_success_risk_evaluations e
 JOIN crm_customer_success_review_versions p ON p.tenant=e.tenant AND p.kind='risk_playbook'
 AND p.id=e.playbook_id AND p.version=e.playbook_version AND p.account_id=e.account_id
 JOIN crm_activity_task_receipts t ON t.tenant=e.tenant AND t.key=e.task_id
 AND json_extract(t.state,'$.task_id')=e.task_id AND json_extract(t.state,'$.version')=e.task_version
 AND length(trim(t.original_request_id))>0
 -- TaskStateV1 stores the Account as a typed related resource, not a root field.
 AND EXISTS(SELECT 1 FROM json_each(t.state,'$.related_resources') a
 WHERE json_extract(a.value,'$.resource_type')='crm.customer-accounts'
 AND json_extract(a.value,'$.resource_id')=e.account_id)
 WHERE e.decision='threshold_crossed' AND e.task_version IS NOT NULL;

CREATE TRIGGER crm_sales_cadence_followup_source_guard
BEFORE INSERT ON crm_sales_cadence_enrollments
WHEN NEW.followup_evidence IS NOT NULL
BEGIN
 SELECT RAISE(ABORT,'SALES_CADENCE_SOURCE_FENCE') WHERE NOT EXISTS(SELECT 1 FROM crm_sales_cadence_followup_sources s
 WHERE s.tenant=NEW.tenant AND s.account_id=NEW.account_id
 AND (s.party_id IS NULL OR s.party_id=NEW.party_id)
 AND s.kind=json_extract(NEW.followup_evidence,'$.source.kind')
 AND s.source_id=CASE s.kind WHEN 'support_case' THEN json_extract(NEW.followup_evidence,'$.source.case_id')
 ELSE json_extract(NEW.followup_evidence,'$.source.playbook_id') END
 AND s.source_version=CASE s.kind WHEN 'support_case' THEN json_extract(NEW.followup_evidence,'$.source.case_version')
 ELSE json_extract(NEW.followup_evidence,'$.source.playbook_version') END
 AND s.snapshot_id=COALESCE(json_extract(NEW.followup_evidence,'$.source.snapshot_id'),'')
 AND s.original_request_id=json_extract(NEW.followup_evidence,'$.original_request_id')
 AND s.task_id IS json_extract(NEW.followup_evidence,'$.task_id')
 AND s.task_version IS json_extract(NEW.followup_evidence,'$.task_version')
 AND s.task_request_id IS json_extract(NEW.followup_evidence,'$.task_request_id'));
END;

-- An automated follow-up cannot substitute an unrelated Case or risk evaluation,
-- nor omit the source. Its existing immutable run and action pin the identity.
CREATE TRIGGER crm_sales_cadence_automation_followup_guard
BEFORE INSERT ON crm_sales_cadence_enrollments
WHEN NEW.actor_identity='service:crm-automation'
BEGIN
 SELECT RAISE(ABORT,'SALES_CADENCE_SOURCE_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind='enroll_cadence'
 AND (
  (a.source_case_id<>'' AND a.source_health_id=''
   AND json_extract(NEW.followup_evidence,'$.source.kind')='support_case'
   AND json_extract(NEW.followup_evidence,'$.source.case_id')=a.source_case_id
   AND json_extract(NEW.followup_evidence,'$.source.case_version')=a.source_version)
  OR (a.source_health_id<>'' AND a.source_case_id=''
   AND json_extract(NEW.followup_evidence,'$.source.kind')='risk_evaluation'
   AND json_extract(NEW.followup_evidence,'$.source.snapshot_id')=a.source_health_id
   AND json_extract(NEW.followup_evidence,'$.source.playbook_id')=json_extract(i.intent_json,'$.enroll_cadence.risk_playbook.playbook_id')
   AND json_extract(NEW.followup_evidence,'$.source.playbook_version')=json_extract(i.intent_json,'$.enroll_cadence.risk_playbook.playbook_version'))
  OR (a.source_case_id='' AND a.source_health_id='' AND NEW.followup_evidence IS NULL
   AND json_type(i.intent_json,'$.enroll_cadence.risk_playbook') IS NULL)
 ));
END;
