-- W11A: add the bounded CreateOrder action to the original graph without changing historical intents or receipts.
PRAGMA defer_foreign_keys=ON;
CREATE TABLE crm_automation_intents_0123 AS SELECT rowid AS original_rowid,* FROM crm_activity_automation_action_intents;
DROP TABLE crm_activity_automation_action_intents;
CREATE TABLE crm_activity_automation_action_intents (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL CHECK(action_number BETWEEN 1 AND 16),
 action_kind TEXT NOT NULL CHECK(action_kind IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order')),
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
 SELECT original_rowid,tenant,run_seq,action_number,action_kind,capability_version,effect_key,intent_json FROM crm_automation_intents_0123;
DROP TABLE crm_automation_intents_0123;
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
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0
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
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') THEN 0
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
 WHERE i.tenant=NEW.tenant AND i.action_kind IN ('update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') AND i.effect_key=NEW.idem_key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE'); END;
-- Only the original event, receipt, audit and durable admission prove the effect.
CREATE VIEW crm_order_automation_owner_receipts AS
 SELECT i.tenant,i.effect_key AS key,r.digest,r.state,r.original_request_id,
 e.order_id AS resource_id,e.version AS resource_version
 FROM crm_activity_automation_action_intents i
 JOIN crm_order_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 JOIN crm_order_events e ON e.tenant=r.tenant AND e.order_id=r.order_id AND e.version=r.version
 AND e.idempotency_key=r.key AND e.idempotency_digest=r.digest
 AND e.request_id=r.original_request_id AND e.snapshot=r.state
 WHERE i.capability_version=2 AND i.action_kind='create_order'
 AND e.action='create' AND e.version=1 AND e.actor='service:crm-automation'
 AND e.order_id=i.effect_key AND e.order_id=json_extract(i.intent_json,'$.resource_id')
 AND json_extract(i.intent_json,'$.expected_resource_version')=0
 AND e.account_id=json_extract(i.intent_json,'$.create_order.account_id')
 AND e.account_id=json_extract(i.intent_json,'$.account_id')
 AND e.quote_id=json_extract(i.intent_json,'$.create_order.quote_id')
 AND e.quote_revision=json_extract(i.intent_json,'$.create_order.quote_revision')
 AND json_extract(e.quote_snapshot,'$.accepted_event_version')=json_extract(i.intent_json,'$.create_order.quote_version')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d WHERE d.tenant=i.tenant
 AND d.run_seq=i.run_seq AND d.action_number=i.action_number AND d.request_id=e.request_id AND d.actor=e.actor)
 AND EXISTS(SELECT 1 FROM crm_audit a WHERE a.tenant_id=e.tenant AND a.action='orders.create'
 AND a.subject_id=e.order_id AND a.request_id=e.request_id AND a.actor=e.actor);

-- Fresh effects must satisfy the existing live owner admission, plus the
-- exact original accepted revision and current active Account.
CREATE VIEW crm_order_automation_create_authority AS
 SELECT l.tenant,l.effect_key,l.request_id,l.effect_key AS order_id,
 q.quote_id,q.quote_revision,q.accepted_event_version AS quote_version,q.account_id,
 q.accepted_request_id,q.accepted_event_at_unix_nanos
 FROM crm_activity_automation_live_owner_admission l
 JOIN crm_order_create_authority q ON q.tenant=l.tenant
 AND q.quote_id=json_extract(l.intent_json,'$.create_order.quote_id')
 AND q.quote_revision=json_extract(l.intent_json,'$.create_order.quote_revision')
 AND q.accepted_event_version=json_extract(l.intent_json,'$.create_order.quote_version')
 AND q.account_id=json_extract(l.intent_json,'$.create_order.account_id')
 AND q.account_id=json_extract(l.intent_json,'$.account_id')
 WHERE l.action_kind='create_order' AND l.actor='service:crm-automation'
 AND l.source_schedule_millis>0
 AND json_extract(l.intent_json,'$.resource_id')=l.effect_key
 AND json_extract(l.intent_json,'$.expected_resource_version')=0;

CREATE TRIGGER crm_order_automation_effect_guard BEFORE INSERT ON crm_order_events
WHEN NEW.actor='service:crm-automation'
 OR (length(NEW.idempotency_key)=75 AND substr(NEW.idempotency_key,1,11)='automation-'
 AND substr(NEW.idempotency_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idempotency_key)
BEGIN
 SELECT RAISE(ABORT,'ORDERS_AUTOMATION_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_order_automation_create_authority a
 WHERE a.tenant=NEW.tenant AND a.effect_key=NEW.idempotency_key AND a.request_id=NEW.request_id
 AND a.order_id=NEW.order_id AND a.account_id=NEW.account_id
 AND a.quote_id=NEW.quote_id AND a.quote_revision=NEW.quote_revision
 AND a.quote_version=json_extract(NEW.quote_snapshot,'$.accepted_event_version')
 AND a.accepted_request_id=json_extract(NEW.quote_snapshot,'$.accepted_request_id')
 AND a.accepted_event_at_unix_nanos=json_extract(NEW.quote_snapshot,'$.accepted_event_at_unix_nanos')
 AND NEW.actor='service:crm-automation' AND NEW.action='create' AND NEW.version=1);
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
 AND EXISTS(SELECT 1 FROM crm_audit a WHERE a.tenant_id=r.tenant AND a.action='communications.web_chat.reply.queued' AND a.subject_id=r.resource_id AND a.request_id=r.original_request_id AND a.actor=r.actor_identity)
 UNION ALL
 SELECT tenant,key,digest,state,original_request_id,resource_id,resource_version FROM crm_order_automation_owner_receipts;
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
   AND (i.action_kind IN ('advance_stage','enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','publish_outbound','send_web_chat','escalate_sla','apply_project_template','approve_quote','create_order') OR EXISTS(SELECT 1 FROM crm_activity_task_records t
    WHERE t.tenant=i.tenant AND t.id=COALESCE(json_extract(i.intent_json,'$.resource_id'),i.effect_key)))))
 THEN RAISE(ABORT,'AUTOMATION_TASK_RECEIPT_REQUIRED') END;
END;

CREATE TRIGGER crm_activity_automation_create_order_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ORDER_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_order' AND json_type(n.value,'$.create_order') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='create_order' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.create_order') IS NOT 'object'
 OR json_extract(n.value,'$.create_order.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.create_order.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_order.quote_id')))=0
 OR json_type(n.value,'$.create_order.quote_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.create_order.quote_revision')<1
 OR json_type(n.value,'$.create_order.quote_version') IS NOT 'integer'
 OR json_extract(n.value,'$.create_order.quote_version')<json_extract(n.value,'$.create_order.quote_revision')
 OR json_extract(n.value,'$.create_order.quote_version')>=9223372036854775807
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='create_order'
 AND json_extract(d.value,'$.create_order.quote_id')=json_extract(n.value,'$.create_order.quote_id')
 AND json_extract(d.value,'$.create_order.quote_revision')=json_extract(n.value,'$.create_order.quote_revision'))<>1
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
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_order_create_authority q
 WHERE q.tenant=NEW.tenant AND q.quote_id=json_extract(n.value,'$.create_order.quote_id')
 AND q.quote_revision=json_extract(n.value,'$.create_order.quote_revision')
 AND q.accepted_event_version=json_extract(n.value,'$.create_order.quote_version')
 AND q.account_id=NEW.schedule_account_id)))));
END;

CREATE TRIGGER crm_activity_automation_create_order_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ORDER_RULE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'create_order' AND json_type(n.value,'$.create_order') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='create_order' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0 OR NEW.omit_primary_task<>1
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR json_type(n.value,'$.create_order') IS NOT 'object'
 OR json_extract(n.value,'$.create_order.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.create_order.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.create_order.quote_id')))=0
 OR json_type(n.value,'$.create_order.quote_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.create_order.quote_revision')<1
 OR json_type(n.value,'$.create_order.quote_version') IS NOT 'integer'
 OR json_extract(n.value,'$.create_order.quote_version')<json_extract(n.value,'$.create_order.quote_revision')
 OR json_extract(n.value,'$.create_order.quote_version')>=9223372036854775807
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='create_order'
 AND json_extract(d.value,'$.create_order.quote_id')=json_extract(n.value,'$.create_order.quote_id')
 AND json_extract(d.value,'$.create_order.quote_revision')=json_extract(n.value,'$.create_order.quote_revision'))<>1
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
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_order_create_authority q
 WHERE q.tenant=NEW.tenant AND q.quote_id=json_extract(n.value,'$.create_order.quote_id')
 AND q.quote_revision=json_extract(n.value,'$.create_order.quote_revision')
 AND q.accepted_event_version=json_extract(n.value,'$.create_order.quote_version')
 AND q.account_id=NEW.schedule_account_id)))));
END;

CREATE TRIGGER crm_activity_automation_create_order_claim_guard
BEFORE INSERT ON crm_activity_automation_runs WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ORDER_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='create_order' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_type(i.value,'$.create_order') IS NOT 'object'
 OR json_type(n.value,'$.create_order') IS NOT 'object'
 OR (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(i.value,'$.create_order') ORDER BY key,type,value))
 IS NOT (SELECT json_group_array(json_array(key,type,value)) FROM (
 SELECT key,type,value FROM json_each(n.value,'$.create_order') ORDER BY key,type,value))
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.create_order.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL
 OR json_extract(i.value,'$.subject') IS NOT 'CreateOrder'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

