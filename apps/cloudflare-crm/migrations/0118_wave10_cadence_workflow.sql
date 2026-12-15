-- P221: extend only the existing immutable action kind, preserve all rows,
-- rowids, child execution/admission/confirmation FKs and current guards.
PRAGMA defer_foreign_keys=ON;
CREATE TABLE crm_automation_intents_0118 AS SELECT rowid AS original_rowid,* FROM crm_activity_automation_action_intents;
DROP TABLE crm_activity_automation_action_intents;
CREATE TABLE crm_activity_automation_action_intents (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL CHECK(action_number BETWEEN 1 AND 16),
 action_kind TEXT NOT NULL CHECK(action_kind IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote')),
 -- create_task is permanently bound to the existing TaskService.CreateTask v2.
 -- A future incompatible capability must have a distinct binding, not reinterpret this one.
 capability_version INTEGER NOT NULL DEFAULT 2 CHECK(capability_version=2),
 effect_key TEXT NOT NULL,
 intent_json TEXT NOT NULL CHECK(json_valid(intent_json)),
 PRIMARY KEY(tenant,run_seq,action_number),
 UNIQUE(tenant,effect_key),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq)
);
INSERT INTO crm_activity_automation_action_intents(rowid,tenant,run_seq,action_number,action_kind,capability_version,effect_key,intent_json)
 SELECT original_rowid,tenant,run_seq,action_number,action_kind,capability_version,effect_key,intent_json FROM crm_automation_intents_0118;
DROP TABLE crm_automation_intents_0118;
CREATE TRIGGER crm_activity_automation_action_intent_guard
BEFORE INSERT ON crm_activity_automation_action_intents
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND a.condition_outcome='matched'
 AND ((a.omit_primary_task=0 AND NEW.action_number=1 AND NEW.action_kind='create_task' AND a.task_id=NEW.effect_key AND a.task_intent=NEW.intent_json)
 OR (CASE WHEN NEW.action_number>1 THEN
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id')=NEW.effect_key
 AND json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||']')=NEW.intent_json
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 AND NEW.action_kind=COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(NEW.action_number-2)||'].kind'),'create_task')) END)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_MISMATCH'); END;
CREATE TRIGGER crm_activity_automation_action_intent_immutable
BEFORE UPDATE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_intent_retained
BEFORE DELETE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_RETAINED'); END;
CREATE TRIGGER crm_activity_automation_action_execution_claim
AFTER INSERT ON crm_activity_automation_action_intents
BEGIN
 INSERT INTO crm_activity_automation_action_execution
 SELECT * FROM crm_activity_automation_action_execution_source
 WHERE tenant=NEW.tenant AND run_seq=NEW.run_seq AND action_number=NEW.action_number;
END;
CREATE TRIGGER crm_activity_automation_action_approval_claim
AFTER INSERT ON crm_activity_automation_action_intents WHEN NEW.action_number>1
BEGIN
 INSERT INTO crm_activity_automation_approval_gates(tenant,run_seq,action_number,mode,first_approver,second_approver,
 first_member_version,second_member_version,not_before_unix_millis,expires_at_unix_millis,join_any,escalation_slot,
 escalation_approver,escalation_member_version,escalation_due_unix_millis)
 SELECT tenant,run_seq,action_number,mode,first_approver,second_approver,
 first_member_version,second_member_version,not_before_unix_millis,expires_at_unix_millis,join_any,escalation_slot,
 escalation_approver,escalation_member_version,escalation_due_unix_millis
 FROM crm_activity_automation_action_approval_spec
 WHERE tenant=NEW.tenant AND run_seq=NEW.run_seq AND action_number=NEW.action_number;
END;
DROP TRIGGER crm_activity_automation_serial_rule_insert;
CREATE TRIGGER crm_activity_automation_serial_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE NEW.trigger_kind NOT IN ('interaction_created','deal_created','task_overdue')
 OR json_array_length(NEW.draft_actions_json) NOT BETWEEN 1 AND 15;
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_type(n.value,'$.key') IS NOT 'text' THEN 1
 WHEN json_extract(n.value,'$.key') IN ('','primary','source-task') THEN 1
 WHEN json_type(n.value,'$.subject') IS NOT 'text' THEN 1
 WHEN length(CAST(json_extract(n.value,'$.subject') AS BLOB))>240 THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND length(trim(json_extract(n.value,'$.subject')))=0) THEN 1
 WHEN (json_extract(n.value,'$.kind')='update_task' AND json_extract(n.value,'$.subject')=''
 AND json_extract(n.value,'$.description_patch') IS NULL AND json_extract(n.value,'$.priority') IS NULL
 AND json_extract(n.value,'$.assignee_email') IS NULL AND json_extract(n.value,'$.owner_team_id') IS NULL
 AND json_extract(n.value,'$.due_after_seconds') IS NULL AND COALESCE(json_extract(n.value,'$.clear_due'),0)=0) THEN 1
 WHEN (json_extract(n.value,'$.assignee_email') IS NOT NULL AND (
 json_type(n.value,'$.assignee_email')<>'text' OR length(json_extract(n.value,'$.assignee_email')) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.assignee_email') LIKE 'service:%'
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
 AND u.email=json_extract(n.value,'$.assignee_email') AND u.active=1 AND u.role IN ('admin','viewer'))))) THEN 1
 WHEN (json_extract(n.value,'$.owner_team_id') IS NOT NULL AND (
 json_type(n.value,'$.owner_team_id')<>'text' OR length(json_extract(n.value,'$.owner_team_id'))=0
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team t
 WHERE t.tenant=NEW.tenant AND t.id=json_extract(n.value,'$.owner_team_id'))))) THEN 1
 WHEN (json_type(n.value,'$.start_after_seconds') IS NOT NULL AND (
 json_type(n.value,'$.start_after_seconds')<>'integer'
 OR json_extract(n.value,'$.start_after_seconds') NOT BETWEEN 1 AND 31536000)) THEN 1
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 0
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task' AND (
 (json_extract(n.value,'$.target_action_key')='source-task' AND (
 (NEW.trigger_kind<>'task_overdue' AND NEW.is_task_assignment_changed<>1)
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-NEW.omit_primary_task
 OR (NEW.omit_primary_task=0 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value='primary'))
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p WHERE p.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value=json_extract(p.value,'$.key')))))
 OR (json_type(n.value,'$.existing_task') IS NULL AND COALESCE(json_extract(n.value,'$.target_action_key'),'primary')<>'source-task' AND (
 (NEW.omit_primary_task=1 AND json_extract(n.value,'$.target_action_key') IS NULL) OR
 (json_type(n.value,'$.target_action_key') IS NOT NULL AND (
 json_type(n.value,'$.target_action_key')<>'text' OR NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) c WHERE CAST(c.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND COALESCE(json_extract(c.value,'$.kind'),'create_task')='create_task'
 AND json_extract(c.value,'$.key')=json_extract(n.value,'$.target_action_key'))))
 OR NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value=COALESCE(
 (SELECT json_extract(p.value,'$.key') FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(p.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND json_type(p.value,'$.existing_task') IS NULL
 AND COALESCE(json_extract(p.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary')
 ORDER BY CAST(p.key AS INTEGER) DESC LIMIT 1),COALESCE(json_extract(n.value,'$.target_action_key'),'primary')))))
 OR CASE WHEN json_extract(n.value,'$.kind')='update_task'
 THEN json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 ELSE (json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.assignee_email') IS NOT NULL OR json_extract(n.value,'$.owner_team_id') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR CASE WHEN json_extract(n.value,'$.kind')='schedule_reminder'
 THEN COALESCE(json_extract(n.value,'$.reminder_after_seconds'),0)<=0
 ELSE json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL END) END
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.wait_for_completion'),0)=1 AND EXISTS(
 SELECT 1 FROM json_each(n.value,'$.depends_on') d JOIN json_each(NEW.draft_actions_json) p
 ON json_extract(p.value,'$.key')=d.value WHERE COALESCE(json_extract(p.value,'$.kind'),'create_task')<>'create_task')) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND json_type(n.value,'$.target_action_key') IS NOT NULL) THEN 1
 WHEN (json_type(n.value,'$.existing_task') IS NOT NULL AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 OR json_type(n.value,'$.target_action_key') IS NOT NULL
 OR json_type(n.value,'$.existing_task') IS NOT 'object'
 OR json_type(n.value,'$.existing_task.task_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.existing_task.task_id'))=0
 OR json_type(n.value,'$.existing_task.version') IS NOT 'integer'
 OR json_extract(n.value,'$.existing_task.version')<1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND json_extract(p.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id')
 AND json_extract(p.value,'$.existing_task.version') IS NOT json_extract(n.value,'$.existing_task.version'))
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)=(SELECT MAX(CAST(q.key AS INTEGER)) FROM json_each(NEW.draft_actions_json) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND json_extract(q.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id'))
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value=json_extract(p.value,'$.key'))))) THEN 1
 WHEN (json_type(n.value,'$.description_patch') IS NOT NULL AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'update_task'
 OR json_type(n.value,'$.description_patch')<>'text'
 OR length(CAST(json_extract(n.value,'$.description_patch') AS BLOB))>16384
 OR instr(json_extract(n.value,'$.description_patch'),char(0))>0)) THEN 1
 WHEN (json_type(n.value,'$.clear_due') IS NOT NULL AND (
 json_type(n.value,'$.clear_due') NOT IN ('true','false')
 OR (json_extract(n.value,'$.clear_due')=1 AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'update_task'
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL)))) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_type(n.value,'$.depends_on') IS NOT 'array' THEN 1
 WHEN (json_type(n.value,'$.wait_for_completion') IS NOT NULL AND (
 json_type(n.value,'$.wait_for_completion') NOT IN ('true','false')
 OR (json_extract(n.value,'$.wait_for_completion')=1 AND json_array_length(n.value,'$.depends_on')=0))) THEN 1
 WHEN (json_type(n.value,'$.completion_join_any') IS NOT NULL AND (
 json_type(n.value,'$.completion_join_any') NOT IN ('true','false')
 OR (json_extract(n.value,'$.completion_join_any')=1 AND (
 json_extract(n.value,'$.wait_for_completion') IS NOT 1 OR json_array_length(n.value,'$.depends_on')<2)))) THEN 1
 WHEN (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) k
 WHERE json_extract(k.value,'$.key')=json_extract(n.value,'$.key'))<>1 THEN 1
 WHEN EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d
 WHERE d.type<>'text' OR (d.value='primary' AND NEW.omit_primary_task=1) OR (d.value<>'primary' AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND json_extract(p.value,'$.key')=d.value))
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.depends_on') q WHERE q.value=d.value)<>1) THEN 1
 WHEN (json_extract(n.value,'$.priority') IS NOT NULL
 AND json_extract(n.value,'$.priority') NOT IN ('low','normal','high','urgent')) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN (json_extract(n.value,'$.approval_policy') IS NOT NULL AND (
 json_type(n.value,'$.approval_policy')<>'object'
 OR COALESCE(json_extract(n.value,'$.approval_policy.mode'),'') NOT IN ('single','serial','parallel')
 OR COALESCE(length(json_extract(n.value,'$.approval_policy.first_approver')),0) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.first_approver') LIKE 'service:%'
 OR json_type(n.value,'$.approval_policy.delay_seconds') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.expiry_seconds') IS NOT 'integer'
 OR json_extract(n.value,'$.approval_policy.delay_seconds')<0
 OR json_extract(n.value,'$.approval_policy.expiry_seconds') NOT BETWEEN 1 AND 2592000
 OR json_extract(n.value,'$.approval_policy.delay_seconds')>=json_extract(n.value,'$.approval_policy.expiry_seconds')
 OR COALESCE(json_type(n.value,'$.approval_policy.join_any'),'') NOT IN ('true','false')
 OR (json_extract(n.value,'$.approval_policy.join_any')=1 AND json_extract(n.value,'$.approval_policy.mode')<>'parallel')
 OR (json_extract(n.value,'$.approval_policy.mode')='single' AND json_extract(n.value,'$.approval_policy.second_approver') IS NOT '')
 OR (json_extract(n.value,'$.approval_policy.mode')<>'single' AND (
 COALESCE(length(json_extract(n.value,'$.approval_policy.second_approver')),0) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.second_approver') LIKE 'service:%'
 OR json_extract(n.value,'$.approval_policy.second_approver')=json_extract(n.value,'$.approval_policy.first_approver')))
 OR json_type(n.value,'$.approval_policy.escalation_slot') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.escalation_after_seconds') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.escalation_approver') IS NOT 'text'
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')=0 AND (
 json_extract(n.value,'$.approval_policy.escalation_approver')<>'' OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')<>0))
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')<>0 AND (
 json_extract(n.value,'$.approval_policy.escalation_slot') NOT IN (1,2)
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')=2 AND json_extract(n.value,'$.approval_policy.mode')='single')
 OR length(json_extract(n.value,'$.approval_policy.escalation_approver')) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.escalation_approver') LIKE 'service:%'
 OR json_extract(n.value,'$.approval_policy.escalation_approver') IN (json_extract(n.value,'$.approval_policy.first_approver'),json_extract(n.value,'$.approval_policy.second_approver'))
 OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')<1
 OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')>=json_extract(n.value,'$.approval_policy.expiry_seconds'))))) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN (json_extract(n.value,'$.retry_attempt_limit') IS NOT NULL
 AND (json_type(n.value,'$.retry_attempt_limit')<>'integer'
 OR json_extract(n.value,'$.retry_attempt_limit') NOT BETWEEN 1 AND 5)) THEN 1
 WHEN (json_extract(n.value,'$.retry_delay_seconds') IS NOT NULL
 AND (json_type(n.value,'$.retry_delay_seconds')<>'integer'
 OR json_extract(n.value,'$.retry_delay_seconds') NOT BETWEEN 1 AND 3600)) THEN 1
 WHEN (json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 AND (json_type(n.value,'$.reminder_after_seconds')<>'integer'
 OR json_extract(n.value,'$.reminder_after_seconds') NOT BETWEEN 0 AND 31536000)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND COALESCE(json_extract(n.value,'$.reminder_after_seconds'),NEW.reminder_after_seconds)>
 COALESCE(json_extract(n.value,'$.due_after_seconds'),min(NEW.due_after_seconds,COALESCE(
 (SELECT MIN(json_extract(c.value,'$.task_action.due_after_seconds')) FROM json_each(
 CASE WHEN json_valid(NEW.conditions_json) THEN NEW.conditions_json ELSE '{}' END,'$.any_of') c),
 NEW.due_after_seconds)))) THEN 1
 WHEN (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND ((COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND NEW.due_after_seconds<=0) OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000)) THEN 1
 ELSE 0 END=1);
END;
DROP TRIGGER crm_activity_automation_serial_rule_update;
CREATE TRIGGER crm_activity_automation_serial_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE NEW.trigger_kind NOT IN ('interaction_created','deal_created','task_overdue')
 OR json_array_length(NEW.draft_actions_json) NOT BETWEEN 1 AND 15;
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_type(n.value,'$.key') IS NOT 'text' THEN 1
 WHEN json_extract(n.value,'$.key') IN ('','primary','source-task') THEN 1
 WHEN json_type(n.value,'$.subject') IS NOT 'text' THEN 1
 WHEN length(CAST(json_extract(n.value,'$.subject') AS BLOB))>240 THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND length(trim(json_extract(n.value,'$.subject')))=0) THEN 1
 WHEN (json_extract(n.value,'$.kind')='update_task' AND json_extract(n.value,'$.subject')=''
 AND json_extract(n.value,'$.description_patch') IS NULL AND json_extract(n.value,'$.priority') IS NULL
 AND json_extract(n.value,'$.assignee_email') IS NULL AND json_extract(n.value,'$.owner_team_id') IS NULL
 AND json_extract(n.value,'$.due_after_seconds') IS NULL AND COALESCE(json_extract(n.value,'$.clear_due'),0)=0) THEN 1
 WHEN (json_extract(n.value,'$.assignee_email') IS NOT NULL AND (
 json_type(n.value,'$.assignee_email')<>'text' OR length(json_extract(n.value,'$.assignee_email')) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.assignee_email') LIKE 'service:%'
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
 AND u.email=json_extract(n.value,'$.assignee_email') AND u.active=1 AND u.role IN ('admin','viewer'))))) THEN 1
 WHEN (json_extract(n.value,'$.owner_team_id') IS NOT NULL AND (
 json_type(n.value,'$.owner_team_id')<>'text' OR length(json_extract(n.value,'$.owner_team_id'))=0
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team t
 WHERE t.tenant=NEW.tenant AND t.id=json_extract(n.value,'$.owner_team_id'))))) THEN 1
 WHEN (json_type(n.value,'$.start_after_seconds') IS NOT NULL AND (
 json_type(n.value,'$.start_after_seconds')<>'integer'
 OR json_extract(n.value,'$.start_after_seconds') NOT BETWEEN 1 AND 31536000)) THEN 1
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 0
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task' AND (
 (json_extract(n.value,'$.target_action_key')='source-task' AND (
 (NEW.trigger_kind<>'task_overdue' AND NEW.is_task_assignment_changed<>1)
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-NEW.omit_primary_task
 OR (NEW.omit_primary_task=0 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value='primary'))
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p WHERE p.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value=json_extract(p.value,'$.key')))))
 OR (json_type(n.value,'$.existing_task') IS NULL AND COALESCE(json_extract(n.value,'$.target_action_key'),'primary')<>'source-task' AND (
 (NEW.omit_primary_task=1 AND json_extract(n.value,'$.target_action_key') IS NULL) OR
 (json_type(n.value,'$.target_action_key') IS NOT NULL AND (
 json_type(n.value,'$.target_action_key')<>'text' OR NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) c WHERE CAST(c.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND COALESCE(json_extract(c.value,'$.kind'),'create_task')='create_task'
 AND json_extract(c.value,'$.key')=json_extract(n.value,'$.target_action_key'))))
 OR NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') x WHERE x.value=COALESCE(
 (SELECT json_extract(p.value,'$.key') FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(p.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND json_type(p.value,'$.existing_task') IS NULL
 AND COALESCE(json_extract(p.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary')
 ORDER BY CAST(p.key AS INTEGER) DESC LIMIT 1),COALESCE(json_extract(n.value,'$.target_action_key'),'primary')))))
 OR CASE WHEN json_extract(n.value,'$.kind')='update_task'
 THEN json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 ELSE (json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.assignee_email') IS NOT NULL OR json_extract(n.value,'$.owner_team_id') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR CASE WHEN json_extract(n.value,'$.kind')='schedule_reminder'
 THEN COALESCE(json_extract(n.value,'$.reminder_after_seconds'),0)<=0
 ELSE json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL END) END
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.wait_for_completion'),0)=1 AND EXISTS(
 SELECT 1 FROM json_each(n.value,'$.depends_on') d JOIN json_each(NEW.draft_actions_json) p
 ON json_extract(p.value,'$.key')=d.value WHERE COALESCE(json_extract(p.value,'$.kind'),'create_task')<>'create_task')) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND json_type(n.value,'$.target_action_key') IS NOT NULL) THEN 1
 WHEN (json_type(n.value,'$.existing_task') IS NOT NULL AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 OR json_type(n.value,'$.target_action_key') IS NOT NULL
 OR json_type(n.value,'$.existing_task') IS NOT 'object'
 OR json_type(n.value,'$.existing_task.task_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.existing_task.task_id'))=0
 OR json_type(n.value,'$.existing_task.version') IS NOT 'integer'
 OR json_extract(n.value,'$.existing_task.version')<1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND json_extract(p.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id')
 AND json_extract(p.value,'$.existing_task.version') IS NOT json_extract(n.value,'$.existing_task.version'))
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)=(SELECT MAX(CAST(q.key AS INTEGER)) FROM json_each(NEW.draft_actions_json) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND json_extract(q.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id'))
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value=json_extract(p.value,'$.key'))))) THEN 1
 WHEN (json_type(n.value,'$.description_patch') IS NOT NULL AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'update_task'
 OR json_type(n.value,'$.description_patch')<>'text'
 OR length(CAST(json_extract(n.value,'$.description_patch') AS BLOB))>16384
 OR instr(json_extract(n.value,'$.description_patch'),char(0))>0)) THEN 1
 WHEN (json_type(n.value,'$.clear_due') IS NOT NULL AND (
 json_type(n.value,'$.clear_due') NOT IN ('true','false')
 OR (json_extract(n.value,'$.clear_due')=1 AND (
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'update_task'
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL)))) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_type(n.value,'$.depends_on') IS NOT 'array' THEN 1
 WHEN (json_type(n.value,'$.wait_for_completion') IS NOT NULL AND (
 json_type(n.value,'$.wait_for_completion') NOT IN ('true','false')
 OR (json_extract(n.value,'$.wait_for_completion')=1 AND json_array_length(n.value,'$.depends_on')=0))) THEN 1
 WHEN (json_type(n.value,'$.completion_join_any') IS NOT NULL AND (
 json_type(n.value,'$.completion_join_any') NOT IN ('true','false')
 OR (json_extract(n.value,'$.completion_join_any')=1 AND (
 json_extract(n.value,'$.wait_for_completion') IS NOT 1 OR json_array_length(n.value,'$.depends_on')<2)))) THEN 1
 WHEN (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) k
 WHERE json_extract(k.value,'$.key')=json_extract(n.value,'$.key'))<>1 THEN 1
 WHEN EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d
 WHERE d.type<>'text' OR (d.value='primary' AND NEW.omit_primary_task=1) OR (d.value<>'primary' AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND json_extract(p.value,'$.key')=d.value))
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.depends_on') q WHERE q.value=d.value)<>1) THEN 1
 WHEN (json_extract(n.value,'$.priority') IS NOT NULL
 AND json_extract(n.value,'$.priority') NOT IN ('low','normal','high','urgent')) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN (json_extract(n.value,'$.approval_policy') IS NOT NULL AND (
 json_type(n.value,'$.approval_policy')<>'object'
 OR COALESCE(json_extract(n.value,'$.approval_policy.mode'),'') NOT IN ('single','serial','parallel')
 OR COALESCE(length(json_extract(n.value,'$.approval_policy.first_approver')),0) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.first_approver') LIKE 'service:%'
 OR json_type(n.value,'$.approval_policy.delay_seconds') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.expiry_seconds') IS NOT 'integer'
 OR json_extract(n.value,'$.approval_policy.delay_seconds')<0
 OR json_extract(n.value,'$.approval_policy.expiry_seconds') NOT BETWEEN 1 AND 2592000
 OR json_extract(n.value,'$.approval_policy.delay_seconds')>=json_extract(n.value,'$.approval_policy.expiry_seconds')
 OR COALESCE(json_type(n.value,'$.approval_policy.join_any'),'') NOT IN ('true','false')
 OR (json_extract(n.value,'$.approval_policy.join_any')=1 AND json_extract(n.value,'$.approval_policy.mode')<>'parallel')
 OR (json_extract(n.value,'$.approval_policy.mode')='single' AND json_extract(n.value,'$.approval_policy.second_approver') IS NOT '')
 OR (json_extract(n.value,'$.approval_policy.mode')<>'single' AND (
 COALESCE(length(json_extract(n.value,'$.approval_policy.second_approver')),0) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.second_approver') LIKE 'service:%'
 OR json_extract(n.value,'$.approval_policy.second_approver')=json_extract(n.value,'$.approval_policy.first_approver')))
 OR json_type(n.value,'$.approval_policy.escalation_slot') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.escalation_after_seconds') IS NOT 'integer'
 OR json_type(n.value,'$.approval_policy.escalation_approver') IS NOT 'text'
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')=0 AND (
 json_extract(n.value,'$.approval_policy.escalation_approver')<>'' OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')<>0))
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')<>0 AND (
 json_extract(n.value,'$.approval_policy.escalation_slot') NOT IN (1,2)
 OR (json_extract(n.value,'$.approval_policy.escalation_slot')=2 AND json_extract(n.value,'$.approval_policy.mode')='single')
 OR length(json_extract(n.value,'$.approval_policy.escalation_approver')) NOT BETWEEN 3 AND 254
 OR json_extract(n.value,'$.approval_policy.escalation_approver') LIKE 'service:%'
 OR json_extract(n.value,'$.approval_policy.escalation_approver') IN (json_extract(n.value,'$.approval_policy.first_approver'),json_extract(n.value,'$.approval_policy.second_approver'))
 OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')<1
 OR json_extract(n.value,'$.approval_policy.escalation_after_seconds')>=json_extract(n.value,'$.approval_policy.expiry_seconds'))))) THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN (json_extract(n.value,'$.retry_attempt_limit') IS NOT NULL
 AND (json_type(n.value,'$.retry_attempt_limit')<>'integer'
 OR json_extract(n.value,'$.retry_attempt_limit') NOT BETWEEN 1 AND 5)) THEN 1
 WHEN (json_extract(n.value,'$.retry_delay_seconds') IS NOT NULL
 AND (json_type(n.value,'$.retry_delay_seconds')<>'integer'
 OR json_extract(n.value,'$.retry_delay_seconds') NOT BETWEEN 1 AND 3600)) THEN 1
 WHEN (json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 AND (json_type(n.value,'$.reminder_after_seconds')<>'integer'
 OR json_extract(n.value,'$.reminder_after_seconds') NOT BETWEEN 0 AND 31536000)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND COALESCE(json_extract(n.value,'$.reminder_after_seconds'),NEW.reminder_after_seconds)>
 COALESCE(json_extract(n.value,'$.due_after_seconds'),min(NEW.due_after_seconds,COALESCE(
 (SELECT MIN(json_extract(c.value,'$.task_action.due_after_seconds')) FROM json_each(
 CASE WHEN json_valid(NEW.conditions_json) THEN NEW.conditions_json ELSE '{}' END,'$.any_of') c),
 NEW.due_after_seconds)))) THEN 1
 WHEN (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND ((COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND NEW.due_after_seconds<=0) OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000)) THEN 1
 ELSE 0 END=1);
END;
DROP TRIGGER crm_activity_automation_graph_claim_resource_guard;
CREATE TRIGGER crm_activity_automation_graph_claim_resource_guard
BEFORE INSERT ON crm_activity_automation_runs
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID')
 WHERE json_array_length(NEW.graph_task_intents_json)>0 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_array_length(NULLIF(json_extract(v.state,'$.draft_actions_json'),''))
 =json_array_length(NEW.graph_task_intents_json)
 AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.graph_task_intents_json) i
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.key
 LEFT JOIN json_each(NEW.graph_task_intents_json) root ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND root.key=(SELECT c.key FROM json_each(json_extract(v.state,'$.draft_actions_json')) c
 WHERE CAST(c.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(c.value,'$.kind'),'create_task')='create_task'
 AND json_extract(c.value,'$.key')=json_extract(n.value,'$.target_action_key'))
 LEFT JOIN json_each(NEW.graph_task_intents_json) p ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND CAST(p.key AS INTEGER)=(SELECT MAX(CAST(q.key AS INTEGER))
 FROM json_each(json_extract(v.state,'$.draft_actions_json')) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(q.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND CASE WHEN json_type(n.value,'$.existing_task') IS NOT NULL THEN
 json_extract(q.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id')
 ELSE json_type(q.value,'$.existing_task') IS NULL AND COALESCE(json_extract(q.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary') END)
 LEFT JOIN crm_activity_task_records src ON json_extract(n.value,'$.target_action_key')='source-task'
 AND src.tenant=NEW.tenant AND src.id=NEW.source_overdue_task_id AND src.version=NEW.source_version
 AND src.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_automation_task_assignment_events assignment_event
 ON json_extract(n.value,'$.target_action_key')='source-task'
 AND assignment_event.tenant=NEW.tenant AND assignment_event.task_id=NEW.source_task_assignment_id
 AND assignment_event.version=NEW.source_version AND assignment_event.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts assignment_receipt ON assignment_receipt.tenant=assignment_event.tenant
 AND assignment_receipt.rowid=assignment_event.event_rowid
 LEFT JOIN crm_activity_task_records selected_record ON selected_record.tenant=NEW.tenant
 AND selected_record.id=json_extract(n.value,'$.existing_task.task_id')
 AND selected_record.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts selected_receipt ON selected_receipt.tenant=selected_record.tenant
 AND json_extract(selected_receipt.state,'$.task_id')=selected_record.id
 AND json_extract(selected_receipt.state,'$.version')=json_extract(n.value,'$.existing_task.version')

 WHERE CASE
 WHEN json_type(i.value,'$.id') IS NOT 'text' THEN 1
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 0
 WHEN (json_type(n.value,'$.existing_task') IS NOT NULL AND (
 selected_receipt.rowid IS NULL OR json_extract(i.value,'$.resource_id') IS NOT selected_record.id
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(n.value,'$.existing_task.version')+(SELECT COUNT(*) FROM json_each(json_extract(v.state,'$.draft_actions_json')) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER)
 AND json_extract(q.value,'$.existing_task.task_id')=selected_record.id)
 OR (selected_record.id IN (NEW.source_overdue_task_id,NEW.source_task_assignment_id) AND EXISTS(
 SELECT 1 FROM json_each(json_extract(v.state,'$.draft_actions_json')) q WHERE json_extract(q.value,'$.target_action_key')='source-task')))) THEN 1
 WHEN (json_extract(n.value,'$.target_action_key')='source-task' AND (
 NOT ((NEW.source_type='task_overdue' AND src.id IS NOT NULL)
 OR (NEW.source_type='deal_created' AND NEW.source_task_assignment_id<>'' AND assignment_receipt.rowid IS NOT NULL))
 OR json_extract(i.value,'$.resource_id') IS NOT COALESCE(src.id,assignment_event.task_id)
 OR json_extract(i.value,'$.expected_resource_version') IS NOT NEW.source_version)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task' AND json_type(n.value,'$.existing_task') IS NULL AND COALESCE(json_extract(n.value,'$.target_action_key'),'primary')<>'source-task' AND (
 (json_extract(n.value,'$.target_action_key') IS NOT NULL AND root.key IS NULL)
 OR json_extract(i.value,'$.resource_id') IS NOT COALESCE(json_extract(root.value,'$.id'),NEW.task_id)
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 1+(SELECT COUNT(*)
 FROM json_each(json_extract(v.state,'$.draft_actions_json')) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(q.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND json_type(q.value,'$.existing_task') IS NULL
 AND COALESCE(json_extract(q.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary')))) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 AND (json_type(i.value,'$.resource_id') IS NOT NULL OR json_type(i.value,'$.expected_resource_version') IS NOT NULL)) THEN 1
 WHEN json_extract(i.value,'$.id') IN ('',NEW.task_id) THEN 1
 WHEN (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j
 WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1 THEN 1
 ELSE 0 END=1));
END;
DROP TRIGGER crm_activity_automation_graph_claim_content_guard;
CREATE TRIGGER crm_activity_automation_graph_claim_content_guard
BEFORE INSERT ON crm_activity_automation_runs
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID')
 WHERE json_array_length(NEW.graph_task_intents_json)>0 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_array_length(NULLIF(json_extract(v.state,'$.draft_actions_json'),''))
 =json_array_length(NEW.graph_task_intents_json)
 AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.graph_task_intents_json) i
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.key
 LEFT JOIN json_each(NEW.graph_task_intents_json) root ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND root.key=(SELECT c.key FROM json_each(json_extract(v.state,'$.draft_actions_json')) c
 WHERE CAST(c.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(c.value,'$.kind'),'create_task')='create_task'
 AND json_extract(c.value,'$.key')=json_extract(n.value,'$.target_action_key'))
 LEFT JOIN json_each(NEW.graph_task_intents_json) p ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND CAST(p.key AS INTEGER)=(SELECT MAX(CAST(q.key AS INTEGER))
 FROM json_each(json_extract(v.state,'$.draft_actions_json')) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(q.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND CASE WHEN json_type(n.value,'$.existing_task') IS NOT NULL THEN
 json_extract(q.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id')
 ELSE json_type(q.value,'$.existing_task') IS NULL AND COALESCE(json_extract(q.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary') END)
 LEFT JOIN crm_activity_task_records src ON json_extract(n.value,'$.target_action_key')='source-task'
 AND src.tenant=NEW.tenant AND src.id=NEW.source_overdue_task_id AND src.version=NEW.source_version
 AND src.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_automation_task_assignment_events assignment_event
 ON json_extract(n.value,'$.target_action_key')='source-task'
 AND assignment_event.tenant=NEW.tenant AND assignment_event.task_id=NEW.source_task_assignment_id
 AND assignment_event.version=NEW.source_version AND assignment_event.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts assignment_receipt ON assignment_receipt.tenant=assignment_event.tenant
 AND assignment_receipt.rowid=assignment_event.event_rowid
 LEFT JOIN crm_activity_task_records selected_record ON selected_record.tenant=NEW.tenant
 AND selected_record.id=json_extract(n.value,'$.existing_task.task_id')
 AND selected_record.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts selected_receipt ON selected_receipt.tenant=selected_record.tenant
 AND json_extract(selected_receipt.state,'$.task_id')=selected_record.id
 AND json_extract(selected_receipt.state,'$.version')=json_extract(n.value,'$.existing_task.version')

 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 0
 WHEN json_extract(i.value,'$.subject') IS NOT CASE
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task' AND json_extract(n.value,'$.subject')=''
 THEN json_extract(CASE WHEN p.value IS NOT NULL THEN p.value
 WHEN src.id IS NOT NULL OR assignment_receipt.rowid IS NOT NULL OR selected_receipt.rowid IS NOT NULL THEN json_object(
 'subject',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.subject'),'priority',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.priority'),
 'description',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.description'),
 'assignee_email',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.actor_id'),'owner_team_id',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.team_id'))
 ELSE COALESCE(p.value,root.value,NEW.task_intent) END,'$.subject') ELSE json_extract(n.value,'$.subject') END THEN 1
 WHEN json_extract(i.value,'$.priority') IS NOT COALESCE(json_extract(n.value,'$.priority'),json_extract(CASE WHEN p.value IS NOT NULL THEN p.value
 WHEN src.id IS NOT NULL OR assignment_receipt.rowid IS NOT NULL OR selected_receipt.rowid IS NOT NULL THEN json_object(
 'subject',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.subject'),'priority',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.priority'),
 'description',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.description'),
 'assignee_email',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.actor_id'),'owner_team_id',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.team_id'))
 ELSE COALESCE(p.value,root.value,NEW.task_intent) END,'$.priority')) THEN 1
 WHEN json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id') THEN 1
 WHEN json_extract(i.value,'$.deal_id') IS NOT json_extract(NEW.task_intent,'$.deal_id') THEN 1
 ELSE 0 END=1));
END;
DROP TRIGGER crm_activity_automation_graph_claim_owner_guard;
CREATE TRIGGER crm_activity_automation_graph_claim_owner_guard
BEFORE INSERT ON crm_activity_automation_runs
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID')
 WHERE json_array_length(NEW.graph_task_intents_json)>0 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_array_length(NULLIF(json_extract(v.state,'$.draft_actions_json'),''))
 =json_array_length(NEW.graph_task_intents_json)
 AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.graph_task_intents_json) i
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.key
 LEFT JOIN json_each(NEW.graph_task_intents_json) root ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND root.key=(SELECT c.key FROM json_each(json_extract(v.state,'$.draft_actions_json')) c
 WHERE CAST(c.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(c.value,'$.kind'),'create_task')='create_task'
 AND json_extract(c.value,'$.key')=json_extract(n.value,'$.target_action_key'))
 LEFT JOIN json_each(NEW.graph_task_intents_json) p ON COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_task'
 AND CAST(p.key AS INTEGER)=(SELECT MAX(CAST(q.key AS INTEGER))
 FROM json_each(json_extract(v.state,'$.draft_actions_json')) q
 WHERE CAST(q.key AS INTEGER)<CAST(n.key AS INTEGER) AND COALESCE(json_extract(q.value,'$.kind'),'create_task') IN ('update_task','schedule_reminder','complete_task')
 AND CASE WHEN json_type(n.value,'$.existing_task') IS NOT NULL THEN
 json_extract(q.value,'$.existing_task.task_id')=json_extract(n.value,'$.existing_task.task_id')
 ELSE json_type(q.value,'$.existing_task') IS NULL AND COALESCE(json_extract(q.value,'$.target_action_key'),'primary')=COALESCE(json_extract(n.value,'$.target_action_key'),'primary') END)
 LEFT JOIN crm_activity_task_records src ON json_extract(n.value,'$.target_action_key')='source-task'
 AND src.tenant=NEW.tenant AND src.id=NEW.source_overdue_task_id AND src.version=NEW.source_version
 AND src.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_automation_task_assignment_events assignment_event
 ON json_extract(n.value,'$.target_action_key')='source-task'
 AND assignment_event.tenant=NEW.tenant AND assignment_event.task_id=NEW.source_task_assignment_id
 AND assignment_event.version=NEW.source_version AND assignment_event.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts assignment_receipt ON assignment_receipt.tenant=assignment_event.tenant
 AND assignment_receipt.rowid=assignment_event.event_rowid
 LEFT JOIN crm_activity_task_records selected_record ON selected_record.tenant=NEW.tenant
 AND selected_record.id=json_extract(n.value,'$.existing_task.task_id')
 AND selected_record.account_id=json_extract(NEW.task_intent,'$.account_id')
 LEFT JOIN crm_activity_task_receipts selected_receipt ON selected_receipt.tenant=selected_record.tenant
 AND json_extract(selected_receipt.state,'$.task_id')=selected_record.id
 AND json_extract(selected_receipt.state,'$.version')=json_extract(n.value,'$.existing_task.version')

 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') THEN 0
 WHEN json_extract(i.value,'$.assignee_email') IS NOT CASE
 WHEN json_extract(n.value,'$.owner_team_id') IS NOT NULL THEN NULL
 ELSE COALESCE(json_extract(n.value,'$.assignee_email'),json_extract(CASE WHEN p.value IS NOT NULL THEN p.value
 WHEN src.id IS NOT NULL OR assignment_receipt.rowid IS NOT NULL OR selected_receipt.rowid IS NOT NULL THEN json_object(
 'subject',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.subject'),'priority',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.priority'),
 'description',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.description'),
 'assignee_email',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.actor_id'),'owner_team_id',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.team_id'))
 ELSE COALESCE(p.value,root.value,NEW.task_intent) END,'$.assignee_email')) END THEN 1
 WHEN json_extract(i.value,'$.owner_team_id') IS NOT CASE
 WHEN json_extract(n.value,'$.assignee_email') IS NOT NULL THEN NULL
 ELSE COALESCE(json_extract(n.value,'$.owner_team_id'),json_extract(CASE WHEN p.value IS NOT NULL THEN p.value
 WHEN src.id IS NOT NULL OR assignment_receipt.rowid IS NOT NULL OR selected_receipt.rowid IS NOT NULL THEN json_object(
 'subject',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.subject'),'priority',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.priority'),
 'description',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.description'),
 'assignee_email',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.actor_id'),'owner_team_id',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.team_id'))
 ELSE COALESCE(p.value,root.value,NEW.task_intent) END,'$.owner_team_id')) END THEN 1
 WHEN json_extract(i.value,'$.description') IS NOT CASE
 WHEN json_type(n.value,'$.description_patch')='text' THEN NULLIF(json_extract(n.value,'$.description_patch'),'')
 ELSE json_extract(CASE WHEN p.value IS NOT NULL THEN p.value
 WHEN src.id IS NOT NULL OR assignment_receipt.rowid IS NOT NULL OR selected_receipt.rowid IS NOT NULL THEN json_object(
 'subject',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.subject'),'priority',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.priority'),
 'description',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.description'),
 'assignee_email',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.actor_id'),'owner_team_id',json_extract(COALESCE(src.state,assignment_receipt.state,selected_receipt.state),'$.owner.team_id'))
 ELSE COALESCE(p.value,root.value,NEW.task_intent) END,'$.description') END THEN 1
 ELSE 0 END=1));
END;
DROP TRIGGER crm_activity_automation_task_update_key_guard;
CREATE TRIGGER crm_activity_automation_task_update_key_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.action_kind IN ('update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') AND i.effect_key=NEW.idem_key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE'); END;
DROP VIEW crm_sales_automation_owner_receipts;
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
 AND d.actor=e.actor AND d.decision='approve')
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,e.command_digest AS digest,e.state,e.request_id AS original_request_id,
 e.enrollment_id AS resource_id,e.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_sales_cadence_enrollment_events e ON e.tenant=i.tenant AND e.idem_key=i.effect_key
 JOIN crm_sales_cadence_enrollment_events p ON p.tenant=e.tenant AND p.enrollment_id=e.enrollment_id AND p.version=e.version-1
 JOIN crm_sales_cadence_enrollments c ON c.tenant=e.tenant AND c.id=e.enrollment_id
 WHERE i.capability_version=2 AND i.action_kind='change_cadence'
 AND e.actor_identity='service:crm-automation'
 AND e.enrollment_id=json_extract(i.intent_json,'$.resource_id')
 AND e.version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND c.account_id=json_extract(i.intent_json,'$.account_id')
 AND json_remove(e.state,'$.version','$.state')=json_remove(p.state,'$.version','$.state')
 AND e.assignee_identity=p.assignee_identity AND e.assignee_version=p.assignee_version
 AND e.last_task_id IS p.last_task_id AND e.last_task_request_id IS p.last_task_request_id
 AND ((json_extract(i.intent_json,'$.change_cadence.command')='pause' AND p.status='active' AND e.status='paused')
 OR (json_extract(i.intent_json,'$.change_cadence.command')='resume' AND p.status='paused' AND e.status='active')
 OR (json_extract(i.intent_json,'$.change_cadence.command')='cancel' AND p.status IN ('active','paused','claimed','unknown') AND e.status='stopped' AND e.outcome_code='CANCELLED' AND json_extract(e.state,'$.state.stopped.reason')='cancelled'))
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.request_id=e.request_id AND d.actor=e.actor_identity);
DROP TRIGGER crm_sales_cadence_enrollment_guard;
CREATE TRIGGER crm_sales_cadence_enrollment_guard BEFORE UPDATE ON crm_sales_cadence_enrollments WHEN NEW.version<>OLD.version BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.cadence_id<>OLD.cadence_id OR NEW.cadence_version<>OLD.cadence_version
 OR NEW.account_id<>OLD.account_id OR NEW.party_id<>OLD.party_id OR NEW.contact_point_id<>OLD.contact_point_id
 OR NEW.campaign_id IS NOT OLD.campaign_id OR NEW.campaign_version IS NOT OLD.campaign_version
 OR NEW.segment_id IS NOT OLD.segment_id OR NEW.segment_version IS NOT OLD.segment_version
 OR NEW.followup_evidence IS NOT OLD.followup_evidence OR NEW.deal_id IS NOT OLD.deal_id OR NEW.publisher_identity<>OLD.publisher_identity OR NEW.publisher_version<>OLD.publisher_version
 OR NEW.timezone<>OLD.timezone OR NEW.started_at<>OLD.started_at OR NEW.version<>OLD.version+1
 OR OLD.status IN ('completed','stopped')
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.enrollment_id') IS NOT NEW.id
 OR json_extract(NEW.state,'$.definition') IS NOT json_extract(OLD.state,'$.definition')
 OR json_extract(NEW.state,'$.party_id') IS NOT NEW.party_id
 OR json_extract(NEW.state,'$.contact_point_id') IS NOT NEW.contact_point_id
 OR json_extract(NEW.state,'$.owner.actor') IS NOT NEW.assignee_identity
 OR (json_extract(NEW.state,'$.assessment') IS NOT json_extract(OLD.state,'$.assessment') AND NOT (
   NEW.actor_identity<>'service:crm-automation' AND OLD.status IN ('active','paused') AND NEW.status=OLD.status
   AND NEW.outcome_code='ASSESSMENT_RECORDED' AND NEW.assignee_identity=OLD.assignee_identity
   AND NEW.assignee_version=OLD.assignee_version
   AND json_type(NEW.state,'$.assessment.score')='integer' AND json_extract(NEW.state,'$.assessment.score') BETWEEN 0 AND 100
   AND json_type(NEW.state,'$.assessment.reason')='text' AND length(trim(json_extract(NEW.state,'$.assessment.reason'))) BETWEEN 1 AND 240))
 OR (NEW.actor_identity<>'service:crm-automation' AND ((OLD.status NOT IN ('active','paused') AND NOT (
   OLD.status IN ('claimed','unknown') AND NEW.status='stopped' AND NEW.outcome_code='CANCELLED'
   AND NEW.assignee_identity=OLD.assignee_identity AND NEW.assignee_version=OLD.assignee_version
   AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e WHERE e.tenant=OLD.tenant AND e.intent_id=OLD.operation_key)))
   OR NEW.status NOT IN ('active','paused','stopped')
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignee_identity AND u.active=1 AND u.version=NEW.assignee_version AND u.email NOT LIKE 'service:%')
   OR json_extract(NEW.state,'$.step') IS NOT json_extract(OLD.state,'$.step')))
 OR (NEW.actor_identity='service:crm-automation' AND (NEW.assignee_identity<>OLD.assignee_identity OR NEW.assignee_version<>OLD.assignee_version
   OR (OLD.status='paused' AND NEW.status<>'stopped' AND NOT (NEW.status='active' AND EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind='change_cadence' AND i.request_id=NEW.request_id AND json_extract(i.intent_json,'$.change_cadence.command')='resume')))
   OR (NEW.status='claimed' AND (OLD.status<>'active' OR NOT EXISTS(SELECT 1 FROM crm_sales_cadence_safety s WHERE s.tenant=NEW.tenant AND s.id=NEW.id AND s.allowed=1)))))
 OR (NEW.last_task_request_id IS NOT OLD.last_task_request_id AND NEW.last_task_id IS OLD.last_task_id)
 OR (NEW.last_task_id IS NOT OLD.last_task_id AND (OLD.status NOT IN ('claimed','unknown') OR NOT EXISTS(
  SELECT 1 FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id
   JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id
  WHERE i.tenant=OLD.tenant AND i.id=OLD.operation_key AND i.cadence_enrollment_id=OLD.id AND i.state='completed'
   AND e.task_id=NEW.last_task_id AND e.task_request_id=NEW.last_task_request_id)))
 OR (OLD.status IN ('claimed','unknown') AND NEW.status IN ('active','completed')
  AND NEW.last_task_id IS OLD.last_task_id)
 THEN RAISE(ABORT,'SALES_CADENCE_ENROLLMENT_TRANSITION_FENCE') END;
END;

-- Rule publication and immutable intent must bind the exact existing enrollment.
CREATE TRIGGER crm_activity_automation_change_cadence_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CHANGE_CADENCE_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'change_cadence' AND json_type(n.value,'$.change_cadence') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='change_cadence' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.change_cadence') IS NOT 'object'
 OR json_extract(n.value,'$.change_cadence.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.change_cadence.enrollment_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.change_cadence.enrollment_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='change_cadence'
 AND json_extract(d.value,'$.change_cadence.enrollment_id')=json_extract(n.value,'$.change_cadence.enrollment_id'))<>1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.change_cadence.enrollment_version') IS NOT 'integer'
 OR json_extract(n.value,'$.change_cadence.enrollment_version')<1
 OR json_extract(n.value,'$.change_cadence.enrollment_version')>=9223372036854775807
 OR COALESCE(json_extract(n.value,'$.change_cadence.command'),'') NOT IN ('pause','resume','cancel')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_sales_cadence_enrollments c
 WHERE c.tenant=NEW.tenant AND c.id=json_extract(n.value,'$.change_cadence.enrollment_id')
 AND c.account_id=NEW.schedule_account_id AND c.version=json_extract(n.value,'$.change_cadence.enrollment_version'))))));
END;
CREATE TRIGGER crm_activity_automation_change_cadence_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CHANGE_CADENCE_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'change_cadence' AND json_type(n.value,'$.change_cadence') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='change_cadence' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.change_cadence') IS NOT 'object'
 OR json_extract(n.value,'$.change_cadence.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.change_cadence.enrollment_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.change_cadence.enrollment_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='change_cadence'
 AND json_extract(d.value,'$.change_cadence.enrollment_id')=json_extract(n.value,'$.change_cadence.enrollment_id'))<>1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.change_cadence.enrollment_version') IS NOT 'integer'
 OR json_extract(n.value,'$.change_cadence.enrollment_version')<1
 OR json_extract(n.value,'$.change_cadence.enrollment_version')>=9223372036854775807
 OR COALESCE(json_extract(n.value,'$.change_cadence.command'),'') NOT IN ('pause','resume','cancel')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_sales_cadence_enrollments c
 WHERE c.tenant=NEW.tenant AND c.id=json_extract(n.value,'$.change_cadence.enrollment_id')
 AND c.account_id=NEW.schedule_account_id AND c.version=json_extract(n.value,'$.change_cadence.enrollment_version'))))));
END;
-- Typed action objects have identical fields but may have different JSON key order
-- after Rust struct and Value serialization. Compare exact ordered key/type/value
-- tuples, including multiplicity, instead of object text. The admitted fields are flat.
CREATE TRIGGER crm_activity_automation_change_cadence_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CHANGE_CADENCE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='change_cadence' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id,json_extract(i.value,'$.resource_id'))
 OR json_type(i.value,'$.change_cadence') IS NOT 'object'
 OR json_type(n.value,'$.change_cadence') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.change_cadence') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.change_cadence') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(n.value,'$.change_cadence.enrollment_id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(n.value,'$.change_cadence.enrollment_version')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.change_cadence.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'ChangeCadenceEnrollment'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

CREATE TRIGGER crm_activity_automation_create_document_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_document' AND json_type(n.value,'$.create_document') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='create_document' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.create_document') IS NOT 'object'
 OR json_extract(n.value,'$.create_document.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.create_document.source_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_document.source_id')))=0
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.create_document.source_version') IS NOT 'integer'
 OR json_extract(n.value,'$.create_document.source_version')<1
 OR json_extract(n.value,'$.create_document.source_version')>=9223372036854775807
 OR json_type(n.value,'$.create_document.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_document.template_id')))=0
 OR json_type(n.value,'$.create_document.template_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.create_document.template_revision')<1
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_document_templates t
 JOIN crm_document_current_sources c ON c.tenant=t.tenant
 AND c.source_kind=CASE t.kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' WHEN 'contract_addendum' THEN 'contract' ELSE 'order' END
 WHERE t.tenant=NEW.tenant AND t.template_id=json_extract(n.value,'$.create_document.template_id')
 AND t.revision=json_extract(n.value,'$.create_document.template_revision')
 AND COALESCE(json_extract(t.state,'$.archived'),0)=0
 AND COALESCE((SELECT json_extract(latest.state,'$.archived') FROM crm_document_templates latest
 WHERE latest.tenant=t.tenant AND latest.template_id=t.template_id ORDER BY latest.revision DESC LIMIT 1),0)=0
 AND c.source_id=json_extract(n.value,'$.create_document.source_id')
 AND c.source_version=json_extract(n.value,'$.create_document.source_version') AND c.account_id=NEW.schedule_account_id)))));
END;
CREATE TRIGGER crm_activity_automation_create_document_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_document' AND json_type(n.value,'$.create_document') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='create_document' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.create_document') IS NOT 'object'
 OR json_extract(n.value,'$.create_document.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.create_document.source_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_document.source_id')))=0
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.create_document.source_version') IS NOT 'integer'
 OR json_extract(n.value,'$.create_document.source_version')<1
 OR json_extract(n.value,'$.create_document.source_version')>=9223372036854775807
 OR json_type(n.value,'$.create_document.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_document.template_id')))=0
 OR json_type(n.value,'$.create_document.template_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.create_document.template_revision')<1
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_document_templates t
 JOIN crm_document_current_sources c ON c.tenant=t.tenant
 AND c.source_kind=CASE t.kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' WHEN 'contract_addendum' THEN 'contract' ELSE 'order' END
 WHERE t.tenant=NEW.tenant AND t.template_id=json_extract(n.value,'$.create_document.template_id')
 AND t.revision=json_extract(n.value,'$.create_document.template_revision')
 AND COALESCE(json_extract(t.state,'$.archived'),0)=0
 AND COALESCE((SELECT json_extract(latest.state,'$.archived') FROM crm_document_templates latest
 WHERE latest.tenant=t.tenant AND latest.template_id=t.template_id ORDER BY latest.revision DESC LIMIT 1),0)=0
 AND c.source_id=json_extract(n.value,'$.create_document.source_id')
 AND c.source_version=json_extract(n.value,'$.create_document.source_version') AND c.account_id=NEW.schedule_account_id)))));
END;
CREATE TRIGGER crm_activity_automation_create_document_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='create_document' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_type(i.value,'$.create_document') IS NOT 'object'
 OR json_type(n.value,'$.create_document') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.create_document') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.create_document') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.create_document.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'CreateDocument'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

CREATE TRIGGER crm_activity_automation_change_document_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_CHANGE_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('issue_document','cancel_document_draft','void_document') AND json_type(n.value,'$.change_document') IS NOT NULL)
 OR (json_extract(n.value,'$.kind') IN ('issue_document','cancel_document_draft','void_document') AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.change_document') IS NOT 'object'
 OR json_extract(n.value,'$.change_document.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.change_document.document_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.change_document.document_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind') IN ('issue_document','cancel_document_draft','void_document')
 AND json_extract(d.value,'$.change_document.document_id')=json_extract(n.value,'$.change_document.document_id'))<>1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.change_document.document_version') IS NOT 'integer'
 OR json_extract(n.value,'$.change_document.document_version') NOT BETWEEN 1 AND 9223372036854775806
 OR json_type(n.value,'$.change_document.original_receipt_key') IS NOT 'text'
 OR length(CAST(json_extract(n.value,'$.change_document.original_receipt_key') AS BLOB)) NOT BETWEEN 8 AND 120
 OR json_type(n.value,'$.change_document.reason') IS NOT 'text'
 OR length(CAST(json_extract(n.value,'$.change_document.reason') AS BLOB))>2000
 OR CASE WHEN json_extract(n.value,'$.kind')='issue_document' THEN json_extract(n.value,'$.change_document.reason')<>''
 ELSE length(trim(json_extract(n.value,'$.change_document.reason')))=0 END
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_document_heads h
 JOIN crm_document_receipts r ON r.tenant=h.tenant AND r.resource_type='document' AND r.resource_id=h.document_id
 AND r.resource_version=h.version AND r.key=h.idem_key AND r.original_request_id=h.request_id AND r.digest=h.idem_digest AND r.state=h.state
 WHERE h.tenant=NEW.tenant AND h.document_id=json_extract(n.value,'$.change_document.document_id')
 AND h.account_id=NEW.schedule_account_id AND h.version=json_extract(n.value,'$.change_document.document_version')
 AND r.key=json_extract(n.value,'$.change_document.original_receipt_key')
 AND ((json_extract(n.value,'$.kind')='issue_document' AND h.status='draft' AND h.action IN ('create','edit'))
 OR (json_extract(n.value,'$.kind')='cancel_document_draft' AND h.status='draft' AND h.action='create')
 OR (json_extract(n.value,'$.kind')='void_document' AND h.status='issued' AND h.action='issue')))))));
END;
CREATE TRIGGER crm_activity_automation_change_document_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_CHANGE_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('issue_document','cancel_document_draft','void_document') AND json_type(n.value,'$.change_document') IS NOT NULL)
 OR (json_extract(n.value,'$.kind') IN ('issue_document','cancel_document_draft','void_document') AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.change_document') IS NOT 'object'
 OR json_extract(n.value,'$.change_document.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.change_document.document_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.change_document.document_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind') IN ('issue_document','cancel_document_draft','void_document')
 AND json_extract(d.value,'$.change_document.document_id')=json_extract(n.value,'$.change_document.document_id'))<>1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.change_document.document_version') IS NOT 'integer'
 OR json_extract(n.value,'$.change_document.document_version') NOT BETWEEN 1 AND 9223372036854775806
 OR json_type(n.value,'$.change_document.original_receipt_key') IS NOT 'text'
 OR length(CAST(json_extract(n.value,'$.change_document.original_receipt_key') AS BLOB)) NOT BETWEEN 8 AND 120
 OR json_type(n.value,'$.change_document.reason') IS NOT 'text'
 OR length(CAST(json_extract(n.value,'$.change_document.reason') AS BLOB))>2000
 OR CASE WHEN json_extract(n.value,'$.kind')='issue_document' THEN json_extract(n.value,'$.change_document.reason')<>''
 ELSE length(trim(json_extract(n.value,'$.change_document.reason')))=0 END
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_document_heads h
 JOIN crm_document_receipts r ON r.tenant=h.tenant AND r.resource_type='document' AND r.resource_id=h.document_id
 AND r.resource_version=h.version AND r.key=h.idem_key AND r.original_request_id=h.request_id AND r.digest=h.idem_digest AND r.state=h.state
 WHERE h.tenant=NEW.tenant AND h.document_id=json_extract(n.value,'$.change_document.document_id')
 AND h.account_id=NEW.schedule_account_id AND h.version=json_extract(n.value,'$.change_document.document_version')
 AND r.key=json_extract(n.value,'$.change_document.original_receipt_key')
 AND ((json_extract(n.value,'$.kind')='issue_document' AND h.status='draft' AND h.action IN ('create','edit'))
 OR (json_extract(n.value,'$.kind')='cancel_document_draft' AND h.status='draft' AND h.action='create')
 OR (json_extract(n.value,'$.kind')='void_document' AND h.status='issued' AND h.action='issue')))))));
END;
CREATE TRIGGER crm_activity_automation_change_document_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_DOCUMENT_CHANGE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind') IN ('issue_document','cancel_document_draft','void_document') AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id,json_extract(i.value,'$.resource_id'))
 OR json_type(i.value,'$.change_document') IS NOT 'object'
 OR json_type(n.value,'$.change_document') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.change_document') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.change_document') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(n.value,'$.change_document.document_id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(n.value,'$.change_document.document_version')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.change_document.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT CASE json_extract(n.value,'$.kind') WHEN 'issue_document' THEN 'IssueDocument' WHEN 'cancel_document_draft' THEN 'CancelDocumentDraft' WHEN 'void_document' THEN 'VoidDocument' END
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

CREATE TRIGGER crm_activity_automation_queue_purpose_contact_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CONTACT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'queue_purpose_contact' AND json_type(n.value,'$.queue_purpose_contact') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='queue_purpose_contact' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) d WHERE d.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') p WHERE p.value=json_extract(d.value,'$.key')))
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.queue_purpose_contact') IS NOT 'object'
 OR json_extract(n.value,'$.queue_purpose_contact.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.queue_purpose_contact.party_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.party_id')))=0
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.queue_purpose_contact.contact_point_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.contact_point_id')))=0
 OR json_type(n.value,'$.queue_purpose_contact.purpose') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.purpose'))) NOT BETWEEN 1 AND 128
 OR json_type(n.value,'$.queue_purpose_contact.subject') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.subject'))) NOT BETWEEN 1 AND 240
 OR json_type(n.value,'$.queue_purpose_contact.assignee_identity') IS NOT 'text'
 OR json_extract(n.value,'$.queue_purpose_contact.assignee_identity') LIKE 'service:%'
 OR json_type(n.value,'$.queue_purpose_contact.assignee_version') IS NOT 'integer'
 OR json_extract(n.value,'$.queue_purpose_contact.assignee_version')<1
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u
 JOIN crm_contact_point_records p ON p.tenant=u.tenant_id
 WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(n.value,'$.queue_purpose_contact.assignee_identity')
 AND u.active=1 AND u.role IN ('admin','viewer') AND u.version=json_extract(n.value,'$.queue_purpose_contact.assignee_version')
 AND p.id=json_extract(n.value,'$.queue_purpose_contact.contact_point_id')
 AND p.party_id=json_extract(n.value,'$.queue_purpose_contact.party_id'))))));
END;
CREATE TRIGGER crm_activity_automation_queue_purpose_contact_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CONTACT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'queue_purpose_contact' AND json_type(n.value,'$.queue_purpose_contact') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='queue_purpose_contact' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) d WHERE d.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') p WHERE p.value=json_extract(d.value,'$.key')))
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.queue_purpose_contact') IS NOT 'object'
 OR json_extract(n.value,'$.queue_purpose_contact.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.queue_purpose_contact.party_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.party_id')))=0
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR json_type(n.value,'$.queue_purpose_contact.contact_point_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.contact_point_id')))=0
 OR json_type(n.value,'$.queue_purpose_contact.purpose') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.purpose'))) NOT BETWEEN 1 AND 128
 OR json_type(n.value,'$.queue_purpose_contact.subject') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.queue_purpose_contact.subject'))) NOT BETWEEN 1 AND 240
 OR json_type(n.value,'$.queue_purpose_contact.assignee_identity') IS NOT 'text'
 OR json_extract(n.value,'$.queue_purpose_contact.assignee_identity') LIKE 'service:%'
 OR json_type(n.value,'$.queue_purpose_contact.assignee_version') IS NOT 'integer'
 OR json_extract(n.value,'$.queue_purpose_contact.assignee_version')<1
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u
 JOIN crm_contact_point_records p ON p.tenant=u.tenant_id
 WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(n.value,'$.queue_purpose_contact.assignee_identity')
 AND u.active=1 AND u.role IN ('admin','viewer') AND u.version=json_extract(n.value,'$.queue_purpose_contact.assignee_version')
 AND p.id=json_extract(n.value,'$.queue_purpose_contact.contact_point_id')
 AND p.party_id=json_extract(n.value,'$.queue_purpose_contact.party_id'))))));
END;
CREATE TRIGGER crm_activity_automation_queue_purpose_contact_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CONTACT_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='queue_purpose_contact' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_type(i.value,'$.queue_purpose_contact') IS NOT 'object'
 OR json_type(n.value,'$.queue_purpose_contact') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.queue_purpose_contact') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.queue_purpose_contact') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.queue_purpose_contact.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'QueuePurposeContact'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

CREATE TRIGGER crm_activity_automation_publication_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PUBLICATION_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'publish_outbound' AND json_type(n.value,'$.publish_outbound') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='publish_outbound' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.publish_outbound') IS NOT 'object'
 OR json_extract(n.value,'$.publish_outbound.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.publish_outbound.source_id') IS NOT 'text'
 OR json_type(n.value,'$.publish_outbound.party_id') IS NOT 'text'
 OR json_type(n.value,'$.publish_outbound.party_version') IS NOT 'integer'
 OR json_extract(n.value,'$.publish_outbound.party_version')<=0
 OR json_type(n.value,'$.publish_outbound.contract_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.publish_outbound.contract_revision')<0
 OR length(COALESCE(json_extract(n.value,'$.publish_outbound.external_id_sha256'),''))<>64
 OR length(COALESCE(json_extract(n.value,'$.publish_outbound.envelope_sha256'),''))<>64
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

CREATE TRIGGER crm_activity_automation_publication_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PUBLICATION_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'publish_outbound' AND json_type(n.value,'$.publish_outbound') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='publish_outbound' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.publish_outbound') IS NOT 'object'
 OR json_extract(n.value,'$.publish_outbound.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.publish_outbound.source_id') IS NOT 'text'
 OR json_type(n.value,'$.publish_outbound.party_id') IS NOT 'text'
 OR json_type(n.value,'$.publish_outbound.party_version') IS NOT 'integer'
 OR json_extract(n.value,'$.publish_outbound.party_version')<=0
 OR json_type(n.value,'$.publish_outbound.contract_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.publish_outbound.contract_revision')<0
 OR length(COALESCE(json_extract(n.value,'$.publish_outbound.external_id_sha256'),''))<>64
 OR length(COALESCE(json_extract(n.value,'$.publish_outbound.envelope_sha256'),''))<>64
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

CREATE TRIGGER crm_activity_automation_publish_outbound_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PUBLICATION_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='publish_outbound' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_type(i.value,'$.publish_outbound') IS NOT 'object'
 OR json_type(n.value,'$.publish_outbound') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.publish_outbound') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.publish_outbound') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.publish_outbound.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'PublishOutbound'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

CREATE TRIGGER crm_activity_automation_web_chat_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 -- Separate disjunctions keep each D1 expression below its depth limit.
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'send_web_chat' AND json_type(n.value,'$.send_web_chat') IS NOT NULL));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) d WHERE d.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') p WHERE p.value=json_extract(d.value,'$.key')))
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.send_web_chat') IS NOT 'object'
 OR json_extract(n.value,'$.send_web_chat.account_id') IS NOT NEW.schedule_account_id));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 json_type(n.value,'$.send_web_chat.party_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.party_id')))=0
 OR json_type(n.value,'$.send_web_chat.contact_point_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.contact_point_id')))=0
 OR json_type(n.value,'$.send_web_chat.thread_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.thread_id')))=0
 OR json_type(n.value,'$.send_web_chat.employee_identity') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.employee_identity')))=0
 OR json_type(n.value,'$.send_web_chat.template_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.template_id')))=0
 OR json_extract(n.value,'$.send_web_chat.employee_identity') LIKE 'service:%'));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 json_type(n.value,'$.send_web_chat.thread_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.thread_version')<1
 OR json_type(n.value,'$.send_web_chat.source_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.source_version')<1
 OR json_type(n.value,'$.send_web_chat.grant_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.grant_version')<1
 OR json_type(n.value,'$.send_web_chat.membership_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.membership_version')<1
 OR json_type(n.value,'$.send_web_chat.template_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.template_version')<1));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0));
END;

CREATE TRIGGER crm_activity_automation_web_chat_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 -- Separate disjunctions keep each D1 expression below its depth limit.
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'send_web_chat' AND json_type(n.value,'$.send_web_chat') IS NOT NULL));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR CAST(n.key AS INTEGER)<>json_array_length(NEW.draft_actions_json)-1
 OR json_array_length(n.value,'$.depends_on')<>json_array_length(NEW.draft_actions_json)-1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) d WHERE d.key<>n.key
 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') p WHERE p.value=json_extract(d.value,'$.key')))
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.send_web_chat') IS NOT 'object'
 OR json_extract(n.value,'$.send_web_chat.account_id') IS NOT NEW.schedule_account_id));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 json_type(n.value,'$.send_web_chat.party_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.party_id')))=0
 OR json_type(n.value,'$.send_web_chat.contact_point_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.contact_point_id')))=0
 OR json_type(n.value,'$.send_web_chat.thread_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.thread_id')))=0
 OR json_type(n.value,'$.send_web_chat.employee_identity') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.employee_identity')))=0
 OR json_type(n.value,'$.send_web_chat.template_id') IS NOT 'text' OR length(trim(json_extract(n.value,'$.send_web_chat.template_id')))=0
 OR json_extract(n.value,'$.send_web_chat.employee_identity') LIKE 'service:%'));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 json_type(n.value,'$.send_web_chat.thread_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.thread_version')<1
 OR json_type(n.value,'$.send_web_chat.source_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.source_version')<1
 OR json_type(n.value,'$.send_web_chat.grant_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.grant_version')<1
 OR json_type(n.value,'$.send_web_chat.membership_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.membership_version')<1
 OR json_type(n.value,'$.send_web_chat.template_version') IS NOT 'integer' OR json_extract(n.value,'$.send_web_chat.template_version')<1));
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 json_extract(n.value,'$.kind')='send_web_chat' AND (
 COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0));
END;

CREATE TRIGGER crm_activity_automation_send_web_chat_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_WEB_CHAT_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='send_web_chat' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_type(i.value,'$.send_web_chat') IS NOT 'object'
 OR json_type(n.value,'$.send_web_chat') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.send_web_chat') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.send_web_chat') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.send_web_chat.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'SendWebChat'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

-- The original scheduler has its own cadence-event keys. A graph effect
-- can only commit the exact admitted lifecycle transition, never a task,
-- an invented human identity, a different enrollment or a different step.
CREATE TRIGGER crm_sales_automation_cadence_change_guard
BEFORE UPDATE ON crm_sales_cadence_enrollments
WHEN NEW.version<>OLD.version AND (
 (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-' AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key)
 OR (NEW.actor_identity='service:crm-automation' AND NEW.status IN ('active','paused') AND OLD.status IN ('active','paused') AND NEW.status<>OLD.status))
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_CHANGE_CADENCE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_live_owner_admission i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind='change_cadence'
 AND i.actor=NEW.actor_identity AND NEW.actor_identity='service:crm-automation'
 AND i.request_id=NEW.request_id AND i.source_schedule_millis>0
 AND json_extract(i.intent_json,'$.resource_id')=OLD.id
 AND json_extract(i.intent_json,'$.expected_resource_version')=OLD.version
 AND json_extract(i.intent_json,'$.account_id')=OLD.account_id
 AND json_extract(i.intent_json,'$.change_cadence.enrollment_id')=OLD.id
 AND json_extract(i.intent_json,'$.change_cadence.enrollment_version')=OLD.version
 AND json_extract(i.intent_json,'$.change_cadence.account_id')=OLD.account_id
 AND NEW.assignee_identity=OLD.assignee_identity AND NEW.assignee_version=OLD.assignee_version
 AND NEW.last_task_id IS OLD.last_task_id AND NEW.last_task_request_id IS OLD.last_task_request_id
 AND NEW.operation_key IS NULL
 AND json_remove(NEW.state,'$.version','$.state')=json_remove(OLD.state,'$.version','$.state')
 AND ((json_extract(i.intent_json,'$.change_cadence.command')='pause' AND OLD.status='active' AND NEW.status='paused' AND json_extract(NEW.state,'$.state')='paused' AND NEW.outcome_code='')
 OR (json_extract(i.intent_json,'$.change_cadence.command')='resume' AND OLD.status='paused' AND NEW.status='active' AND json_extract(NEW.state,'$.state')='active' AND NEW.outcome_code='')
 OR (json_extract(i.intent_json,'$.change_cadence.command')='cancel' AND OLD.status IN ('active','paused','claimed','unknown') AND NEW.status='stopped' AND NEW.outcome_code='CANCELLED'
 AND json_extract(NEW.state,'$.state.stopped.reason')='cancelled'
 AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e WHERE e.tenant=OLD.tenant AND e.intent_id=OLD.operation_key))));
END;

DROP TRIGGER crm_purpose_contact_insert_guard;
CREATE TRIGGER crm_purpose_contact_insert_guard BEFORE INSERT ON crm_purpose_contact_intents BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.state<>'queued'
 OR (NEW.cadence_enrollment_id IS NULL AND (
   (NEW.id NOT LIKE 'automation-%' AND (NEW.actor_identity<>NEW.publisher_identity OR NEW.id LIKE 'cadence-%' OR NEW.idem_key LIKE 'automation-%'))
   OR (NEW.id LIKE 'automation-%' AND (NEW.actor_identity<>'service:crm-automation' OR NEW.idem_key<>NEW.id OR NOT EXISTS(
    SELECT 1 FROM crm_activity_automation_live_owner_admission l
    JOIN crm_activity_automation_rule_versions v ON v.tenant=l.tenant AND v.rule_id=l.rule_id AND v.version=l.rule_version
    WHERE l.tenant=NEW.tenant AND l.effect_key=NEW.id AND l.action_kind='queue_purpose_contact'
    AND l.actor=NEW.actor_identity AND l.request_id=NEW.request_id AND l.source_schedule_millis>0
    AND NEW.due_at=l.source_schedule_millis*1000000 AND NEW.next_check_at=NEW.due_at
    AND NEW.publisher_identity=v.actor AND NEW.publisher_version=v.publisher_member_version
    AND NEW.account_id=json_extract(l.intent_json,'$.queue_purpose_contact.account_id')
    AND NEW.party_id=json_extract(l.intent_json,'$.queue_purpose_contact.party_id')
    AND NEW.contact_point_id=json_extract(l.intent_json,'$.queue_purpose_contact.contact_point_id')
    AND NEW.purpose=json_extract(l.intent_json,'$.queue_purpose_contact.purpose')
    AND NEW.subject=json_extract(l.intent_json,'$.queue_purpose_contact.subject')
    AND NEW.assignee_identity=json_extract(l.intent_json,'$.queue_purpose_contact.assignee_identity')
    AND NEW.assignee_version=json_extract(l.intent_json,'$.queue_purpose_contact.assignee_version')
    AND NEW.id=json_extract(l.intent_json,'$.resource_id') AND json_extract(l.intent_json,'$.expected_resource_version')=0)))))
 OR (NEW.cadence_enrollment_id IS NOT NULL AND (NEW.actor_identity<>'service:crm-automation' OR NOT EXISTS(
  SELECT 1 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_safety s ON s.tenant=e.tenant AND s.id=e.id
  WHERE e.tenant=NEW.tenant AND e.id=NEW.cadence_enrollment_id AND e.operation_key=NEW.id AND e.status IN ('claimed','unknown') AND s.allowed=1
   AND e.account_id=NEW.account_id AND e.party_id=NEW.party_id AND e.contact_point_id=NEW.contact_point_id
   AND e.publisher_identity=NEW.publisher_identity AND e.publisher_version=NEW.publisher_version
   AND e.assignee_identity=NEW.assignee_identity AND e.assignee_version=NEW.assignee_version
   AND json_extract(e.state,'$.definition.purpose')=NEW.purpose)))
 OR NEW.policy_revision IS NOT NULL OR NEW.task_request_id IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.publisher_identity
  AND u.role='admin' AND u.active=1 AND u.version=NEW.publisher_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignee_identity
  AND u.active=1 AND u.version=NEW.assignee_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records p WHERE p.tenant=NEW.tenant
  AND p.id=NEW.contact_point_id AND p.party_id=NEW.party_id)
 THEN RAISE(ABORT,'PURPOSE_CONTACT_QUEUE_FENCE') END;
END;

DROP VIEW crm_purpose_contact_policy;
CREATE VIEW crm_purpose_contact_policy AS
 SELECT i.tenant,i.id,json_array(
  (SELECT CAST(version AS TEXT) FROM crm_party_records WHERE tenant=i.tenant AND id=i.party_id),
  (SELECT CAST(version AS TEXT) FROM crm_account_records WHERE tenant=i.tenant AND id=i.account_id),
  (SELECT json_array(CAST(version AS TEXT),
    json_extract(state,'$.valid_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.valid_until_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))
   FROM crm_contact_point_records WHERE tenant=i.tenant AND id=i.contact_point_id AND party_id=i.party_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),
    json_extract(state,'$.effective_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.expires_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.withdrawn_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))) FROM
    (SELECT id,version,state FROM crm_consent_records WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT CAST(version AS TEXT) FROM crm_contact_preferences WHERE tenant=i.tenant AND party_id=i.party_id AND channel='email'),
  (SELECT COUNT(*) FROM crm_purpose_contact_effects WHERE tenant=i.tenant AND party_id=i.party_id
   AND started_at>unixepoch('now')-86400 AND started_at<=unixepoch('now')),
  unixepoch('now'),
  (SELECT e.version FROM crm_sales_cadence_enrollments e WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id),
  (SELECT s.allowed FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),
  (SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),
  CASE WHEN i.id LIKE 'automation-%' THEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents a
 JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq
 JOIN crm_activity_automation_rule_authority v ON v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.rule_version
 JOIN crm_activity_automation_execution_version e ON e.tenant=r.tenant AND e.rule_id=r.rule_id AND e.version=r.rule_version
 WHERE a.tenant=i.tenant AND a.effect_key=i.id AND a.action_kind='queue_purpose_contact'
 AND r.status='committed' AND r.cancel_request_id IS NULL AND r.source_stale=0) ELSE NULL END
 ) AS revision,
 EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.publisher_identity
  AND u.active=1 AND u.role='admin' AND u.version=i.publisher_version AND u.email NOT LIKE 'service:%')
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.assignee_identity
  AND u.active=1 AND u.role IN ('admin','viewer') AND u.version=i.assignee_version AND u.email NOT LIKE 'service:%')
 AND (i.id NOT LIKE 'automation-%' OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents a
 JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq
 JOIN crm_activity_automation_rule_authority v ON v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.rule_version
 JOIN crm_activity_automation_execution_version e ON e.tenant=r.tenant AND e.rule_id=r.rule_id AND e.version=r.rule_version
 WHERE a.tenant=i.tenant AND a.effect_key=i.id AND a.action_kind='queue_purpose_contact'
 AND r.status='committed' AND r.cancel_request_id IS NULL AND r.source_stale=0))
 AND (i.cadence_enrollment_id IS NULL OR EXISTS(SELECT 1 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_safety s ON s.tenant=e.tenant AND s.id=e.id
  WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id AND e.operation_key=i.id AND e.status IN ('claimed','unknown') AND s.allowed=1)) AS authority,
 COALESCE((SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),'active') AS campaign_gate
 FROM crm_purpose_contact_intents i;

DROP TRIGGER crm_document_event_guard;
CREATE TRIGGER crm_document_event_guard BEFORE INSERT ON crm_document_events
BEGIN
 SELECT CASE WHEN NEW.actor='service:crm-automation' OR EXISTS(
   SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key)
 THEN CASE WHEN NOT EXISTS(
   SELECT 1 FROM crm_activity_automation_live_owner_admission l
   WHERE l.tenant=NEW.tenant AND l.effect_key=NEW.idem_key AND l.actor=NEW.actor AND l.request_id=NEW.request_id
   AND l.actor='service:crm-automation' AND l.source_schedule_millis>0
   AND ((l.action_kind='create_document' AND NEW.action='create' AND NEW.status='draft' AND NEW.version=1 AND NEW.replaces_id IS NULL
   AND NEW.document_id=l.effect_key AND json_extract(l.intent_json,'$.resource_id')=NEW.document_id
   AND json_extract(l.intent_json,'$.expected_resource_version')=0
   AND NEW.account_id=json_extract(l.intent_json,'$.create_document.account_id')
   AND NEW.source_id=json_extract(l.intent_json,'$.create_document.source_id')
   AND NEW.source_version=json_extract(l.intent_json,'$.create_document.source_version')
   AND NEW.template_id=json_extract(l.intent_json,'$.create_document.template_id')
   AND NEW.template_revision=json_extract(l.intent_json,'$.create_document.template_revision')
   AND json_extract(NEW.state,'$.note')=''
   AND json_extract(NEW.state,'$.facts.buyer.address')=''
   AND json_extract(NEW.state,'$.facts.buyer.registration')=''
   AND json_extract(NEW.state,'$.facts.buyer.payment_details')='')
   OR (l.action_kind IN ('issue_document','cancel_document_draft','void_document')
   AND NEW.document_id<>l.effect_key AND NEW.document_id=json_extract(l.intent_json,'$.resource_id')
   AND NEW.document_id=json_extract(l.intent_json,'$.change_document.document_id')
   AND NEW.version=1+json_extract(l.intent_json,'$.expected_resource_version')
   AND NEW.version=1+json_extract(l.intent_json,'$.change_document.document_version')
   AND NEW.account_id=json_extract(l.intent_json,'$.change_document.account_id')
   AND ((l.action_kind='issue_document' AND NEW.action='issue' AND NEW.status='issued' AND json_extract(l.intent_json,'$.change_document.reason')='')
 OR (l.action_kind='cancel_document_draft' AND NEW.action='cancel' AND NEW.status='cancelled'
 AND json_extract(NEW.state,'$.cancel_reason') IS json_extract(l.intent_json,'$.change_document.reason'))
 OR (l.action_kind='void_document' AND NEW.action='void' AND NEW.status='void'
 AND json_extract(NEW.state,'$.void_reason') IS json_extract(l.intent_json,'$.change_document.reason')))
   AND EXISTS(SELECT 1 FROM crm_document_events p
 JOIN crm_document_receipts prior ON prior.tenant=p.tenant AND prior.resource_type='document'
 AND prior.resource_id=p.document_id AND prior.resource_version=p.version AND prior.key=p.idem_key
 AND prior.original_request_id=p.request_id AND prior.digest=p.idem_digest AND prior.state=p.state
 WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id AND p.version=NEW.version-1
 AND p.account_id=NEW.account_id AND prior.key=json_extract(l.intent_json,'$.change_document.original_receipt_key')
 AND ((l.action_kind='issue_document' AND p.status='draft' AND p.action IN ('create','edit'))
 OR (l.action_kind='cancel_document_draft' AND p.status='draft' AND p.action='create')
 OR (l.action_kind='void_document' AND p.status='issued' AND p.action='issue'))))))
 THEN RAISE(ABORT,'DOCUMENT_AUTOMATION_NOT_ADMITTED') END
 WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'DOCUMENT_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(e.version) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.document_id),0)+1
   THEN RAISE(ABORT,'DOCUMENT_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.revision=NEW.template_revision AND t.kind=NEW.kind AND json(t.state)=json(json_extract(NEW.state,'$.template')))
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_MISMATCH') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND (
   COALESCE(json_extract(NEW.state,'$.template.archived'),0)<>0 OR COALESCE((
     SELECT json_extract(t.state,'$.archived') FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id ORDER BY t.revision DESC LIMIT 1
   ),0)<>0)
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_ARCHIVED') END;
 SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'create' OR NEW.status<>'draft')
   THEN RAISE(ABORT,'DOCUMENT_CREATE_INVALID') END;
 SELECT CASE WHEN NEW.version=1 AND NEW.replaces_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_document_heads e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.replaces_id AND e.kind=NEW.kind AND e.account_id=NEW.account_id AND e.source_id=NEW.source_id AND e.status='void')
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_INVALID') END;
 SELECT CASE WHEN NEW.action='create' AND NEW.replaces_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.replaces_id=NEW.replaces_id AND d.status<>'cancelled')
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_EXISTS') END;
 SELECT CASE WHEN NEW.version>1 AND NOT EXISTS(
   SELECT 1 FROM crm_document_events p WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id AND p.version=NEW.version-1
   AND p.kind=NEW.kind AND p.account_id=NEW.account_id AND p.source_id=NEW.source_id AND p.replaces_id IS NEW.replaces_id
   AND (
     (NEW.action='edit' AND NEW.source_version>=p.source_version)
     OR (NEW.action<>'edit' AND p.source_version=NEW.source_version
       AND p.template_id=NEW.template_id AND p.template_revision=NEW.template_revision
       AND json_extract(p.state,'$.facts')=json_extract(NEW.state,'$.facts')
       AND json_extract(p.state,'$.template')=json_extract(NEW.state,'$.template'))
   )
   AND (
    (NEW.action='edit' AND p.status='draft' AND NEW.status='draft')
    OR (NEW.action='cancel' AND p.status='draft' AND NEW.status='cancelled' AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note'))
    OR (NEW.action='issue' AND p.status='draft' AND NEW.status='issued' AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note'))
    OR (NEW.action='void' AND p.status='issued' AND NEW.status='void' AND p.sequence=NEW.sequence AND p.number=NEW.number
      AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note')
      AND json_extract(p.state,'$.issued_at_ms')=json_extract(NEW.state,'$.issued_at_ms')
      AND json_extract(p.state,'$.issued_html')=json_extract(NEW.state,'$.issued_html'))
   ))
   THEN RAISE(ABORT,'DOCUMENT_TRANSITION_INVALID') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_document_current_sources x WHERE x.tenant=NEW.tenant
   AND x.source_kind=CASE NEW.kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' WHEN 'contract_addendum' THEN 'contract' ELSE 'order' END
   AND x.source_id=NEW.source_id AND x.source_version=NEW.source_version AND x.account_id=NEW.account_id)
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_CHANGED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NEW.kind='fulfillment_act' AND NOT EXISTS(
   SELECT 1 FROM crm_order_records o WHERE o.tenant=NEW.tenant AND o.order_id=NEW.source_id AND o.version=NEW.source_version AND o.status='fulfilled'
   AND EXISTS(SELECT 1 FROM json_each(o.snapshot,'$.operations') op WHERE json_extract(op.value,'$.kind')='fulfillment'
     AND json_extract(op.value,'$.status')='acknowledged' AND json_extract(op.value,'$.outcome')='accepted'
     AND json_extract(op.value,'$.outcome_at_unix_nanos')>0
     AND length(json_extract(op.value,'$.outcome_source'))>0 AND length(json_extract(op.value,'$.outcome_reference'))>0))
   THEN RAISE(ABORT,'DOCUMENT_FULFILLMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NEW.kind='contract_addendum' AND NOT EXISTS(
   SELECT 1 FROM crm_contract_events c WHERE c.tenant=NEW.tenant AND c.contract_id=NEW.source_id AND c.version=NEW.source_version
   AND json_type(c.snapshot,'$.execution')='object' AND json_array_length(c.snapshot,'$.revisions')>=2
   AND json_extract(c.snapshot,'$.revisions[#-1].version')=c.version)
   THEN RAISE(ABORT,'DOCUMENT_AMENDMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND json_extract(a.state,'$.name') IS json_extract(NEW.state,'$.facts.buyer.name'))
   THEN RAISE(ABORT,'DOCUMENT_ACCOUNT_INACTIVE') END;
 SELECT CASE WHEN NEW.action='issue' AND EXISTS(
   SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='issued' AND (NEW.kind IN ('payment_request','fulfillment_act') OR d.source_version=NEW.source_version))
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_ALREADY_ISSUED') END;
 -- Reissuing the same source scope after a void must be a linked correction.
 SELECT CASE WHEN NEW.action='issue' AND COALESCE((
   SELECT d.document_id FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='void' AND (NEW.kind IN ('payment_request','fulfillment_act') OR d.source_version=NEW.source_version)
   ORDER BY d.sequence DESC LIMIT 1),NEW.replaces_id) IS NOT NEW.replaces_id
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.number IS NOT
   (CASE NEW.kind WHEN 'proposal' THEN 'QP' WHEN 'order' THEN 'OR' WHEN 'contract' THEN 'CT' WHEN 'fulfillment_act' THEN 'ACT' WHEN 'contract_addendum' THEN 'ADD' ELSE 'INV' END)||'-'||printf('%08d',NEW.sequence)
   THEN RAISE(ABORT,'DOCUMENT_NUMBER_INVALID') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.sequence<>COALESCE((SELECT MAX(e.sequence) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.action='issue'),0)+1
   THEN RAISE(ABORT,'DOCUMENT_SEQUENCE_CONFLICT') END;
 SELECT CASE WHEN NEW.status IN ('draft','cancelled') AND (json_extract(NEW.state,'$.issued_html') IS NOT NULL OR json_extract(NEW.state,'$.issued_at_ms') IS NOT NULL OR json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_DRAFT_CONTENT_INVALID') END;
 SELECT CASE WHEN NEW.status IN ('issued','void') AND (COALESCE(length(json_extract(NEW.state,'$.issued_html')),0)=0 OR COALESCE(json_extract(NEW.state,'$.issued_at_ms'),0)<=0)
   THEN RAISE(ABORT,'DOCUMENT_ISSUED_CONTENT_REQUIRED') END;
 SELECT CASE WHEN (NEW.status='void' AND COALESCE(length(trim(json_extract(NEW.state,'$.void_reason'))),0)=0) OR (NEW.status<>'void' AND json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_VOID_REASON_INVALID') END;
 SELECT CASE WHEN (NEW.status='cancelled' AND COALESCE(length(trim(json_extract(NEW.state,'$.cancel_reason'))),0)=0) OR (NEW.status<>'cancelled' AND json_extract(NEW.state,'$.cancel_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_CANCEL_REASON_INVALID') END;
END;

DROP VIEW crm_activity_automation_owner_receipts;
DROP VIEW IF EXISTS crm_activity_automation_document_contact_receipts;
-- Existing secondary receipt projection also contains outbound publication and Web Chat.
-- Keep each compound SELECT within D1's five-term limit; all owner predicates are retained.
CREATE VIEW crm_activity_automation_document_contact_receipts AS
SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 r.resource_id,r.resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_document_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key AND r.resource_type='document'
 JOIN crm_document_events e ON e.tenant=r.tenant AND e.document_id=r.resource_id AND e.version=r.resource_version
 AND e.request_id=r.original_request_id AND e.idem_key=r.key AND e.idem_digest=r.digest
 WHERE i.capability_version=2 AND e.actor='service:crm-automation'
 AND r.resource_id=json_extract(i.intent_json,'$.resource_id')
 AND ((i.action_kind='create_document' AND e.action='create' AND e.status='draft'
 AND r.resource_id=i.effect_key AND e.version=1
 AND e.account_id=json_extract(i.intent_json,'$.create_document.account_id')
 AND e.source_id=json_extract(i.intent_json,'$.create_document.source_id')
 AND e.source_version=json_extract(i.intent_json,'$.create_document.source_version')
 AND e.template_id=json_extract(i.intent_json,'$.create_document.template_id')
 AND e.template_revision=json_extract(i.intent_json,'$.create_document.template_revision'))
 OR (i.action_kind IN ('issue_document','cancel_document_draft','void_document') AND r.resource_id<>i.effect_key
 AND e.document_id=json_extract(i.intent_json,'$.change_document.document_id')
 AND e.version=1+json_extract(i.intent_json,'$.expected_resource_version')
 AND e.version=1+json_extract(i.intent_json,'$.change_document.document_version')
 AND e.account_id=json_extract(i.intent_json,'$.change_document.account_id')
 AND ((i.action_kind='issue_document' AND e.action='issue' AND e.status='issued' AND json_extract(i.intent_json,'$.change_document.reason')='')
 OR (i.action_kind='cancel_document_draft' AND e.action='cancel' AND e.status='cancelled'
 AND json_extract(e.state,'$.cancel_reason') IS json_extract(i.intent_json,'$.change_document.reason'))
 OR (i.action_kind='void_document' AND e.action='void' AND e.status='void'
 AND json_extract(e.state,'$.void_reason') IS json_extract(i.intent_json,'$.change_document.reason')))
 AND EXISTS(SELECT 1 FROM crm_document_events p
 JOIN crm_document_receipts prior ON prior.tenant=p.tenant AND prior.resource_type='document'
 AND prior.resource_id=p.document_id AND prior.resource_version=p.version AND prior.key=p.idem_key
 AND prior.original_request_id=p.request_id AND prior.digest=p.idem_digest AND prior.state=p.state
 WHERE p.tenant=e.tenant AND p.document_id=e.document_id AND p.version=e.version-1
 AND p.account_id=e.account_id AND prior.key=json_extract(i.intent_json,'$.change_document.original_receipt_key')
 AND ((i.action_kind='issue_document' AND p.status='draft' AND p.action IN ('create','edit'))
 OR (i.action_kind='cancel_document_draft' AND p.status='draft' AND p.action='create')
 OR (i.action_kind='void_document' AND p.status='issued' AND p.action='issue')))))
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant
 AND d.run_seq=i.run_seq AND d.action_number=i.action_number AND d.request_id=e.request_id AND d.actor=e.actor)
 UNION ALL
 SELECT i.tenant,i.effect_key AS key,e.command_digest AS digest,
 json_object('intent_id',p.id,'version',e.version,'state',e.state) AS state,
 e.request_id AS original_request_id,p.id AS resource_id,e.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_purpose_contact_intents p ON p.tenant=i.tenant AND p.id=i.effect_key
 JOIN crm_purpose_contact_events e ON e.tenant=p.tenant AND e.intent_id=p.id AND e.version=1 AND e.idem_key=i.effect_key
 WHERE i.capability_version=2 AND i.action_kind='queue_purpose_contact'
 AND e.actor_identity='service:crm-automation' AND e.state='queued'
 AND p.id=json_extract(i.intent_json,'$.resource_id') AND json_extract(i.intent_json,'$.expected_resource_version')=0
 AND p.publisher_identity=v.actor AND p.publisher_version=v.publisher_member_version
 AND p.account_id=json_extract(i.intent_json,'$.queue_purpose_contact.account_id')
 AND p.party_id=json_extract(i.intent_json,'$.queue_purpose_contact.party_id')
 AND p.contact_point_id=json_extract(i.intent_json,'$.queue_purpose_contact.contact_point_id')
 AND p.purpose=json_extract(i.intent_json,'$.queue_purpose_contact.purpose')
 AND p.subject=json_extract(i.intent_json,'$.queue_purpose_contact.subject')
 AND p.assignee_identity=json_extract(i.intent_json,'$.queue_purpose_contact.assignee_identity')
 AND p.assignee_version=json_extract(i.intent_json,'$.queue_purpose_contact.assignee_version')
 AND p.due_at=a.source_schedule_millis*1000000
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant
 AND d.run_seq=i.run_seq AND d.action_number=i.action_number AND d.request_id=e.request_id AND d.actor=e.actor_identity)
 UNION ALL
 SELECT i.tenant,i.effect_key,r.digest,r.state,r.original_request_id,i.effect_key,1
 FROM crm_activity_automation_action_intents i
 JOIN crm_customer_data_sync_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.capability_version=2 AND i.action_kind='publish_outbound'
 AND json_extract(r.state,'$.kind')='outbound_publication_v1'
 AND json_extract(r.state,'$.actor')='service:crm-automation'
 AND json_extract(i.intent_json,'$.resource_id')=i.effect_key
 AND json_extract(i.intent_json,'$.expected_resource_version')=0
 AND json_extract(i.intent_json,'$.publish_outbound.source_id')=json_extract(r.state,'$.coordinate.source_id')
 AND json_extract(i.intent_json,'$.publish_outbound.party_id')=json_extract(r.state,'$.coordinate.party_id')
 AND json_extract(i.intent_json,'$.publish_outbound.party_version')=json_extract(r.state,'$.coordinate.party_version')
 AND json_extract(i.intent_json,'$.publish_outbound.external_id_sha256')=json_extract(r.state,'$.coordinate.external_id_sha256')
 AND json_extract(i.intent_json,'$.publish_outbound.envelope_sha256')=json_extract(r.state,'$.coordinate.envelope_sha256')
 AND json_extract(i.intent_json,'$.publish_outbound.contract_revision')=json_extract(r.state,'$.contract_revision')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number AND d.request_id=r.original_request_id AND d.actor='service:crm-automation')
 AND EXISTS(SELECT 1 FROM crm_audit a WHERE a.tenant_id=r.tenant AND a.action='customer_data.sync.outbound.publish' AND a.subject_id=json_extract(r.state,'$.event_id') AND a.request_id=r.original_request_id AND a.actor='service:crm-automation')
 UNION ALL
 SELECT i.tenant,i.effect_key,r.command_digest,json_object('reply_id',r.resource_id,'version',1,'state','queued'),r.original_request_id,r.resource_id,1
 FROM crm_activity_automation_action_intents i
 JOIN crm_web_chat_receipts r ON r.tenant=i.tenant AND r.idem_key=i.effect_key AND r.resource_id=i.effect_key AND r.operation='queue_reply' AND r.resource_version=1 AND r.actor_identity='service:crm-automation'
 JOIN crm_web_chat_replies q ON q.tenant=r.tenant AND q.reply_id=r.resource_id AND q.source_id=r.source_id
 WHERE i.capability_version=2 AND i.action_kind='send_web_chat' AND q.participant_source_id IS NULL
 AND json_extract(i.intent_json,'$.resource_id')=i.effect_key AND json_extract(i.intent_json,'$.expected_resource_version')=0
 AND q.thread_id=json_extract(i.intent_json,'$.send_web_chat.thread_id')
 AND q.thread_version=json_extract(i.intent_json,'$.send_web_chat.thread_version')
 AND q.employee_identity=json_extract(i.intent_json,'$.send_web_chat.employee_identity')
 AND q.source_version=json_extract(i.intent_json,'$.send_web_chat.source_version')
 AND q.grant_version=json_extract(i.intent_json,'$.send_web_chat.grant_version')
 AND q.membership_version=json_extract(i.intent_json,'$.send_web_chat.membership_version')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions a WHERE a.tenant=i.tenant AND a.run_seq=i.run_seq AND a.action_number=i.action_number AND a.request_id=r.original_request_id AND a.actor=r.actor_identity)
 AND EXISTS(SELECT 1 FROM crm_audit a WHERE a.tenant_id=r.tenant AND a.action='communications.web_chat.reply.queued' AND a.subject_id=r.resource_id AND a.request_id=r.original_request_id AND a.actor=r.actor_identity);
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
 AND json_extract(a.value,'$.application_id')=json_extract(i.intent_json,'$.apply_project_template.application_id'))
 UNION ALL
 SELECT tenant,key,digest,state,original_request_id,resource_id,resource_version
 FROM crm_activity_automation_document_contact_receipts;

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
   AND (i.action_kind IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote') OR EXISTS(SELECT 1 FROM crm_activity_task_records t
    WHERE t.tenant=i.tenant AND t.id=COALESCE(json_extract(i.intent_json,'$.resource_id'),i.effect_key)))))
 THEN RAISE(ABORT,'AUTOMATION_TASK_RECEIPT_REQUIRED') END;
END;

-- Reuse an exact published graph as an immutable prefix, with continuation
-- nodes joining all of its original effects. No runtime subflow lookup.
DROP TRIGGER crm_activity_automation_action_source_insert;
DROP TRIGGER crm_activity_automation_action_source_update;
CREATE TRIGGER crm_activity_automation_action_source_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.action_source_rule_id<>'' AND (
 NEW.action_source_rule_id=NEW.id OR NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.action_source_rule_id
 AND v.version=NEW.action_source_version
 AND COALESCE(json_extract(v.state,'$.action_source_rule_id'),'')=''
 AND COALESCE(json_extract(v.state,'$.omit_primary_task'),0)=NEW.omit_primary_task
 AND json_extract(v.state,'$.task_subject') IS NEW.task_subject
 AND json_extract(v.state,'$.task_priority') IS NEW.task_priority
 AND COALESCE(json_extract(v.state,'$.owner_team_id'),'')=NEW.owner_team_id
 AND json_extract(v.state,'$.assignee_email') IS CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END
 AND json_extract(v.state,'$.due_after_seconds') IS NEW.due_after_seconds
 AND COALESCE(json_extract(v.state,'$.reminder_after_seconds'),0)=NEW.reminder_after_seconds
 AND json_array_length(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]'))>=json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) p
 WHERE json_extract(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]'),'$['||p.key||']') IS NOT p.value)
 AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]')) n
 WHERE CAST(n.key AS INTEGER)>=json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 AND ((NEW.omit_primary_task=0 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value='primary'))
 OR EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) p
 WHERE NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value=json_extract(p.value,'$.key')))))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_SOURCE_INVALID'); END;
CREATE TRIGGER crm_activity_automation_action_source_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.action_source_rule_id<>'' AND (
 NEW.action_source_rule_id=NEW.id OR NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.action_source_rule_id
 AND v.version=NEW.action_source_version
 AND COALESCE(json_extract(v.state,'$.action_source_rule_id'),'')=''
 AND COALESCE(json_extract(v.state,'$.omit_primary_task'),0)=NEW.omit_primary_task
 AND json_extract(v.state,'$.task_subject') IS NEW.task_subject
 AND json_extract(v.state,'$.task_priority') IS NEW.task_priority
 AND COALESCE(json_extract(v.state,'$.owner_team_id'),'')=NEW.owner_team_id
 AND json_extract(v.state,'$.assignee_email') IS CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END
 AND json_extract(v.state,'$.due_after_seconds') IS NEW.due_after_seconds
 AND COALESCE(json_extract(v.state,'$.reminder_after_seconds'),0)=NEW.reminder_after_seconds
 AND json_array_length(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]'))>=json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) p
 WHERE json_extract(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]'),'$['||p.key||']') IS NOT p.value)
 AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(NEW.draft_actions_json,''),'[]')) n
 WHERE CAST(n.key AS INTEGER)>=json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 AND ((NEW.omit_primary_task=0 AND NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value='primary'))
 OR EXISTS(SELECT 1 FROM json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) p
 WHERE NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d WHERE d.value=json_extract(p.value,'$.key')))))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_SOURCE_INVALID'); END;


-- Telegram compares the exact original Consent/Privacy and linked peer
-- policy at each pre-send fence. A time transition requires no row update.
CREATE VIEW crm_telegram_support_policy_revision AS
 SELECT c.tenant,c.conversation_id,json_array(
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),
    json_extract(state,'$.effective_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.expires_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.withdrawn_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)))
   FROM (SELECT id,version,state FROM crm_consent_records WHERE tenant=c.tenant
    AND party_id IN (SELECT party_id FROM crm_telegram_conversations
       WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) ORDER BY id)),
  (SELECT json_group_array(json_array(conversation_id,CAST(version AS TEXT))) FROM (
    SELECT conversation_id,version FROM crm_telegram_conversations
    WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id ORDER BY conversation_id)),
  (SELECT json_group_array(json(revision)) FROM (
    SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=c.tenant AND p.channel='telegram'
    AND p.party_id IN (SELECT party_id FROM crm_telegram_conversations
       WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) ORDER BY p.party_id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM (
    SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=c.tenant
    AND party_id IN (SELECT party_id FROM crm_telegram_conversations
       WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),party_id,
    json_extract(state,'$.valid_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.valid_until_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))) FROM (
    SELECT id,version,party_id,state FROM crm_contact_point_records WHERE tenant=c.tenant
    AND id IN (SELECT contact_point_id FROM crm_telegram_conversations WHERE tenant=c.tenant
      AND peer_user_id=c.peer_user_id AND contact_point_id IS NOT NULL) ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM (
    SELECT id,version FROM crm_party_records WHERE tenant=c.tenant
    AND id IN (SELECT party_id FROM crm_telegram_conversations
       WHERE tenant=c.tenant AND peer_user_id=c.peer_user_id AND party_id IS NOT NULL) ORDER BY id))
 ) AS revision FROM crm_telegram_conversations c;

-- Time-sensitive outgoing reply admission: preserve the existing direct and
-- addressed policy checks, then bind their contact and consent time windows.
-- The separate call-media policy and previously issued media grants are unchanged.
DROP VIEW crm_sms_recipient_policy;
CREATE VIEW crm_sms_recipient_policy AS
 SELECT p.tenant,p.thread_id,p.participant_source_id,p.party_id,p.contact_point_id,
 json_array(json(p.revision),
  (SELECT json_array(
   json_extract(cp.state,'$.valid_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
   json_extract(cp.state,'$.valid_until_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))
   FROM crm_contact_point_records cp WHERE cp.tenant=p.tenant AND cp.id=p.contact_point_id AND cp.party_id=p.party_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),
    json_extract(state,'$.effective_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.expires_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.withdrawn_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)))
   FROM (SELECT id,version,state FROM crm_consent_records WHERE tenant=p.tenant AND party_id=p.party_id ORDER BY id))
 ) AS revision FROM (
 SELECT p.tenant,p.thread_id,NULL AS participant_source_id,p.party_id,p.contact_point_id,p.revision
 FROM crm_sms_reply_policy p JOIN crm_phone_threads t ON t.tenant=p.tenant AND t.thread_id=p.thread_id
 WHERE t.group_conversation=0
 UNION ALL
 SELECT t.tenant,t.thread_id,l.participant_source_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='sms')
 ) AS revision
 FROM crm_phone_threads t JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
 WHERE t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=t.tenant
   AND r.source_id=t.source_id AND r.thread_id=t.thread_id AND r.participant_source_id=l.participant_source_id
   AND r.channel='sms' AND r.direction='inbound')
 ) p;

DROP VIEW crm_web_chat_recipient_policy;
CREATE VIEW crm_web_chat_recipient_policy AS
 SELECT p.tenant,p.thread_id,p.participant_source_id,p.party_id,p.contact_point_id,
 json_array(json(p.revision),
  (SELECT json_array(
   json_extract(cp.state,'$.valid_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
   json_extract(cp.state,'$.valid_until_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))
   FROM crm_contact_point_records cp WHERE cp.tenant=p.tenant AND cp.id=p.contact_point_id AND cp.party_id=p.party_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),
    json_extract(state,'$.effective_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.expires_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.withdrawn_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)))
   FROM (SELECT id,version,state FROM crm_consent_records WHERE tenant=p.tenant AND party_id=p.party_id ORDER BY id))
 ) AS revision FROM (
 SELECT p.tenant,p.thread_id,NULL AS participant_source_id,p.party_id,p.contact_point_id,p.revision
 FROM crm_web_chat_reply_policy p JOIN crm_web_chat_threads t ON t.tenant=p.tenant AND t.thread_id=p.thread_id
 WHERE t.group_conversation=0
 UNION ALL
 SELECT t.tenant,t.thread_id,l.participant_source_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='web_chat')
 ) AS revision
 FROM crm_web_chat_threads t JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
 WHERE t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant
   AND e.source_id=t.source_id AND e.thread_id=t.thread_id AND e.participant_source_id=l.participant_source_id
   AND e.kind='visitor')
 ) p;

-- Exact published pipeline revision read from original immutable receipt states.
CREATE INDEX idx_crm_sales_pipeline_receipt_revision ON crm_sales_pipeline_receipts(
 tenant,json_extract(state,'$.pipeline_id'),CAST(json_extract(state,'$.version') AS INTEGER));

-- Published saved-view filter definitions remain in original Sales receipts.
CREATE INDEX idx_crm_sales_view_receipt_revision ON crm_sales_saved_view_receipts(
 tenant,json_extract(state,'$.view_id'),CAST(json_extract(state,'$.version') AS INTEGER));

-- Existing in-app contact preparation channel, scoped to the signed recipient.
CREATE INDEX idx_crm_purpose_contact_personal ON crm_purpose_contact_intents(tenant,assignee_identity,state,id);

-- P219: original recipient acknowledgement uses the existing event ledger.
DROP TRIGGER crm_purpose_contact_update_guard;
CREATE TRIGGER crm_purpose_contact_update_guard BEFORE UPDATE ON crm_purpose_contact_intents
WHEN OLD.state<>'completed' BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.party_id<>OLD.party_id
 OR NEW.contact_point_id<>OLD.contact_point_id OR NEW.account_id<>OLD.account_id OR NEW.purpose<>OLD.purpose
 OR NEW.subject<>OLD.subject OR NEW.assignee_identity<>OLD.assignee_identity OR NEW.assignee_version<>OLD.assignee_version
 OR NEW.publisher_identity<>OLD.publisher_identity OR NEW.publisher_version<>OLD.publisher_version
 OR NEW.cadence_enrollment_id IS NOT OLD.cadence_enrollment_id
 OR NEW.task_id<>OLD.task_id OR NEW.due_at<>OLD.due_at OR NEW.version<>OLD.version+1
 OR OLD.state NOT IN ('queued','claimed')
 OR (NEW.state='cancelled' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))
 OR (NEW.state<>'cancelled' AND NEW.actor_identity<>'service:crm-automation')
 OR (NEW.state IN ('claimed','denied') AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_policy p WHERE p.tenant=NEW.tenant
  AND p.id=NEW.id AND (NEW.state='denied' OR p.authority=1) AND p.revision=NEW.policy_revision))
 OR (NEW.state='completed' AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e
  JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id
  WHERE e.tenant=NEW.tenant AND e.intent_id=NEW.id AND e.task_request_id=NEW.task_request_id))
 OR (NEW.state<>'completed' AND EXISTS(SELECT 1 FROM crm_purpose_contact_effects e
  WHERE e.tenant=NEW.tenant AND e.intent_id=NEW.id))
 THEN RAISE(ABORT,'PURPOSE_CONTACT_TRANSITION_FENCE') END;
END;

CREATE TRIGGER crm_purpose_contact_notification_guard BEFORE UPDATE ON crm_purpose_contact_intents
WHEN OLD.state='completed' BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.party_id<>OLD.party_id
 OR NEW.contact_point_id<>OLD.contact_point_id OR NEW.account_id<>OLD.account_id OR NEW.purpose<>OLD.purpose
 OR NEW.subject<>OLD.subject OR NEW.assignee_identity<>OLD.assignee_identity OR NEW.assignee_version<>OLD.assignee_version
 OR NEW.publisher_identity<>OLD.publisher_identity OR NEW.publisher_version<>OLD.publisher_version
 OR NEW.cadence_enrollment_id IS NOT OLD.cadence_enrollment_id OR NEW.task_id<>OLD.task_id OR NEW.due_at<>OLD.due_at
 OR NEW.next_check_at<>OLD.next_check_at OR NEW.state<>OLD.state OR NEW.version<>OLD.version+1
 OR NEW.policy_revision IS NOT OLD.policy_revision OR NEW.outcome_code<>OLD.outcome_code OR NEW.task_request_id IS NOT OLD.task_request_id
 OR NEW.actor_identity<>OLD.assignee_identity OR NEW.actor_identity LIKE 'service:%'
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=OLD.tenant AND u.email=NEW.actor_identity AND u.active=1 AND u.role IN ('admin','viewer'))
 OR NOT EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=OLD.tenant AND t.id=OLD.task_id AND t.account_id=OLD.account_id AND json_extract(t.state,'$.status')='open' AND json_extract(t.state,'$.owner.actor_id')=OLD.assignee_identity)
 OR NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE e.tenant=OLD.tenant AND e.intent_id=OLD.id AND e.task_id=OLD.task_id AND e.party_id=OLD.party_id AND e.task_request_id=OLD.task_request_id)
 OR EXISTS(SELECT 1 FROM crm_purpose_contact_events n WHERE n.tenant=OLD.tenant AND n.intent_id=OLD.id AND n.outcome_code='NOTIFICATION_ACKNOWLEDGED')
 THEN RAISE(ABORT,'PURPOSE_CONTACT_NOTIFICATION_FENCE') END;
END;
DROP TRIGGER crm_purpose_contact_update_event;
CREATE TRIGGER crm_purpose_contact_update_event AFTER UPDATE ON crm_purpose_contact_intents BEGIN
 INSERT INTO crm_purpose_contact_events VALUES(NEW.tenant,NEW.id,NEW.version,NEW.state,CASE WHEN OLD.state='completed' THEN 'NOTIFICATION_ACKNOWLEDGED' ELSE NEW.outcome_code END,
  NEW.task_request_id,NEW.actor_identity,NEW.request_id,NEW.idem_key,NEW.command_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE WHEN OLD.state='completed' THEN 'communications.purpose_contact.notification_acknowledged' ELSE 'communications.purpose_contact.'||NEW.state END,NEW.id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;


-- P225: concrete producer publication in the original sync receipt journal.
-- The event contains only exact source coordinates, never a copied Party
-- payload or an invented acknowledgement by a consumer.
CREATE UNIQUE INDEX crm_sync_publication_event_identity
 ON crm_customer_data_sync_receipts(tenant,json_extract(state,'$.event_id'))
 WHERE json_extract(state,'$.kind')='outbound_publication_v1';
CREATE INDEX crm_sync_publication_source_page
 ON crm_customer_data_sync_receipts(tenant,json_extract(state,'$.coordinate.source_id'),json_extract(state,'$.contract_revision'),json_extract(state,'$.event_id'))
 WHERE json_extract(state,'$.kind')='outbound_publication_v1';
CREATE INDEX crm_sync_publication_subject_page
 ON crm_customer_data_sync_receipts(tenant,json_extract(state,'$.coordinate.party_id'),json_extract(state,'$.event_id'))
 WHERE json_extract(state,'$.kind')='outbound_publication_v1';
CREATE TRIGGER crm_sync_publication_guard BEFORE INSERT ON crm_customer_data_sync_receipts
WHEN json_extract(NEW.state,'$.kind')='outbound_publication_v1' BEGIN
 SELECT CASE WHEN length(json_extract(NEW.state,'$.event_id'))<>64 OR length(NEW.digest)<>64
 OR json_type(NEW.state,'$.coordinate') IS NOT 'object'
 OR json_type(NEW.state,'$.coordinate.party_version') IS NOT 'integer'
 OR json_extract(NEW.state,'$.coordinate.party_version')<=0
 OR json_type(NEW.state,'$.contract_revision') IS NOT 'integer'
 OR json_extract(NEW.state,'$.contract_revision')<0
 OR CASE WHEN json_extract(NEW.state,'$.actor')='service:crm-automation' OR NEW.key LIKE 'automation-%'
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.key)
 THEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_live_owner_admission l
 JOIN crm_account_records a ON a.tenant=l.tenant AND a.id=json_extract(l.intent_json,'$.publish_outbound.account_id')
 WHERE l.tenant=NEW.tenant AND l.effect_key=NEW.key AND l.request_id=NEW.original_request_id
 AND l.actor='service:crm-automation' AND l.actor=json_extract(NEW.state,'$.actor')
 AND l.action_kind='publish_outbound' AND l.source_schedule_millis>0
 AND json_extract(l.intent_json,'$.resource_id')=NEW.key
 AND json_extract(l.intent_json,'$.expected_resource_version')=0
 AND json_extract(l.intent_json,'$.account_id')=a.id
 AND json_extract(a.state,'$.status')='active'
 AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') p WHERE json_extract(p.value,'$.party_id')=json_extract(NEW.state,'$.coordinate.party_id'))
 AND json_extract(l.intent_json,'$.publish_outbound.source_id')=json_extract(NEW.state,'$.coordinate.source_id')
 AND json_extract(l.intent_json,'$.publish_outbound.party_id')=json_extract(NEW.state,'$.coordinate.party_id')
 AND json_extract(l.intent_json,'$.publish_outbound.party_version')=json_extract(NEW.state,'$.coordinate.party_version')
 AND json_extract(l.intent_json,'$.publish_outbound.external_id_sha256')=json_extract(NEW.state,'$.coordinate.external_id_sha256')
 AND json_extract(l.intent_json,'$.publish_outbound.envelope_sha256')=json_extract(NEW.state,'$.coordinate.envelope_sha256')
 AND json_extract(l.intent_json,'$.publish_outbound.contract_revision')=json_extract(NEW.state,'$.contract_revision'))
 ELSE NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(NEW.state,'$.actor') AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%') END
 OR NOT EXISTS(SELECT 1 FROM crm_party_source_identities b JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
 WHERE b.tenant=NEW.tenant AND b.source_id=json_extract(NEW.state,'$.coordinate.source_id')
 AND b.external_id_sha256=json_extract(NEW.state,'$.coordinate.external_id_sha256')
 AND b.party_id=json_extract(NEW.state,'$.coordinate.party_id') AND p.version=json_extract(NEW.state,'$.coordinate.party_version')
 AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_outbound a WHERE a.tenant=b.tenant AND a.source_id=b.source_id AND a.external_id_sha256=b.external_id_sha256 AND a.party_version=p.version)
 AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=b.tenant AND m.status='active' AND (m.source_party=b.party_id OR m.survivor_party=b.party_id))
 AND NOT EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions r WHERE r.tenant=b.tenant AND r.party_id=b.party_id AND r.status='active' AND json_extract(r.state,'$.scope')='processing_and_communication'))
 OR json_extract(NEW.state,'$.contract_revision')<>COALESCE((SELECT MAX(revision) FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=json_extract(NEW.state,'$.coordinate.source_id')),0)
 OR COALESCE((SELECT state FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=json_extract(NEW.state,'$.coordinate.source_id') ORDER BY revision DESC LIMIT 1),'active')<>'active'
 OR EXISTS(SELECT 1 FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND idem_key=NEW.key)
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_PUBLICATION_FENCE') END;
END;
CREATE TRIGGER crm_sync_publication_audit AFTER INSERT ON crm_customer_data_sync_receipts
WHEN json_extract(NEW.state,'$.kind')='outbound_publication_v1' BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.sync.outbound.publish',json_extract(NEW.state,'$.event_id'),datetime('now'),NEW.original_request_id,json_extract(NEW.state,'$.actor'));
END;

-- P220: reuse the original Web Chat reply and receipt owners. The real
-- automation service is admitted only by the exact published action.
DROP TRIGGER crm_web_chat_reply_insert_guard;
CREATE TRIGGER crm_web_chat_reply_insert_guard BEFORE INSERT ON crm_web_chat_replies BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1
 OR CASE WHEN NEW.actor_identity='service:crm-automation' OR NEW.reply_id LIKE 'automation-%' OR NEW.idem_key LIKE 'automation-%'
 THEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_live_owner_admission l
 JOIN crm_account_records a ON a.tenant=l.tenant AND a.id=json_extract(l.intent_json,'$.send_web_chat.account_id')
 JOIN crm_web_chat_recipient_policy p ON p.tenant=l.tenant AND p.thread_id=NEW.thread_id AND p.participant_source_id IS NULL
 JOIN crm_support_reply_template_heads template ON template.tenant=l.tenant AND template.template_id=json_extract(l.intent_json,'$.send_web_chat.template_id')
 WHERE l.tenant=NEW.tenant AND l.effect_key=NEW.reply_id AND NEW.idem_key=NEW.reply_id
 AND l.actor=NEW.actor_identity AND l.actor='service:crm-automation' AND l.request_id=NEW.request_id
 AND l.action_kind='send_web_chat' AND l.source_schedule_millis>0 AND NEW.participant_source_id IS NULL
 AND json_extract(l.intent_json,'$.resource_id')=NEW.reply_id
 AND json_extract(l.intent_json,'$.expected_resource_version')=0
 AND json_extract(l.intent_json,'$.send_web_chat.thread_id')=NEW.thread_id
 AND json_extract(l.intent_json,'$.send_web_chat.thread_version')=NEW.thread_version
 AND json_extract(l.intent_json,'$.send_web_chat.employee_identity')=NEW.employee_identity
 AND json_extract(l.intent_json,'$.send_web_chat.source_version')=NEW.source_version
 AND json_extract(l.intent_json,'$.send_web_chat.grant_version')=NEW.grant_version
 AND json_extract(l.intent_json,'$.send_web_chat.membership_version')=NEW.membership_version
 AND json_extract(l.intent_json,'$.account_id')=a.id
 AND json_extract(a.state,'$.status')='active'
 AND p.party_id=json_extract(l.intent_json,'$.send_web_chat.party_id')
 AND p.contact_point_id=json_extract(l.intent_json,'$.send_web_chat.contact_point_id')
 AND p.party_id IS NOT NULL AND p.contact_point_id IS NOT NULL
 AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') x WHERE json_extract(x.value,'$.party_id')=p.party_id)
 AND template.active=1 AND json_array_length(template.steps)=0
 AND template.version=json_extract(l.intent_json,'$.send_web_chat.template_version'))
 ELSE NEW.actor_identity<>NEW.employee_identity END
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t JOIN crm_web_chat_sources s
   ON s.tenant=t.tenant AND s.source_id=t.source_id
   JOIN crm_web_chat_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=NEW.employee_identity
   JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=NEW.employee_identity
   JOIN crm_web_chat_recipient_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id AND p.participant_source_id IS NEW.participant_source_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id
   AND t.handling='human' AND t.assigned_identity=NEW.employee_identity AND t.version=NEW.thread_version
   AND s.enabled=1 AND s.version=NEW.source_version AND g.enabled=1 AND g.version=NEW.grant_version
   AND u.active=1 AND u.email NOT LIKE 'service:%' AND u.version=NEW.membership_version AND p.revision=NEW.policy_revision
   AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.thread_id=t.thread_id AND e.kind='visitor'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_QUEUE_FENCE') END;
END;

CREATE TRIGGER crm_web_chat_workflow_begin_guard BEFORE UPDATE ON crm_web_chat_replies
WHEN NEW.state='started' AND (OLD.reply_id LIKE 'automation-%' OR EXISTS(SELECT 1 FROM crm_web_chat_receipts r WHERE r.tenant=OLD.tenant AND r.resource_id=OLD.reply_id AND r.idem_key=OLD.reply_id AND r.operation='queue_reply' AND r.actor_identity='service:crm-automation'))
BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents l
 JOIN crm_activity_automation_runs run ON run.tenant=l.tenant AND run.seq=l.run_seq
 JOIN crm_activity_automation_rules rule ON rule.tenant=run.tenant AND rule.id=run.rule_id AND rule.enabled=1 AND rule.version=run.rule_version
 JOIN crm_activity_automation_rule_authority v ON v.tenant=run.tenant AND v.rule_id=run.rule_id AND v.version=run.rule_version
 JOIN crm_activity_automation_action_confirmations c ON c.tenant=l.tenant AND c.run_seq=l.run_seq AND c.action_number=l.action_number
 JOIN crm_web_chat_receipts r ON r.tenant=l.tenant AND r.idem_key=l.effect_key AND r.original_request_id=c.receipt_request_id
 JOIN crm_account_records a ON a.tenant=l.tenant AND a.id=json_extract(l.intent_json,'$.send_web_chat.account_id')
 JOIN crm_web_chat_recipient_policy p ON p.tenant=l.tenant AND p.thread_id=NEW.thread_id AND p.participant_source_id IS NULL
 JOIN crm_support_reply_template_heads template ON template.tenant=l.tenant AND template.template_id=json_extract(l.intent_json,'$.send_web_chat.template_id')
 WHERE l.tenant=NEW.tenant AND l.effect_key=NEW.reply_id AND l.capability_version=2 AND l.action_kind='send_web_chat'
 AND run.status='committed' AND run.source_schedule_millis>0
 AND r.resource_id=NEW.reply_id AND r.resource_version=1 AND r.operation='queue_reply' AND r.actor_identity='service:crm-automation'
 AND NEW.participant_source_id IS NULL
 AND json_extract(l.intent_json,'$.resource_id')=NEW.reply_id
 AND json_extract(l.intent_json,'$.expected_resource_version')=0
 AND json_extract(l.intent_json,'$.send_web_chat.thread_id')=NEW.thread_id
 AND json_extract(l.intent_json,'$.send_web_chat.thread_version')=NEW.thread_version
 AND json_extract(l.intent_json,'$.send_web_chat.employee_identity')=NEW.employee_identity
 AND json_extract(l.intent_json,'$.send_web_chat.source_version')=NEW.source_version
 AND json_extract(l.intent_json,'$.send_web_chat.grant_version')=NEW.grant_version
 AND json_extract(l.intent_json,'$.send_web_chat.membership_version')=NEW.membership_version
 AND json_extract(l.intent_json,'$.account_id')=a.id
 AND json_extract(a.state,'$.status')='active'
 AND p.party_id=json_extract(l.intent_json,'$.send_web_chat.party_id')
 AND p.contact_point_id=json_extract(l.intent_json,'$.send_web_chat.contact_point_id')
 AND p.party_id IS NOT NULL AND p.contact_point_id IS NOT NULL
 AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') x WHERE json_extract(x.value,'$.party_id')=p.party_id)
 AND template.active=1 AND json_array_length(template.steps)=0
 AND template.version=json_extract(l.intent_json,'$.send_web_chat.template_version')
 ) THEN RAISE(ABORT,'AUTOMATION_WEB_CHAT_BEGIN_FENCE') END;
END;
