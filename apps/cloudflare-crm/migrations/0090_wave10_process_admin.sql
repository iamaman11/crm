-- Native SQLite schema migration: expand the coordination-round safety ceiling

-- in proportion to the immutable graph (at most 16 actions). The per-action

-- attempt policy is still enforced from original admissions. Frozen single

-- action rows retain exactly the five-attempt physical ceiling.

-- Rebuild the existing FK family in dependency order. No FK disabling,

-- writable_schema, history rewrite, duplicate runtime or counter reset.

-- Recreate the frozen views, indexes and triggers before any normal writes.

DROP TRIGGER crm_activity_automation_run_claim_audit;

DROP TRIGGER crm_activity_automation_run_commit_guard;

DROP TRIGGER crm_activity_automation_run_commit_audit;

DROP TRIGGER crm_activity_automation_run_request_guard;

DROP TRIGGER crm_activity_automation_run_request_bind;

DROP TRIGGER crm_activity_automation_run_request_immutable;

DROP TRIGGER crm_activity_automation_attempt_audit;

DROP TRIGGER crm_activity_automation_cancel_guard;

DROP TRIGGER crm_activity_automation_cancel_receipt;

DROP TRIGGER crm_activity_automation_cancelled_commit_guard;

DROP TRIGGER crm_activity_automation_run_source_stale_audit;

DROP TRIGGER crm_activity_automation_run_intent_immutable;

DROP TRIGGER crm_activity_automation_approval_gate_no_update;

DROP TRIGGER crm_activity_automation_approval_gate_no_delete;

DROP TRIGGER crm_activity_automation_approval_decision_no_update;

DROP TRIGGER crm_activity_automation_approval_decision_no_delete;

DROP TRIGGER crm_activity_automation_run_request_approval_key_guard;

DROP TRIGGER crm_activity_automation_approval_decision_audit;

DROP TRIGGER crm_activity_automation_task_approval_guard;

DROP TRIGGER crm_activity_automation_source_access_guard;

DROP TRIGGER crm_activity_automation_attempt_source_access_guard;

DROP TRIGGER crm_activity_task_automation_source_access_guard;

DROP TRIGGER crm_activity_automation_import_source_immutable;

DROP TRIGGER crm_activity_automation_schedule_source_immutable;

DROP TRIGGER crm_activity_automation_case_source_immutable;

DROP TRIGGER crm_activity_automation_health_source_immutable;

DROP TRIGGER crm_activity_automation_task_assignment_source_immutable;

DROP TRIGGER crm_activity_automation_changed_source_immutable;

DROP TRIGGER crm_activity_automation_deal_source_guard;

DROP TRIGGER crm_activity_automation_case_source_guard;

DROP TRIGGER crm_activity_automation_health_source_guard;

DROP TRIGGER crm_activity_automation_task_assignment_source_guard;

DROP TRIGGER crm_activity_automation_manual_authority_claim;

DROP TRIGGER crm_activity_automation_manual_authority_immutable;

DROP TRIGGER crm_activity_automation_task_publisher_guard;

DROP TRIGGER crm_activity_automation_approval_gate_claim;

DROP TRIGGER crm_activity_automation_condition_no_action_audit;

DROP TRIGGER crm_activity_automation_condition_immutable;

DROP TRIGGER crm_activity_automation_condition_task_guard;

DROP TRIGGER crm_activity_automation_wait_immutable;

DROP TRIGGER crm_activity_automation_rejected_task_guard;

DROP TRIGGER crm_activity_automation_wait_task_guard;

DROP TRIGGER crm_activity_automation_task_rule_guard;

DROP TRIGGER crm_activity_automation_task_lease_guard;

DROP TRIGGER crm_activity_automation_delegation_immutable_update;

DROP TRIGGER crm_activity_automation_delegation_immutable_delete;

DROP TRIGGER crm_activity_automation_escalation_immutable_update;

DROP TRIGGER crm_activity_automation_escalation_immutable_delete;

DROP TRIGGER crm_activity_automation_escalation_guard;

DROP TRIGGER crm_activity_automation_approval_expiry_guard;

DROP TRIGGER crm_activity_automation_approval_expiry_audit;

DROP TRIGGER crm_activity_automation_step_history_immutable_update;

DROP TRIGGER crm_activity_automation_step_history_immutable_delete;

DROP TRIGGER crm_activity_automation_step_claim;

DROP TRIGGER crm_activity_automation_step_attempt;

DROP TRIGGER crm_activity_automation_step_failure;

DROP TRIGGER crm_activity_automation_step_commit;

DROP TRIGGER crm_activity_automation_step_cancel;

DROP TRIGGER crm_activity_automation_step_stale;

DROP TRIGGER crm_activity_automation_approval_decision_guard;

DROP TRIGGER crm_activity_automation_delegation_guard;

DROP TRIGGER crm_activity_automation_run_request_delegation_key_guard;

DROP TRIGGER crm_activity_automation_delegation_audit;

DROP TRIGGER crm_activity_automation_escalation_audit;

DROP TRIGGER crm_activity_automation_step_approval;

DROP TRIGGER crm_activity_automation_schedule_task_guard;

DROP TRIGGER crm_activity_automation_schedule_claim_guard;

DROP TRIGGER crm_activity_automation_overdue_episode_immutable;

DROP TRIGGER crm_activity_automation_task_overdue_source_guard;

DROP TRIGGER crm_activity_automation_overdue_claim_guard;

DROP TRIGGER crm_activity_automation_due_delay_guard;

DROP TRIGGER crm_activity_automation_due_anchor_guard;

DROP TRIGGER crm_activity_automation_due_effect_guard;

DROP TRIGGER crm_activity_automation_import_claim_guard;

DROP TRIGGER crm_activity_automation_import_task_guard;

DROP VIEW crm_activity_automation_import_authority;

DROP VIEW crm_activity_automation_schedule_authority;

DROP VIEW crm_activity_automation_escalation_ready;

DROP VIEW crm_activity_automation_approval_state;

DROP VIEW crm_activity_automation_manual_authority;

DROP INDEX idx_crm_activity_automation_run_tenant_seq;

DROP INDEX idx_crm_activity_automation_run_source;

DROP INDEX idx_crm_automation_run_tenant_seq_unique;

DROP INDEX crm_automation_import_once;

DROP INDEX crm_automation_schedule_occurrence;

DROP INDEX crm_automation_changed_case_assignment_event;

DROP INDEX crm_automation_health_threshold_event;

DROP INDEX crm_automation_task_assignment_event;

DROP INDEX crm_automation_changed_deal_event;

DROP INDEX idx_crm_automation_step_history_run;

DROP INDEX idx_crm_automation_approval_expired_once;

DROP INDEX crm_automation_overdue_episode_once;

ALTER TABLE crm_activity_automation_step_history RENAME TO crm_activity_automation_step_history_w10_old;

ALTER TABLE crm_activity_automation_approval_escalations RENAME TO crm_activity_automation_approval_escalations_w10_old;

ALTER TABLE crm_activity_automation_approval_delegations RENAME TO crm_activity_automation_approval_delegations_w10_old;

ALTER TABLE crm_activity_automation_approval_decisions RENAME TO crm_activity_automation_approval_decisions_w10_old;

ALTER TABLE crm_activity_automation_approval_gates RENAME TO crm_activity_automation_approval_gates_w10_old;

ALTER TABLE crm_activity_automation_run_requests RENAME TO crm_activity_automation_run_requests_w10_old;

ALTER TABLE crm_activity_automation_runs RENAME TO crm_activity_automation_runs_w10_old;

CREATE TABLE crm_activity_automation_runs (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 rule_id TEXT NOT NULL,
 rule_version INTEGER NOT NULL CHECK(rule_version>0),
 source_event_id TEXT NOT NULL CHECK(length(source_event_id) BETWEEN 1 AND 180),
 source_type TEXT NOT NULL CHECK(source_type IN ('interaction_created','deal_created','task_overdue')),
 source_id TEXT NOT NULL CHECK(length(source_id) BETWEEN 1 AND 180),
 source_version INTEGER NOT NULL CHECK(source_version>0),
 source_checked_at_unix_nanos INTEGER NOT NULL DEFAULT 0 CHECK(source_checked_at_unix_nanos>=0),
 interaction_id TEXT,
 task_id TEXT NOT NULL,
 task_intent TEXT NOT NULL CHECK(json_valid(task_intent)),
 run_request_key TEXT NOT NULL CHECK(length(run_request_key) BETWEEN 8 AND 120),
 run_request_digest TEXT NOT NULL CHECK(length(run_request_digest)=64),
 status TEXT NOT NULL CHECK(status IN ('pending','committed')),
 requested_by TEXT NOT NULL CHECK(length(trim(requested_by))>0),
 original_request_id TEXT NOT NULL,
 task_request_id TEXT,
 created_at_unix_millis INTEGER NOT NULL,
 completed_at_unix_millis INTEGER,
 attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count BETWEEN 0 AND 6*(1+json_array_length(graph_task_intents_json))),
 lease_request_id TEXT,
 lease_actor TEXT,
 lease_until_unix_millis INTEGER NOT NULL DEFAULT 0,
 next_attempt_at_unix_millis INTEGER NOT NULL DEFAULT 0,
 cancel_key TEXT,
 cancel_digest TEXT,
 cancel_request_id TEXT,
 cancelled_by TEXT,
 cancelled_at_unix_millis INTEGER,
 source_stale INTEGER NOT NULL DEFAULT 0 CHECK(source_stale IN (0,1)),
 last_error_code TEXT CHECK(last_error_code IS NULL OR length(last_error_code) BETWEEN 1 AND 120),
 source_import_job_id TEXT NOT NULL DEFAULT '',
 source_schedule_millis INTEGER NOT NULL DEFAULT 0
 CHECK(source_schedule_millis>=0 AND (source_schedule_millis=0 OR
 (source_type='deal_created' AND source_version=source_schedule_millis AND source_id='schedule-'||source_schedule_millis))),
 source_case_id TEXT NOT NULL DEFAULT ''
 CHECK(source_case_id='' OR (source_type='deal_created' AND source_version>1 AND length(source_case_id)<=180)),
 source_deal_id TEXT NOT NULL DEFAULT ''
 CHECK(source_deal_id='' OR (source_case_id='' AND source_type='deal_created' AND source_version>1 AND length(source_deal_id)<=180)),
 source_deal_action TEXT NOT NULL DEFAULT ''
 CHECK((source_deal_id='' AND source_deal_action='') OR
 (source_deal_id<>'' AND source_deal_action IN ('updated','moved','closed','reopened'))),
 source_health_id TEXT NOT NULL DEFAULT ''
 CHECK(source_health_id='' OR (source_type='deal_created' AND source_version=1
   AND source_deal_id='' AND source_case_id='' AND length(source_health_id)<=180)),
 source_health_previous_id TEXT NOT NULL DEFAULT ''
 CHECK((source_health_id='' AND source_health_previous_id='') OR
   (source_health_id<>'' AND length(source_health_previous_id) BETWEEN 1 AND 180
    AND source_health_previous_id<>source_health_id)),
 source_task_assignment_id TEXT NOT NULL DEFAULT ''
 CHECK(source_task_assignment_id='' OR (source_type='deal_created' AND source_version>1
   AND source_deal_id='' AND source_case_id='' AND source_health_id=''
   AND length(source_task_assignment_id)<=180)),
 failure_kind TEXT NOT NULL DEFAULT '' CHECK(failure_kind IN ('','rejected','retryable','unknown')),
 wait_until_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(wait_until_unix_millis>=0),
 wait_released_at_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(wait_released_at_unix_millis>=0),
 condition_outcome TEXT NOT NULL DEFAULT 'matched'
 CHECK(condition_outcome IN ('matched','false','unknown')),
 condition_evidence_json TEXT NOT NULL DEFAULT ''
 CHECK(condition_evidence_json='' OR (json_valid(condition_evidence_json) AND json_type(condition_evidence_json)='array')),
 manual_initiator_version INTEGER NOT NULL DEFAULT 0
 CHECK(manual_initiator_version>=0 AND (manual_initiator_version=0 OR source_type='interaction_created')),
 source_overdue_task_id TEXT NOT NULL DEFAULT '',
 source_overdue_episode INTEGER NOT NULL DEFAULT 0
 CHECK(source_overdue_episode>=0 AND ((source_overdue_episode=0 AND source_overdue_task_id='') OR
 (source_overdue_episode>0 AND source_type='task_overdue' AND source_overdue_task_id<>'' AND source_overdue_episode<=source_version))),
 task_due_delay_seconds INTEGER NOT NULL DEFAULT 0
 CHECK(task_due_delay_seconds BETWEEN 0 AND 31536000),
 task_due_anchor_millis INTEGER NOT NULL DEFAULT 0
 CHECK(task_due_anchor_millis>=0 AND (task_due_anchor_millis=0 OR task_due_delay_seconds>0)),
 omit_primary_task INTEGER NOT NULL DEFAULT 0 CHECK(omit_primary_task IN (0,1)),
 graph_task_intents_json TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(graph_task_intents_json) AND json_type(graph_task_intents_json)='array'
 AND graph_task_intents_json=json(graph_task_intents_json)
 AND json_array_length(graph_task_intents_json) BETWEEN 0 AND 15),
 UNIQUE(tenant,rule_id,source_event_id),
 UNIQUE(tenant,rule_id,source_type,source_id,rule_version),
 UNIQUE(tenant,task_id),
 FOREIGN KEY(tenant,rule_id) REFERENCES crm_activity_automation_rules(tenant,id)
);

CREATE TABLE crm_activity_automation_run_requests (
 tenant TEXT NOT NULL,
 key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
 rule_id TEXT NOT NULL,
 source_event_id TEXT NOT NULL,
 digest TEXT NOT NULL CHECK(length(digest)=64),
 recovery_action_number INTEGER NOT NULL DEFAULT 0 CHECK(recovery_action_number BETWEEN 0 AND 16),
 recovery_request_id TEXT NOT NULL DEFAULT '',
 recovery_actor TEXT NOT NULL DEFAULT '',
 recovery_reason TEXT NOT NULL DEFAULT '',
 recovery_at_unix_millis INTEGER NOT NULL DEFAULT 0,
 CHECK((recovery_action_number=0 AND recovery_request_id='' AND recovery_actor='' AND recovery_reason='' AND recovery_at_unix_millis=0)
 OR (recovery_action_number>0 AND length(recovery_request_id)>0 AND length(recovery_actor)>0
 AND length(trim(recovery_reason)) BETWEEN 1 AND 240 AND recovery_reason=trim(recovery_reason)
 AND recovery_at_unix_millis>0)),
 PRIMARY KEY(tenant,key),
 FOREIGN KEY(tenant,rule_id,source_event_id)
  REFERENCES crm_activity_automation_runs(tenant,rule_id,source_event_id)
);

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
 action_number INTEGER NOT NULL DEFAULT 0 CHECK(action_number BETWEEN 0 AND 16),
 PRIMARY KEY(tenant,run_seq,action_number),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq),
 CHECK((mode='single' AND second_approver='') OR
  (mode IN ('serial','parallel') AND second_approver<>'' AND second_approver<>first_approver))
);

ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_slot INTEGER NOT NULL DEFAULT 0 CHECK(escalation_slot IN (0,1,2));

ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_approver TEXT NOT NULL DEFAULT '';

ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_member_version INTEGER NOT NULL DEFAULT 0 CHECK(escalation_member_version>=0);

ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_due_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(escalation_due_unix_millis>=0);

ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN join_any INTEGER NOT NULL DEFAULT 0 CHECK(join_any IN (0,1) AND (join_any=0 OR mode='parallel'));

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
 action_number INTEGER NOT NULL DEFAULT 0 CHECK(action_number BETWEEN 0 AND 16),
 PRIMARY KEY(tenant,run_seq,action_number,slot),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,run_seq,action_number) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq,action_number)
);

CREATE TABLE crm_activity_automation_approval_delegations (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 slot INTEGER NOT NULL CHECK(slot IN (1,2)),
 actor TEXT NOT NULL,
 delegate_email TEXT NOT NULL CHECK(delegate_email<>actor AND delegate_email NOT LIKE 'service:%'),
 delegate_member_version INTEGER NOT NULL CHECK(delegate_member_version>0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 request_id TEXT NOT NULL,
 decided_at_unix_millis INTEGER NOT NULL CHECK(decided_at_unix_millis>=0),
 action_number INTEGER NOT NULL DEFAULT 0 CHECK(action_number BETWEEN 0 AND 16),
 PRIMARY KEY(tenant,run_seq,action_number,slot),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,run_seq,action_number) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq,action_number)
);

CREATE TABLE crm_activity_automation_approval_escalations (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 slot INTEGER NOT NULL CHECK(slot IN (1,2)),
 approver TEXT NOT NULL,
 member_version INTEGER NOT NULL CHECK(member_version>0),
 request_id TEXT NOT NULL,
 at_unix_millis INTEGER NOT NULL CHECK(at_unix_millis>0),
 action_number INTEGER NOT NULL DEFAULT 0 CHECK(action_number BETWEEN 0 AND 16),
 PRIMARY KEY(tenant,run_seq,action_number),
 FOREIGN KEY(tenant,run_seq,action_number) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq,action_number)
);

CREATE TABLE crm_activity_automation_step_history (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 attempt INTEGER NOT NULL CHECK(attempt>=0),
 kind TEXT NOT NULL CHECK(kind IN ('claimed','waiting_time','wait_released','started','lease_expired',
  'rejected','retryable','unknown','committed','cancelled','source_stale','condition_false','condition_unknown','approval_delegated','approval_granted','approval_rejected','approval_escalated','approval_expired','recovery_authorized')),
 request_id TEXT NOT NULL,
 at_unix_millis INTEGER NOT NULL CHECK(at_unix_millis>=0),
 error_code TEXT NOT NULL DEFAULT '',
 action_number INTEGER NOT NULL DEFAULT 0 CHECK(action_number BETWEEN 0 AND 16),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq)
);

CREATE INDEX idx_crm_activity_automation_run_tenant_seq
 ON crm_activity_automation_runs(tenant,seq);

CREATE INDEX idx_crm_activity_automation_run_source
 ON crm_activity_automation_runs(tenant,rule_id,source_type,source_id);

CREATE UNIQUE INDEX idx_crm_automation_run_tenant_seq_unique
 ON crm_activity_automation_runs(tenant,seq);

CREATE UNIQUE INDEX crm_automation_import_once
 ON crm_activity_automation_runs(tenant,rule_id,source_import_job_id) WHERE source_import_job_id<>'';

CREATE UNIQUE INDEX crm_automation_schedule_occurrence
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_schedule_millis)
 WHERE source_schedule_millis>0;

CREATE UNIQUE INDEX crm_automation_changed_case_assignment_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_case_id,source_version)
 WHERE source_case_id<>'';

CREATE UNIQUE INDEX crm_automation_health_threshold_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_health_id)
 WHERE source_health_id<>'';

CREATE UNIQUE INDEX crm_automation_task_assignment_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_task_assignment_id,source_version)
 WHERE source_task_assignment_id<>'';

CREATE UNIQUE INDEX crm_automation_changed_deal_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_deal_id,source_version)
 WHERE source_deal_id<>'';

CREATE INDEX idx_crm_automation_step_history_run ON crm_activity_automation_step_history(tenant,run_seq,seq);

CREATE UNIQUE INDEX idx_crm_automation_approval_expired_once
 ON crm_activity_automation_step_history(tenant,run_seq,action_number) WHERE kind='approval_expired';

CREATE UNIQUE INDEX crm_automation_overdue_episode_once
 ON crm_activity_automation_runs(tenant,rule_id,source_overdue_task_id,source_overdue_episode)
 WHERE source_overdue_episode>0;

INSERT INTO crm_activity_automation_runs(seq,tenant,rule_id,rule_version,source_event_id,source_type,source_id,source_version,source_checked_at_unix_nanos,interaction_id,task_id,task_intent,run_request_key,run_request_digest,status,requested_by,original_request_id,task_request_id,created_at_unix_millis,completed_at_unix_millis,attempt_count,lease_request_id,lease_actor,lease_until_unix_millis,next_attempt_at_unix_millis,cancel_key,cancel_digest,cancel_request_id,cancelled_by,cancelled_at_unix_millis,source_stale,last_error_code,source_import_job_id,source_schedule_millis,source_case_id,source_deal_id,source_deal_action,source_health_id,source_health_previous_id,source_task_assignment_id,failure_kind,wait_until_unix_millis,wait_released_at_unix_millis,condition_outcome,condition_evidence_json,manual_initiator_version,source_overdue_task_id,source_overdue_episode,task_due_delay_seconds,task_due_anchor_millis,graph_task_intents_json)
 SELECT seq,tenant,rule_id,rule_version,source_event_id,source_type,source_id,source_version,source_checked_at_unix_nanos,interaction_id,task_id,task_intent,run_request_key,run_request_digest,status,requested_by,original_request_id,task_request_id,created_at_unix_millis,completed_at_unix_millis,attempt_count,lease_request_id,lease_actor,lease_until_unix_millis,next_attempt_at_unix_millis,cancel_key,cancel_digest,cancel_request_id,cancelled_by,cancelled_at_unix_millis,source_stale,last_error_code,source_import_job_id,source_schedule_millis,source_case_id,source_deal_id,source_deal_action,source_health_id,source_health_previous_id,source_task_assignment_id,failure_kind,wait_until_unix_millis,wait_released_at_unix_millis,condition_outcome,condition_evidence_json,manual_initiator_version,source_overdue_task_id,source_overdue_episode,task_due_delay_seconds,task_due_anchor_millis,'[]' FROM crm_activity_automation_runs_w10_old;

INSERT INTO crm_activity_automation_run_requests(tenant,key,rule_id,source_event_id,digest)
 SELECT tenant,key,rule_id,source_event_id,digest FROM crm_activity_automation_run_requests_w10_old;
CREATE UNIQUE INDEX crm_automation_operator_recovery_once
 ON crm_activity_automation_run_requests(tenant,rule_id,source_event_id,recovery_action_number)
 WHERE recovery_action_number>0;

INSERT INTO crm_activity_automation_approval_gates(tenant,run_seq,mode,first_approver,second_approver,first_member_version,second_member_version,not_before_unix_millis,expires_at_unix_millis,escalation_slot,escalation_approver,escalation_member_version,escalation_due_unix_millis,join_any,action_number)
 SELECT tenant,run_seq,mode,first_approver,second_approver,first_member_version,second_member_version,not_before_unix_millis,expires_at_unix_millis,escalation_slot,escalation_approver,escalation_member_version,escalation_due_unix_millis,join_any,0 FROM crm_activity_automation_approval_gates_w10_old;

INSERT INTO crm_activity_automation_approval_decisions(tenant,run_seq,slot,actor,decision,idem_key,digest,request_id,decided_at_unix_millis,action_number)
 SELECT tenant,run_seq,slot,actor,decision,idem_key,digest,request_id,decided_at_unix_millis,0 FROM crm_activity_automation_approval_decisions_w10_old;

INSERT INTO crm_activity_automation_approval_delegations(tenant,run_seq,slot,actor,delegate_email,delegate_member_version,idem_key,digest,request_id,decided_at_unix_millis,action_number)
 SELECT tenant,run_seq,slot,actor,delegate_email,delegate_member_version,idem_key,digest,request_id,decided_at_unix_millis,0 FROM crm_activity_automation_approval_delegations_w10_old;

INSERT INTO crm_activity_automation_approval_escalations(tenant,run_seq,slot,approver,member_version,request_id,at_unix_millis,action_number)
 SELECT tenant,run_seq,slot,approver,member_version,request_id,at_unix_millis,0 FROM crm_activity_automation_approval_escalations_w10_old;

INSERT INTO crm_activity_automation_step_history(seq,tenant,run_seq,attempt,kind,request_id,at_unix_millis,error_code,action_number)
 SELECT seq,tenant,run_seq,attempt,kind,request_id,at_unix_millis,error_code,0 FROM crm_activity_automation_step_history_w10_old;

INSERT INTO sqlite_sequence(name,seq) SELECT 'crm_activity_automation_runs',seq FROM sqlite_sequence WHERE name='crm_activity_automation_runs_w10_old' AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='crm_activity_automation_runs');

UPDATE sqlite_sequence SET seq=max(seq,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='crm_activity_automation_runs_w10_old'),seq)) WHERE name='crm_activity_automation_runs';

-- INSERT SELECT over an empty AUTOINCREMENT table can synthesize seq=0.
-- Preserve the absence of the old allocator row as well as a nonzero high-water mark.
DELETE FROM sqlite_sequence WHERE name='crm_activity_automation_runs' AND seq=0
 AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='crm_activity_automation_runs_w10_old');

INSERT INTO sqlite_sequence(name,seq) SELECT 'crm_activity_automation_step_history',seq FROM sqlite_sequence WHERE name='crm_activity_automation_step_history_w10_old' AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='crm_activity_automation_step_history');

UPDATE sqlite_sequence SET seq=max(seq,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='crm_activity_automation_step_history_w10_old'),seq)) WHERE name='crm_activity_automation_step_history';

-- INSERT SELECT over an empty AUTOINCREMENT table can synthesize seq=0.
-- Preserve the absence of the old allocator row as well as a nonzero high-water mark.
DELETE FROM sqlite_sequence WHERE name='crm_activity_automation_step_history' AND seq=0
 AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='crm_activity_automation_step_history_w10_old');

DROP TABLE crm_activity_automation_step_history_w10_old;

DROP TABLE crm_activity_automation_approval_escalations_w10_old;

DROP TABLE crm_activity_automation_approval_delegations_w10_old;

DROP TABLE crm_activity_automation_approval_decisions_w10_old;

DROP TABLE crm_activity_automation_approval_gates_w10_old;

DROP TABLE crm_activity_automation_run_requests_w10_old;

DROP TABLE crm_activity_automation_runs_w10_old;

CREATE VIEW crm_activity_automation_manual_authority AS
 SELECT a.tenant,a.seq AS run_seq
 FROM crm_activity_automation_runs a
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=a.requested_by
 WHERE a.manual_initiator_version>0 AND u.version=a.manual_initiator_version
 AND u.active=1 AND u.role='admin'
 AND (u.email NOT LIKE 'service:%' OR (
  u.email<>'service:crm-automation' AND a.source_type='interaction_created'
  AND a.graph_task_intents_json='[]' AND a.omit_primary_task=0
  AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
   WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
   AND json_extract(v.state,'$.trigger')='interaction_created'
   AND COALESCE(json_extract(v.state,'$.wait_after_seconds'),0)=0
   AND COALESCE(json_extract(v.state,'$.approval_mode'),'none')='none'
   AND COALESCE(json_extract(v.state,'$.draft_actions_json'),'')=''
   AND COALESCE(json_extract(v.state,'$.omit_primary_task'),0)=0)
  AND EXISTS(SELECT 1 FROM crm_activity_interactions i
   WHERE i.tenant=a.tenant AND i.id=a.source_id AND json_extract(i.state,'$.kind')<>'telegram')
 ));

CREATE VIEW crm_activity_automation_approval_state AS
 SELECT g.*,d1.decision AS first_decision,d2.decision AS second_decision,
 COALESCE(l1.delegate_email,CASE WHEN x.slot=1 THEN x.approver END,'') AS first_delegate,
 COALESCE(l2.delegate_email,CASE WHEN x.slot=2 THEN x.approver END,'') AS second_delegate,
 COALESCE(x.at_unix_millis,0) AS escalated_at_unix_millis,
 CASE
  WHEN a.status='committed' THEN 'committed'
  WHEN EXISTS(SELECT 1 FROM crm_activity_task_receipts t
   WHERE t.tenant=a.tenant AND t.key=a.task_id) THEN 'reconciling'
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

CREATE VIEW crm_activity_automation_escalation_ready AS
 SELECT g.tenant,g.run_seq,g.action_number,g.escalation_slot,g.escalation_approver,g.escalation_member_version,g.escalation_due_unix_millis
 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.escalation_slot>0 AND g.escalated_at_unix_millis=0 AND g.gate_status='waiting_approval'
 AND a.status='pending' AND a.source_stale=0 AND a.cancel_request_id IS NULL
 AND g.escalation_due_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND ((g.escalation_slot=1 AND g.first_decision IS NULL AND g.first_delegate='')
 OR (g.escalation_slot=2 AND g.second_decision IS NULL AND g.second_delegate=''
  AND (g.mode='parallel' OR g.first_decision='approve')))
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=g.tenant
  AND u.email=g.escalation_approver AND u.active=1 AND u.role='admin' AND u.version=g.escalation_member_version);

CREATE VIEW crm_activity_automation_schedule_authority AS
 SELECT a.tenant,a.seq AS run_seq,a.task_id,json_extract(v.state,'$.schedule_account_id') AS account_id
 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.source_schedule_millis>0 AND json_extract(v.state,'$.trigger')='schedule_due'
 AND a.source_schedule_millis>=json_extract(v.state,'$.schedule_start_millis')
 AND a.source_schedule_millis*1000000>=json_extract(v.state,'$.published_at_unix_nanos')
 AND a.source_schedule_millis*1000000<=a.source_checked_at_unix_nanos
 AND ((COALESCE(json_extract(v.state,'$.schedule_calendar_frequency'),0)>0 AND EXISTS(
 SELECT 1 FROM json_each(json_extract(v.state,'$.schedule_occurrences_json'))
 WHERE type='integer' AND value=a.source_schedule_millis))
 OR (COALESCE(json_extract(v.state,'$.schedule_calendar_frequency'),0)=0 AND
 (a.source_schedule_millis=json_extract(v.state,'$.schedule_start_millis') OR
 (json_extract(v.state,'$.schedule_interval_seconds')>0 AND
 (a.source_schedule_millis-json_extract(v.state,'$.schedule_start_millis'))%
 (json_extract(v.state,'$.schedule_interval_seconds')*1000)=0))));

CREATE VIEW crm_activity_automation_import_authority AS
 SELECT a.tenant,a.seq AS run_seq,a.task_id,json_extract(v.state,'$.import_account_id') AS account_id
 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_import_results e ON e.tenant=a.tenant AND e.job_id=a.source_import_job_id AND e.version=a.source_version
 WHERE a.source_type='deal_created' AND a.source_id=e.job_id
 AND json_extract(v.state,'$.trigger')='import_finished'
 AND e.seq>json_extract(v.state,'$.published_after_import_result_seq')
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions n WHERE n.tenant=v.tenant
 AND n.rule_id=v.rule_id AND n.version=v.version+1 AND e.seq>json_extract(n.state,'$.published_after_import_result_seq'));

CREATE TRIGGER crm_activity_automation_run_claim_audit
AFTER INSERT ON crm_activity_automation_runs
BEGIN
 SELECT CASE WHEN NEW.status<>'pending'
 THEN RAISE(ABORT,'AUTOMATION_RUN_MUST_START_PENDING') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
   'activities.automation.run.claim',NEW.task_id,datetime('now'),
   NEW.original_request_id,NEW.requested_by);
END;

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
   JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key AND r.original_request_id=c.receipt_request_id
   JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=COALESCE(json_extract(i.intent_json,'$.resource_id'),i.effect_key)
   WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.seq AND i.action_number=1+NEW.omit_primary_task
   AND c.receipt_request_id=NEW.task_request_id))
 THEN RAISE(ABORT,'AUTOMATION_TASK_RECEIPT_REQUIRED') END;
END;

CREATE TRIGGER crm_activity_automation_run_commit_audit
AFTER UPDATE ON crm_activity_automation_runs
WHEN OLD.status='pending' AND NEW.status='committed'
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
   'activities.automation.run.committed',NEW.task_id,datetime('now'),
   NEW.task_request_id,NEW.requested_by);
END;

CREATE TRIGGER crm_activity_automation_run_request_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_run_requests k
 WHERE k.tenant=NEW.tenant AND k.key=NEW.run_request_key
 AND (k.rule_id<>NEW.rule_id OR k.source_event_id<>NEW.source_event_id
      OR k.digest<>NEW.run_request_digest)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RUN_REQUEST_CONFLICT'); END;

CREATE TRIGGER crm_activity_automation_run_request_bind
AFTER INSERT ON crm_activity_automation_runs
BEGIN
 INSERT INTO crm_activity_automation_run_requests(tenant,key,rule_id,source_event_id,digest)
 VALUES(NEW.tenant,NEW.run_request_key,NEW.rule_id,NEW.source_event_id,NEW.run_request_digest);
END;

CREATE TRIGGER crm_activity_automation_run_request_immutable
BEFORE UPDATE ON crm_activity_automation_run_requests
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RUN_REQUEST_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_attempt_audit
AFTER UPDATE OF attempt_count ON crm_activity_automation_runs
WHEN NEW.attempt_count>OLD.attempt_count
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'activities.automation.run.attempt',
  NEW.task_id,datetime('now'),NEW.lease_request_id,NEW.lease_actor);
END;

CREATE TRIGGER crm_activity_automation_cancel_guard
BEFORE UPDATE OF cancel_request_id,cancel_key,cancel_digest,cancelled_by,cancelled_at_unix_millis
ON crm_activity_automation_runs
WHEN OLD.cancel_request_id IS NOT NULL OR NEW.cancel_request_id IS NULL
 OR OLD.status<>'pending' OR NEW.status<>'pending'
 OR NEW.source_stale=1
 OR NEW.cancel_key IS NULL OR length(NEW.cancel_key) NOT BETWEEN 8 AND 120
 OR NEW.cancel_digest IS NULL OR length(NEW.cancel_digest)<>64
 OR NEW.cancelled_by IS NULL OR NEW.cancelled_at_unix_millis IS NULL
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_cancel_ready c
 WHERE c.tenant=OLD.tenant AND c.run_seq=OLD.seq)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_CANCEL_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_cancel_receipt
AFTER UPDATE OF cancel_request_id ON crm_activity_automation_runs
WHEN OLD.cancel_request_id IS NULL AND NEW.cancel_request_id IS NOT NULL
BEGIN
 INSERT INTO crm_activity_automation_run_requests(tenant,key,rule_id,source_event_id,digest)
 VALUES(NEW.tenant,NEW.cancel_key,NEW.rule_id,NEW.source_event_id,NEW.cancel_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'activities.automation.run.cancel',
  NEW.task_id,datetime('now'),NEW.cancel_request_id,NEW.cancelled_by);
END;

CREATE TRIGGER crm_activity_automation_cancelled_commit_guard
BEFORE UPDATE OF status ON crm_activity_automation_runs
WHEN OLD.cancel_request_id IS NOT NULL AND NEW.status<>'pending'
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RUN_CANCELLED'); END;

CREATE TRIGGER crm_activity_automation_run_source_stale_audit
AFTER UPDATE OF source_stale ON crm_activity_automation_runs
WHEN OLD.source_stale=0 AND NEW.source_stale=1
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'activities.automation.run.source_stale',
  NEW.task_id,datetime('now'),NEW.original_request_id,NEW.requested_by);
END;

CREATE TRIGGER crm_activity_automation_run_intent_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.seq IS NOT OLD.seq OR NEW.tenant IS NOT OLD.tenant
 OR NEW.rule_id IS NOT OLD.rule_id OR NEW.rule_version IS NOT OLD.rule_version
 OR NEW.source_event_id IS NOT OLD.source_event_id OR NEW.source_type IS NOT OLD.source_type
 OR NEW.source_id IS NOT OLD.source_id OR NEW.source_version IS NOT OLD.source_version
 OR NEW.source_checked_at_unix_nanos IS NOT OLD.source_checked_at_unix_nanos
 OR NEW.interaction_id IS NOT OLD.interaction_id
 OR NEW.task_id IS NOT OLD.task_id OR NEW.task_intent IS NOT OLD.task_intent
 OR NEW.run_request_key IS NOT OLD.run_request_key OR NEW.run_request_digest IS NOT OLD.run_request_digest
 OR NEW.requested_by IS NOT OLD.requested_by OR NEW.original_request_id IS NOT OLD.original_request_id
 OR NEW.created_at_unix_millis IS NOT OLD.created_at_unix_millis
 OR NEW.attempt_count<OLD.attempt_count OR NEW.attempt_count>OLD.attempt_count+1
 OR NEW.source_stale<OLD.source_stale OR NEW.source_stale>1
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RUN_INTENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_approval_gate_no_update
BEFORE UPDATE ON crm_activity_automation_approval_gates
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_approval_gate_no_delete
BEFORE DELETE ON crm_activity_automation_approval_gates
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_approval_decision_no_update
BEFORE UPDATE ON crm_activity_automation_approval_decisions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_approval_decision_no_delete
BEFORE DELETE ON crm_activity_automation_approval_decisions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_IMMUTABLE'); END;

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
  CASE WHEN NEW.action_number=0 THEN a.task_id ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END,datetime('now'),NEW.request_id,NEW.actor
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
END;

CREATE TRIGGER crm_activity_automation_task_approval_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND COALESCE(json_extract(v.state,'$.approval_mode'),'none')<>'none'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
  WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.action_number=0 AND g.gate_status='ready')
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_NOT_READY'); END;

CREATE TRIGGER crm_activity_automation_source_access_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN NEW.source_type='interaction_created' AND EXISTS (
 SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=NEW.tenant
   AND i.id=NEW.source_id AND json_extract(i.state,'$.kind')='telegram'
)
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_activity_telegram_interaction_readers r
    WHERE r.tenant=NEW.tenant AND r.interaction_id=NEW.source_id
      AND r.identity=NEW.requested_by
 ) THEN RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED') END;
END;

CREATE TRIGGER crm_activity_automation_attempt_source_access_guard
BEFORE UPDATE OF lease_request_id ON crm_activity_automation_runs
WHEN NEW.lease_request_id IS NOT OLD.lease_request_id
 AND NEW.lease_request_id IS NOT NULL AND NEW.source_type='interaction_created'
 AND EXISTS (SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=NEW.tenant
   AND i.id=NEW.source_id AND json_extract(i.state,'$.kind')='telegram')
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_activity_telegram_interaction_readers r
    WHERE r.tenant=NEW.tenant AND r.interaction_id=NEW.source_id
      AND r.identity=NEW.lease_actor
 ) THEN RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED') END;
END;

CREATE TRIGGER crm_activity_task_automation_source_access_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS (
 SELECT 1 FROM crm_activity_automation_runs run
 JOIN crm_activity_interactions i ON i.tenant=run.tenant AND i.id=run.source_id
 WHERE run.tenant=NEW.tenant AND run.task_id=NEW.id AND run.source_type='interaction_created'
 AND json_extract(i.state,'$.kind')='telegram'
 AND NOT EXISTS (SELECT 1 FROM crm_activity_telegram_interaction_readers r
   WHERE r.tenant=run.tenant AND r.interaction_id=run.source_id AND r.identity=NEW.actor)
)
BEGIN SELECT RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED'); END;

CREATE TRIGGER crm_activity_automation_import_source_immutable
 BEFORE UPDATE ON crm_activity_automation_runs WHEN NEW.source_import_job_id IS NOT OLD.source_import_job_id
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_schedule_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_schedule_millis IS NOT OLD.source_schedule_millis
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_case_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_case_id IS NOT OLD.source_case_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_health_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_health_id IS NOT OLD.source_health_id
 OR NEW.source_health_previous_id IS NOT OLD.source_health_previous_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_task_assignment_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_task_assignment_id IS NOT OLD.source_task_assignment_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_changed_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_deal_id IS NOT OLD.source_deal_id OR NEW.source_deal_action IS NOT OLD.source_deal_action
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_deal_source_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_type='deal_created'
 AND a.source_case_id='' AND a.source_health_id='' AND a.source_task_assignment_id='' AND a.source_import_job_id='' AND a.source_schedule_millis=0 AND NOT EXISTS(
  SELECT 1 FROM crm_sales_deal_events e
  WHERE e.tenant=a.tenant AND e.deal_id=COALESCE(NULLIF(a.source_deal_id,''),a.source_id)
   AND e.deal_version=a.source_version AND e.action=COALESCE(NULLIF(a.source_deal_action,''),'created')
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DEAL_SOURCE_MISSING'); END;

CREATE TRIGGER crm_activity_automation_case_source_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_case_id<>''
 AND NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_case_assignment_events e
  WHERE e.tenant=a.tenant AND e.case_id=a.source_case_id
   AND e.version=a.source_version AND e.account_id=NEW.account_id
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_CASE_SOURCE_MISSING'); END;

CREATE TRIGGER crm_activity_automation_health_source_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_health_id<>''
 AND NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_health_threshold_events e
  WHERE e.tenant=a.tenant AND e.snapshot_id=a.source_health_id
   AND e.previous_snapshot_id=a.source_health_previous_id
   AND e.version=a.source_version AND e.account_id=NEW.account_id
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_HEALTH_SOURCE_MISSING'); END;

CREATE TRIGGER crm_activity_automation_task_assignment_source_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_task_assignment_id<>''
 AND NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_task_assignment_events e
  WHERE e.tenant=a.tenant AND e.task_id=a.source_task_assignment_id
   AND e.version=a.source_version AND e.account_id=NEW.account_id
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_ASSIGNMENT_SOURCE_MISSING'); END;

CREATE TRIGGER crm_activity_automation_manual_authority_claim
BEFORE INSERT ON crm_activity_automation_runs
WHEN NEW.source_type='interaction_created' AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rules r
 WHERE r.tenant=NEW.tenant AND r.id=NEW.rule_id AND r.version=NEW.rule_version
 AND (r.wait_after_seconds>0 OR r.approval_mode<>'none' OR NEW.requested_by LIKE 'service:%'))
 AND (NEW.manual_initiator_version<=0 OR NOT EXISTS(
 SELECT 1 FROM crm_users u JOIN crm_activity_automation_rules r ON r.tenant=u.tenant_id
 AND r.id=NEW.rule_id AND r.version=NEW.rule_version
 WHERE u.tenant_id=NEW.tenant AND u.email=NEW.requested_by
 AND u.version=NEW.manual_initiator_version AND u.active=1 AND u.role='admin'
 AND (u.email NOT LIKE 'service:%' OR (
  u.email<>'service:crm-automation' AND r.wait_after_seconds=0 AND r.approval_mode='none'
  AND r.draft_actions_json='' AND r.omit_primary_task=0
  AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
   WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
   AND json_extract(v.state,'$.trigger')='interaction_created')
  AND NEW.graph_task_intents_json='[]' AND NEW.omit_primary_task=0
  AND EXISTS(SELECT 1 FROM crm_activity_interactions i
   WHERE i.tenant=NEW.tenant AND i.id=NEW.source_id AND json_extract(i.state,'$.kind')<>'telegram')
 ))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MANUAL_INITIATOR_AUTHORITY_MISSING'); END;

CREATE TRIGGER crm_activity_automation_manual_authority_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.manual_initiator_version IS NOT OLD.manual_initiator_version
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MANUAL_INITIATOR_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_task_publisher_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND (
  NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v
   WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
  OR (a.manual_initiator_version>0 AND NOT EXISTS(
   SELECT 1 FROM crm_activity_automation_manual_authority m WHERE m.tenant=a.tenant AND m.run_seq=a.seq))
  OR (NEW.actor<>'service:crm-automation' AND NOT EXISTS(
   SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor
   AND u.active=1 AND u.role='admin'
   AND (u.email NOT LIKE 'service:%' OR (
    a.requested_by=NEW.actor AND a.manual_initiator_version>0
    AND EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m
     WHERE m.tenant=a.tenant AND m.run_seq=a.seq)
   ))
  ))
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_PUBLISHER_AUTHORITY_MISSING'); END;

CREATE TRIGGER crm_activity_automation_approval_gate_claim
AFTER INSERT ON crm_activity_automation_runs
WHEN NEW.condition_outcome='matched' AND NEW.failure_kind<>'rejected' AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions r WHERE r.tenant=NEW.tenant
 AND r.rule_id=NEW.rule_id AND r.version=NEW.rule_version AND json_extract(r.state,'$.approval_mode')<>'none')
BEGIN
 INSERT INTO crm_activity_automation_approval_gates
 (tenant,run_seq,mode,first_approver,second_approver,first_member_version,second_member_version,
  not_before_unix_millis,expires_at_unix_millis,join_any,
  escalation_slot,escalation_approver,escalation_member_version,escalation_due_unix_millis)
 SELECT NEW.tenant,NEW.seq,COALESCE(json_extract(r.state,'$.approval_mode'),'none'),COALESCE(json_extract(r.state,'$.first_approver'),''),COALESCE(json_extract(r.state,'$.second_approver'),''),
  COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=r.tenant AND u.email=COALESCE(json_extract(r.state,'$.first_approver'),'')
   AND u.active=1 AND u.role='admin'),0),
  COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=r.tenant AND u.email=COALESCE(json_extract(r.state,'$.second_approver'),'')
   AND u.active=1 AND u.role='admin'),0),
  NEW.created_at_unix_millis+COALESCE(json_extract(r.state,'$.approval_delay_seconds'),0)*1000,
  NEW.created_at_unix_millis+COALESCE(json_extract(r.state,'$.approval_expiry_seconds'),0)*1000,COALESCE(json_extract(r.state,'$.approval_join_any'),0),
  COALESCE(json_extract(r.state,'$.approval_escalation_slot'),0),COALESCE(json_extract(r.state,'$.approval_escalation_approver'),''),
  COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=r.tenant AND u.email=COALESCE(json_extract(r.state,'$.approval_escalation_approver'),'')
   AND u.active=1 AND u.role='admin'),0),
  CASE WHEN COALESCE(json_extract(r.state,'$.approval_escalation_slot'),0)=0 THEN 0
   ELSE NEW.created_at_unix_millis+COALESCE(json_extract(r.state,'$.approval_escalation_after_seconds'),0)*1000 END
 FROM crm_activity_automation_rule_versions r
 WHERE r.tenant=NEW.tenant AND r.rule_id=NEW.rule_id AND r.version=NEW.rule_version
 AND COALESCE(json_extract(r.state,'$.approval_mode'),'none')<>'none';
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
 OR NEW.condition_evidence_json IS NOT OLD.condition_evidence_json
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

CREATE TRIGGER crm_activity_automation_wait_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.wait_until_unix_millis IS NOT OLD.wait_until_unix_millis
 OR (NEW.wait_released_at_unix_millis IS NOT OLD.wait_released_at_unix_millis AND
 (OLD.wait_released_at_unix_millis<>0 OR OLD.wait_until_unix_millis=0
  OR NEW.wait_released_at_unix_millis<OLD.wait_until_unix_millis
  OR NEW.attempt_count<>OLD.attempt_count+1 OR OLD.condition_outcome<>'matched'))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_WAIT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_rejected_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.failure_kind='rejected')
BEGIN SELECT RAISE(ABORT,'AUTOMATION_INTENT_REJECTED'); END;

CREATE TRIGGER crm_activity_automation_wait_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND a.wait_released_at_unix_millis<a.wait_until_unix_millis)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_WAIT_NOT_DUE'); END;

CREATE TRIGGER crm_activity_automation_task_rule_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND (a.omit_primary_task=1 OR a.status<>'pending' OR a.source_stale=1 OR NEW.idem_key<>a.task_id OR NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_execution_version r
  WHERE r.tenant=a.tenant AND r.rule_id=a.rule_id AND r.version=a.rule_version
 ))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_NOT_ENABLED_OR_STALE'); END;

CREATE TRIGGER crm_activity_automation_task_lease_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id


 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r
  WHERE r.tenant=a.tenant AND r.rule_id=a.rule_id AND r.version=a.rule_version)
 AND (a.cancel_request_id IS NOT NULL OR a.lease_request_id IS NOT NEW.request_id
      OR a.lease_actor IS NOT NEW.actor OR a.lease_until_unix_millis<=unixepoch('now')*1000)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_LEASE_REQUIRED'); END;

CREATE TRIGGER crm_activity_automation_delegation_immutable_update
BEFORE UPDATE ON crm_activity_automation_approval_delegations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DELEGATION_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_delegation_immutable_delete
BEFORE DELETE ON crm_activity_automation_approval_delegations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DELEGATION_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_escalation_immutable_update
BEFORE UPDATE ON crm_activity_automation_approval_escalations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_escalation_immutable_delete
BEFORE DELETE ON crm_activity_automation_approval_escalations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_escalation_guard
BEFORE INSERT ON crm_activity_automation_approval_escalations
WHEN NOT EXISTS(SELECT 1 FROM crm_activity_automation_escalation_ready g
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.action_number=NEW.action_number AND g.escalation_slot=NEW.slot
 AND g.escalation_approver=NEW.approver AND g.escalation_member_version=NEW.member_version
 AND NEW.at_unix_millis>=g.escalation_due_unix_millis
 AND NEW.at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_approval_expiry_guard
BEFORE INSERT ON crm_activity_automation_step_history
WHEN NEW.kind='approval_expired' AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.action_number=NEW.action_number AND g.gate_status='expired'
 AND a.status='pending' AND a.cancel_request_id IS NULL AND NEW.attempt=0
 AND NEW.at_unix_millis>=g.expires_at_unix_millis
 AND NEW.at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_EXPIRY_NOT_OBSERVED'); END;

CREATE TRIGGER crm_activity_automation_approval_expiry_audit
AFTER INSERT ON crm_activity_automation_step_history WHEN NEW.kind='approval_expired'
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'activities.automation.approval.expire',
 CASE WHEN NEW.action_number=0 THEN a.task_id ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END,datetime('now'),NEW.request_id,'service:crm-automation'
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
END;

CREATE TRIGGER crm_activity_automation_step_history_immutable_update
BEFORE UPDATE ON crm_activity_automation_step_history
BEGIN SELECT RAISE(ABORT,'AUTOMATION_STEP_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_step_history_immutable_delete
BEFORE DELETE ON crm_activity_automation_step_history
BEGIN SELECT RAISE(ABORT,'AUTOMATION_STEP_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_step_claim
AFTER INSERT ON crm_activity_automation_runs
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.seq,0,'claimed',NEW.original_request_id,NEW.created_at_unix_millis);
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 SELECT NEW.tenant,NEW.seq,0,CASE NEW.condition_outcome
 WHEN 'false' THEN 'condition_false' WHEN 'unknown' THEN 'condition_unknown' ELSE 'waiting_time' END,
 NEW.original_request_id,NEW.created_at_unix_millis
 WHERE NEW.condition_outcome<>'matched' OR NEW.wait_until_unix_millis>0;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,error_code)
 SELECT NEW.tenant,NEW.seq,0,'rejected',NEW.original_request_id,NEW.created_at_unix_millis,COALESCE(NEW.last_error_code,'')
 WHERE NEW.failure_kind='rejected';
END;

CREATE TRIGGER crm_activity_automation_step_attempt
AFTER UPDATE ON crm_activity_automation_runs WHEN NEW.attempt_count=OLD.attempt_count+1
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 SELECT OLD.tenant,OLD.seq,OLD.attempt_count,'lease_expired',COALESCE(OLD.lease_request_id,OLD.original_request_id),
 unixepoch('now')*1000 WHERE OLD.lease_until_unix_millis>0;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 SELECT NEW.tenant,NEW.seq,NEW.attempt_count,'wait_released',NEW.lease_request_id,NEW.wait_released_at_unix_millis
 WHERE OLD.wait_released_at_unix_millis=0 AND NEW.wait_released_at_unix_millis>0;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.seq,NEW.attempt_count,'started',NEW.lease_request_id,unixepoch('now')*1000);
END;

CREATE TRIGGER crm_activity_automation_step_failure
AFTER UPDATE ON crm_activity_automation_runs
WHEN OLD.lease_until_unix_millis>0 AND NEW.lease_until_unix_millis=0
 AND NEW.status='pending' AND NEW.cancel_request_id IS NULL AND NEW.source_stale=0 AND NEW.failure_kind<>''
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,error_code)
 VALUES(NEW.tenant,NEW.seq,NEW.attempt_count,NEW.failure_kind,NEW.lease_request_id,
 unixepoch('now')*1000,COALESCE(NEW.last_error_code,''));
END;

CREATE TRIGGER crm_activity_automation_step_commit
AFTER UPDATE ON crm_activity_automation_runs WHEN OLD.status='pending' AND NEW.status='committed'
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.seq,NEW.attempt_count,'committed',NEW.task_request_id,NEW.completed_at_unix_millis);
END;

CREATE TRIGGER crm_activity_automation_step_cancel
AFTER UPDATE ON crm_activity_automation_runs WHEN OLD.cancel_request_id IS NULL AND NEW.cancel_request_id IS NOT NULL
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.seq,NEW.attempt_count,'cancelled',NEW.cancel_request_id,NEW.cancelled_at_unix_millis);
END;

CREATE TRIGGER crm_activity_automation_step_stale
AFTER UPDATE ON crm_activity_automation_runs WHEN OLD.source_stale=0 AND NEW.source_stale=1
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,error_code)
 VALUES(NEW.tenant,NEW.seq,NEW.attempt_count,'source_stale',NEW.original_request_id,unixepoch('now')*1000,
 COALESCE(NEW.last_error_code,''));
END;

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
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts t WHERE t.tenant=a.tenant AND t.key=CASE WHEN NEW.action_number=0 THEN a.task_id ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_delegations l WHERE l.tenant=NEW.tenant AND l.idem_key=NEW.idem_key)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_delegation_guard
BEFORE INSERT ON crm_activity_automation_approval_delegations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.action_number=NEW.action_number AND g.gate_status='waiting_approval'
 AND NEW.decided_at_unix_millis>=a.created_at_unix_millis
 AND NEW.decided_at_unix_millis<g.expires_at_unix_millis
 AND NEW.decided_at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))
 AND NEW.actor NOT LIKE 'service:%'
 AND ((NEW.slot=1 AND NEW.actor=g.first_approver AND g.first_decision IS NULL AND g.first_delegate='')
 OR (NEW.slot=2 AND NEW.actor=g.second_approver AND g.mode<>'single' AND g.second_decision IS NULL
  AND g.second_delegate='' AND (g.mode='parallel' OR g.first_decision='approve')))
 AND NEW.delegate_email NOT IN (g.first_approver,g.second_approver,g.first_delegate,g.second_delegate,g.escalation_approver)
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.delegate_email
  AND u.active=1 AND u.role='admin' AND u.version=NEW.delegate_member_version)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_decisions d WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.idem_key)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DELEGATION_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_run_request_delegation_key_guard
BEFORE INSERT ON crm_activity_automation_run_requests
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_approval_delegations l
 WHERE l.tenant=NEW.tenant AND l.idem_key=NEW.key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_REQUEST_KEY_CONFLICT'); END;

CREATE TRIGGER crm_activity_automation_delegation_audit
AFTER INSERT ON crm_activity_automation_approval_delegations
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'activities.automation.approval.delegate',
 CASE WHEN NEW.action_number=0 THEN a.task_id ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END,datetime('now'),NEW.request_id,NEW.actor
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,action_number)
 VALUES(NEW.tenant,NEW.run_seq,0,'approval_delegated',NEW.request_id,NEW.decided_at_unix_millis,NEW.action_number);
END;

CREATE TRIGGER crm_activity_automation_escalation_audit
AFTER INSERT ON crm_activity_automation_approval_escalations
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'activities.automation.approval.escalate',
 CASE WHEN NEW.action_number=0 THEN a.task_id ELSE
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id') END,datetime('now'),NEW.request_id,'service:crm-automation'
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,action_number)
 VALUES(NEW.tenant,NEW.run_seq,0,'approval_escalated',NEW.request_id,NEW.at_unix_millis,NEW.action_number);
END;

CREATE TRIGGER crm_activity_automation_step_approval
AFTER INSERT ON crm_activity_automation_approval_decisions
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,action_number)
 VALUES(NEW.tenant,NEW.run_seq,0,CASE NEW.decision WHEN 'approve' THEN 'approval_granted' ELSE 'approval_rejected' END,
 NEW.request_id,NEW.decided_at_unix_millis,NEW.action_number);
END;

CREATE TRIGGER crm_activity_automation_schedule_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_schedule_millis>0
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_schedule_authority v
  WHERE v.tenant=a.tenant AND v.run_seq=a.seq AND v.account_id=NEW.account_id))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SCHEDULE_SOURCE_INVALID'); END;

CREATE TRIGGER crm_activity_automation_schedule_claim_guard
AFTER INSERT ON crm_activity_automation_runs
WHEN (NEW.source_schedule_millis>0 AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_schedule_authority v
 WHERE v.tenant=NEW.tenant AND v.run_seq=NEW.seq
 AND v.account_id=json_extract(NEW.task_intent,'$.account_id')))
 OR (NEW.source_schedule_millis=0 AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(v.state,'$.trigger')='schedule_due'))
 OR (NEW.source_schedule_millis>0 AND
 (NEW.source_deal_id<>'' OR NEW.source_case_id<>'' OR NEW.source_health_id<>'' OR NEW.source_task_assignment_id<>''))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SCHEDULE_SOURCE_INVALID'); END;

CREATE TRIGGER crm_activity_automation_overdue_episode_immutable
 BEFORE UPDATE ON crm_activity_automation_runs
 WHEN NEW.source_overdue_task_id IS NOT OLD.source_overdue_task_id OR NEW.source_overdue_episode IS NOT OLD.source_overdue_episode
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_task_overdue_source_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_type='task_overdue'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 WHERE t.tenant=a.tenant AND t.id=COALESCE(NULLIF(a.source_overdue_task_id,''),a.source_id)
 AND t.due_nanos<=a.source_checked_at_unix_nanos
 AND ((a.source_overdue_episode=0 AND t.version=a.source_version)
 OR (a.source_overdue_episode>0 AND t.episode=a.source_overdue_episode))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_SOURCE_STALE'); END;

CREATE TRIGGER crm_activity_automation_overdue_claim_guard
AFTER INSERT ON crm_activity_automation_runs WHEN NEW.source_overdue_episode>0
 AND (NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 WHERE t.tenant=NEW.tenant AND t.id=NEW.source_overdue_task_id AND t.episode=NEW.source_overdue_episode
 AND t.version=NEW.source_version AND t.due_nanos<=NEW.source_checked_at_unix_nanos)
 OR EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.rule_id=NEW.rule_id
 AND a.source_type='task_overdue' AND a.source_overdue_episode=0 AND a.source_id=NEW.source_overdue_task_id
 AND a.source_version>=NEW.source_overdue_episode AND a.source_version<=NEW.source_version))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_OVERDUE_EPISODE_INVALID'); END;

CREATE TRIGGER crm_activity_automation_due_delay_guard
 AFTER INSERT ON crm_activity_automation_runs WHEN NEW.task_due_delay_seconds>0
 AND (json_extract(NEW.task_intent,'$.due_at_unix_nanos') IS NOT NULL OR NEW.task_due_anchor_millis<>0
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v WHERE v.tenant=NEW.tenant
 AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(v.state,'$.due_after_seconds')=NEW.task_due_delay_seconds))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_DUE_POLICY_INVALID'); END;

CREATE TRIGGER crm_activity_automation_due_anchor_guard
 BEFORE UPDATE ON crm_activity_automation_runs
 WHEN NEW.task_due_delay_seconds IS NOT OLD.task_due_delay_seconds OR
 (NEW.task_due_anchor_millis IS NOT OLD.task_due_anchor_millis AND
 (OLD.task_due_anchor_millis<>0 OR NEW.task_due_anchor_millis<=0
 OR NEW.attempt_count<>OLD.attempt_count+1 OR OLD.task_due_delay_seconds=0))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_DUE_ANCHOR_IMMUTABLE'); END;

CREATE TRIGGER crm_activity_automation_due_effect_guard
 BEFORE INSERT ON crm_activity_task_records
 WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND a.task_due_delay_seconds>0 AND a.lease_request_id=NEW.request_id AND a.lease_actor=NEW.actor
 AND (a.task_due_anchor_millis<=0
 OR json_extract(NEW.state,'$.due_at_unix_nanos') IS NOT
 (a.task_due_anchor_millis*1000000+a.task_due_delay_seconds*1000000000)))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_DUE_ANCHOR_MISMATCH'); END;

CREATE TRIGGER crm_activity_automation_import_claim_guard
 AFTER INSERT ON crm_activity_automation_runs WHEN
 (NEW.source_import_job_id<>'' AND (NEW.source_schedule_millis<>0 OR NEW.source_deal_id<>'' OR NEW.source_case_id<>''
 OR NEW.source_health_id<>'' OR NEW.source_task_assignment_id<>''
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_import_authority v WHERE v.tenant=NEW.tenant
 AND v.run_seq=NEW.seq AND v.account_id=json_extract(NEW.task_intent,'$.account_id'))))
 OR (NEW.source_import_job_id='' AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(v.state,'$.trigger')='import_finished'))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_IMPORT_SOURCE_INVALID'); END;

CREATE TRIGGER crm_activity_automation_import_task_guard
 BEFORE INSERT ON crm_activity_task_records WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_import_job_id<>''
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_import_authority v
 WHERE v.tenant=a.tenant AND v.run_seq=a.seq AND v.account_id=NEW.account_id))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_IMPORT_SOURCE_INVALID'); END;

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
 automation_history_view TEXT NOT NULL DEFAULT '' CHECK(automation_history_view IN ('','pending','errors','cancelled','committed','no_action','unknown_admissions','reconcile','stopped')),
 automation_paused INTEGER NOT NULL DEFAULT 0 CHECK(automation_paused IN (0,1)),
 account_sections TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(account_sections) AND json_type(account_sections)='array' AND json_array_length(account_sections) IN (0,4)),
 account_list_views TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(account_list_views) AND json_type(account_list_views)='array' AND json_array_length(account_list_views)<=32),
 account_fields TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(account_fields) AND json_type(account_fields)='array' AND json_array_length(account_fields)<=32),
 account_form_fields TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(account_form_fields) AND json_type(account_form_fields)='array' AND json_array_length(account_form_fields) IN (0,3)),
 process_text_field TEXT NOT NULL DEFAULT '' CHECK(length(process_text_field)<=60 AND trim(process_text_field)=process_text_field),
 process_number_field TEXT NOT NULL DEFAULT '' CHECK(length(process_number_field)<=60 AND trim(process_number_field)=process_number_field AND (process_number_field='' OR lower(process_number_field)<>lower(process_text_field))),
 process_number_min INTEGER CHECK(process_number_min IS NULL OR (typeof(process_number_min)='integer' AND process_number_min BETWEEN 0 AND 1000000 AND process_number_field<>'')),
 process_number_max INTEGER CHECK(process_number_max IS NULL OR (typeof(process_number_max)='integer' AND process_number_max BETWEEN COALESCE(process_number_min,0) AND 1000000 AND process_number_field<>'')),
 process_text_max_length INTEGER CHECK(process_text_max_length IS NULL OR (typeof(process_text_max_length)='integer' AND process_text_max_length BETWEEN 1 AND 240 AND process_text_field<>'')),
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

-- Exact owner-revision lookup for explicit existing Task targets. No copied state.
CREATE INDEX idx_crm_activity_task_receipts_resource_version
 ON crm_activity_task_receipts(tenant,json_extract(state,'$.task_id'),json_extract(state,'$.version'));

-- Terminal retirement is part of the existing rule publication. This reserved
-- Wave 10 migration has not been applied to the frozen or production schema.
ALTER TABLE crm_activity_automation_rules ADD COLUMN draft_actions_json TEXT NOT NULL DEFAULT ''
 CHECK(draft_actions_json='' OR (json_valid(draft_actions_json) AND json_type(draft_actions_json)='array'));
ALTER TABLE crm_activity_automation_rules ADD COLUMN omit_primary_task INTEGER NOT NULL DEFAULT 0
 CHECK(omit_primary_task IN (0,1) AND (omit_primary_task=0 OR draft_actions_json<>''));
-- graph_task_intents_json was installed by the preceding FK-safe rebuild.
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
 AND w.process_number_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label')
 AND length(json_extract(NEW.process_metadata_json,'$.text_value'))<=COALESCE(w.process_text_max_length,240)
 AND (w.process_number_field='' OR json_extract(NEW.process_metadata_json,'$.number_value')
 BETWEEN COALESCE(w.process_number_min,0) AND COALESCE(w.process_number_max,1000000))))
 OR (NEW.enabled=1 AND (
 COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label'),'')<>
 COALESCE((SELECT process_text_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label'),'')<>
 COALESCE((SELECT process_number_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(length(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_value')),0)>
 COALESCE((SELECT process_text_max_length FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),240)
 OR (json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_value') IS NOT NULL AND
 json_extract(NEW.process_metadata_json,'$.number_value') NOT BETWEEN
 COALESCE((SELECT process_number_min FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),0)
 AND COALESCE((SELECT process_number_max FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),1000000))))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_PROCESS_METADATA_SCHEMA_MISMATCH'); END;
CREATE TRIGGER crm_activity_automation_metadata_update BEFORE UPDATE OF version ON crm_activity_automation_rules
WHEN (NEW.process_metadata_json<>'' AND NOT EXISTS(
 SELECT 1 FROM crm_access_workspace_versions w WHERE w.tenant=NEW.tenant
 AND w.version=json_extract(NULLIF(NEW.process_metadata_json,''),'$.workspace_version')
 AND w.process_text_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label')
 AND w.process_number_field=json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label')
 AND length(json_extract(NEW.process_metadata_json,'$.text_value'))<=COALESCE(w.process_text_max_length,240)
 AND (w.process_number_field='' OR json_extract(NEW.process_metadata_json,'$.number_value')
 BETWEEN COALESCE(w.process_number_min,0) AND COALESCE(w.process_number_max,1000000))))
 OR (NEW.enabled=1 AND (
 COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_label'),'')<>
 COALESCE((SELECT process_text_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_label'),'')<>
 COALESCE((SELECT process_number_field FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),'')
 OR COALESCE(length(json_extract(NULLIF(NEW.process_metadata_json,''),'$.text_value')),0)>
 COALESCE((SELECT process_text_max_length FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),240)
 OR (json_extract(NULLIF(NEW.process_metadata_json,''),'$.number_value') IS NOT NULL AND
 json_extract(NEW.process_metadata_json,'$.number_value') NOT BETWEEN
 COALESCE((SELECT process_number_min FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),0)
 AND COALESCE((SELECT process_number_max FROM crm_access_workspace_versions WHERE tenant=NEW.tenant ORDER BY version DESC LIMIT 1),1000000))))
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
WHEN NEW.enabled=1 AND (NEW.omit_primary_task=0 OR EXISTS(
 SELECT 1 FROM json_each(NULLIF(NEW.draft_actions_json,'')) n
 WHERE COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 AND json_extract(n.value,'$.assignee_email') IS NULL AND json_extract(n.value,'$.owner_team_id') IS NULL))
 AND NOT (
 (NEW.owner_team_id='' AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant
 AND email=NEW.assignee_email AND active=1 AND role IN ('admin','viewer') AND email NOT LIKE 'service:%'))
 OR (NEW.owner_team_id<>'' AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team
 WHERE tenant=NEW.tenant AND id=NEW.owner_team_id)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ASSIGNEE_NOT_ACTIVE'); END;
CREATE TRIGGER crm_activity_automation_rule_assignee_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.enabled=1 AND (NEW.omit_primary_task=0 OR EXISTS(
 SELECT 1 FROM json_each(NULLIF(NEW.draft_actions_json,'')) n
 WHERE COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 AND json_extract(n.value,'$.assignee_email') IS NULL AND json_extract(n.value,'$.owner_team_id') IS NULL))
 AND NOT (
 (NEW.owner_team_id='' AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant
 AND email=NEW.assignee_email AND active=1 AND role IN ('admin','viewer') AND email NOT LIKE 'service:%'))
 OR (NEW.owner_team_id<>'' AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team
 WHERE tenant=NEW.tenant AND id=NEW.owner_team_id)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ASSIGNEE_NOT_ACTIVE'); END;
CREATE VIEW crm_activity_automation_eligible_owner AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE (a.omit_primary_task=1 AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 AND NOT EXISTS(SELECT 1 FROM json_each(NULLIF(json_extract(v.state,'$.draft_actions_json'),'')) n
 WHERE COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task'
 AND json_extract(n.value,'$.assignee_email') IS NULL AND json_extract(n.value,'$.owner_team_id') IS NULL)))
 OR (json_extract(a.task_intent,'$.owner_team_id') IS NULL AND EXISTS(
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

ALTER TABLE crm_activity_automation_rules ADD COLUMN overdue_grace_seconds INTEGER NOT NULL DEFAULT 0
 CHECK(overdue_grace_seconds BETWEEN 0 AND 31536000 AND (overdue_grace_seconds=0 OR trigger_kind='task_overdue'));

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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'omit_primary_task',NEW.omit_primary_task,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'overdue_grace_seconds',NEW.overdue_grace_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'retired',NEW.retired,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'omit_primary_task',NEW.omit_primary_task,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'overdue_grace_seconds',NEW.overdue_grace_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),NEW.request_id);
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
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'omit_primary_task',NEW.omit_primary_task,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'overdue_grace_seconds',NEW.overdue_grace_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),
  NEW.actor,NEW.request_id,COALESCE((SELECT u.version FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'),0));
 INSERT INTO crm_activity_automation_rule_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'task_priority',NEW.task_priority,'task_subject',NEW.task_subject,
   'assignee_email',CASE WHEN NEW.owner_team_id='' THEN NEW.assignee_email ELSE '' END,'owner_team_id',NEW.owner_team_id,'action_source_rule_id',NEW.action_source_rule_id,'action_source_version',NEW.action_source_version,'process_metadata_json',NEW.process_metadata_json,'draft_actions_json',NEW.draft_actions_json,'omit_primary_task',NEW.omit_primary_task,'due_after_seconds',NEW.due_after_seconds,'reminder_after_seconds',NEW.reminder_after_seconds,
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
   'approval_escalation_after_seconds',NEW.approval_escalation_after_seconds,'conditions_json',NEW.conditions_json,'wait_after_seconds',NEW.wait_after_seconds,'overdue_grace_seconds',NEW.overdue_grace_seconds,'wait_calendar_id',NEW.wait_calendar_id,'wait_calendar_version',NEW.wait_calendar_version,'retry_attempt_limit',NEW.retry_attempt_limit,'retry_delay_seconds',NEW.retry_delay_seconds),NEW.request_id);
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
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 0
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
 WHEN COALESCE(json_extract(n.value,'$.kind'),'create_task') NOT IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 1
 ELSE 0 END=1);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EXECUTION_NOT_SUPPORTED') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE CASE
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 0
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

-- Claim the complete immutable graph in one run INSERT before any Task effect.
CREATE TRIGGER crm_activity_automation_graph_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND COALESCE(json_extract(v.state,'$.omit_primary_task'),0)=NEW.omit_primary_task);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID') WHERE (NEW.omit_primary_task=1 AND NEW.condition_outcome='matched' AND json_array_length(NEW.graph_task_intents_json)=0)
 OR (NEW.condition_outcome<>'matched' AND json_array_length(NEW.graph_task_intents_json)<>0)
 OR (NEW.condition_outcome='matched' AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_array_length(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'))
 <>json_array_length(NEW.graph_task_intents_json)));
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_CLAIM_INVALID')
 WHERE json_array_length(NEW.graph_task_intents_json)>0 AND NOT EXISTS(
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
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_runs a WHERE a.tenant=t.tenant AND a.task_id=t.id)))));
END;
-- Independent shallow checks preserve the same atomic INSERT and fail-closed
-- predicates. D1 must also reparse the complete schema at its depth limit.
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 0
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 0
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
 WHEN json_extract(n.value,'$.kind') IN ('advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') THEN 0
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
CREATE TRIGGER crm_activity_automation_graph_claim_timing_guard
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
 WHERE CASE
 WHEN json_extract(i.value,'$.due_at_unix_nanos') IS NOT NULL THEN 1
 WHEN json_extract(i.value,'$.reminder_at_unix_nanos') IS NOT NULL THEN 1
 WHEN (json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 AND (json_type(n.value,'$.reminder_after_seconds')<>'integer'
 OR json_extract(n.value,'$.reminder_after_seconds') NOT BETWEEN 0 AND 31536000)) THEN 1
 WHEN (COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND COALESCE(json_extract(n.value,'$.reminder_after_seconds'),json_extract(v.state,'$.reminder_after_seconds'),0)>
 COALESCE(json_extract(n.value,'$.due_after_seconds'),NEW.task_due_delay_seconds)) THEN 1
 WHEN (json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 AND ((COALESCE(json_extract(n.value,'$.kind'),'create_task')='create_task' AND (NEW.task_due_delay_seconds<=0 OR json_extract(v.state,'$.due_after_seconds')<=0))
 OR json_type(n.value,'$.due_after_seconds')<>'integer'
 OR json_extract(n.value,'$.due_after_seconds') NOT BETWEEN 1 AND 31536000)) THEN 1
 ELSE 0 END=1));
END;
CREATE TRIGGER crm_activity_automation_graph_claim_immutable
BEFORE UPDATE ON crm_activity_automation_runs WHEN NEW.graph_task_intents_json IS NOT OLD.graph_task_intents_json
 OR NEW.omit_primary_task IS NOT OLD.omit_primary_task
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_IMMUTABLE'); END;

CREATE TABLE crm_activity_automation_action_intents (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 action_number INTEGER NOT NULL CHECK(action_number BETWEEN 1 AND 16),
 action_kind TEXT NOT NULL CHECK(action_kind IN ('create_task','update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote')),
 -- create_task is permanently bound to the existing TaskService.CreateTask v2.
 -- A future incompatible capability must have a distinct binding, not reinterpret this one.
 capability_version INTEGER NOT NULL DEFAULT 2 CHECK(capability_version=2),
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
 AND ((a.omit_primary_task=0 AND NEW.action_number=1 AND NEW.action_kind='create_task' AND a.task_id=NEW.effect_key AND a.task_intent=NEW.intent_json)
 OR (CASE WHEN NEW.action_number>1 THEN
 json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||'].id')=NEW.effect_key
 AND json_extract(a.graph_task_intents_json,'$['||(NEW.action_number-2)||']')=NEW.intent_json
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 AND NEW.action_kind=COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(NEW.action_number-2)||'].kind'),'create_task')) END)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_INTENT_MISMATCH'); END;
INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT tenant,seq,1,'create_task',task_id,task_intent
 FROM crm_activity_automation_runs WHERE condition_outcome='matched';
CREATE TRIGGER crm_activity_automation_action_intent_claim
AFTER INSERT ON crm_activity_automation_runs WHEN NEW.condition_outcome='matched'
BEGIN
 INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT NEW.tenant,NEW.seq,1,'create_task',NEW.task_id,NEW.task_intent WHERE NEW.omit_primary_task=0;
 INSERT INTO crm_activity_automation_action_intents(tenant,run_seq,action_number,action_kind,effect_key,intent_json)
 SELECT NEW.tenant,NEW.seq,CAST(i.key AS INTEGER)+2,
 COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||i.key||'].kind'),'create_task'),
 json_extract(i.value,'$.id'),i.value
 FROM json_each(NEW.graph_task_intents_json) i
 JOIN crm_activity_automation_rule_versions v ON v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 ORDER BY CAST(i.key AS INTEGER);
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
 admitted_at_unix_millis INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) CHECK(admitted_at_unix_millis>0),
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
 AND d.run_attempt=a.attempt_count AND d.request_id=NEW.request_id AND d.actor=NEW.actor
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=d.tenant AND f.run_seq=d.run_seq AND f.action_number=d.action_number AND f.run_attempt=d.run_attempt)))))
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
 p.effect_key AS predecessor_key,d.value AS dependency_key,
 COALESCE(json_extract(n.value,'$.wait_for_completion'),0) AS wait_for_completion,
 COALESCE(json_extract(n.value,'$.completion_join_any'),0) AS completion_join_any,
 EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=p.tenant AND t.id=p.effect_key
 AND json_extract(t.state,'$.status')='completed') AS task_completed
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

-- A human completion condition is independent from confirmation of creation.
-- Aggregate once from the original dependency rows; ANY never waives a receipt.
CREATE VIEW crm_activity_automation_action_dependency_state AS
 SELECT d.tenant,d.run_seq,d.action_number,
 MIN(c.action_number IS NOT NULL) AS confirmations_ready,
 CASE WHEN MAX(d.wait_for_completion)=0 THEN 0
 WHEN MAX(d.completion_join_any)=1 THEN MAX(d.task_completed)=0
 ELSE MIN(d.task_completed)=0 END AS completion_pending
 FROM crm_activity_automation_action_dependencies d
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=d.tenant AND c.run_seq=d.run_seq AND c.action_number=d.predecessor_number
 GROUP BY d.tenant,d.run_seq,d.action_number;

CREATE VIEW crm_activity_automation_action_dependencies_ready AS
 SELECT i.tenant,i.run_seq,i.action_number
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 LEFT JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE (CASE WHEN i.action_number=1 THEN 1 ELSE
 json_type(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]'),
 '$['||(i.action_number-2)||'].depends_on')='array' END)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_dependency_state d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND (d.confirmations_ready=0 OR d.completion_pending=1));

CREATE TRIGGER crm_activity_automation_action_confirmation_guard
BEFORE INSERT ON crm_activity_automation_action_confirmations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND r.original_request_id=NEW.receipt_request_id
 AND (i.action_kind='create_task' OR (json_extract(r.state,'$.task_id')=json_extract(i.intent_json,'$.resource_id')
 AND json_extract(r.state,'$.version')=1+json_extract(i.intent_json,'$.expected_resource_version')))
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
 LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number;

-- Each additional effect requires an immutable admission under the acquired
-- run lease. Admission checks every confirmed predecessor; the Task INSERT
-- fence uses the journal rather than recursively expanding the dependency view.
-- Human completion is monotonic in Task v2 (no reopen/delete operation).
-- The admission fence already checked it; keep the exact immutable admission
-- as evidence instead of recursively expanding the same view at Task INSERT.
-- Each statement checks the same unique intent, run, rule revision, execution
-- and first admission. Keep the owner INSERT atomic without one deep predicate.
CREATE TRIGGER crm_activity_automation_serial_effect_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1)

BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_action_admissions first_admission ON first_admission.tenant=i.tenant
 AND first_admission.run_seq=i.run_seq AND first_admission.action_number=i.action_number
 AND first_admission.run_attempt=(SELECT MIN(d.run_attempt) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number)

 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND i.action_kind='create_task'
 AND NEW.idem_key=i.effect_key
 AND a.status='pending'
 AND a.condition_outcome='matched'
 AND a.cancel_request_id IS NULL
 AND a.source_stale=0
 AND (a.failure_kind<>'rejected' OR EXISTS(
 SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=a.tenant AND f.run_seq=a.seq AND f.failure_kind='rejected'))
 AND a.wait_released_at_unix_millis>=a.wait_until_unix_millis);
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_action_admissions first_admission ON first_admission.tenant=i.tenant
 AND first_admission.run_seq=i.run_seq AND first_admission.action_number=i.action_number
 AND first_admission.run_attempt=(SELECT MIN(d.run_attempt) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number)

 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(v.state,'$.trigger') IN ('interaction_created','deal_created','deal_changed','case_assignment_changed','task_assignment_changed','health_threshold_crossed','schedule_due','import_finished','task_overdue')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner x WHERE x.tenant=a.tenant AND x.run_seq=a.seq)
 AND (NEW.actor='service:crm-automation' OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')));
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_action_admissions first_admission ON first_admission.tenant=i.tenant
 AND first_admission.run_seq=i.run_seq AND first_admission.action_number=i.action_number
 AND first_admission.run_attempt=(SELECT MIN(d.run_attempt) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number)

 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND e.lease_request_id=NEW.request_id
 AND e.lease_actor=NEW.actor
 AND e.lease_until_unix_millis>unixepoch('now')*1000
 AND a.lease_request_id=e.lease_request_id
 AND a.lease_actor=e.lease_actor
 AND a.lease_until_unix_millis=e.lease_until_unix_millis
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 AND d.run_attempt=a.attempt_count AND d.request_id=NEW.request_id AND d.actor=NEW.actor
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=d.tenant AND f.run_seq=d.run_seq AND f.action_number=d.action_number AND f.run_attempt=d.run_attempt)));
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_action_admissions first_admission ON first_admission.tenant=i.tenant
 AND first_admission.run_seq=i.run_seq AND first_admission.action_number=i.action_number
 AND first_admission.run_attempt=(SELECT MIN(d.run_attempt) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number)

 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND NEW.account_id=json_extract(i.intent_json,'$.account_id')
 AND json_extract(NEW.state,'$.task_id')=i.effect_key
 AND json_extract(NEW.state,'$.status')='open'
 AND NEW.version=1
 AND json_extract(NEW.state,'$.subject') IS json_extract(i.intent_json,'$.subject')
 AND json_extract(NEW.state,'$.description') IS json_extract(i.intent_json,'$.description')
 AND json_extract(NEW.state,'$.priority') IS json_extract(i.intent_json,'$.priority')
 AND json_extract(NEW.state,'$.owner.actor_id') IS json_extract(i.intent_json,'$.assignee_email')
 AND json_extract(NEW.state,'$.owner.team_id') IS json_extract(i.intent_json,'$.owner_team_id')
 AND ((json_extract(i.intent_json,'$.owner_team_id') IS NULL AND EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(i.intent_json,'$.assignee_email')
 AND u.active=1 AND u.role IN ('admin','viewer') AND u.email NOT LIKE 'service:%'))
 OR EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team t WHERE t.tenant=NEW.tenant
 AND t.id=json_extract(i.intent_json,'$.owner_team_id'))));
 SELECT RAISE(ABORT,'AUTOMATION_GRAPH_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN crm_activity_automation_action_admissions first_admission ON first_admission.tenant=i.tenant
 AND first_admission.run_seq=i.run_seq AND first_admission.action_number=i.action_number
 AND first_admission.run_attempt=(SELECT MIN(d.run_attempt) FROM crm_activity_automation_action_admissions d
 WHERE d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number)

 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_extract(NEW.state,'$.due_at_unix_nanos') IS CASE WHEN COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)>0 AND first_admission.admitted_at_unix_millis>0
 THEN first_admission.admitted_at_unix_millis*1000000+COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)*1000000000 END
 AND (COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].due_after_seconds'),a.task_due_delay_seconds)=0 OR first_admission.admitted_at_unix_millis>0)
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos') IS CASE WHEN COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].reminder_after_seconds'),json_extract(v.state,'$.reminder_after_seconds'),0)>0
 THEN first_admission.admitted_at_unix_millis*1000000+COALESCE(json_extract(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].reminder_after_seconds'),json_extract(v.state,'$.reminder_after_seconds'),0)*1000000000 END);
END;

-- A mutation effect has its own receipt key, never a new Task identity.
-- The original owner performs the versioned update. This additional fence
-- restricts human and system updates to the exact admitted lease and patch.
CREATE TRIGGER crm_activity_automation_task_update_key_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.action_kind IN ('update_task','schedule_reminder','complete_task','advance_stage','enroll_cadence','escalate_sla','apply_project_template','approve_quote') AND i.effect_key=NEW.idem_key)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE'); END;
-- Keep each independent owner-write predicate shallow under the D1 expression
-- limit. Every statement belongs to the same atomic BEFORE UPDATE trigger.
CREATE TRIGGER crm_activity_automation_task_update_effect_guard
BEFORE UPDATE ON crm_activity_task_records
WHEN (NEW.actor='service:crm-automation' OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key))
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.action_number-2
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind IN ('update_task','schedule_reminder','complete_task')
 AND a.status='pending' AND a.cancel_request_id IS NULL AND a.source_stale=0 AND a.condition_outcome='matched'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s
 WHERE s.tenant=a.tenant AND s.run_seq=a.seq)
 AND json_extract(i.intent_json,'$.resource_id')=NEW.id
 AND OLD.version=json_extract(i.intent_json,'$.expected_resource_version')
 AND NEW.version=OLD.version+1
 AND NEW.actor=a.lease_actor AND NEW.request_id=a.lease_request_id
 AND d.actor=NEW.actor AND d.request_id=NEW.request_id AND a.lease_until_unix_millis>unixepoch('now')*1000
 AND (NEW.actor='service:crm-automation' OR (a.manual_initiator_version>0 AND NEW.actor NOT LIKE 'service:%'
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin'))));
 SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.action_number-2
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind IN ('update_task','schedule_reminder','complete_task')
 AND (a.manual_initiator_version=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m WHERE m.tenant=a.tenant AND m.run_seq=a.seq))
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version x WHERE x.tenant=a.tenant AND x.rule_id=a.rule_id AND x.version=a.rule_version)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f WHERE f.tenant=d.tenant AND f.run_seq=d.run_seq AND f.action_number=d.action_number AND f.run_attempt=d.run_attempt));
 SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.action_number-2
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind IN ('update_task','schedule_reminder','complete_task')
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.action_number IN (0,i.action_number) AND g.gate_status<>'ready'));
 SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.action_number-2
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind IN ('update_task','schedule_reminder','complete_task')
 AND ((json_extract(n.value,'$.target_action_key')='source-task'
 AND a.source_version=OLD.version AND OLD.account_id=json_extract(i.intent_json,'$.account_id')
 AND ((a.source_type='task_overdue' AND a.source_overdue_task_id=NEW.id
 AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 WHERE t.tenant=a.tenant AND t.id=OLD.id AND t.episode=a.source_overdue_episode AND t.version=OLD.version))
 OR (a.source_task_assignment_id=NEW.id AND a.source_type='deal_created'
 AND EXISTS(SELECT 1 FROM crm_activity_automation_task_assignment_events e
 WHERE e.tenant=a.tenant AND e.task_id=OLD.id AND e.version=OLD.version AND e.account_id=OLD.account_id)))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents p
 WHERE p.tenant=i.tenant AND p.run_seq=i.run_seq AND p.action_number<>i.action_number
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
 WHERE c.tenant=p.tenant AND c.run_seq=p.run_seq AND c.action_number=p.action_number)))
 OR (json_type(n.value,'$.existing_task') IS NOT NULL
 AND NEW.id=json_extract(n.value,'$.existing_task.task_id')
 AND OLD.account_id=json_extract(i.intent_json,'$.account_id')
 AND OLD.version=json_extract(n.value,'$.existing_task.version')+(SELECT COUNT(*) FROM crm_activity_automation_action_intents p
 WHERE p.tenant=i.tenant AND p.run_seq=i.run_seq AND p.action_number<i.action_number
 AND p.action_kind IN ('update_task','schedule_reminder','complete_task') AND json_extract(p.intent_json,'$.resource_id')=NEW.id)
 AND EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=NEW.tenant
 AND json_extract(r.state,'$.task_id')=NEW.id AND json_extract(r.state,'$.version')=json_extract(n.value,'$.existing_task.version')))
 OR (json_type(n.value,'$.existing_task') IS NULL AND COALESCE(json_extract(n.value,'$.target_action_key'),'primary')<>'source-task'
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_intents p
 JOIN crm_activity_automation_action_confirmations c ON c.tenant=p.tenant AND c.run_seq=p.run_seq AND c.action_number=p.action_number
 WHERE p.tenant=i.tenant AND p.run_seq=i.run_seq AND p.action_kind='create_task'
 AND p.effect_key=NEW.id AND p.action_number<i.action_number)))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents p
 WHERE p.tenant=i.tenant AND p.run_seq=i.run_seq AND p.action_kind IN ('update_task','schedule_reminder','complete_task') AND p.action_number<i.action_number
 AND json_extract(p.intent_json,'$.resource_id')=NEW.id
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
 WHERE c.tenant=p.tenant AND c.run_seq=p.run_seq AND c.action_number=p.action_number)));
 SELECT RAISE(ABORT,'AUTOMATION_TASK_UPDATE_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq
 AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n ON n.key=i.action_number-2
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key AND i.action_kind IN ('update_task','schedule_reminder','complete_task')
 AND json_extract(NEW.state,'$.subject') IS json_extract(i.intent_json,'$.subject')
 AND json_extract(NEW.state,'$.priority') IS json_extract(i.intent_json,'$.priority')
 AND json_extract(NEW.state,'$.owner.actor_id') IS json_extract(i.intent_json,'$.assignee_email')
 AND json_extract(NEW.state,'$.owner.team_id') IS json_extract(i.intent_json,'$.owner_team_id')
 AND ((json_extract(i.intent_json,'$.owner_team_id') IS NULL AND EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(i.intent_json,'$.assignee_email')
 AND u.active=1 AND u.role IN ('admin','viewer') AND u.email NOT LIKE 'service:%'))
 OR EXISTS(SELECT 1 FROM crm_activity_automation_eligible_team t WHERE t.tenant=NEW.tenant
 AND t.id=json_extract(i.intent_json,'$.owner_team_id')))
 AND json_extract(NEW.state,'$.description') IS json_extract(i.intent_json,'$.description')
 AND json_extract(NEW.state,'$.version')=NEW.version
 AND CASE i.action_kind
 WHEN 'update_task' THEN (
 json_extract(NEW.state,'$.due_at_unix_nanos') IS CASE
 WHEN json_extract(n.value,'$.clear_due')=1 THEN NULL
 WHEN json_extract(n.value,'$.due_after_seconds') IS NOT NULL THEN
 (SELECT MIN(first.admitted_at_unix_millis) FROM crm_activity_automation_action_admissions first
 WHERE first.tenant=i.tenant AND first.run_seq=i.run_seq AND first.action_number=i.action_number)*1000000
 +json_extract(n.value,'$.due_after_seconds')*1000000000
 ELSE json_extract(OLD.state,'$.due_at_unix_nanos') END
 AND json_remove(NEW.state,'$.subject','$.description','$.due_at_unix_nanos','$.priority','$.owner','$.version','$.updated_at_unix_nanos')=json_remove(OLD.state,'$.subject','$.description','$.due_at_unix_nanos','$.priority','$.owner','$.version','$.updated_at_unix_nanos'))
 WHEN 'schedule_reminder' THEN (
 json_extract(OLD.state,'$.status')='open'
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos') IS
 (SELECT MIN(first.admitted_at_unix_millis) FROM crm_activity_automation_action_admissions first
 WHERE first.tenant=i.tenant AND first.run_seq=i.run_seq AND first.action_number=i.action_number)*1000000
 +json_extract(n.value,'$.reminder_after_seconds')*1000000000
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos') IS NOT json_extract(OLD.state,'$.reminder_at_unix_nanos')
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos')>json_extract(NEW.state,'$.updated_at_unix_nanos')
 AND (json_extract(OLD.state,'$.due_at_unix_nanos') IS NULL OR
 json_extract(NEW.state,'$.reminder_at_unix_nanos')<=json_extract(OLD.state,'$.due_at_unix_nanos'))
 AND json_remove(NEW.state,'$.reminder_at_unix_nanos','$.version','$.updated_at_unix_nanos')=json_remove(OLD.state,'$.reminder_at_unix_nanos','$.version','$.updated_at_unix_nanos'))
 WHEN 'complete_task' THEN (
 json_extract(OLD.state,'$.status')='open' AND json_extract(NEW.state,'$.status')='completed'
 AND json_extract(NEW.state,'$.completed_at_unix_nanos')=json_extract(NEW.state,'$.updated_at_unix_nanos')
 AND json_extract(NEW.state,'$.reminder_at_unix_nanos') IS NULL
 AND json_remove(NEW.state,'$.status','$.completed_at_unix_nanos','$.reminder_at_unix_nanos','$.version','$.updated_at_unix_nanos')=json_remove(OLD.state,'$.status','$.completed_at_unix_nanos','$.reminder_at_unix_nanos','$.version','$.updated_at_unix_nanos'))
 ELSE 0 END);
END;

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
 OR (EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=a.tenant AND i.run_seq=a.seq)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 WHERE i.tenant=a.tenant AND i.run_seq=a.seq AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_action_confirmations c WHERE c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number))))));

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

-- Automatic per-effect budget is pinned to the original revision.
-- One separately audited operator authorization can add exactly one admission.
-- Neither authorization nor a replay erases the original admission journal.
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
 EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key) AS receipt_exists,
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

-- An exhausted effect blocks its descendants, not an independent ready sibling.
-- The earliest eligible action deadline is independent of other branches.
-- Authority, approval, capacity and the coordination lease remain mandatory.
CREATE VIEW crm_activity_automation_action_budget_ready AS
 SELECT b.tenant,b.run_seq,b.action_number,b.retry_not_before_unix_millis,
 b.start_not_before_unix_millis,
 max(b.retry_not_before_unix_millis,b.start_not_before_unix_millis) AS eligible_not_before_unix_millis,
 b.approval_status IN ('none','ready') AS approval_ready
 FROM crm_activity_automation_action_budget b
 JOIN crm_activity_automation_action_dependencies_ready d
 ON d.tenant=b.tenant AND d.run_seq=b.run_seq AND d.action_number=b.action_number
 WHERE b.receipt_exists=0 AND b.attempts<b.attempt_limit AND b.rejected=0
 AND b.approval_status NOT IN ('rejected','expired','superseded','cancelled');

-- A human wait is not a failed attempt. Use the same pinned dependency
-- relation and original Task status as the admission fence.
CREATE VIEW crm_activity_automation_action_human_wait AS
 SELECT b.tenant,b.run_seq,b.action_number
 FROM crm_activity_automation_action_budget b
 WHERE b.receipt_exists=0 AND b.attempts<b.attempt_limit AND b.rejected=0
 AND b.approval_status NOT IN ('rejected','expired','superseded','cancelled')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_dependency_state d
 WHERE d.tenant=b.tenant AND d.run_seq=b.run_seq AND d.action_number=b.action_number
 AND d.confirmations_ready=1 AND d.completion_pending=1);

-- A rejected claim (or legacy single effect) is a run-wide rejection.
-- A recorded graph rejection is terminal only after every independent
-- eligible node is finished or blocked. The failure journal is authoritative.
CREATE VIEW crm_activity_automation_run_rejection AS
 SELECT a.tenant,a.seq AS run_seq,
 (a.failure_kind='rejected' AND (a.graph_task_intents_json='[]'
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=a.tenant AND f.run_seq=a.seq AND f.failure_kind='rejected'))) AS claim_rejected,
 (EXISTS(SELECT 1 FROM crm_activity_automation_action_budget b
 WHERE b.tenant=a.tenant AND b.run_seq=a.seq AND b.receipt_exists=0
 AND (b.rejected=1 OR b.approval_status IN ('rejected','expired','superseded','cancelled')))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_budget_ready d
 WHERE d.tenant=a.tenant AND d.run_seq=a.seq)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_human_wait h
 WHERE h.tenant=a.tenant AND h.run_seq=a.seq)) AS graph_rejected
 FROM crm_activity_automation_runs a;

-- Preserve the original primary Task guard for a rejected claim. A
-- rejected graph admission is fenced by its own immutable journal, not by
-- another node's last error copied onto the coordination row.
DROP TRIGGER crm_activity_automation_rejected_task_guard;
CREATE TRIGGER crm_activity_automation_rejected_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND (
 (a.failure_kind='rejected' AND (a.graph_task_intents_json='[]'
 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=a.tenant AND f.run_seq=a.seq AND f.failure_kind='rejected')))
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=a.tenant AND f.run_seq=a.seq AND f.action_number=1 AND f.failure_kind='rejected')))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_INTENT_REJECTED'); END;

-- A round is a coordination lease, not an individual effect attempt.
-- A graph's ceiling is the sum of its pinned node caps. Empty/legacy
-- single-action runs keep the rule limit; actual effects remain separately fenced.
CREATE VIEW crm_activity_automation_run_budget AS
 SELECT a.tenant,a.seq AS run_seq,
 COALESCE((SELECT SUM(b.attempt_limit) FROM crm_activity_automation_action_budget b
 WHERE b.tenant=a.tenant AND b.run_seq=a.seq),
 NULLIF(json_extract(v.state,'$.retry_attempt_limit'),0),5) AS round_limit
 FROM crm_activity_automation_runs a
 LEFT JOIN crm_activity_automation_rule_versions v
 ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version;

CREATE TRIGGER crm_activity_automation_round_budget_guard
BEFORE UPDATE OF attempt_count ON crm_activity_automation_runs
WHEN NEW.attempt_count>OLD.attempt_count AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_run_budget b
 WHERE b.tenant=NEW.tenant AND b.run_seq=NEW.seq AND NEW.attempt_count<=b.round_limit)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ROUND_BUDGET_EXHAUSTED'); END;

-- Append-only effect admission journal. Keep the existing Task INSERT
-- trigger chain and shared execution-state projection unchanged.
-- D1 limits SQLite expression depth to 100. Keep independent admission
-- predicates in separate statements of the same atomic trigger, not a deep AND tree.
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
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key))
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
CREATE TRIGGER crm_activity_automation_action_admission_immutable
BEFORE UPDATE ON crm_activity_automation_action_admissions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_admission_retained
BEFORE DELETE ON crm_activity_automation_action_admissions
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_ADMISSION_RETAINED'); END;

-- Source validity is independent of permission, lease, retry and approval.
-- Both approval admission and the durable stale transition observe the same
-- original Task episode. A clock adjustment alone does not change it.
CREATE VIEW crm_activity_automation_overdue_source_invalid AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE a.status='pending' AND a.source_type='task_overdue'
 AND a.condition_outcome='matched'
 AND (a.source_stale=1 OR NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 WHERE t.tenant=a.tenant AND t.id=COALESCE(NULLIF(a.source_overdue_task_id,''),a.source_id)
 AND ((a.source_overdue_episode=0 AND t.version=a.source_version)
 OR (a.source_overdue_episode<>0 AND t.episode=a.source_overdue_episode))));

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
  WHEN g.action_number>0 AND EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
   WHERE c.tenant=a.tenant AND c.run_seq=a.seq AND c.action_number=g.action_number) THEN 'committed'
  WHEN EXISTS(SELECT 1 FROM crm_activity_task_receipts t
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

-- Individual approvals extend the existing gate family. The immutable
-- published node is the only source of policy; no mutable head or caller
-- can create an unrelated gate or substitute a membership version.
CREATE VIEW crm_activity_automation_action_approval_spec AS
 SELECT i.tenant,i.run_seq,i.action_number,
 json_extract(n.value,'$.approval_policy.mode') AS mode,
 json_extract(n.value,'$.approval_policy.first_approver') AS first_approver,
 json_extract(n.value,'$.approval_policy.second_approver') AS second_approver,
 COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=i.tenant
 AND u.email=json_extract(n.value,'$.approval_policy.first_approver') AND u.active=1 AND u.role='admin'),0) AS first_member_version,
 COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=i.tenant
 AND u.email=json_extract(n.value,'$.approval_policy.second_approver') AND u.active=1 AND u.role='admin'),0) AS second_member_version,
 a.created_at_unix_millis+json_extract(n.value,'$.approval_policy.delay_seconds')*1000 AS not_before_unix_millis,
 a.created_at_unix_millis+json_extract(n.value,'$.approval_policy.expiry_seconds')*1000 AS expires_at_unix_millis,
 json_extract(n.value,'$.approval_policy.join_any') AS join_any,
 json_extract(n.value,'$.approval_policy.escalation_slot') AS escalation_slot,
 json_extract(n.value,'$.approval_policy.escalation_approver') AS escalation_approver,
 COALESCE((SELECT u.version FROM crm_users u WHERE u.tenant_id=i.tenant
 AND u.email=json_extract(n.value,'$.approval_policy.escalation_approver') AND u.active=1 AND u.role='admin'),0) AS escalation_member_version,
 CASE WHEN json_extract(n.value,'$.approval_policy.escalation_slot')=0 THEN 0
 ELSE a.created_at_unix_millis+json_extract(n.value,'$.approval_policy.escalation_after_seconds')*1000 END AS escalation_due_unix_millis
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 JOIN json_each(COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')) n ON i.action_number=CAST(n.key AS INTEGER)+2
 WHERE json_type(n.value,'$.approval_policy')='object' AND a.condition_outcome='matched' AND a.failure_kind<>'rejected';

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

CREATE TRIGGER crm_activity_automation_action_approval_gate_guard
BEFORE INSERT ON crm_activity_automation_approval_gates WHEN NEW.action_number>0
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_approval_spec p
 WHERE p.tenant=NEW.tenant AND p.run_seq=NEW.run_seq AND p.action_number=NEW.action_number
 AND p.mode=NEW.mode AND p.first_approver=NEW.first_approver AND p.second_approver=NEW.second_approver
 AND p.first_member_version=NEW.first_member_version AND p.second_member_version=NEW.second_member_version
 AND p.not_before_unix_millis=NEW.not_before_unix_millis AND p.expires_at_unix_millis=NEW.expires_at_unix_millis
 AND p.join_any=NEW.join_any AND p.escalation_slot=NEW.escalation_slot AND p.escalation_approver=NEW.escalation_approver
 AND p.escalation_member_version=NEW.escalation_member_version AND p.escalation_due_unix_millis=NEW.escalation_due_unix_millis)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_APPROVAL_POLICY_MISMATCH'); END;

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
  WHERE g.tenant=a.tenant AND g.run_seq=a.seq AND g.action_number=0 AND g.gate_status='ready')
)
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
 WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.id AND i.action_number>1
 AND json_type(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'$['||(i.action_number-2)||'].approval_policy')='object'
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g
 WHERE g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number AND g.gate_status='ready'))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_GATE_NOT_READY'); END;


-- An effect failure is an immutable outcome of a specific admission, not
-- a copy of the parent run's latest error on every node. The same D1 write
-- that releases the parent lease journals the one unreceipted effect.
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
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=i.tenant AND r.key=i.effect_key))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_INVALID'); END;
CREATE TRIGGER crm_activity_automation_action_failure_immutable
BEFORE UPDATE ON crm_activity_automation_action_failures
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_action_failure_retained
BEFORE DELETE ON crm_activity_automation_action_failures
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_FAILURE_RETAINED'); END;
-- The immutable latest failure is itself the retry-time fence. Do not copy
-- its deadline into a shared maximum: a crash before round release cannot
-- erase the journal or delay another eligible branch.

-- Exact operator lookup of an admission request, scoped by tenant.
CREATE INDEX crm_activity_automation_action_admission_request
 ON crm_activity_automation_action_admissions(tenant,request_id,run_seq);

-- One read-only classification shared by the action journal, search and
-- aggregate counters. An unknown historical admission stays unknown even
-- when a later admission succeeds. Never infer a receipt from a lease.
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
 LEFT JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
 LEFT JOIN crm_activity_automation_action_confirmations c
 ON c.tenant=d.tenant AND c.run_seq=d.run_seq AND c.action_number=d.action_number;


-- The operator can authorize a bounded retry of an exhausted effect, never
-- waive a definitive owner rejection, approval or original receipt fence.
-- This uses the existing immutable request ledger and original scheduler.
CREATE VIEW crm_activity_automation_operator_recovery_ready AS
 SELECT i.tenant,i.run_seq,i.action_number,i.effect_key,a.rule_id,a.source_event_id
 FROM crm_activity_automation_action_intents i
 JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
 JOIN crm_activity_automation_action_budget b ON b.tenant=i.tenant AND b.run_seq=i.run_seq AND b.action_number=i.action_number
 JOIN crm_activity_automation_action_dependencies_ready d ON d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 WHERE a.status='pending' AND a.condition_outcome='matched' AND a.source_stale=0 AND a.cancel_request_id IS NULL
 AND a.lease_until_unix_millis<=unixepoch('now')*1000
 AND b.attempts>=b.attempt_limit AND b.receipt_exists=0 AND b.rejected=0
 AND b.approval_status IN ('none','ready')
 AND ((a.graph_task_intents_json='[]' AND a.failure_kind IN ('retryable','unknown'))
 OR (a.graph_task_intents_json<>'[]' AND EXISTS(
 SELECT 1 FROM crm_activity_automation_action_admissions j
 WHERE j.tenant=i.tenant AND j.run_seq=i.run_seq AND j.action_number=i.action_number
 AND j.run_attempt=(SELECT MAX(m.run_attempt) FROM crm_activity_automation_action_admissions m
 WHERE m.tenant=i.tenant AND m.run_seq=i.run_seq AND m.action_number=i.action_number)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_failures f
 WHERE f.tenant=j.tenant AND f.run_seq=j.run_seq AND f.action_number=j.action_number
 AND f.run_attempt=j.run_attempt AND f.failure_kind='rejected'))))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=i.tenant AND t.id=i.effect_key)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests q WHERE q.tenant=a.tenant
 AND q.rule_id=a.rule_id AND q.source_event_id=a.source_event_id AND q.recovery_action_number=i.action_number)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r WHERE r.tenant=a.tenant AND r.run_seq=a.seq)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_state g WHERE g.tenant=a.tenant
 AND g.run_seq=a.seq AND g.action_number=0 AND g.gate_status<>'ready')
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v
 WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_eligible_owner e WHERE e.tenant=a.tenant AND e.run_seq=a.seq)
 AND (a.manual_initiator_version=0 OR EXISTS(SELECT 1 FROM crm_activity_automation_manual_authority m
 WHERE m.tenant=a.tenant AND m.run_seq=a.seq));

CREATE TRIGGER crm_activity_automation_operator_recovery_guard
BEFORE INSERT ON crm_activity_automation_run_requests WHEN NEW.recovery_action_number>0
 AND (NOT EXISTS(SELECT 1 FROM crm_activity_automation_operator_recovery_ready r
 WHERE r.tenant=NEW.tenant AND r.rule_id=NEW.rule_id AND r.source_event_id=NEW.source_event_id
 AND r.action_number=NEW.recovery_action_number)
 OR NEW.recovery_actor LIKE 'service:%'
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
 AND u.email=NEW.recovery_actor AND u.active=1 AND u.role='admin')
 OR NEW.recovery_at_unix_millis<>unixepoch('now')*1000)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_OPERATOR_RECOVERY_NOT_ALLOWED'); END;

CREATE TRIGGER crm_activity_automation_operator_recovery_audit
AFTER INSERT ON crm_activity_automation_run_requests WHEN NEW.recovery_action_number>0
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'activities.automation.action.recovery',
 i.effect_key,datetime('now'),NEW.recovery_request_id,NEW.recovery_actor
 FROM crm_activity_automation_runs a JOIN crm_activity_automation_action_intents i
 ON i.tenant=a.tenant AND i.run_seq=a.seq
 WHERE a.tenant=NEW.tenant AND a.rule_id=NEW.rule_id AND a.source_event_id=NEW.source_event_id
 AND i.action_number=NEW.recovery_action_number;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis,action_number)
 SELECT a.tenant,a.seq,a.attempt_count,'recovery_authorized',NEW.recovery_request_id,NEW.recovery_at_unix_millis,NEW.recovery_action_number
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.rule_id=NEW.rule_id AND a.source_event_id=NEW.source_event_id;
END;

CREATE TRIGGER crm_activity_automation_operator_recovery_retained
BEFORE DELETE ON crm_activity_automation_run_requests WHEN OLD.recovery_action_number>0
BEGIN SELECT RAISE(ABORT,'AUTOMATION_OPERATOR_RECOVERY_IMMUTABLE'); END;

-- Cancel only outstanding work; confirmed owner effects remain untouched.
-- Single-effect runs retain their original pre-effect cancellation semantics.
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
     OR EXISTS(SELECT 1 FROM crm_activity_task_receipts r
      WHERE r.tenant=i.tenant AND r.key=i.effect_key))
    AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_confirmations c
     JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
      AND r.original_request_id=c.receipt_request_id
     WHERE c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number)))
 );

-- A reusable action template binds the exact canonical graph of an immutable
-- same-tenant publication. Conditions and whole-run policy belong to the consumer.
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
 AND COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')=
 COALESCE(NULLIF(NEW.draft_actions_json,''),'[]')))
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
 AND COALESCE(NULLIF(json_extract(v.state,'$.draft_actions_json'),''),'[]')=
 COALESCE(NULLIF(NEW.draft_actions_json,''),'[]')))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ACTION_SOURCE_INVALID'); END;

-- A stale overdue episode is a terminal observation, not an effect attempt.
-- Do not subject invalidation to retry budgets, approval, capacity or rate
-- limits. Reconcile original receipts first and never invalidate a live lease.
-- A clock adjustment alone cannot invalidate an unchanged episode.
CREATE VIEW crm_activity_automation_overdue_stale_ready AS
 SELECT a.tenant,a.seq AS run_seq FROM crm_activity_automation_runs a
 WHERE a.status='pending' AND a.source_type='task_overdue'
 AND a.condition_outcome='matched' AND a.source_stale=0 AND a.cancel_request_id IS NULL
 AND a.lease_until_unix_millis<=unixepoch('now')*1000
 AND (a.graph_task_intents_json<>'[]' OR a.next_attempt_at_unix_millis<=unixepoch('now')*1000)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_reconcile_ready r
 WHERE r.tenant=a.tenant AND r.run_seq=a.seq)
 AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s
 WHERE s.tenant=a.tenant AND s.run_seq=a.seq);

-- Tenant-wide Automation execution policy uses the existing version fence.
-- Receipt reconciliation and authoring are deliberately independent of it.
DROP VIEW crm_activity_automation_execution_version;
CREATE VIEW crm_activity_automation_execution_version AS
 SELECT v.tenant,v.rule_id,v.version
 FROM crm_activity_automation_rule_versions v
 JOIN crm_activity_automation_rules r ON r.tenant=v.tenant AND r.id=v.rule_id
 WHERE r.enabled=1 AND json_extract(v.state,'$.enabled')=1
 AND COALESCE((SELECT w.automation_paused FROM crm_access_workspace_versions w
  WHERE w.tenant=v.tenant ORDER BY w.version DESC LIMIT 1),0)=0
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions p
  WHERE p.tenant=v.tenant AND p.rule_id=v.rule_id AND p.version>v.version
  AND json_extract(p.state,'$.enabled')=0);

CREATE TRIGGER crm_activity_automation_module_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN COALESCE((SELECT w.automation_paused FROM crm_access_workspace_versions w
 WHERE w.tenant=NEW.tenant ORDER BY w.version DESC LIMIT 1),0)=1
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MODULE_PAUSED'); END;

CREATE TRIGGER crm_activity_automation_module_admission_guard
BEFORE INSERT ON crm_activity_automation_action_admissions
WHEN COALESCE((SELECT w.automation_paused FROM crm_access_workspace_versions w
 WHERE w.tenant=NEW.tenant ORDER BY w.version DESC LIMIT 1),0)=1
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MODULE_PAUSED'); END;

-- Atomically verify the threshold against the original Task episode and pinned
-- publication, using the same exact integer clock units as discovery.
CREATE TRIGGER crm_activity_automation_overdue_grace_guard
AFTER INSERT ON crm_activity_automation_runs WHEN NEW.source_overdue_episode>0
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_overdue_episodes t
 JOIN crm_activity_automation_rule_versions v ON v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 WHERE t.tenant=NEW.tenant AND t.id=NEW.source_overdue_task_id AND t.episode=NEW.source_overdue_episode
 AND t.version=NEW.source_version
 AND t.due_nanos<=NEW.source_checked_at_unix_nanos-COALESCE(json_extract(v.state,'$.overdue_grace_seconds'),0)*1000000000)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_OVERDUE_THRESHOLD_NOT_REACHED'); END;

-- A stale episode cannot acquire a new attempt even if the source changed
-- between the Worker read and the D1 write. Receipt reconciliation and
-- lease release do not increment the attempt counter and remain available.
CREATE TRIGGER crm_activity_automation_overdue_attempt_guard
BEFORE UPDATE OF attempt_count ON crm_activity_automation_runs
WHEN NEW.attempt_count>OLD.attempt_count AND OLD.source_type='task_overdue'
 AND EXISTS(SELECT 1 FROM crm_activity_automation_overdue_source_invalid s
 WHERE s.tenant=OLD.tenant AND s.run_seq=OLD.seq)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_SOURCE_STALE'); END;


-- P303: retain shared graph validation; Sales-specific fields and original
-- source revisions are checked independently, before the same run INSERT.
CREATE TRIGGER crm_activity_automation_advance_stage_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE
 (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage')>1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'advance_stage' AND json_type(n.value,'$.advance_stage') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.is_case_assignment_changed<>0 OR NEW.is_health_threshold_crossed<>0
 OR NEW.is_task_assignment_changed<>0 OR NEW.schedule_start_millis<>0 OR NEW.import_account_id<>''
 OR json_type(n.value,'$.advance_stage') IS NOT 'object'
 OR json_type(n.value,'$.advance_stage.pipeline_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.advance_stage.pipeline_id'))=0
 OR json_type(n.value,'$.advance_stage.stage_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.advance_stage.stage_id'))=0
 OR json_type(n.value,'$.advance_stage.exit_checklist_catalog_version') IS NOT 'integer'
 OR json_extract(n.value,'$.advance_stage.exit_checklist_catalog_version')<0
 OR json_type(n.value,'$.advance_stage.completed_exit_item_ids') IS NOT 'array'
 OR (json_extract(n.value,'$.advance_stage.exit_checklist_catalog_version')=0 AND json_array_length(n.value,'$.advance_stage.completed_exit_item_ids')<>0)));
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;
CREATE TRIGGER crm_activity_automation_advance_stage_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE
 (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage')>1
 OR EXISTS(SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'advance_stage' AND json_type(n.value,'$.advance_stage') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.is_case_assignment_changed<>0 OR NEW.is_health_threshold_crossed<>0
 OR NEW.is_task_assignment_changed<>0 OR NEW.schedule_start_millis<>0 OR NEW.import_account_id<>''
 OR json_type(n.value,'$.advance_stage') IS NOT 'object'
 OR json_type(n.value,'$.advance_stage.pipeline_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.advance_stage.pipeline_id'))=0
 OR json_type(n.value,'$.advance_stage.stage_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.advance_stage.stage_id'))=0
 OR json_type(n.value,'$.advance_stage.exit_checklist_catalog_version') IS NOT 'integer'
 OR json_extract(n.value,'$.advance_stage.exit_checklist_catalog_version')<0
 OR json_type(n.value,'$.advance_stage.completed_exit_item_ids') IS NOT 'array'
 OR (json_extract(n.value,'$.advance_stage.exit_checklist_catalog_version')=0 AND json_array_length(n.value,'$.advance_stage.completed_exit_item_ids')<>0)));
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='advance_stage' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;

CREATE TRIGGER crm_activity_automation_advance_stage_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='advance_stage' AND (
 NEW.source_type<>'deal_created' OR NEW.manual_initiator_version<>0
 OR json_extract(v.state,'$.trigger') NOT IN ('deal_created','deal_changed')
 OR json_type(i.value,'$.id') IS NOT 'text' OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1
 OR json_extract(i.value,'$.resource_id') IS NOT COALESCE(NULLIF(NEW.source_deal_id,''),NEW.source_id)
 OR json_extract(i.value,'$.expected_resource_version') IS NOT NEW.source_version
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT json_extract(i.value,'$.resource_id')
 OR json_extract(i.value,'$.subject') IS NOT 'AdvanceStage'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
 SELECT RAISE(ABORT,'AUTOMATION_ADVANCE_STAGE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='advance_stage' AND (
 json_type(i.value,'$.advance_stage') IS NOT 'object'
 OR json_extract(i.value,'$.advance_stage.pipeline_id') IS NOT json_extract(n.value,'$.advance_stage.pipeline_id')
 OR json_extract(i.value,'$.advance_stage.stage_id') IS NOT json_extract(n.value,'$.advance_stage.stage_id')
 OR json_extract(i.value,'$.advance_stage.transition_reason_code') IS NOT json_extract(n.value,'$.advance_stage.transition_reason_code')
 OR json_extract(i.value,'$.advance_stage.exit_checklist_catalog_version') IS NOT json_extract(n.value,'$.advance_stage.exit_checklist_catalog_version')
 OR json_extract(i.value,'$.advance_stage.completed_exit_item_ids') IS NOT json_extract(n.value,'$.advance_stage.completed_exit_item_ids')));
END;


-- P337: the existing Automation graph claims a typed Cadence enrollment.
-- The exact account/contact, cadence edition and operation identity remain
-- immutable; only the Sales owner may authorize the actual contact.
CREATE TRIGGER crm_activity_automation_enroll_cadence_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'enroll_cadence'
 AND json_type(n.value,'$.enroll_cadence') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='enroll_cadence' AND (
 NEW.trigger_kind='interaction_created'
 OR json_type(n.value,'$.enroll_cadence') IS NOT 'object'
 OR json_type(n.value,'$.enroll_cadence.cadence_version') IS NOT 'integer'
 OR json_extract(n.value,'$.enroll_cadence.cadence_version')<1
 OR json_type(n.value,'$.enroll_cadence.cadence_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.cadence_id'))=0
 OR json_type(n.value,'$.enroll_cadence.account_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.account_id'))=0
 OR json_type(n.value,'$.enroll_cadence.party_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.party_id'))=0
 OR json_type(n.value,'$.enroll_cadence.contact_point_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.contact_point_id'))=0
 OR json_type(n.value,'$.enroll_cadence.assignee_identity') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.assignee_identity'))=0
 OR json_type(n.value,'$.enroll_cadence.timezone') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.timezone'))=0
 OR json_extract(n.value,'$.enroll_cadence.assignee_identity') LIKE 'service:%'));
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='enroll_cadence' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;
CREATE TRIGGER crm_activity_automation_enroll_cadence_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'enroll_cadence'
 AND json_type(n.value,'$.enroll_cadence') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='enroll_cadence' AND (
 NEW.trigger_kind='interaction_created'
 OR json_type(n.value,'$.enroll_cadence') IS NOT 'object'
 OR json_type(n.value,'$.enroll_cadence.cadence_version') IS NOT 'integer'
 OR json_extract(n.value,'$.enroll_cadence.cadence_version')<1
 OR json_type(n.value,'$.enroll_cadence.cadence_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.cadence_id'))=0
 OR json_type(n.value,'$.enroll_cadence.account_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.account_id'))=0
 OR json_type(n.value,'$.enroll_cadence.party_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.party_id'))=0
 OR json_type(n.value,'$.enroll_cadence.contact_point_id') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.contact_point_id'))=0
 OR json_type(n.value,'$.enroll_cadence.assignee_identity') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.assignee_identity'))=0
 OR json_type(n.value,'$.enroll_cadence.timezone') IS NOT 'text'
 OR length(json_extract(n.value,'$.enroll_cadence.timezone'))=0
 OR json_extract(n.value,'$.enroll_cadence.assignee_identity') LIKE 'service:%'));
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='enroll_cadence' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;

CREATE TRIGGER crm_activity_automation_enroll_cadence_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='enroll_cadence' AND (
 NEW.source_type='interaction_created' OR NEW.manual_initiator_version<>0
 OR json_type(i.value,'$.id') IS NOT 'text' OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT 0
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.enroll_cadence.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT json_extract(NEW.task_intent,'$.deal_id')
 OR json_extract(i.value,'$.subject') IS NOT 'EnrollCadence'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
 SELECT RAISE(ABORT,'AUTOMATION_ENROLL_CADENCE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='enroll_cadence' AND (
 json_type(i.value,'$.enroll_cadence') IS NOT 'object'
 OR json_extract(i.value,'$.enroll_cadence.cadence_id') IS NOT json_extract(n.value,'$.enroll_cadence.cadence_id')
 OR json_extract(i.value,'$.enroll_cadence.account_id') IS NOT json_extract(n.value,'$.enroll_cadence.account_id')
 OR json_extract(i.value,'$.enroll_cadence.party_id') IS NOT json_extract(n.value,'$.enroll_cadence.party_id')
 OR json_extract(i.value,'$.enroll_cadence.contact_point_id') IS NOT json_extract(n.value,'$.enroll_cadence.contact_point_id')
 OR json_extract(i.value,'$.enroll_cadence.assignee_identity') IS NOT json_extract(n.value,'$.enroll_cadence.assignee_identity')
 OR json_extract(i.value,'$.enroll_cadence.timezone') IS NOT json_extract(n.value,'$.enroll_cadence.timezone')
 OR json_extract(i.value,'$.enroll_cadence.cadence_version') IS NOT json_extract(n.value,'$.enroll_cadence.cadence_version')
 OR json_extract(i.value,'$.enroll_cadence.risk_playbook.playbook_id') IS NOT json_extract(n.value,'$.enroll_cadence.risk_playbook.playbook_id')
 OR json_extract(i.value,'$.enroll_cadence.risk_playbook.playbook_version') IS NOT json_extract(n.value,'$.enroll_cadence.risk_playbook.playbook_version')
 OR ((NEW.source_health_id<>'')<>(COALESCE(json_type(n.value,'$.enroll_cadence.risk_playbook'),'')='object'))));
END;


-- C106/P376: an account-scoped scheduled check pins the original Support
-- case, SLA clock, policy and calendar revisions. No second SLA clock.
CREATE TRIGGER crm_activity_automation_escalate_sla_rule_insert
BEFORE INSERT ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'escalate_sla'
 AND json_type(n.value,'$.escalate_sla') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='escalate_sla' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_extract(n.value,'$.escalate_sla.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.escalate_sla') IS NOT 'object'
 OR json_type(n.value,'$.escalate_sla.account_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.account_id')))=0
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NOT NULL AND (
 json_type(n.value,'$.escalate_sla.case_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.case_id')))=0
 OR json_type(n.value,'$.escalate_sla.case_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.case_version')<1
 OR json_type(n.value,'$.escalate_sla.sla_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.sla_version')<1
 ))
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NULL AND (
 NEW.omit_primary_task<>1 OR json_array_length(NEW.draft_actions_json)<>1
 OR COALESCE(NEW.conditions_json,'')<>''
 OR json_type(n.value,'$.escalate_sla.case_version') IS NOT NULL
 OR json_type(n.value,'$.escalate_sla.sla_version') IS NOT NULL))
 OR json_type(n.value,'$.escalate_sla.policy_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.policy_id')))=0
 OR json_type(n.value,'$.escalate_sla.calendar_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.calendar_id')))=0
 OR json_type(n.value,'$.escalate_sla.reason') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.reason')))=0

 OR json_type(n.value,'$.escalate_sla.policy_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.policy_version')<1
 OR json_type(n.value,'$.escalate_sla.calendar_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.calendar_version')<1
 OR length(json_extract(n.value,'$.escalate_sla.reason'))>4000
 OR COALESCE(json_extract(n.value,'$.escalate_sla.clock'),'') NOT IN ('first_response','resolution')
 OR json_type(n.value,'$.escalate_sla.target') IS NOT 'object'
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.escalate_sla.target'))<>1
 OR NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.escalate_sla.target') t
 WHERE (t.key='priority' AND t.value IN ('low','normal','high','urgent'))
 OR (t.key='queue' AND t.type='text' AND length(trim(t.value))>0)
 OR (t.key='assignee' AND t.type='text' AND length(trim(t.value))>0 AND t.value NOT LIKE 'service:%'))));
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='escalate_sla' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;
CREATE TRIGGER crm_activity_automation_escalate_sla_rule_update
BEFORE UPDATE ON crm_activity_automation_rules WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'escalate_sla'
 AND json_type(n.value,'$.escalate_sla') IS NOT NULL);
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='escalate_sla' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_extract(n.value,'$.escalate_sla.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.escalate_sla') IS NOT 'object'
 OR json_type(n.value,'$.escalate_sla.account_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.account_id')))=0
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NOT NULL AND (
 json_type(n.value,'$.escalate_sla.case_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.case_id')))=0
 OR json_type(n.value,'$.escalate_sla.case_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.case_version')<1
 OR json_type(n.value,'$.escalate_sla.sla_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.sla_version')<1
 ))
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NULL AND (
 NEW.omit_primary_task<>1 OR json_array_length(NEW.draft_actions_json)<>1
 OR COALESCE(NEW.conditions_json,'')<>''
 OR json_type(n.value,'$.escalate_sla.case_version') IS NOT NULL
 OR json_type(n.value,'$.escalate_sla.sla_version') IS NOT NULL))
 OR json_type(n.value,'$.escalate_sla.policy_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.policy_id')))=0
 OR json_type(n.value,'$.escalate_sla.calendar_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.calendar_id')))=0
 OR json_type(n.value,'$.escalate_sla.reason') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.escalate_sla.reason')))=0

 OR json_type(n.value,'$.escalate_sla.policy_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.policy_version')<1
 OR json_type(n.value,'$.escalate_sla.calendar_version') IS NOT 'integer'
 OR json_extract(n.value,'$.escalate_sla.calendar_version')<1
 OR length(json_extract(n.value,'$.escalate_sla.reason'))>4000
 OR COALESCE(json_extract(n.value,'$.escalate_sla.clock'),'') NOT IN ('first_response','resolution')
 OR json_type(n.value,'$.escalate_sla.target') IS NOT 'object'
 OR (SELECT COUNT(*) FROM json_each(n.value,'$.escalate_sla.target'))<>1
 OR NOT EXISTS(SELECT 1 FROM json_each(n.value,'$.escalate_sla.target') t
 WHERE (t.key='priority' AND t.value IN ('low','normal','high','urgent'))
 OR (t.key='queue' AND t.type='text' AND length(trim(t.value))>0)
 OR (t.key='assignee' AND t.type='text' AND length(trim(t.value))>0 AND t.value NOT LIKE 'service:%'))));
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='escalate_sla' AND (
 json_extract(n.value,'$.subject')<>'' OR json_extract(n.value,'$.target_action_key') IS NOT NULL
 OR json_extract(n.value,'$.existing_task') IS NOT NULL OR json_extract(n.value,'$.description_patch') IS NOT NULL
 OR json_extract(n.value,'$.priority') IS NOT NULL OR json_extract(n.value,'$.assignee_email') IS NOT NULL
 OR json_extract(n.value,'$.owner_team_id') IS NOT NULL OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_extract(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0));
END;

CREATE TRIGGER crm_activity_automation_escalate_sla_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='escalate_sla' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text' OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(i.value,'$.escalate_sla.case_id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(i.value,'$.escalate_sla.case_version')
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NOT NULL AND (
 json_extract(i.value,'$.resource_id') IS NOT json_extract(n.value,'$.escalate_sla.case_id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(n.value,'$.escalate_sla.case_version')))
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_cases c JOIN crm_support_case_sla_current s ON s.tenant=c.tenant AND s.case_id=c.id
 WHERE c.tenant=NEW.tenant AND c.id=json_extract(i.value,'$.resource_id')
 AND c.account_id=json_extract(i.value,'$.account_id') AND c.status<>'resolved'
 AND c.version=json_extract(i.value,'$.expected_resource_version')
 AND s.version=json_extract(i.value,'$.escalate_sla.sla_version')
 AND s.policy_id=json_extract(n.value,'$.escalate_sla.policy_id')
 AND s.policy_version=json_extract(n.value,'$.escalate_sla.policy_version')
 AND s.calendar_id=json_extract(n.value,'$.escalate_sla.calendar_id')
 AND s.calendar_version=json_extract(n.value,'$.escalate_sla.calendar_version')))
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.escalate_sla.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL OR json_extract(i.value,'$.subject') IS NOT 'EscalateSla'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
 SELECT RAISE(ABORT,'AUTOMATION_ESCALATE_SLA_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='escalate_sla' AND (
 json_type(i.value,'$.escalate_sla') IS NOT 'object'
 OR json_extract(i.value,'$.escalate_sla.account_id') IS NOT json_extract(n.value,'$.escalate_sla.account_id')
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NOT NULL AND
 json_extract(i.value,'$.escalate_sla.case_id') IS NOT json_extract(n.value,'$.escalate_sla.case_id'))
 OR json_extract(i.value,'$.escalate_sla.policy_id') IS NOT json_extract(n.value,'$.escalate_sla.policy_id')
 OR json_extract(i.value,'$.escalate_sla.calendar_id') IS NOT json_extract(n.value,'$.escalate_sla.calendar_id')
 OR json_extract(i.value,'$.escalate_sla.reason') IS NOT json_extract(n.value,'$.escalate_sla.reason')
 OR (json_type(n.value,'$.escalate_sla.case_id') IS NOT NULL AND (
 json_extract(i.value,'$.escalate_sla.case_version') IS NOT json_extract(n.value,'$.escalate_sla.case_version')
 OR json_extract(i.value,'$.escalate_sla.sla_version') IS NOT json_extract(n.value,'$.escalate_sla.sla_version')))
 OR json_extract(i.value,'$.escalate_sla.policy_version') IS NOT json_extract(n.value,'$.escalate_sla.policy_version')
 OR json_extract(i.value,'$.escalate_sla.calendar_version') IS NOT json_extract(n.value,'$.escalate_sla.calendar_version')
 OR json_extract(i.value,'$.escalate_sla.clock') IS NOT json_extract(n.value,'$.escalate_sla.clock')
 OR json_extract(i.value,'$.escalate_sla.target') IS NOT json_extract(n.value,'$.escalate_sla.target')));
END;

CREATE TRIGGER crm_activity_automation_project_template_rule_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PROJECT_TEMPLATE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'apply_project_template' AND json_type(n.value,'$.apply_project_template') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='apply_project_template' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_type(n.value,'$.apply_project_template') IS NOT 'object'
 OR json_extract(n.value,'$.apply_project_template.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.apply_project_template.project_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.project_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.template_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_version') IS NOT 'integer'
 OR json_extract(n.value,'$.apply_project_template.template_version')<1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_type(n.value,'$.priority') IS NOT NULL
 OR json_type(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

CREATE TRIGGER crm_activity_automation_project_template_rule_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PROJECT_TEMPLATE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'apply_project_template' AND json_type(n.value,'$.apply_project_template') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='apply_project_template' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_type(n.value,'$.apply_project_template') IS NOT 'object'
 OR json_extract(n.value,'$.apply_project_template.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.apply_project_template.project_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.project_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.template_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_version') IS NOT 'integer'
 OR json_extract(n.value,'$.apply_project_template.template_version')<1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_type(n.value,'$.priority') IS NOT NULL
 OR json_type(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

CREATE TRIGGER crm_activity_automation_project_template_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PROJECT_TEMPLATE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='apply_project_template' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text' OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR (SELECT COUNT(*) FROM json_each(NEW.graph_task_intents_json) j WHERE json_extract(j.value,'$.id')=json_extract(i.value,'$.id'))<>1
 OR json_extract(i.value,'$.apply_project_template.target.account_id') IS NOT json_extract(n.value,'$.apply_project_template.account_id')
 OR json_extract(i.value,'$.apply_project_template.target.project_id') IS NOT json_extract(n.value,'$.apply_project_template.project_id')
 OR json_extract(i.value,'$.apply_project_template.target.template_id') IS NOT json_extract(n.value,'$.apply_project_template.template_id')
 OR json_extract(i.value,'$.apply_project_template.target.template_version') IS NOT json_extract(n.value,'$.apply_project_template.template_version')
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(n.value,'$.apply_project_template.project_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.apply_project_template.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.apply_project_template.period_key') IS NOT ('schedule-'||NEW.source_schedule_millis)
 OR json_extract(i.value,'$.apply_project_template.application_id') IS NOT ('auto-'||substr(json_extract(i.value,'$.id'),12,32))
 OR json_extract(i.value,'$.deal_id') IS NOT NULL OR json_extract(i.value,'$.subject') IS NOT 'ApplyProjectTemplate'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM crm_projects_project_current p
 WHERE p.tenant=NEW.tenant AND p.id=json_extract(i.value,'$.resource_id')
 AND p.version=json_extract(i.value,'$.expected_resource_version')
 AND json_extract(p.state,'$.account_id')=json_extract(i.value,'$.account_id'))
 OR NOT EXISTS(SELECT 1 FROM crm_projects_template_versions t
 WHERE t.tenant=NEW.tenant AND t.id=json_extract(i.value,'$.apply_project_template.target.template_id')
 AND t.version=json_extract(i.value,'$.apply_project_template.target.template_version')
 AND COALESCE(json_array_length(t.state,'$.case_fields'),0)=0)));
END;
