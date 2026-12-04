-- F2: bounded approval/wait for the original Deal-created rule and Task.
-- Existing published revisions and run/Task receipts are never rewritten.
ALTER TABLE crm_activity_automation_rules ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'none'
 CHECK(approval_mode IN ('none','single','serial','parallel'));
ALTER TABLE crm_activity_automation_rules ADD COLUMN first_approver TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules ADD COLUMN second_approver TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules ADD COLUMN approval_delay_seconds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE crm_activity_automation_rules ADD COLUMN approval_expiry_seconds INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER crm_activity_automation_approval_policy_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NOT (
 (NEW.approval_mode='none' AND NEW.first_approver='' AND NEW.second_approver=''
  AND NEW.approval_delay_seconds=0 AND NEW.approval_expiry_seconds=0)
 OR (NEW.approval_mode IN ('single','serial','parallel')
  AND NEW.trigger_kind='deal_created'
  AND length(NEW.first_approver) BETWEEN 3 AND 254
  AND trim(NEW.first_approver)=NEW.first_approver AND NEW.first_approver NOT LIKE 'service:%'
  AND ((NEW.approval_mode='single' AND NEW.second_approver='')
    OR (NEW.approval_mode IN ('serial','parallel')
     AND length(NEW.second_approver) BETWEEN 3 AND 254
     AND trim(NEW.second_approver)=NEW.second_approver
     AND NEW.second_approver NOT LIKE 'service:%' AND NEW.second_approver<>NEW.first_approver))
  AND NEW.approval_delay_seconds>=0 AND NEW.approval_expiry_seconds BETWEEN 1 AND 2592000
  AND NEW.approval_delay_seconds<NEW.approval_expiry_seconds
  AND (NEW.enabled=0 OR (
   EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.first_approver AND u.active=1 AND u.role='admin')
   AND (NEW.second_approver='' OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.second_approver AND u.active=1 AND u.role='admin'))
  )))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_POLICY_INVALID'); END;

CREATE TRIGGER crm_activity_automation_approval_policy_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NOT (
 (NEW.approval_mode='none' AND NEW.first_approver='' AND NEW.second_approver=''
  AND NEW.approval_delay_seconds=0 AND NEW.approval_expiry_seconds=0)
 OR (NEW.approval_mode IN ('single','serial','parallel')
  AND NEW.trigger_kind='deal_created'
  AND length(NEW.first_approver) BETWEEN 3 AND 254
  AND trim(NEW.first_approver)=NEW.first_approver AND NEW.first_approver NOT LIKE 'service:%'
  AND ((NEW.approval_mode='single' AND NEW.second_approver='')
    OR (NEW.approval_mode IN ('serial','parallel')
     AND length(NEW.second_approver) BETWEEN 3 AND 254
     AND trim(NEW.second_approver)=NEW.second_approver
     AND NEW.second_approver NOT LIKE 'service:%' AND NEW.second_approver<>NEW.first_approver))
  AND NEW.approval_delay_seconds>=0 AND NEW.approval_expiry_seconds BETWEEN 1 AND 2592000
  AND NEW.approval_delay_seconds<NEW.approval_expiry_seconds
  AND (NEW.enabled=0 OR (
   EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.first_approver AND u.active=1 AND u.role='admin')
   AND (NEW.second_approver='' OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.second_approver AND u.active=1 AND u.role='admin'))
  )))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_POLICY_INVALID'); END;

DROP TRIGGER crm_activity_automation_rule_insert_receipt;
DROP TRIGGER crm_activity_automation_rule_update_receipt;

CREATE TRIGGER crm_activity_automation_rule_insert_receipt
AFTER INSERT ON crm_activity_automation_rules
BEGIN
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),
  NEW.actor,NEW.request_id);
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
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',NEW.trigger_kind,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
   'published_at_unix_nanos',NEW.published_at_unix_nanos,
    'published_after_deal_event_rowid',NEW.published_after_deal_event_rowid,
   'approval_mode',NEW.approval_mode,'first_approver',NEW.first_approver,
   'second_approver',NEW.second_approver,'approval_delay_seconds',NEW.approval_delay_seconds,
   'approval_expiry_seconds',NEW.approval_expiry_seconds),
  NEW.actor,NEW.request_id);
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


-- Additional immutable metadata belongs to the existing run identity, not a second run.
CREATE UNIQUE INDEX idx_crm_automation_run_tenant_seq_unique
 ON crm_activity_automation_runs(tenant,seq);

CREATE TABLE crm_activity_automation_approval_gates (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('single','serial','parallel')),
 first_approver TEXT NOT NULL,
 second_approver TEXT NOT NULL,
 first_member_version INTEGER NOT NULL CHECK(first_member_version>=0),
 second_member_version INTEGER NOT NULL CHECK(second_member_version>=0),
 not_before_unix_millis INTEGER NOT NULL,
 expires_at_unix_millis INTEGER NOT NULL CHECK(expires_at_unix_millis>not_before_unix_millis),
 PRIMARY KEY(tenant,run_seq),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq),
 CHECK((mode='single' AND second_approver='') OR
  (mode IN ('serial','parallel') AND second_approver<>'' AND second_approver<>first_approver))
);
CREATE TRIGGER crm_activity_automation_approval_gate_claim
AFTER INSERT ON crm_activity_automation_runs
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_rules r WHERE r.tenant=NEW.tenant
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
CREATE TRIGGER crm_activity_automation_approval_gate_no_update
BEFORE UPDATE ON crm_activity_automation_approval_gates
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_approval_gate_no_delete
BEFORE DELETE ON crm_activity_automation_approval_gates
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_IMMUTABLE'); END;
CREATE TABLE crm_activity_automation_approval_decisions (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 slot INTEGER NOT NULL CHECK(slot IN (1,2)),
 actor TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 decided_at_unix_millis INTEGER NOT NULL CHECK(decided_at_unix_millis>=0),
 PRIMARY KEY(tenant,run_seq,slot),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq)
);
CREATE TRIGGER crm_activity_automation_approval_decision_no_update
BEFORE UPDATE ON crm_activity_automation_approval_decisions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_approval_decision_no_delete
BEFORE DELETE ON crm_activity_automation_approval_decisions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_IMMUTABLE'); END;

-- Read-only disposition from the immutable run, decisions and current authority.
-- A completed Task receipt is reconciled by the existing ledger even after expiry.
CREATE VIEW crm_activity_automation_approval_state AS
 SELECT g.*,d1.decision AS first_decision,d2.decision AS second_decision,
 CASE
  WHEN a.status='committed' THEN 'committed'
  WHEN EXISTS(SELECT 1 FROM crm_activity_task_receipts t
   WHERE t.tenant=a.tenant AND t.key=a.task_id) THEN 'reconciling'
  WHEN a.cancel_request_id IS NOT NULL THEN 'cancelled'
  WHEN d1.decision='reject' OR d2.decision='reject' THEN 'rejected'
  WHEN (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))>=g.expires_at_unix_millis THEN 'expired'
  WHEN NOT EXISTS(SELECT 1 FROM crm_activity_automation_rules r WHERE r.tenant=a.tenant
   AND r.id=a.rule_id AND r.version=a.rule_version AND r.enabled=1) THEN 'superseded'
  WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=g.tenant
   AND u.email=g.first_approver AND u.active=1 AND u.role='admin' AND u.version=g.first_member_version)
   OR (g.second_approver<>'' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=g.tenant
    AND u.email=g.second_approver AND u.active=1 AND u.role='admin' AND u.version=g.second_member_version)) THEN 'authority_missing'
  WHEN d1.decision IS NOT 'approve'
   OR (g.mode<>'single' AND d2.decision IS NOT 'approve') THEN 'waiting_approval'
  WHEN (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))<g.not_before_unix_millis THEN 'waiting_time'
  ELSE 'ready'
 END AS gate_status
 FROM crm_activity_automation_approval_gates g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 LEFT JOIN crm_activity_automation_approval_decisions d1
  ON d1.tenant=g.tenant AND d1.run_seq=g.run_seq AND d1.slot=1
 LEFT JOIN crm_activity_automation_approval_decisions d2
  ON d2.tenant=g.tenant AND d2.run_seq=g.run_seq AND d2.slot=2;

-- All authorization and ordering predicates are checked again at the actual D1 write.
CREATE TRIGGER crm_activity_automation_approval_decision_guard
BEFORE INSERT ON crm_activity_automation_approval_decisions
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq
 AND g.gate_status='waiting_approval'
 AND NEW.decided_at_unix_millis>=a.created_at_unix_millis
 AND NEW.decided_at_unix_millis<g.expires_at_unix_millis
 AND NEW.decided_at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND NEW.actor NOT LIKE 'service:%'
 AND ((NEW.slot=1 AND NEW.actor=g.first_approver AND g.first_decision IS NULL)
 OR (NEW.slot=2 AND NEW.actor=g.second_approver AND g.mode<>'single'
  AND g.second_decision IS NULL AND (g.mode='parallel' OR g.first_decision='approve')))
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts t WHERE t.tenant=a.tenant AND t.key=a.task_id)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_run_request_approval_key_guard
BEFORE INSERT ON crm_activity_automation_run_requests
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_approval_decisions d
 WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_REQUEST_KEY_CONFLICT'); END;

CREATE TRIGGER crm_activity_automation_approval_decision_audit
AFTER INSERT ON crm_activity_automation_approval_decisions
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,
  CASE NEW.decision WHEN 'approve' THEN 'activities.automation.approval.approve'
   ELSE 'activities.automation.approval.reject' END,
  a.task_id,datetime('now'),NEW.request_id,NEW.actor
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
END;

-- Fence at the actual original Task commit, not only before acquiring a lease.
CREATE TRIGGER crm_activity_automation_task_approval_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND COALESCE(json_extract(v.state,'$.approval_mode'),'none')<>'none'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
  WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.gate_status='ready')
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_NOT_READY'); END;
