-- Shared original-owner receipt binding for the existing Automation graph.
-- No stored copy of receipts or additional execution owner. A matching key in
-- another owner's receipt table is not proof of this action. Sales stage
-- moves require the exact original resource/version and immutable move event.
-- The existing graph admission includes typed Sales stage and Cadence actions.
CREATE VIEW crm_activity_automation_owner_receipts AS
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 json_extract(r.state,'$.task_id') AS resource_id,
 json_extract(r.state,'$.version') AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.capability_version=2 AND i.action_kind IN ('create_task','update_task','schedule_reminder','complete_task')
 UNION ALL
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
 AND c.campaign_id IS NULL AND c.segment_id IS NULL;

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
   AND (i.action_kind IN ('advance_stage','enroll_cadence') OR EXISTS(SELECT 1 FROM crm_activity_task_records t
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
