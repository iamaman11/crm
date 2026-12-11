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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
WHEN NEW.action_number<>1 OR NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq
 AND a.condition_outcome='matched' AND a.task_id=NEW.effect_key
 AND a.task_intent=NEW.intent_json)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_MISMATCH'); END;
INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT tenant,seq,1,'create_task',task_id,task_intent
 FROM crm_activity_automation_runs WHERE condition_outcome='matched';
CREATE TRIGGER crm_activity_automation_action_intent_claim
AFTER INSERT ON crm_activity_automation_runs WHEN NEW.condition_outcome='matched'
BEGIN
 INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 VALUES(NEW.tenant,NEW.seq,1,'create_task',NEW.task_id,NEW.task_intent);
END;
CREATE TRIGGER crm_activity_automation_action_intent_immutable
BEFORE UPDATE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_intent_retained
BEFORE DELETE ON crm_activity_automation_action_intents
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_RETAINED'); END;

-- No copied receipt or fabricated historical success. The original Task
-- owner remains authoritative, even if a Worker stopped before reconciling
-- the parent run. This view performs no writes.
CREATE VIEW crm_activity_automation_action_evidence AS
 SELECT i.tenant,i.run_seq,i.action_number,i.action_kind,i.effect_key,i.intent_json,
 a.status AS run_status,a.cancel_request_id,a.attempt_count,
 r.original_request_id AS receipt_request_id
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key;
