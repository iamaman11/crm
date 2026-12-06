-- W8C: pin the human authority that authorizes a published rule. The existing
-- native scheduler may execute its Task intent, but is never independent authority.
-- Existing immutable snapshots/receipts are preserved. For legacy current
-- versions the migration establishes an explicit membership baseline, not a
-- reconstructed historical membership version. Missing authority fails closed.
ALTER TABLE crm_activity_automation_rule_versions
 ADD COLUMN publisher_member_version INTEGER NOT NULL DEFAULT 0
 CHECK(publisher_member_version>=0);

UPDATE crm_activity_automation_rule_versions AS v
 SET publisher_member_version=COALESCE((
  SELECT u.version FROM crm_users u
  WHERE u.tenant_id=v.tenant AND u.email=v.actor AND u.active=1 AND u.role='admin'
 ),0)
 WHERE EXISTS(SELECT 1 FROM crm_activity_automation_rules r
  WHERE r.tenant=v.tenant AND r.id=v.rule_id AND r.version=v.version);

CREATE VIEW crm_activity_automation_rule_authority AS
 SELECT v.tenant,v.rule_id,v.version
 FROM crm_activity_automation_rule_versions v
 JOIN crm_users u ON u.tenant_id=v.tenant AND u.email=v.actor
 WHERE v.publisher_member_version>0 AND u.version=v.publisher_member_version
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%';

CREATE TRIGGER crm_activity_automation_rule_publisher_guard
BEFORE INSERT ON crm_activity_automation_rule_versions
WHEN NEW.publisher_member_version<=0 OR NOT EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor
 AND u.version=NEW.publisher_member_version AND u.active=1 AND u.role='admin'
 AND u.email NOT LIKE 'service:%'
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_PUBLISHER_AUTHORITY_MISSING'); END;

CREATE TRIGGER crm_activity_automation_rule_authority_immutable
BEFORE UPDATE ON crm_activity_automation_rule_versions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_VERSION_IMMUTABLE'); END;

DROP TRIGGER crm_activity_automation_rule_insert_receipt;
DROP TRIGGER crm_activity_automation_rule_update_receipt;
CREATE TRIGGER crm_activity_automation_rule_insert_receipt
AFTER INSERT ON crm_activity_automation_rules
BEGIN
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id,publisher_member_version)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
  'activities.automation.rule.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_activity_automation_rule_update_receipt
AFTER UPDATE ON crm_activity_automation_rules WHEN NEW.version > OLD.version
BEGIN
 SELECT CASE WHEN NEW.version<>OLD.version+1
 THEN RAISE(ABORT,'AUTOMATION_RULE_VERSION_GAP') END;
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id,publisher_member_version)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
  'activities.automation.rule.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Revalidate at the actual original Task owner's INSERT, in the same D1
-- transaction as Task state, receipt and audit. A receipt-only replay does
-- not insert a Task and remains recoverable even after authority is revoked.
CREATE TRIGGER crm_activity_automation_task_publisher_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND (
  NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v
   WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
  OR (NEW.actor<>'service:crm-automation' AND NOT EXISTS(
   SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
  ))
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_PUBLISHER_AUTHORITY_MISSING'); END;
