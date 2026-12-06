-- W8C: pin the human authority that authorizes a published rule. The existing
-- native scheduler may execute its Task intent, but is never independent authority.
-- Existing immutable snapshots/receipts are preserved. For legacy current
-- versions the migration establishes an explicit membership baseline, not a
-- reconstructed historical membership version. Missing authority fails closed.
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN conditions_json TEXT NOT NULL DEFAULT ''
 CHECK(conditions_json='' OR json_valid(conditions_json));
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN condition_outcome TEXT NOT NULL DEFAULT 'matched'
 CHECK(condition_outcome IN ('matched','false','unknown'));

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
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'conditions_json',NEW.conditions_json),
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
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'conditions_json',NEW.conditions_json),NEW.request_id);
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
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'conditions_json',NEW.conditions_json),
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
   'approval_expiry_seconds',NEW.approval_expiry_seconds,'conditions_json',NEW.conditions_json),NEW.request_id);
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

-- A non-matching condition is a terminal no-effect decision in the same
-- ledger; retaining its source identity prevents repeated scans/starvation.
DROP TRIGGER crm_activity_automation_approval_gate_claim;
CREATE TRIGGER crm_activity_automation_approval_gate_claim
AFTER INSERT ON crm_activity_automation_runs
WHEN NEW.condition_outcome='matched' AND EXISTS(SELECT 1 FROM crm_activity_automation_rules r WHERE r.tenant=NEW.tenant
 AND r.id=NEW.rule_id AND r.version=NEW.rule_version AND r.approval_mode<>'none')
BEGIN
 INSERT INTO crm_activity_automation_approval_gates
 (tenant,run_seq,mode,first_approver,second_approver,first_member_version,second_member_version,
  not_before_unix_millis,expires_at_unix_millis)
 SELECT NEW.tenant,NEW.seq,r.approval_mode,r.first_approver,r.second_approver,
  COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=r.tenant AND u.email=r.first_approver
   AND u.active=1 AND u.role='admin'),0),
  COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=r.tenant AND u.email=r.second_approver
   AND u.active=1 AND u.role='admin'),0),
  NEW.created_at_unix_millis+r.approval_delay_seconds*1000,
  NEW.created_at_unix_millis+r.approval_expiry_seconds*1000
 FROM crm_activity_automation_rules r
 WHERE r.tenant=NEW.tenant AND r.id=NEW.rule_id AND r.version=NEW.rule_version
 AND r.approval_mode<>'none';
END;

CREATE TRIGGER crm_activity_automation_condition_no_action_audit
AFTER INSERT ON crm_activity_automation_runs
WHEN NEW.condition_outcome<>'matched'
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
  CASE NEW.condition_outcome WHEN 'false' THEN 'activities.automation.run.condition_false'
  ELSE 'activities.automation.run.condition_unknown' END,
  NEW.task_id,datetime('now'),NEW.original_request_id,NEW.requested_by);
END;

CREATE TRIGGER crm_activity_automation_condition_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.condition_outcome IS NOT OLD.condition_outcome
 OR (OLD.condition_outcome<>'matched' AND (
  NEW.status IS NOT OLD.status OR NEW.attempt_count IS NOT OLD.attempt_count
  OR NEW.cancel_request_id IS NOT OLD.cancel_request_id
 ))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_CONDITION_OUTCOME_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_condition_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.condition_outcome<>'matched')
BEGIN SELECT RAISE(ABORT,'AUTOMATION_CONDITION_NOT_MATCHED'); END;
