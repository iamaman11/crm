-- Original Access owner: one tenant-scoped immutable sequence of presentation
-- publications. Version zero is built-in; each successful insert is its own receipt.
CREATE TABLE crm_access_workspace_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
 workspace_name TEXT NOT NULL CHECK(length(workspace_name) BETWEEN 1 AND 80 AND trim(workspace_name)=workspace_name),
 format_locale TEXT NOT NULL CHECK(format_locale IN ('ru-RU','en-GB','pl-PL')),
 home_section TEXT NOT NULL CHECK(home_section IN ('accounts','workday','sales','tasks','service','projects','customer-success','insights')),
 navigation_profile TEXT NOT NULL DEFAULT 'standard' CHECK(navigation_profile IN ('standard','sales','service','operations')),
 display_timezone TEXT NOT NULL DEFAULT '' CHECK(display_timezone IN ('','UTC','Europe/Warsaw','Europe/Minsk','Europe/London','America/New_York','America/Los_Angeles','Asia/Dubai','Asia/Singapore')),
 automation_history_view TEXT NOT NULL DEFAULT '' CHECK(automation_history_view IN ('','pending','errors','cancelled')),
 process_text_field TEXT NOT NULL DEFAULT '' CHECK(length(process_text_field)<=60 AND trim(process_text_field)=process_text_field),
 process_number_field TEXT NOT NULL DEFAULT '' CHECK(length(process_number_field)<=60 AND trim(process_number_field)=process_number_field AND (process_number_field='' OR lower(process_number_field)<>lower(process_text_field))),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,version),
 UNIQUE(tenant,idem_key)
);
CREATE TRIGGER crm_access_workspace_insert_guard BEFORE INSERT ON crm_access_workspace_versions
BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_access_workspace_versions WHERE tenant=NEW.tenant),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 THEN RAISE(ABORT,'ACCESS_WORKSPACE_PUBLICATION_FENCE') END;
END;
CREATE TRIGGER crm_access_workspace_no_update BEFORE UPDATE ON crm_access_workspace_versions
BEGIN SELECT RAISE(ABORT,'ACCESS_WORKSPACE_VERSION_IMMUTABLE'); END;
CREATE TRIGGER crm_access_workspace_no_delete BEFORE DELETE ON crm_access_workspace_versions
BEGIN SELECT RAISE(ABORT,'ACCESS_WORKSPACE_VERSION_RETAINED'); END;
CREATE TRIGGER crm_access_workspace_audit AFTER INSERT ON crm_access_workspace_versions
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'access.workspace.publish','workspace',datetime('now'),NEW.request_id,NEW.actor);
END;

-- Draft versions never participate in the published rule table or scheduler.
CREATE TABLE crm_activity_automation_draft_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 rule_id TEXT NOT NULL,
 draft_version INTEGER NOT NULL CHECK(draft_version BETWEEN 1 AND 9007199254740991),
 base_version INTEGER NOT NULL CHECK(base_version BETWEEN 0 AND 9007199254740990),
 state TEXT NOT NULL CHECK(json_valid(state)),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 digest TEXT NOT NULL,
 PRIMARY KEY(tenant,rule_id,draft_version),
 UNIQUE(tenant,idem_key)
);
CREATE TRIGGER crm_activity_automation_draft_guard BEFORE INSERT ON crm_activity_automation_draft_versions
BEGIN
 SELECT CASE WHEN NEW.draft_version<>COALESCE((SELECT MAX(draft_version) FROM crm_activity_automation_draft_versions WHERE tenant=NEW.tenant AND rule_id=NEW.rule_id),0)+1
 OR NEW.base_version<>COALESCE((SELECT version FROM crm_activity_automation_rules WHERE tenant=NEW.tenant AND id=NEW.rule_id),0)
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 THEN RAISE(ABORT,'AUTOMATION_DRAFT_FENCE') END;
END;
CREATE TRIGGER crm_activity_automation_draft_immutable BEFORE UPDATE ON crm_activity_automation_draft_versions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DRAFT_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_draft_retained BEFORE DELETE ON crm_activity_automation_draft_versions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DRAFT_RETAINED'); END;
CREATE TRIGGER crm_activity_automation_draft_audit AFTER INSERT ON crm_activity_automation_draft_versions
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'automation.draft.save',NEW.rule_id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Stable keyset read of the original audit, no copied log or new writer.
CREATE INDEX idx_crm_audit_admin_history ON crm_audit(tenant_id,created_at DESC,id DESC);

-- Terminal retirement is part of the existing rule publication. This reserved
-- Wave 10 migration has not been applied to the frozen or production schema.
ALTER TABLE crm_activity_automation_rules ADD COLUMN draft_actions_json TEXT NOT NULL DEFAULT ''
 CHECK(draft_actions_json='' OR (json_valid(draft_actions_json) AND json_type(draft_actions_json)='array'));
ALTER TABLE crm_activity_automation_runs ADD COLUMN graph_task_intents_json TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(graph_task_intents_json) AND json_type(graph_task_intents_json)='array'
 AND graph_task_intents_json=json(graph_task_intents_json)
 AND json_array_length(graph_task_intents_json) BETWEEN 0 AND 15);
ALTER TABLE crm_activity_automation_rules ADD COLUMN retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1) AND (retired=0 OR enabled=0));
CREATE TRIGGER crm_activity_automation_rule_retired_insert_guard BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.retired<>0 BEGIN SELECT RAISE(ABORT,'AUTOMATION_RETIRE_EXISTING_RULE_ONLY'); END;
CREATE TRIGGER crm_activity_automation_rule_retired_update_guard BEFORE UPDATE ON crm_activity_automation_rules
WHEN OLD.retired=1 OR (NEW.retired=1 AND NEW.version<>OLD.version+1)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_RETIRED'); END;

-- Zero represents the historical High default and keeps old receipt digests.
ALTER TABLE crm_activity_automation_rules ADD COLUMN task_priority INTEGER NOT NULL DEFAULT 0 CHECK(task_priority IN (0,1,2,4));

ALTER TABLE crm_activity_automation_rules ADD COLUMN reminder_after_seconds INTEGER NOT NULL DEFAULT 0 CHECK(reminder_after_seconds BETWEEN 0 AND due_after_seconds);

-- Exactly one typed owner. The historical NOT NULL employee column retains
-- a reserved internal discriminator for team-owned rules; never exposed as an email.
ALTER TABLE crm_activity_automation_rules ADD COLUMN owner_team_id TEXT NOT NULL DEFAULT ''
 CHECK((owner_team_id='' AND assignee_email<>'team:') OR (owner_team_id<>'' AND assignee_email='team:'));
-- Bounded tenant-defined metadata on the original Process record. Values are
-- checked against the exact published Access schema, then pinned in the same
-- immutable rule version and receipt.
ALTER TABLE crm_activity_automation_rules ADD COLUMN process_metadata_json TEXT NOT NULL DEFAULT ''
 CHECK(process_metadata_json='' OR (json_valid(process_metadata_json) AND COALESCE(
 json_type(process_metadata_json,'$.workspace_version')='integer'
 AND json_extract(process_metadata_json,'$.workspace_version') BETWEEN 1 AND 9007199254740991
 AND json_type(process_metadata_json,'$.text_label')='text'
 AND json_type(process_metadata_json,'$.text_value')='text'
 AND json_type(process_metadata_json,'$.number_label')='text'
 AND (json_extract(process_metadata_json,'$.text_label')<>'' OR json_extract(process_metadata_json,'$.number_label')<>'')
 AND ((json_extract(process_metadata_json,'$.text_label')='' AND json_extract(process_metadata_json,'$.text_value')='')
 OR (json_extract(process_metadata_json,'$.text_label')<>'' AND length(json_extract(process_metadata_json,'$.text_value')) BETWEEN 1 AND 240
 AND trim(json_extract(process_metadata_json,'$.text_value'))=json_extract(process_metadata_json,'$.text_value')))
 AND ((json_extract(process_metadata_json,'$.number_label')='' AND json_type(process_metadata_json,'$.number_value')='null')
 OR (json_extract(process_metadata_json,'$.number_label')<>'' AND json_type(process_metadata_json,'$.number_value')='integer'
 AND json_extract(process_metadata_json,'$.number_value') BETWEEN 0 AND 1000000)),0)));
ALTER TABLE crm_activity_automation_rules ADD COLUMN action_source_rule_id TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules ADD COLUMN action_source_version INTEGER NOT NULL DEFAULT 0
 CHECK(action_source_version BETWEEN 0 AND 9007199254740991 AND ((action_source_rule_id='' AND action_source_version=0) OR (action_source_rule_id<>'' AND action_source_version>0)));
CREATE TRIGGER crm_activity_automation_metadata_insert BEFORE INSERT ON crm_activity_automation_rules
WHEN (NEW.process_metadata_json<>'' AND NOT EXISTS(
 SELECT 1 FROM crm_access_workspace_versions w WHERE w.tenant=NEW.tenant
 AND w.version=json_extract(NULLIF(NEW.process_metadata_json,''),'$.workspace_version')
 AND w.process_text_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label')
 AND w.process_number_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label')))
 OR (NEW.enabled=1 AND (
 COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label'),'')<>
 COALESCE((SELECT process_text_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label'),'')<>
 COALESCE((SELECT process_number_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH'); END;
CREATE TRIGGER crm_activity_automation_metadata_update BEFORE UPDATE OF version ON crm_activity_automation_rules
WHEN (NEW.process_metadata_json<>'' AND NOT EXISTS(
 SELECT 1 FROM crm_access_workspace_versions w WHERE w.tenant=NEW.tenant
 AND w.version=json_extract(NULLIF(NEW.process_metadata_json,''),'$.workspace_version')
 AND w.process_text_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label')
 AND w.process_number_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label')))
 OR (NEW.enabled=1 AND (
 COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label'),'')<>
 COALESCE((SELECT process_text_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label'),'')<>
 COALESCE((SELECT process_number_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH'); END;
DROP TRIGGER crm_activity_automation_rule_assignee_insert;
DROP TRIGGER crm_activity_automation_rule_assignee_update;
CREATE VIEW crm_activity_automation_eligible_team AS
 SELECT DISTINCT tm.tenant,tm.id FROM crm_access_teams tm
 JOIN json_each(tm.state,'$.member_emails') m
 JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value AND u.active=1
 WHERE json_extract(tm.state,'$.active')=1 AND u.email NOT LIKE 'service:%';
CREATE TRIGGER crm_activity_automation_rule_assignee_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.enabled=1 AND NOT (
 (NEW.owner_team_id='' AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant
 AND email=NEW.assignee_email AND active=1 AND role IN ('admin','viewer') AND email NOT LIKE 'service:%'))
 OR (NEW.owner_team_id<>'' AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team
 WHERE tenant=NEW.tenant AND id=NEW.owner_team_id)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ASSIGNEE_NOT_ACTIVE'); END;
CREATE TRIGGER crm_activity_automation_rule_assignee_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.enabled=1 AND NOT (
 (NEW.owner_team_id='' AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant
 AND email=NEW.assignee_email AND active=1 AND role IN ('admin','viewer') AND email NOT LIKE 'service:%'))
 OR (NEW.owner_team_id<>'' AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team
 WHERE tenant=NEW.tenant AND id=NEW.owner_team_id)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ASSIGNEE_NOT_ACTIVE'); END;
CREATE VIEW crm_activity_automation_eligible_owner AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE (json_extract(a.task_intent,'$.owner_team_id') IS NULL AND EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=a.tenant
 AND u.email=json_extract(a.task_intent,'$.assignee_email') AND u.active=1))
 OR EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team e WHERE e.tenant=a.tenant
 AND e.id=json_extract(a.task_intent,'$.owner_team_id'));
CREATE TRIGGER crm_activity_automation_team_effect_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND json_extract(a.task_intent,'$.owner_team_id') IS NOT NULL
 AND (json_extract(NEW.state,'$.owner.team_id') IS NOT json_extract(a.task_intent,'$.owner_team_id')
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner e WHERE e.tenant=a.tenant AND e.run_seq=a.seq)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_OWNER_MISMATCH'); END;

-- Preserve the original publication transaction, now including retirement in
-- both immutable revision and idempotency receipt. Existing rows are untouched.
DROP TRIGGER crm_activity_automation_rule_update_receipt;
CREATE TRIGGER crm_activity_automation_rule_update_receipt
AFTER UPDATE ON crm_activity_automation_rules WHEN NEW.version > OLD.version
BEGIN
 SELECT CASE WHEN NEW.version<>OLD.version+1
 THEN RAISE(ABORT,'AUTOMATION_RULE_VERSION_GAP') END;
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id,publisher_member_version)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'retired',NEW.retired,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
   'import_account_id',NEW.import_account_id,'published_after_import_result_seq',NEW.published_after_import_result_seq,
   'schedule_account_id',NEW.schedule_account_id,'schedule_start_millis',NEW.schedule_start_millis,'schedule_interval_seconds',NEW.schedule_interval_seconds,
   'schedule_calendar_frequency',NEW.schedule_calendar_frequency,'schedule_calendar_interval',NEW.schedule_calendar_interval,
   'schedule_calendar_count',NEW.schedule_calendar_count,'schedule_timezone',NEW.schedule_timezone,
   'schedule_local_start',NEW.schedule_local_start,'schedule_occurrences_json',NEW.schedule_occurrences_json,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
    'published_after_case_event_rowid',NEW.published_after_case_event_rowid,
    'published_after_health_rowid',NEW.published_after_health_rowid,
    'published_after_task_receipt_rowid',NEW.published_after_task_receipt_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'approval_join_any',NEW.approval_join_any,
   'approval_escalation_slot',NEW.approval_escalation_slot,'approval_escalation_approver',NEW.approval_escalation_approver,
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'retired',NEW.retired,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
   'import_account_id',NEW.import_account_id,'published_after_import_result_seq',NEW.published_after_import_result_seq,
   'schedule_account_id',NEW.schedule_account_id,'schedule_start_millis',NEW.schedule_start_millis,'schedule_interval_seconds',NEW.schedule_interval_seconds,
   'schedule_calendar_frequency',NEW.schedule_calendar_frequency,'schedule_calendar_interval',NEW.schedule_calendar_interval,
   'schedule_calendar_count',NEW.schedule_calendar_count,'schedule_timezone',NEW.schedule_timezone,
   'schedule_local_start',NEW.schedule_local_start,'schedule_occurrences_json',NEW.schedule_occurrences_json,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
    'published_after_case_event_rowid',NEW.published_after_case_event_rowid,
    'published_after_health_rowid',NEW.published_after_health_rowid,
    'published_after_task_receipt_rowid',NEW.published_after_task_receipt_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'approval_join_any',NEW.approval_join_any,
   'approval_escalation_slot',NEW.approval_escalation_slot,'approval_escalation_approver',NEW.approval_escalation_approver,
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
  'activities.automation.rule.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

DROP TRIGGER crm_activity_automation_rule_insert_receipt;
CREATE TRIGGER crm_activity_automation_rule_insert_receipt
AFTER INSERT ON crm_activity_automation_rules
BEGIN
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id,publisher_member_version)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
   'import_account_id',NEW.import_account_id,'published_after_import_result_seq',NEW.published_after_import_result_seq,
   'schedule_account_id',NEW.schedule_account_id,'schedule_start_millis',NEW.schedule_start_millis,'schedule_interval_seconds',NEW.schedule_interval_seconds,
   'schedule_calendar_frequency',NEW.schedule_calendar_frequency,'schedule_calendar_interval',NEW.schedule_calendar_interval,
   'schedule_calendar_count',NEW.schedule_calendar_count,'schedule_timezone',NEW.schedule_timezone,
   'schedule_local_start',NEW.schedule_local_start,'schedule_occurrences_json',NEW.schedule_occurrences_json,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
    'published_after_case_event_rowid',NEW.published_after_case_event_rowid,
    'published_after_health_rowid',NEW.published_after_health_rowid,
    'published_after_task_receipt_rowid',NEW.published_after_task_receipt_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'approval_join_any',NEW.approval_join_any,
   'approval_escalation_slot',NEW.approval_escalation_slot,'approval_escalation_approver',NEW.approval_escalation_approver,
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
   'import_account_id',NEW.import_account_id,'published_after_import_result_seq',NEW.published_after_import_result_seq,
   'schedule_account_id',NEW.schedule_account_id,'schedule_start_millis',NEW.schedule_start_millis,'schedule_interval_seconds',NEW.schedule_interval_seconds,
   'schedule_calendar_frequency',NEW.schedule_calendar_frequency,'schedule_calendar_interval',NEW.schedule_calendar_interval,
   'schedule_calendar_count',NEW.schedule_calendar_count,'schedule_timezone',NEW.schedule_timezone,
   'schedule_local_start',NEW.schedule_local_start,'schedule_occurrences_json',NEW.schedule_occurrences_json,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
    'published_after_case_event_rowid',NEW.published_after_case_event_rowid,
    'published_after_health_rowid',NEW.published_after_health_rowid,
    'published_after_task_receipt_rowid',NEW.published_after_task_receipt_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'approval_join_any',NEW.approval_join_any,
   'approval_escalation_slot',NEW.approval_escalation_slot,'approval_escalation_approver',NEW.approval_escalation_approver,
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
  'activities.automation.rule.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- The same immutable first-attempt anchor controls the Task reminder.
CREATE TRIGGER crm_activity_automation_reminder_effect_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND COALESCE(json_extract(v.state,'$.reminder_after_seconds'),0)>0
 AND (a.task_due_anchor_millis<=0 OR json_extract(NEW.state,'$.reminder_at_unix_nanos') IS NOT
 (a.task_due_anchor_millis*1000000+json_extract(v.state,'$.reminder_after_seconds')*1000000000)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_REMINDER_ANCHOR_MISMATCH'); END;

-- A configured action priority is an immutable part of the Task intent.
CREATE TRIGGER crm_activity_automation_priority_effect_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND json_extract(NEW.state,'$.priority') IS NOT json_extract(a.task_intent,'$.priority'))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_PRIORITY_MISMATCH'); END;

-- Durable per-action identity, introduced without changing the existing
-- single-effect executor. Historical matched runs retain their exact Task
-- intent and key; false/unknown runs never acquire an executable action.
CREATE TRIGGER crm_activity_automation_serial_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
 AND (NEW.trigger_kind NOT IN ('interaction_created','deal_created','task_overdue')
 OR json_array_length(NEW.draft_actions_json) NOT BETWEEN 1 AND 15
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE json_type(n.value,'$.key') IS NOT 'text'
 OR json_extract(n.value,'$.key') IN ('','primary')
 OR json_type(n.value,'$.subject') IS NOT 'text'
 OR json_type(n.value,'$.depends_on') IS NOT 'array'
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) k
 WHERE json_extract(k.value,'$.key')=json_extract(n.value,'$.key'))<>1
 OR EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d
 WHERE d.type<>'text' OR (d.value<>'primary' AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND json_extract(p.value,'$.key')=d.value))
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.depends_on') q WHERE q.value=d.value)<>1)
 OR (json_extract(n.value,'$.priority') IS NOT NULL
 AND json_extract(n.value,'$.priority') NOT IN ('low','normal','high','urgent'))
 OR (json_extract(n.value,'$.retry_attempt_limit') IS NOT NULL
 AND (json_type(n.value,'$.retry_attempt_limit')<>'integer'
 OR json_extract(n.value,'$.retry_attempt_limit') NOT BETWEEN 1 AND 5))
 OR (json_extract(n.value,'$.retry_delay_seconds') IS NOT NULL
 AND (json_type(n.value,'$.retry_delay_seconds')<>'integer'
 OR json_extract(n.value,'$.retry_delay_seconds') NOT BETWEEN 1 AND 3600))
 OR (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND (NEW.due_after_seconds<=0 OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000
 OR json_extract(n.value,'$.due_after_seconds')<NEW.reminder_after_seconds))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED'); END;
CREATE TRIGGER crm_activity_automation_serial_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
 AND (NEW.trigger_kind NOT IN ('interaction_created','deal_created','task_overdue')
 OR json_array_length(NEW.draft_actions_json) NOT BETWEEN 1 AND 15
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE json_type(n.value,'$.key') IS NOT 'text'
 OR json_extract(n.value,'$.key') IN ('','primary')
 OR json_type(n.value,'$.subject') IS NOT 'text'
 OR json_type(n.value,'$.depends_on') IS NOT 'array'
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) k
 WHERE json_extract(k.value,'$.key')=json_extract(n.value,'$.key'))<>1
 OR EXISTS(SELECT 1 FROM json_each(n.value,'$.depends_on') d
 WHERE d.type<>'text' OR (d.value<>'primary' AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) p
 WHERE CAST(p.key AS INTEGER)<CAST(n.key AS INTEGER) AND json_extract(p.value,'$.key')=d.value))
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.depends_on') q WHERE q.value=d.value)<>1)
 OR (json_extract(n.value,'$.priority') IS NOT NULL
 AND json_extract(n.value,'$.priority') NOT IN ('low','normal','high','urgent'))
 OR (json_extract(n.value,'$.retry_attempt_limit') IS NOT NULL
 AND (json_type(n.value,'$.retry_attempt_limit')<>'integer'
 OR json_extract(n.value,'$.retry_attempt_limit') NOT BETWEEN 1 AND 5))
 OR (json_extract(n.value,'$.retry_delay_seconds') IS NOT NULL
 AND (json_type(n.value,'$.retry_delay_seconds')<>'integer'
 OR json_extract(n.value,'$.retry_delay_seconds') NOT BETWEEN 1 AND 3600))
 OR (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND (NEW.due_after_seconds<=0 OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000
 OR json_extract(n.value,'$.due_after_seconds')<NEW.reminder_after_seconds))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED'); END;

-- Claim the complete immutable graph in one run INSERT before any Task effect.
CREATE TRIGGER crm_activity_automation_graph_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN (NEW.condition_outcome<>'matched' AND json_array_length(NEW.graph_task_intents_json)<>0)
 OR (NEW.condition_outcome='matched' AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 <>json_array_length(NEW.graph_task_intents_json)))
 OR (json_array_length(NEW.graph_task_intents_json)>0 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND NEW.condition_outcome='matched'
 AND ((NEW.source_type='interaction_created' AND json_extract(v.state,'$.trigger')='interaction_created'
 AND NEW.manual_initiator_version>0 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=v.tenant
 AND u.email=NEW.requested_by AND u.active=1 AND u.role='admin' AND u.version=NEW.manual_initiator_version))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='deal_created'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_deal_id='' AND NEW.source_deal_action='' AND NEW.source_case_id='' AND NEW.source_health_id=''
 AND NEW.source_task_assignment_id='' AND NEW.source_import_job_id='' AND NEW.source_schedule_millis=0
 AND EXISTS(SELECT 1 FROM crm_sales_deal_events e WHERE e.tenant=NEW.tenant AND e.deal_id=NEW.source_id
 AND e.deal_version=NEW.source_version AND e.action='created')
 AND EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=NEW.tenant AND d.id=NEW.source_id
 AND d.account_id=json_extract(NEW.task_intent,'$.account_id') AND d.id=json_extract(NEW.task_intent,'$.deal_id')))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='deal_changed'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_deal_id<>'' AND NEW.source_deal_action<>'' AND NEW.source_deal_action<>'created'
 AND NEW.source_case_id='' AND NEW.source_health_id='' AND NEW.source_task_assignment_id=''
 AND NEW.source_import_job_id='' AND NEW.source_schedule_millis=0
 AND EXISTS(SELECT 1 FROM crm_sales_deal_events e WHERE e.tenant=NEW.tenant AND e.deal_id=NEW.source_deal_id
 AND e.deal_version=NEW.source_version AND e.action=NEW.source_deal_action)
 AND EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=NEW.tenant AND d.id=NEW.source_deal_id
 AND d.account_id=json_extract(NEW.task_intent,'$.account_id') AND d.id=json_extract(NEW.task_intent,'$.deal_id')))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='case_assignment_changed'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_case_id<>'' AND NEW.source_deal_id='' AND NEW.source_deal_action=''
 AND NEW.source_health_id='' AND NEW.source_task_assignment_id=''
 AND NEW.source_import_job_id='' AND NEW.source_schedule_millis=0
 AND json_extract(NEW.task_intent,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_case_assignment_events e
 WHERE e.tenant=NEW.tenant AND e.case_id=NEW.source_case_id AND e.version=NEW.source_version
 AND e.account_id=json_extract(NEW.task_intent,'$.account_id')))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='task_assignment_changed'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_task_assignment_id<>'' AND json_extract(NEW.task_intent,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_task_assignment_events e
 WHERE e.tenant=NEW.tenant AND e.task_id=NEW.source_task_assignment_id AND e.version=NEW.source_version
 AND e.account_id=json_extract(NEW.task_intent,'$.account_id')))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='health_threshold_crossed'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_health_id<>'' AND NEW.source_health_previous_id<>'' AND json_extract(NEW.task_intent,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_health_threshold_events e
 WHERE e.tenant=NEW.tenant AND e.snapshot_id=NEW.source_health_id AND e.previous_snapshot_id=NEW.source_health_previous_id
 AND e.version=NEW.source_version AND e.account_id=json_extract(NEW.task_intent,'$.account_id')))
 -- Exact occurrence / terminal result is additionally checked by the existing
 -- AFTER INSERT schedule and import claim guards on this same atomic claim.
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='schedule_due'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_schedule_millis>0 AND NEW.source_version=NEW.source_schedule_millis
 AND json_extract(NEW.task_intent,'$.deal_id') IS NULL
 AND json_extract(NEW.task_intent,'$.account_id')=json_extract(v.state,'$.schedule_account_id'))
 OR (NEW.source_type='deal_created' AND json_extract(v.state,'$.trigger')='import_finished'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_import_job_id<>'' AND NEW.source_id=NEW.source_import_job_id
 AND json_extract(NEW.task_intent,'$.deal_id') IS NULL
 AND json_extract(NEW.task_intent,'$.account_id')=json_extract(v.state,'$.import_account_id'))
 OR (NEW.source_type='task_overdue' AND json_extract(v.state,'$.trigger')='task_overdue'
 AND NEW.manual_initiator_version=0 AND NEW.requested_by='service:crm-automation'
 AND NEW.source_overdue_task_id<>'' AND NEW.source_overdue_episode>0
 AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 JOIN crm_activity_task_records src ON src.tenant=t.tenant AND src.id=t.id
 WHERE t.tenant=NEW.tenant AND t.id=NEW.source_overdue_task_id
 AND t.episode=NEW.source_overdue_episode AND t.version=NEW.source_version
 AND t.due_nanos<=NEW.source_checked_at_unix_nanos
 AND src.account_id=json_extract(NEW.task_intent,'$.account_id')
 AND json_extract(NEW.task_intent,'$.deal_id') IS (SELECT json_extract(r.value,'$.resource_id')
 FROM json_each(t.state,'$.related_resources') r WHERE json_extract(r.value,'$.resource_type')='sales.deal' LIMIT 1)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=t.tenant AND i.effect_key=t.id)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=t.tenant AND a.task_id=t.id))))
 AND json_array_length(NULLIF(json_extract(v.state,'$.draft_actions_json'),''))
 =json_array_length(NEW.graph_task_intents_json)
 AND NOT EXISTS(
 SELECT 1 FROM json_each(NEW.graph_task_intents_json) i
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.key
 WHERE json_type(i.value,'$.id') IS NOT 'text'
 OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j
 WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1
 OR json_extract(i.value,'$.subject') IS NOT json_extract(n.value,'$.subject')
 OR json_extract(i.value,'$.priority') IS NOT COALESCE(json_extract(n.value,'$.priority'),json_extract(NEW.task_intent,'$.priority'))
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT json_extract(NEW.task_intent,'$.deal_id')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT json_extract(NEW.task_intent,'$.description')
 OR json_extract(i.value,'$.due_at_unix_nanos') IS NOT NULL
 OR json_extract(i.value,'$.reminder_at_unix_nanos') IS NOT NULL
 OR (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND (NEW.task_due_delay_seconds<=0 OR json_extract(v.state,'$.due_after_seconds')<=0
 OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000
 OR json_extract(n.value,'$.due_after_seconds')<COALESCE(json_extract(v.state,'$.reminder_after_seconds'),0))))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID'); END;
CREATE TRIGGER crm_activity_automation_graph_claim_immutable
BEFORE UPDATE ON crm_activity_automation_runs WHEN NEW.graph_task_intents_json IS NOT OLD.graph_task_intents_json
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_IMMUTABLE'); END;

CREATE TABLE crm_activity_automation_action_intents (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL CHECK(action_number BETWEEN 1 AND 16),
 action_kind TEXT NOT NULL CHECK(action_kind='create_task'),
 effect_key TEXT NOT NULL,
 intent_json TEXT NOT NULL CHECK(json_valid(intent_json)),
 PRIMARY KEY(tenant,run_seq,action_number),
 UNIQUE(tenant,effect_key),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq)
);
CREATE TRIGGER crm_activity_automation_action_intent_guard
BEFORE INSERT ON crm_activity_automation_action_intents
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND a.condition_outcome='matched'
 AND ((NEW.action_number=1 AND a.task_id=NEW.effect_key AND a.task_intent=NEW.intent_json)
 OR (CASE WHEN NEW.action_number>1 THEN
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id')=NEW.effect_key
 AND json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||']')=NEW.intent_json END)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_MISMATCH'); END;
INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT tenant,seq,1,'create_task',task_id,task_intent
 FROM crm_activity_automation_runs WHERE condition_outcome='matched';
CREATE TRIGGER crm_activity_automation_action_intent_claim
AFTER INSERT ON crm_activity_automation_runs WHEN NEW.condition_outcome='matched'
BEGIN
 INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 VALUES(NEW.tenant,NEW.seq,1,'create_task',NEW.task_id,NEW.task_intent);
 INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT NEW.tenant,NEW.seq,CAST(i.key AS INTEGER)+2,'create_task',json_extract(i.value,'$.id'),i.value
 FROM json_each(NEW.graph_task_intents_json) i ORDER BY CAST(i.key AS INTEGER);
END;
CREATE TRIGGER crm_activity_automation_action_intent_immutable
BEFORE UPDATE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_intent_retained
BEFORE DELETE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_RETAINED'); END;

-- One execution state per durable action. For the existing single-action
-- runtime, the parent transition and its action state are one D1 statement.
-- A future multi-action executor must acquire the individual action directly.
CREATE TABLE crm_activity_automation_action_execution (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL,
 attempt_count INTEGER NOT NULL CHECK(attempt_count>=0),
 lease_request_id TEXT,
 lease_actor TEXT,
 lease_until_unix_millis INTEGER NOT NULL CHECK(lease_until_unix_millis>=0),
 next_attempt_at_unix_millis INTEGER NOT NULL CHECK(next_attempt_at_unix_millis>=0),
 due_anchor_millis INTEGER NOT NULL CHECK(due_anchor_millis>=0),
 failure_kind TEXT NOT NULL,
 last_error_code TEXT,
 PRIMARY KEY(tenant,run_seq,action_number),
 FOREIGN KEY(tenant,run_seq,action_number)
  REFERENCES crm_activity_automation_action_intents(tenant,run_seq,action_number)
);
-- The old run remains authoritative until the multi-action executor is ready.
-- Do not create a second independently mutable lease for the same effect.
CREATE VIEW crm_activity_automation_action_execution_source AS
 SELECT i.tenant,i.run_seq,i.action_number,a.attempt_count,a.lease_request_id,
 a.lease_actor,a.lease_until_unix_millis,a.next_attempt_at_unix_millis,
 a.task_due_anchor_millis AS due_anchor_millis,a.failure_kind,a.last_error_code
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq;
INSERT INTO crm_activity_automation_action_execution
 SELECT * FROM crm_activity_automation_action_execution_source;
CREATE TRIGGER crm_activity_automation_action_execution_claim
AFTER INSERT ON crm_activity_automation_action_intents
BEGIN
 INSERT INTO crm_activity_automation_action_execution
 SELECT * FROM crm_activity_automation_action_execution_source
 WHERE tenant=NEW.tenant AND run_seq=NEW.run_seq AND action_number=NEW.action_number;
END;
CREATE TRIGGER crm_activity_automation_action_execution_sync
AFTER UPDATE ON crm_activity_automation_runs WHEN NEW.condition_outcome='matched'
BEGIN
 UPDATE crm_activity_automation_action_execution SET attempt_count=NEW.attempt_count,
 lease_request_id=NEW.lease_request_id,lease_actor=NEW.lease_actor,
 lease_until_unix_millis=NEW.lease_until_unix_millis,
 next_attempt_at_unix_millis=NEW.next_attempt_at_unix_millis,
 due_anchor_millis=NEW.task_due_anchor_millis,failure_kind=NEW.failure_kind,
 last_error_code=NEW.last_error_code
 WHERE tenant=NEW.tenant AND run_seq=NEW.seq;
END;
CREATE TRIGGER crm_activity_automation_action_execution_update_guard
BEFORE UPDATE ON crm_activity_automation_action_execution
WHEN NEW.tenant IS NOT OLD.tenant OR NEW.run_seq IS NOT OLD.run_seq
 OR NEW.action_number IS NOT OLD.action_number OR NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_execution_source s
 WHERE s.tenant=NEW.tenant AND s.run_seq=NEW.run_seq AND s.action_number=NEW.action_number
 AND s.attempt_count=NEW.attempt_count AND s.lease_request_id IS NEW.lease_request_id
 AND s.lease_actor IS NEW.lease_actor AND s.lease_until_unix_millis=NEW.lease_until_unix_millis
 AND s.next_attempt_at_unix_millis=NEW.next_attempt_at_unix_millis
 AND s.due_anchor_millis=NEW.due_anchor_millis AND s.failure_kind=NEW.failure_kind
 AND s.last_error_code IS NEW.last_error_code)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_EXECUTION_FENCE'); END;
CREATE TRIGGER crm_activity_automation_action_execution_retained
BEFORE DELETE ON crm_activity_automation_action_execution
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_EXECUTION_RETAINED'); END;

CREATE TABLE crm_activity_automation_action_admissions (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL,
 run_attempt INTEGER NOT NULL CHECK(run_attempt>0),
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,run_seq,action_number,run_attempt),
 FOREIGN KEY(tenant,run_seq,action_number)
  REFERENCES crm_activity_automation_action_intents(tenant,run_seq,action_number)
);

-- Additional physical fence only for an otherwise acquired parent lease.
-- Existing authority, stale-source, approval and lease errors retain their
-- original guards; a normal Task has no automation run and is unaffected.
CREATE TRIGGER crm_activity_automation_action_effect_fence
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_action_execution e
 ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 WHERE i.tenant=a.tenant AND i.run_seq=a.seq AND i.effect_key=NEW.id
 AND e.lease_request_id=NEW.request_id AND e.lease_actor=NEW.actor
 AND e.lease_until_unix_millis=a.lease_until_unix_millis
 AND e.attempt_count=a.attempt_count AND e.due_anchor_millis=a.task_due_anchor_millis
 AND (a.graph_task_intents_json='[]' OR EXISTS(
 SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.run_attempt=a.attempt_count AND d.request_id=NEW.request_id AND d.actor=NEW.actor))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_EFFECT_FENCE'); END;

-- A confirmation references an original owner receipt; it is not another
-- Task receipt. Keep it separate from an observed receipt (lost acknowledgement).
-- In the single-effect path the parent commit and confirmation are atomic.
CREATE TABLE crm_activity_automation_action_confirmations (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL,
 receipt_request_id TEXT NOT NULL,
 confirmed_at_unix_millis INTEGER NOT NULL CHECK(confirmed_at_unix_millis>=0),
 PRIMARY KEY(tenant,run_seq,action_number),
 FOREIGN KEY(tenant,run_seq,action_number)
  REFERENCES crm_activity_automation_action_intents(tenant,run_seq,action_number)
);
-- Dependencies come from the exact published graph, never the editable head.
-- Keep unresolved references visible (NULL predecessor), so the ready view
-- fails closed instead of silently treating a missing dependency as satisfied.
CREATE VIEW crm_activity_automation_action_dependencies AS
 SELECT i.tenant,i.run_seq,i.action_number,p.action_number AS predecessor_number,
 p.effect_key AS predecessor_key,d.value AS dependency_key
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) n
 ON i.action_number=CAST(n.key AS INTEGER)+2
 JOIN json_each(n.value,'$.depends_on') d
 LEFT JOIN json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) predecessor
 ON json_extract(predecessor.value,'$.key')=d.value
 LEFT JOIN crm_activity_automation_action_intents p
 ON p.tenant=i.tenant AND p.run_seq=i.run_seq
 AND p.action_number=CASE WHEN d.value='primary' THEN 1 ELSE CAST(predecessor.key AS INTEGER)+2 END
 AND p.action_number<i.action_number;

CREATE VIEW crm_activity_automation_action_dependencies_ready AS
 SELECT i.tenant,i.run_seq,i.action_number
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 LEFT JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE (CASE WHEN i.action_number=1 THEN 1 ELSE
 json_type(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'),
 '$['||(i.action_number-2)||'].depends_on')='array' END)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies d
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=d.tenant AND c.run_seq=d.run_seq AND c.action_number=d.predecessor_number
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND c.action_number IS NULL);

CREATE TRIGGER crm_activity_automation_action_confirmation_guard
BEFORE INSERT ON crm_activity_automation_action_confirmations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND r.original_request_id=NEW.receipt_request_id
 AND ((a.graph_task_intents_json='[]' AND a.status='committed'
 AND a.task_request_id=NEW.receipt_request_id AND a.completed_at_unix_millis=NEW.confirmed_at_unix_millis)
 OR (a.graph_task_intents_json<>'[]' AND a.status='pending' AND a.cancel_request_id IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.request_id=NEW.receipt_request_id))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_CONFIRMATION_INVALID'); END;
-- Historical committed rows are copied only through the same receipt fence.
-- An inconsistent historical commit fails the migration instead of inventing proof.
INSERT INTO crm_activity_automation_action_confirmations
 SELECT i.tenant,i.run_seq,i.action_number,a.task_request_id,a.completed_at_unix_millis
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 WHERE a.status='committed';
CREATE TRIGGER crm_activity_automation_action_confirmation_immutable
BEFORE UPDATE ON crm_activity_automation_action_confirmations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_CONFIRMATION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_confirmation_retained
BEFORE DELETE ON crm_activity_automation_action_confirmations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_CONFIRMATION_RETAINED'); END;
CREATE TRIGGER crm_activity_automation_action_confirm_commit
AFTER UPDATE OF status ON crm_activity_automation_runs
WHEN OLD.status='pending' AND NEW.status='committed'
BEGIN
 INSERT INTO crm_activity_automation_action_confirmations
 (tenant,run_seq,action_number,receipt_request_id,confirmed_at_unix_millis)
 SELECT NEW.tenant,NEW.seq,1,NEW.task_request_id,NEW.completed_at_unix_millis
 WHERE NEW.graph_task_intents_json='[]';
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_action_intents i
  WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.seq)
 OR EXISTS(
  SELECT 1 FROM crm_activity_automation_action_intents i
  LEFT JOIN crm_activity_automation_action_confirmations c
   ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number
  WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.seq AND c.action_number IS NULL)
 THEN RAISE(ABORT,'AUTOMATION_ACTION_CONFIRMATIONS_REQUIRED') END;
END;

-- No copied receipt or fabricated historical success. The original Task
-- owner remains authoritative, even if a Worker stopped before reconciling
-- the parent run. This view performs no writes.
CREATE VIEW crm_activity_automation_action_evidence AS
 SELECT i.tenant,i.run_seq,i.action_number,i.action_kind,i.effect_key,i.intent_json,
 a.status AS run_status,a.cancel_request_id,e.attempt_count,
 e.lease_request_id,e.lease_until_unix_millis,e.next_attempt_at_unix_millis,
 e.due_anchor_millis,e.failure_kind,e.last_error_code,
 r.original_request_id AS receipt_request_id,
 c.receipt_request_id AS confirmed_request_id
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e
 ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number;

-- Each additional effect requires an immutable admission under the acquired
-- run lease. Admission checks every confirmed predecessor; the Task INSERT
-- fence uses the journal rather than recursively expanding the dependency view.
CREATE TRIGGER crm_activity_automation_serial_effect_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1)
 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1 AND NEW.idem_key=i.effect_key
 AND a.status='pending' AND a.condition_outcome='matched' AND a.cancel_request_id IS NULL
 AND a.source_stale=0 AND a.failure_kind<>'rejected'
 AND a.wait_released_at_unix_millis>=a.wait_until_unix_millis
 AND json_extract(v.state,'$.trigger') IN ('interaction_created','deal_created','deal_changed','case_assignment_changed','task_assignment_changed','health_threshold_crossed','schedule_due','import_finished','task_overdue')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner x WHERE x.tenant=a.tenant AND x.run_seq=a.seq)
 AND (NEW.actor='service:crm-automation' OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'))
 AND e.lease_request_id=NEW.request_id AND e.lease_actor=NEW.actor AND e.lease_until_unix_millis>unixepoch('now')*1000
 AND a.lease_request_id=e.lease_request_id AND a.lease_actor=e.lease_actor AND a.lease_until_unix_millis=e.lease_until_unix_millis
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.run_attempt=a.attempt_count AND d.request_id=NEW.request_id AND d.actor=NEW.actor)
 AND NEW.account_id=json_extract(i.intent_json,'$.account_id')
 AND json_extract(NEW.state,'$.task_id')=i.effect_key AND json_extract(NEW.state,'$.status')='open' AND NEW.version=1
 AND json_extract(NEW.state,'$.subject') IS json_extract(i.intent_json,'$.subject')
 AND json_extract(NEW.state,'$.description') IS json_extract(i.intent_json,'$.description')
 AND json_extract(NEW.state,'$.priority') IS json_extract(i.intent_json,'$.priority')
 AND json_extract(NEW.state,'$.owner.actor_id') IS json_extract(i.intent_json,'$.assignee_email')
 AND json_extract(NEW.state,'$.owner.team_id') IS json_extract(i.intent_json,'$.owner_team_id')
 AND json_extract(NEW.state,'$.due_at_unix_nanos') IS CASE WHEN COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)>0 AND e.due_anchor_millis>0
 THEN e.due_anchor_millis*1000000+COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)*1000000000 END
 AND (COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)=0 OR e.due_anchor_millis>0)
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos') IS CASE WHEN COALESCE(json_extract(v.state,'$.reminder_after_seconds'),0)>0
 THEN e.due_anchor_millis*1000000+json_extract(v.state,'$.reminder_after_seconds')*1000000000 END)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_interaction_created
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='interaction_created'
 AND COALESCE((a.source_type='interaction_created' AND json_extract(v.state,'$.trigger')='interaction_created'
 AND a.manual_initiator_version>0 AND EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority x WHERE x.tenant=a.tenant AND x.run_seq=a.seq)),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_deal_created
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='deal_created'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='deal_created'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND EXISTS(SELECT 1 FROM crm_sales_deal_events d WHERE d.tenant=a.tenant AND d.deal_id=a.source_id
 AND d.deal_version=a.source_version AND d.action='created')),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_deal_changed
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='deal_changed'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='deal_changed'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_deal_id<>'' AND a.source_deal_action<>'' AND a.source_deal_action<>'created'
 AND EXISTS(SELECT 1 FROM crm_sales_deal_events d WHERE d.tenant=a.tenant AND d.deal_id=a.source_deal_id
 AND d.deal_version=a.source_version AND d.action=a.source_deal_action)),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_case_assignment_changed
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='case_assignment_changed'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='case_assignment_changed'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_case_id<>'' AND json_extract(i.intent_json,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_case_assignment_events d
 WHERE d.tenant=a.tenant AND d.case_id=a.source_case_id AND d.version=a.source_version
 AND d.account_id=json_extract(i.intent_json,'$.account_id'))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_task_assignment_changed
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='task_assignment_changed'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='task_assignment_changed'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_task_assignment_id<>'' AND json_extract(i.intent_json,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_task_assignment_events d
 WHERE d.tenant=a.tenant AND d.task_id=a.source_task_assignment_id AND d.version=a.source_version
 AND d.account_id=json_extract(i.intent_json,'$.account_id'))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_health_threshold_crossed
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='health_threshold_crossed'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='health_threshold_crossed'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_health_id<>'' AND a.source_health_previous_id<>'' AND json_extract(i.intent_json,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_health_threshold_events d
 WHERE d.tenant=a.tenant AND d.snapshot_id=a.source_health_id AND d.previous_snapshot_id=a.source_health_previous_id
 AND d.version=a.source_version AND d.account_id=json_extract(i.intent_json,'$.account_id'))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_schedule_due
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='schedule_due'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='schedule_due'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_schedule_millis>0 AND json_extract(i.intent_json,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_schedule_authority d
 WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.account_id=json_extract(i.intent_json,'$.account_id'))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_import_finished
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='import_finished'
 AND COALESCE((a.source_type='deal_created' AND json_extract(v.state,'$.trigger')='import_finished'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_import_job_id<>'' AND json_extract(i.intent_json,'$.deal_id') IS NULL
 AND EXISTS(SELECT 1 FROM crm_activity_automation_import_authority d
 WHERE d.tenant=a.tenant AND d.run_seq=a.seq AND d.account_id=json_extract(i.intent_json,'$.account_id'))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

-- Independent exact source proof; NULL must fail closed.
CREATE TRIGGER crm_activity_automation_graph_source_task_overdue
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger')='task_overdue'
 AND COALESCE((a.source_type='task_overdue' AND json_extract(v.state,'$.trigger')='task_overdue'
 AND a.manual_initiator_version=0 AND a.requested_by='service:crm-automation' AND NEW.actor='service:crm-automation'
 AND a.source_overdue_task_id<>'' AND a.source_overdue_episode>0
 AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 JOIN crm_activity_task_records src ON src.tenant=t.tenant AND src.id=t.id
 WHERE t.tenant=a.tenant AND t.id=a.source_overdue_task_id
 AND t.episode=a.source_overdue_episode AND t.due_nanos<=a.source_checked_at_unix_nanos
 AND src.account_id=json_extract(i.intent_json,'$.account_id')
 AND json_extract(i.intent_json,'$.deal_id') IS (SELECT json_extract(r.value,'$.resource_id')
 FROM json_each(t.state,'$.related_resources') r WHERE json_extract(r.value,'$.resource_type')='sales.deal' LIMIT 1))),0)=0)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE'); END;

CREATE VIEW crm_activity_automation_reconcile_ready AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE a.status='pending' AND (
 (a.graph_task_intents_json='[]' AND EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=a.tenant AND r.key=a.task_id))
 OR (a.graph_task_intents_json<>'[]' AND (
 EXISTS(SELECT 1 FROM crm_activity_automation_action_evidence e WHERE e.tenant=a.tenant AND e.run_seq=a.seq
 AND e.receipt_request_id IS NOT NULL AND e.confirmed_request_id IS NULL)
 OR (SELECT COUNT(*) FROM crm_activity_automation_action_confirmations c WHERE c.tenant=a.tenant AND c.run_seq=a.seq)
 =1+json_array_length(a.graph_task_intents_json))));

-- Resolve the deadline from the first matched branch in the immutable
-- condition evidence, not from a later matching branch or a mutable rule.
DROP TRIGGER crm_activity_automation_due_delay_guard;
CREATE TRIGGER crm_activity_automation_due_delay_guard
 AFTER INSERT ON crm_activity_automation_runs
 WHEN (NEW.task_due_delay_seconds>0 OR EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v,
 json_each(CASE WHEN json_valid(json_extract(v.state,'$.conditions_json'))
 THEN json_extract(v.state,'$.conditions_json') ELSE '{}' END,'$.any_of') g
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(g.value,'$.task_action.due_after_seconds')>0))
 AND (json_extract(NEW.task_intent,'$.due_at_unix_nanos') IS NOT NULL OR NEW.task_due_anchor_millis<>0
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND NEW.task_due_delay_seconds=COALESCE(
  (SELECT json_extract(CASE WHEN json_valid(json_extract(v.state,'$.conditions_json'))
    THEN json_extract(v.state,'$.conditions_json') ELSE '{}' END,
    '$.any_of['||CAST(g.key AS TEXT)||'].task_action.due_after_seconds')
   FROM json_each(CASE WHEN json_valid(NEW.condition_evidence_json)
    THEN NEW.condition_evidence_json ELSE '[]' END) g
   WHERE json_array_length(g.value)>0 AND NOT EXISTS(
    SELECT 1 FROM json_each(g.value) p WHERE p.value IS NOT 'matched')
   ORDER BY CAST(g.key AS INTEGER) LIMIT 1),
  json_extract(v.state,'$.due_after_seconds'))))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_DUE_POLICY_INVALID'); END;

-- Per-effect cap is derived from the exact published revision and actual
-- admission journal. It may restrict, but never extend, the existing run cap.
CREATE VIEW crm_activity_automation_action_budget AS
 SELECT i.tenant,i.run_seq,i.action_number,
 min(COALESCE(NULLIF(json_extract(v.state,'$.retry_attempt_limit'),0),5),
 COALESCE(CASE WHEN i.action_number>1 THEN
 json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].retry_attempt_limit') END,5)) AS attempt_limit,
 CASE WHEN a.graph_task_intents_json='[]' THEN a.attempt_count ELSE
 (SELECT COUNT(*) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number) END AS attempts,
 EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key) AS receipt_exists
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 LEFT JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version;

-- Append-only effect admission journal. Keep the existing Task INSERT
-- trigger chain and shared execution-state projection unchanged.
CREATE TRIGGER crm_activity_automation_action_admission_guard
BEFORE INSERT ON crm_activity_automation_action_admissions
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND a.graph_task_intents_json<>'[]' AND (COALESCE(json_extract(v.state,'$.approval_mode'),'none')='none'
 OR EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
 WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.gate_status='ready')) AND a.status='pending' AND a.cancel_request_id IS NULL
 AND a.failure_kind<>'rejected' AND a.source_stale=0 AND a.condition_outcome='matched'
 AND a.attempt_count=NEW.run_attempt AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b
 WHERE b.tenant=i.tenant AND b.run_seq=i.run_seq AND b.action_number=i.action_number
 AND b.attempts<b.attempt_limit)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependencies_ready d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_FENCE'); END;
CREATE TRIGGER crm_activity_automation_action_admission_immutable
BEFORE UPDATE ON crm_activity_automation_action_admissions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_admission_retained
BEFORE DELETE ON crm_activity_automation_action_admissions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_RETAINED'); END;

-- Approval is pinned to the complete graph. An already confirmed primary
-- Task is not a permanent reconciliation state while other effects remain.
-- The primary receipt only enters reconciliation until it is confirmed.
-- Other receipt recovery is independently handled by reconcile_ready in
-- the executor. Keep this view shallow: it is used inside Task INSERT
-- triggers even for ordinary, non-automation Tasks.
DROP VIEW crm_activity_automation_approval_state;
CREATE VIEW crm_activity_automation_approval_state AS
 SELECT g.*,d1.decision AS first_decision,d2.decision AS second_decision,
 COALESCE(l1.delegate_email,CASE WHEN x.slot=1 THEN x.approver END,'') AS first_delegate,
 COALESCE(l2.delegate_email,CASE WHEN x.slot=2 THEN x.approver END,'') AS second_delegate,
 COALESCE(x.at_unix_millis,0) AS escalated_at_unix_millis,
 CASE
  WHEN a.status='committed' THEN 'committed'
  WHEN EXISTS(SELECT 1 FROM crm_activity_task_receipts t
   WHERE t.tenant=a.tenant AND t.key=a.task_id)
   AND (a.graph_task_intents_json='[]' OR NOT EXISTS(
    SELECT 1 FROM crm_activity_automation_action_confirmations c
    WHERE c.tenant=a.tenant AND c.run_seq=a.seq AND c.action_number=1)) THEN 'reconciling'
  WHEN a.cancel_request_id IS NOT NULL THEN 'cancelled'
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
   WHERE l.tenant=g.tenant AND l.run_seq=g.run_seq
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
 LEFT JOIN crm_activity_automation_approval_decisions d1
  ON d1.tenant=g.tenant AND d1.run_seq=g.run_seq AND d1.slot=1
 LEFT JOIN crm_activity_automation_approval_decisions d2
  ON d2.tenant=g.tenant AND d2.run_seq=g.run_seq AND d2.slot=2
 LEFT JOIN crm_activity_automation_approval_delegations l1
  ON l1.tenant=g.tenant AND l1.run_seq=g.run_seq AND l1.slot=1
 LEFT JOIN crm_activity_automation_approval_delegations l2
  ON l2.tenant=g.tenant AND l2.run_seq=g.run_seq AND l2.slot=2
 LEFT JOIN crm_activity_automation_approval_escalations x
  ON x.tenant=g.tenant AND x.run_seq=g.run_seq;

-- Keep a single physical approval check on the Task owner INSERT. The
-- existing primary guard now also covers immutable additional effect IDs;
-- avoid embedding the full approval view twice in the trigger chain.
DROP TRIGGER crm_activity_automation_task_approval_guard;
CREATE TRIGGER crm_activity_automation_task_approval_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND (a.task_id=NEW.id OR EXISTS(
  SELECT 1 FROM crm_activity_automation_action_intents i
  WHERE i.tenant=a.tenant AND i.run_seq=a.seq AND i.effect_key=NEW.id AND i.action_number>1))
 AND COALESCE(json_extract(v.state,'$.approval_mode'),'none')<>'none'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
  WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.gate_status='ready')
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_NOT_READY'); END;


-- An effect failure is an immutable outcome of a specific admission, not
-- a copy of the parent run's latest error on every node. The same D1 write
-- that releases the parent lease journals the one unreceipted effect.
CREATE TABLE crm_activity_automation_action_failures (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL,
 run_attempt INTEGER NOT NULL,
 failure_kind TEXT NOT NULL CHECK(failure_kind IN ('rejected','retryable','unknown')),
 error_code TEXT NOT NULL CHECK(length(error_code) BETWEEN 1 AND 120),
 failed_at_unix_millis INTEGER NOT NULL CHECK(failed_at_unix_millis>0),
 retry_not_before_unix_millis INTEGER NOT NULL CHECK(retry_not_before_unix_millis>=failed_at_unix_millis),
 PRIMARY KEY(tenant,run_seq,action_number,run_attempt),
 FOREIGN KEY(tenant,run_seq,action_number,run_attempt)
  REFERENCES crm_activity_automation_action_admissions(tenant,run_seq,action_number,run_attempt)
);
CREATE TRIGGER crm_activity_automation_action_failure_guard
BEFORE INSERT ON crm_activity_automation_action_failures
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_admissions d
 JOIN crm_activity_automation_runs a ON a.tenant=d.tenant AND a.seq=d.run_seq
 JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number
 WHERE d.tenant=NEW.tenant AND d.run_seq=NEW.run_seq AND d.action_number=NEW.action_number
 AND d.run_attempt=NEW.run_attempt AND d.run_attempt=a.attempt_count AND d.request_id=a.lease_request_id
 AND d.actor=a.lease_actor AND a.graph_task_intents_json<>'[]' AND a.status='pending'
 AND a.cancel_request_id IS NULL AND a.source_stale=0 AND a.lease_until_unix_millis=0
 AND a.failure_kind=NEW.failure_kind AND a.last_error_code=NEW.error_code
 AND NEW.failed_at_unix_millis=unixepoch('now')*1000
 AND NEW.retry_not_before_unix_millis=a.next_attempt_at_unix_millis
 AND NEW.retry_not_before_unix_millis=NEW.failed_at_unix_millis+(
 COALESCE((SELECT COALESCE(CASE WHEN d.action_number>1 THEN
 json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(d.action_number-2)||'].retry_delay_seconds') END,
 NULLIF(json_extract(v.state,'$.retry_delay_seconds'),0))
 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version),5)*1000
 << max(0,(SELECT COUNT(*) FROM crm_activity_automation_action_admissions j
 WHERE j.tenant=d.tenant AND j.run_seq=d.run_seq AND j.action_number=d.action_number)-1))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_INVALID'); END;
CREATE TRIGGER crm_activity_automation_action_failure_immutable
BEFORE UPDATE ON crm_activity_automation_action_failures
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_failure_retained
BEFORE DELETE ON crm_activity_automation_action_failures
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_RETAINED'); END;
CREATE TRIGGER crm_activity_automation_action_failure_release
AFTER UPDATE ON crm_activity_automation_runs
WHEN OLD.lease_until_unix_millis>0 AND NEW.lease_until_unix_millis=0
 AND NEW.graph_task_intents_json<>'[]' AND NEW.status='pending'
 AND NEW.cancel_request_id IS NULL AND NEW.source_stale=0 AND NEW.failure_kind<>''
 AND NEW.next_attempt_at_unix_millis>=unixepoch('now')*1000
BEGIN
 INSERT INTO crm_activity_automation_action_failures
 SELECT d.tenant,d.run_seq,d.action_number,d.run_attempt,NEW.failure_kind,NEW.last_error_code,
 unixepoch('now')*1000,NEW.next_attempt_at_unix_millis
 FROM crm_activity_automation_action_admissions d
 JOIN crm_activity_automation_action_intents i ON i.tenant=d.tenant AND i.run_seq=d.run_seq AND i.action_number=d.action_number
 WHERE d.tenant=NEW.tenant AND d.run_seq=NEW.seq AND d.run_attempt=NEW.attempt_count
 AND d.request_id=NEW.lease_request_id AND d.actor=NEW.lease_actor
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key);
END;

-- Exact operator lookup of an admission request, scoped by tenant.
CREATE INDEX crm_activity_automation_action_admission_request
 ON crm_activity_automation_action_admissions(tenant,request_id,run_seq);

-- One read-only classification shared by the action journal, search and
-- aggregate counters. An unknown historical admission stays unknown even
-- when a later admission succeeds. Never infer a receipt from a lease.
CREATE VIEW crm_activity_automation_admission_evidence AS
 SELECT d.tenant,d.run_seq,d.action_number,d.run_attempt,d.request_id,d.actor,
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
 LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=d.tenant AND c.run_seq=d.run_seq AND c.action_number=d.action_number;
