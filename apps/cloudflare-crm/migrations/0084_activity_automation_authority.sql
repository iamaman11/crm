-- W8C: pin the human authority that authorizes a published rule. The existing
-- native scheduler may execute its Task intent, but is never independent authority.
-- Existing immutable snapshots/receipts are preserved. For legacy current
-- versions the migration establishes an explicit membership baseline, not a
-- reconstructed historical membership version. Missing authority fails closed.
-- Extend the accepted constrained Deal source without rebuilding its
-- historical run ledger or rewriting any previous migration. The existing
-- deal_created storage tag is a compatibility sentinel; the canonical kind
-- is projected from the immutable change marker and exact owner event.
-- Observe the original import owner's terminal receipt inside the same D1
-- transaction. No backfill: legacy jobs retain their existing history.
CREATE TABLE crm_activity_automation_import_results (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 outcome TEXT NOT NULL CHECK(outcome IN ('completed','partial','rejected','cancelled')),
 total_rows INTEGER NOT NULL CHECK(total_rows BETWEEN 1 AND 100000),
 succeeded_rows INTEGER NOT NULL CHECK(succeeded_rows BETWEEN 0 AND total_rows),
 invalid_rows INTEGER NOT NULL CHECK(invalid_rows BETWEEN 0 AND total_rows-succeeded_rows),
 checkpoint INTEGER NOT NULL CHECK(checkpoint BETWEEN succeeded_rows AND total_rows),
 original_request_id TEXT NOT NULL,
 receipt_key TEXT NOT NULL,
 UNIQUE(tenant,job_id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_import_jobs(tenant,id),
 FOREIGN KEY(tenant,receipt_key) REFERENCES crm_customer_data_operation_receipts(tenant,key),
 CHECK(outcome='cancelled' OR (checkpoint=total_rows AND succeeded_rows+invalid_rows=total_rows
 AND ((outcome='completed' AND invalid_rows=0) OR (outcome='partial' AND invalid_rows>0 AND succeeded_rows>0)
 OR (outcome='rejected' AND invalid_rows=total_rows))))
);
CREATE INDEX crm_automation_import_result_tenant ON crm_activity_automation_import_results(tenant,seq);
CREATE TRIGGER crm_activity_automation_import_result_receipt
 AFTER INSERT ON crm_customer_data_operation_receipts
 WHEN NEW.operation IN ('import.execution.start','import.job.cancel')
 BEGIN
 INSERT INTO crm_activity_automation_import_results
 (tenant,job_id,version,outcome,total_rows,succeeded_rows,invalid_rows,checkpoint,original_request_id,receipt_key)
 SELECT j.tenant,j.id,j.version,
 CASE WHEN j.status='cancelled' THEN 'cancelled'
 WHEN json_extract(j.state,'$.invalid_rows')=json_extract(j.state,'$.total_rows') THEN 'rejected'
 WHEN json_extract(j.state,'$.invalid_rows')>0 THEN 'partial' ELSE 'completed' END,
 json_extract(j.state,'$.total_rows'),json_extract(j.state,'$.succeeded_rows'),
 json_extract(j.state,'$.invalid_rows'),json_extract(j.state,'$.checkpoint_row_position'),
 NEW.original_request_id,NEW.key
 FROM crm_customer_data_import_jobs j
 WHERE j.tenant=NEW.tenant AND j.id=json_extract(NEW.result_state,'$.job_id')
 AND j.request_id=NEW.original_request_id
 AND ((NEW.operation='import.execution.start' AND j.status='completed'
 AND json_extract(NEW.result_state,'$.checkpoint')=json_extract(j.state,'$.checkpoint_row_position'))
 OR (NEW.operation='import.job.cancel' AND j.status='cancelled'));
 END;
CREATE TRIGGER crm_activity_automation_import_result_guard
 BEFORE INSERT ON crm_activity_automation_import_results
 WHEN NOT EXISTS(SELECT 1 FROM crm_customer_data_operation_receipts q
 JOIN crm_customer_data_import_jobs j ON j.tenant=q.tenant AND j.id=json_extract(q.result_state,'$.job_id')
 WHERE q.tenant=NEW.tenant AND q.key=NEW.receipt_key AND q.original_request_id=NEW.original_request_id
 AND j.id=NEW.job_id AND j.version=NEW.version AND j.request_id=q.original_request_id
 AND NEW.total_rows=json_extract(j.state,'$.total_rows')
 AND NEW.succeeded_rows=json_extract(j.state,'$.succeeded_rows')
 AND NEW.invalid_rows=json_extract(j.state,'$.invalid_rows')
 AND NEW.checkpoint=json_extract(j.state,'$.checkpoint_row_position')
 AND ((q.operation='import.execution.start' AND j.status='completed' AND NEW.outcome<>'cancelled'
 AND json_extract(q.result_state,'$.checkpoint')=NEW.checkpoint)
 OR (q.operation='import.job.cancel' AND j.status='cancelled' AND NEW.outcome='cancelled')))
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_IMPORT_RESULT_INVALID'); END;
CREATE TRIGGER crm_activity_automation_import_result_no_update
 BEFORE UPDATE ON crm_activity_automation_import_results
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_IMPORT_RESULT_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_import_result_no_delete
 BEFORE DELETE ON crm_activity_automation_import_results
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_IMPORT_RESULT_IMMUTABLE'); END;
ALTER TABLE crm_activity_automation_rules ADD COLUMN import_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules ADD COLUMN published_after_import_result_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE crm_activity_automation_runs ADD COLUMN source_import_job_id TEXT NOT NULL DEFAULT '';
CREATE TRIGGER crm_activity_automation_import_source_immutable
 BEFORE UPDATE ON crm_activity_automation_runs WHEN NEW.source_import_job_id IS NOT OLD.source_import_job_id
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;
CREATE UNIQUE INDEX crm_automation_import_once
 ON crm_activity_automation_runs(tenant,rule_id,source_import_job_id) WHERE source_import_job_id<>'';

ALTER TABLE crm_activity_automation_rules
 ADD COLUMN is_deal_changed INTEGER NOT NULL DEFAULT 0
 CHECK(is_deal_changed IN (0,1) AND (is_deal_changed=0 OR trigger_kind='deal_created'));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN is_case_assignment_changed INTEGER NOT NULL DEFAULT 0
 CHECK(is_case_assignment_changed IN (0,1) AND
       (is_case_assignment_changed=0 OR (trigger_kind='deal_created' AND is_deal_changed=0)));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN published_after_case_event_rowid INTEGER NOT NULL DEFAULT 0
 CHECK(published_after_case_event_rowid>=0);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN is_health_threshold_crossed INTEGER NOT NULL DEFAULT 0
 CHECK(is_health_threshold_crossed IN (0,1) AND
       (is_health_threshold_crossed=0 OR (trigger_kind='deal_created' AND is_deal_changed=0 AND is_case_assignment_changed=0)));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN published_after_health_rowid INTEGER NOT NULL DEFAULT 0
 CHECK(published_after_health_rowid>=0);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN is_task_assignment_changed INTEGER NOT NULL DEFAULT 0
 CHECK(is_task_assignment_changed IN (0,1) AND
       (is_task_assignment_changed=0 OR (trigger_kind='deal_created'
        AND is_deal_changed=0 AND is_case_assignment_changed=0 AND is_health_threshold_crossed=0)));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN published_after_task_receipt_rowid INTEGER NOT NULL DEFAULT 0
 CHECK(published_after_task_receipt_rowid>=0);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_account_id TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_interval_seconds INTEGER NOT NULL DEFAULT 0
 CHECK(schedule_interval_seconds BETWEEN 0 AND 31536000);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_start_millis INTEGER NOT NULL DEFAULT 0
 CHECK(schedule_start_millis BETWEEN 0 AND 8000000000000 AND
 ((schedule_start_millis=0 AND schedule_account_id='' AND schedule_interval_seconds=0) OR
 (schedule_start_millis>0 AND schedule_account_id<>'' AND trigger_kind='deal_created'
 AND is_deal_changed=0 AND is_case_assignment_changed=0 AND is_health_threshold_crossed=0 AND is_task_assignment_changed=0)));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_calendar_frequency INTEGER NOT NULL DEFAULT 0
 CHECK(schedule_calendar_frequency BETWEEN 0 AND 3);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_calendar_interval INTEGER NOT NULL DEFAULT 0
 CHECK(schedule_calendar_interval BETWEEN 0 AND 120);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_calendar_count INTEGER NOT NULL DEFAULT 0
 CHECK(schedule_calendar_count BETWEEN 0 AND 256);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_timezone TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_local_start TEXT NOT NULL DEFAULT ''
 CHECK((schedule_timezone='' AND schedule_local_start='') OR
 (length(schedule_timezone) BETWEEN 1 AND 128 AND length(schedule_local_start)=19
 AND schedule_calendar_frequency BETWEEN 1 AND 3));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN schedule_occurrences_json TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(schedule_occurrences_json) AND json_type(schedule_occurrences_json)='array'
 AND ((schedule_calendar_frequency=0 AND schedule_calendar_interval=0 AND schedule_calendar_count=0
 AND json_array_length(schedule_occurrences_json)=0) OR
 (schedule_calendar_frequency BETWEEN 1 AND 3 AND schedule_start_millis>0 AND schedule_interval_seconds=0
 AND schedule_calendar_interval BETWEEN 1 AND 120 AND schedule_calendar_count BETWEEN 1 AND 256
 AND json_array_length(schedule_occurrences_json)=schedule_calendar_count
 AND json_extract(schedule_occurrences_json,'$[0]')=schedule_start_millis)));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN approval_escalation_slot INTEGER NOT NULL DEFAULT 0 CHECK(approval_escalation_slot IN (0,1,2));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN approval_escalation_approver TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN approval_escalation_after_seconds INTEGER NOT NULL DEFAULT 0
 CHECK((approval_escalation_slot=0 AND approval_escalation_approver='' AND approval_escalation_after_seconds=0)
 OR (approval_mode<>'none' AND (approval_escalation_slot=1 OR
 (approval_escalation_slot=2 AND approval_mode IN ('serial','parallel')))
 AND length(approval_escalation_approver) BETWEEN 3 AND 254
 AND trim(approval_escalation_approver)=approval_escalation_approver
 AND approval_escalation_approver NOT LIKE 'service:%'
 AND approval_escalation_approver NOT IN (first_approver,second_approver)
 AND approval_escalation_after_seconds>0 AND approval_escalation_after_seconds<approval_expiry_seconds));
ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_slot INTEGER NOT NULL DEFAULT 0 CHECK(escalation_slot IN (0,1,2));
ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_approver TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_member_version INTEGER NOT NULL DEFAULT 0 CHECK(escalation_member_version>=0);
ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN escalation_due_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(escalation_due_unix_millis>=0);

ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_schedule_millis INTEGER NOT NULL DEFAULT 0
 CHECK(source_schedule_millis>=0 AND (source_schedule_millis=0 OR
 (source_type='deal_created' AND source_version=source_schedule_millis AND source_id='schedule-'||source_schedule_millis)));

CREATE UNIQUE INDEX crm_automation_schedule_occurrence
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_schedule_millis)
 WHERE source_schedule_millis>0;
CREATE TRIGGER crm_activity_automation_schedule_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_schedule_millis IS NOT OLD.source_schedule_millis
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_case_id TEXT NOT NULL DEFAULT ''
 CHECK(source_case_id='' OR (source_type='deal_created' AND source_version>1 AND length(source_case_id)<=180));

-- The Support owner already commits the exact Case version, event and receipt
-- atomically. Compare adjacent immutable receipt snapshots; do not infer an
-- assignment change from the mutable Case or read audit as an event queue.
CREATE VIEW crm_activity_automation_case_assignment_events AS
 SELECT e.tenant,e.rowid AS event_rowid,e.case_id,e.version,
        json_extract(cur.state,'$.account_id') AS account_id,
        json_extract(prev.state,'$.queue_id') AS previous_assignment,
        json_extract(cur.state,'$.queue_id') AS current_assignment,
        NULLIF(json_extract(prev.state,'$.assignee'),'') AS previous_assignee,
        NULLIF(json_extract(cur.state,'$.assignee'),'') AS current_assignee,
        NULLIF(json_extract(prev.state,'$.team_id'),'') AS previous_team,
        NULLIF(json_extract(cur.state,'$.team_id'),'') AS current_team
 FROM crm_support_case_events e
 JOIN crm_support_receipts cur ON cur.tenant=e.tenant
  AND cur.resource_kind='case' AND cur.resource_id=e.case_id
  AND cur.version=e.version AND cur.original_request_id=e.request_id
 JOIN crm_support_receipts prev ON prev.tenant=e.tenant
  AND prev.resource_kind='case' AND prev.resource_id=e.case_id
  AND prev.version=e.version-1
 WHERE e.kind='assign' AND e.version>1
 AND json_type(cur.state,'$.account_id')='text'
 AND length(json_extract(cur.state,'$.account_id'))>0
 AND (json_extract(cur.state,'$.queue_id') IS NOT json_extract(prev.state,'$.queue_id')
   OR json_extract(cur.state,'$.team_id') IS NOT json_extract(prev.state,'$.team_id')
   OR json_extract(cur.state,'$.assignee') IS NOT json_extract(prev.state,'$.assignee'));

CREATE UNIQUE INDEX crm_automation_changed_case_assignment_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_case_id,source_version)
 WHERE source_case_id<>'';
CREATE TRIGGER crm_activity_automation_case_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_case_id IS NOT OLD.source_case_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_deal_id TEXT NOT NULL DEFAULT ''
 CHECK(source_deal_id='' OR (source_case_id='' AND source_type='deal_created' AND source_version>1 AND length(source_deal_id)<=180));
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_deal_action TEXT NOT NULL DEFAULT ''
 CHECK((source_deal_id='' AND source_deal_action='') OR
 (source_deal_id<>'' AND source_deal_action IN ('updated','moved','closed','reopened')));
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_health_id TEXT NOT NULL DEFAULT ''
 CHECK(source_health_id='' OR (source_type='deal_created' AND source_version=1
   AND source_deal_id='' AND source_case_id='' AND length(source_health_id)<=180));
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_health_previous_id TEXT NOT NULL DEFAULT ''
 CHECK((source_health_id='' AND source_health_previous_id='') OR
   (source_health_id<>'' AND length(source_health_previous_id) BETWEEN 1 AND 180
    AND source_health_previous_id<>source_health_id));
CREATE UNIQUE INDEX crm_automation_health_threshold_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_health_id)
 WHERE source_health_id<>'';
CREATE TRIGGER crm_activity_automation_health_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_health_id IS NOT OLD.source_health_id
 OR NEW.source_health_previous_id IS NOT OLD.source_health_previous_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

-- Compare the preceding committed snapshot of the same account. The owner
-- publishes bands, scores and rubric thresholds; Automation never re-scores
-- the Account or evaluates a Risk Playbook. Unknown or incomparable adjacent
-- observations do not constitute a threshold crossing. Restrict predecessor
-- to earlier committed rowids so a later snapshot cannot change past facts.
CREATE VIEW crm_activity_automation_health_threshold_events AS
 SELECT cur.tenant,cur.rowid AS event_rowid,cur.id AS snapshot_id,
        prev.id AS previous_snapshot_id,cur.account_id,cur.version,
        prev.band AS previous_band,cur.band AS current_band,
        prev.score AS previous_score,cur.score AS current_score
 FROM crm_customer_success_health_snapshots cur
 JOIN crm_customer_success_health_snapshots prev ON prev.rowid=(
  SELECT MAX(p.rowid) FROM crm_customer_success_health_snapshots p
  WHERE p.tenant=cur.tenant AND p.account_id=cur.account_id AND p.rowid<cur.rowid)
 JOIN crm_customer_success_receipts cr ON cr.tenant=cur.tenant
  AND cr.resource_kind='health_snapshot' AND cr.resource_id=cur.id
  AND cr.version=cur.version AND cr.original_request_id=cur.request_id
 JOIN crm_customer_success_receipts pr ON pr.tenant=prev.tenant
  AND pr.resource_kind='health_snapshot' AND pr.resource_id=prev.id
  AND pr.version=prev.version AND pr.original_request_id=prev.request_id
 WHERE cur.status='complete' AND prev.status='complete'
 AND cur.created_at>=prev.created_at
 AND cur.rubric_version=prev.rubric_version
 AND cur.healthy_threshold=prev.healthy_threshold
 AND cur.watch_threshold=prev.watch_threshold
 AND cur.band<>prev.band AND cur.score<>prev.score;

ALTER TABLE crm_activity_automation_runs
 ADD COLUMN source_task_assignment_id TEXT NOT NULL DEFAULT ''
 CHECK(source_task_assignment_id='' OR (source_type='deal_created' AND source_version>1
   AND source_deal_id='' AND source_case_id='' AND source_health_id=''
   AND length(source_task_assignment_id)<=180));

-- Original Activities Task receipts are written atomically by the existing
-- owner on each committed Task version. Use adjacent receipt snapshots, not
-- a mutable Task poll or a synthetic audit event. Require the exact tenant,
-- original request provenance and an Account reference in the owner snapshot.
-- Read-only index for the Automation lookup; no Task owner mutation changes.
CREATE INDEX crm_automation_task_receipt_version
 ON crm_activity_task_receipts(tenant,json_extract(state,'$.task_id'),json_extract(state,'$.version'))
 WHERE json_valid(state);
CREATE VIEW crm_activity_automation_task_assignment_events AS
 SELECT cur.tenant,cur.rowid AS event_rowid,
        json_extract(cur.state,'$.task_id') AS task_id,
        json_extract(cur.state,'$.version') AS version,
        json_extract(a.value,'$.resource_id') AS account_id,
        json_extract(prev.state,'$.owner.kind') AS previous_assignment,
        json_extract(cur.state,'$.owner.kind') AS current_assignment,
        CASE WHEN json_extract(prev.state,'$.owner.kind')='actor' THEN NULLIF(json_extract(prev.state,'$.owner.actor_id'),'') END AS previous_assignee,
        CASE WHEN json_extract(cur.state,'$.owner.kind')='actor' THEN NULLIF(json_extract(cur.state,'$.owner.actor_id'),'') END AS current_assignee,
        CASE WHEN json_extract(prev.state,'$.owner.kind')='team' THEN NULLIF(json_extract(prev.state,'$.owner.team_id'),'') END AS previous_team,
        CASE WHEN json_extract(cur.state,'$.owner.kind')='team' THEN NULLIF(json_extract(cur.state,'$.owner.team_id'),'') END AS current_team
 FROM crm_activity_task_receipts cur
 JOIN crm_activity_task_receipts prev ON prev.tenant=cur.tenant
  AND json_valid(prev.state)
  AND json_extract(prev.state,'$.task_id')=json_extract(cur.state,'$.task_id')
  AND json_extract(prev.state,'$.version')=json_extract(cur.state,'$.version')-1
  AND prev.rowid<cur.rowid
 JOIN json_each(cur.state,'$.related_resources') a
  ON json_extract(a.value,'$.resource_type')='crm.customer-accounts'
 JOIN crm_activity_task_records t ON t.tenant=cur.tenant
  AND t.id=json_extract(cur.state,'$.task_id')
  AND t.account_id=json_extract(a.value,'$.resource_id')
 WHERE json_valid(cur.state)
 AND json_type(cur.state,'$.version')='integer'
 AND json_extract(cur.state,'$.version')>1
 AND cur.original_request_id IS NOT NULL AND prev.original_request_id IS NOT NULL
 AND cur.original_request_id<>prev.original_request_id
 AND json_extract(cur.state,'$.owner.kind') IN ('actor','team')
 AND json_extract(prev.state,'$.owner.kind') IN ('actor','team')
 AND (json_extract(cur.state,'$.owner.kind') IS NOT json_extract(prev.state,'$.owner.kind')
   OR json_extract(cur.state,'$.owner.actor_id') IS NOT json_extract(prev.state,'$.owner.actor_id')
   OR json_extract(cur.state,'$.owner.team_id') IS NOT json_extract(prev.state,'$.owner.team_id'));

CREATE UNIQUE INDEX crm_automation_task_assignment_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_task_assignment_id,source_version)
 WHERE source_task_assignment_id<>'';
CREATE TRIGGER crm_activity_automation_task_assignment_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_task_assignment_id IS NOT OLD.source_task_assignment_id
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;

CREATE UNIQUE INDEX crm_automation_changed_deal_event
 ON crm_activity_automation_runs(tenant,rule_id,rule_version,source_deal_id,source_version)
 WHERE source_deal_id<>'';
CREATE TRIGGER crm_activity_automation_changed_source_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.source_deal_id IS NOT OLD.source_deal_id OR NEW.source_deal_action IS NOT OLD.source_deal_action
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;
DROP TRIGGER crm_activity_automation_deal_source_guard;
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

ALTER TABLE crm_activity_automation_rules
 ADD COLUMN conditions_json TEXT NOT NULL DEFAULT ''
 CHECK(conditions_json='' OR json_valid(conditions_json));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN approval_join_any INTEGER NOT NULL DEFAULT 0
 CHECK(approval_join_any IN (0,1) AND (approval_join_any=0 OR approval_mode='parallel'));
ALTER TABLE crm_activity_automation_approval_gates
 ADD COLUMN join_any INTEGER NOT NULL DEFAULT 0 CHECK(join_any IN (0,1) AND (join_any=0 OR mode='parallel'));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN wait_after_seconds INTEGER NOT NULL DEFAULT 0 CHECK(wait_after_seconds BETWEEN 0 AND 31536000);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN wait_calendar_id TEXT NOT NULL DEFAULT ''
 CHECK(wait_calendar_id=trim(wait_calendar_id) AND length(wait_calendar_id)<=200);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN wait_calendar_version INTEGER NOT NULL DEFAULT 0
 CHECK((wait_calendar_id='' AND wait_calendar_version=0) OR
       (wait_calendar_id<>'' AND wait_calendar_version>0 AND wait_after_seconds>0));
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN retry_attempt_limit INTEGER NOT NULL DEFAULT 0 CHECK(retry_attempt_limit BETWEEN 0 AND 5);
ALTER TABLE crm_activity_automation_rules
 ADD COLUMN retry_delay_seconds INTEGER NOT NULL DEFAULT 0 CHECK(retry_delay_seconds BETWEEN 0 AND 3600);
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN failure_kind TEXT NOT NULL DEFAULT '' CHECK(failure_kind IN ('','rejected','retryable','unknown'));
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN wait_until_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(wait_until_unix_millis>=0);
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN wait_released_at_unix_millis INTEGER NOT NULL DEFAULT 0 CHECK(wait_released_at_unix_millis>=0);
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN condition_outcome TEXT NOT NULL DEFAULT 'matched'
 CHECK(condition_outcome IN ('matched','false','unknown'));
-- Empty marks legacy history without predicate-level evidence; never infer it.
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN condition_evidence_json TEXT NOT NULL DEFAULT ''
 CHECK(condition_evidence_json='' OR (json_valid(condition_evidence_json) AND json_type(condition_evidence_json)='array'));

-- Only explicitly deferred manual claims opt into native continuation.
-- Zero keeps all frozen manual runs under the original signed retry contract.
ALTER TABLE crm_activity_automation_runs
 ADD COLUMN manual_initiator_version INTEGER NOT NULL DEFAULT 0
 CHECK(manual_initiator_version>=0 AND (manual_initiator_version=0 OR source_type='interaction_created'));

CREATE VIEW crm_activity_automation_manual_authority AS
 SELECT a.tenant,a.seq AS run_seq
 FROM crm_activity_automation_runs a
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=a.requested_by
 WHERE a.manual_initiator_version>0 AND u.version=a.manual_initiator_version
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%';

CREATE TRIGGER crm_activity_automation_manual_authority_claim
BEFORE INSERT ON crm_activity_automation_runs
WHEN NEW.source_type='interaction_created' AND EXISTS(
 SELECT 1 FROM crm_activity_automation_rules r
 WHERE r.tenant=NEW.tenant AND r.id=NEW.rule_id AND r.version=NEW.rule_version
 AND (r.wait_after_seconds>0 OR r.approval_mode<>'none'))
 AND (NEW.manual_initiator_version<=0 OR NOT EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.requested_by
 AND u.version=NEW.manual_initiator_version AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MANUAL_INITIATOR_AUTHORITY_MISSING'); END;

CREATE TRIGGER crm_activity_automation_manual_authority_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.manual_initiator_version IS NOT OLD.manual_initiator_version
BEGIN SELECT RAISE(ABORT,'AUTOMATION_MANUAL_INITIATOR_IMMUTABLE'); END;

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
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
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
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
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

CREATE TRIGGER crm_activity_automation_rule_update_receipt
AFTER UPDATE ON crm_activity_automation_rules WHEN NEW.version > OLD.version
BEGIN
 SELECT CASE WHEN NEW.version<>OLD.version+1
 THEN RAISE(ABORT,'AUTOMATION_RULE_VERSION_GAP') END;
 INSERT INTO crm_activity_automation_rule_versions(tenant,rule_id,version,state,actor,request_id,publisher_member_version)
 VALUES(NEW.tenant,NEW.id,NEW.version,
  json_object('rule_id',NEW.id,'version',NEW.version,'trigger',CASE WHEN NEW.import_account_id<>'' THEN 'import_finished' WHEN NEW.schedule_start_millis>0 THEN 'schedule_due' WHEN NEW.is_task_assignment_changed=1 THEN 'task_assignment_changed' WHEN NEW.is_health_threshold_crossed=1 THEN 'health_threshold_crossed' WHEN NEW.is_case_assignment_changed=1 THEN 'case_assignment_changed' WHEN NEW.is_deal_changed=1 THEN 'deal_changed' ELSE NEW.trigger_kind END,
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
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
   'enabled',NEW.enabled,'task_subject',NEW.task_subject,
   'assignee_email',NEW.assignee_email,'due_after_seconds',NEW.due_after_seconds,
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
  OR (a.manual_initiator_version>0 AND NOT EXISTS(
   SELECT 1 FROM crm_activity_automation_manual_authority m WHERE m.tenant=a.tenant AND m.run_seq=a.seq))
  OR (NEW.actor<>'service:crm-automation' AND NOT EXISTS(
   SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
  ))
 )
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_PUBLISHER_AUTHORITY_MISSING'); END;

-- A non-matching condition is a terminal no-effect decision in the same
-- ledger; retaining its source identity prevents repeated scans/starvation.
-- Extend the frozen approval policy to the already accepted overdue timer.
-- Keep all original role, timing and mode constraints.
DROP TRIGGER crm_activity_automation_approval_policy_insert;
DROP TRIGGER crm_activity_automation_approval_policy_update;
CREATE TRIGGER crm_activity_automation_approval_policy_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NOT (
 (NEW.approval_mode='none' AND NEW.first_approver='' AND NEW.second_approver=''
  AND NEW.approval_delay_seconds=0 AND NEW.approval_expiry_seconds=0)
 OR (NEW.approval_mode IN ('single','serial','parallel')
  AND NEW.trigger_kind IN ('deal_created','task_overdue','interaction_created')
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
   AND (NEW.approval_escalation_slot=0 OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.approval_escalation_approver AND u.active=1 AND u.role='admin'))
  )))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_POLICY_INVALID'); END;

CREATE TRIGGER crm_activity_automation_approval_policy_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NOT (
 (NEW.approval_mode='none' AND NEW.first_approver='' AND NEW.second_approver=''
  AND NEW.approval_delay_seconds=0 AND NEW.approval_expiry_seconds=0)
 OR (NEW.approval_mode IN ('single','serial','parallel')
  AND NEW.trigger_kind IN ('deal_created','task_overdue','interaction_created')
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
   AND (NEW.approval_escalation_slot=0 OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.approval_escalation_approver AND u.active=1 AND u.role='admin'))
  )))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_POLICY_INVALID'); END;

DROP TRIGGER crm_activity_automation_approval_gate_claim;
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

-- Published enabled versions continue their own immutable Task intent. A later
-- disabled revision is an irreversible cancellation fence for every older
-- revision; re-enabling starts new work only.
CREATE VIEW crm_activity_automation_execution_version AS
 SELECT v.tenant,v.rule_id,v.version
 FROM crm_activity_automation_rule_versions v
 JOIN crm_activity_automation_rules r ON r.tenant=v.tenant AND r.id=v.rule_id
 WHERE r.enabled=1 AND json_extract(v.state,'$.enabled')=1
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_rule_versions p
  WHERE p.tenant=v.tenant AND p.rule_id=v.rule_id AND p.version>v.version
  AND json_extract(p.state,'$.enabled')=0);

CREATE TRIGGER crm_activity_automation_wait_immutable
BEFORE UPDATE ON crm_activity_automation_runs
WHEN NEW.wait_until_unix_millis IS NOT OLD.wait_until_unix_millis
 OR (NEW.wait_released_at_unix_millis IS NOT OLD.wait_released_at_unix_millis AND
 (OLD.wait_released_at_unix_millis<>0 OR OLD.wait_until_unix_millis=0
  OR NEW.wait_released_at_unix_millis<OLD.wait_until_unix_millis
  OR NEW.attempt_count<>OLD.attempt_count+1 OR OLD.condition_outcome<>'matched'))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_WAIT_IMMUTABLE'); END;

-- A rejected scheduling intent has no executable lease and cannot be revived
-- by any later rule edit. A receipt-bearing run is reconciled, never reinserted.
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

DROP TRIGGER crm_activity_automation_task_rule_guard;
CREATE TRIGGER crm_activity_automation_task_rule_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 AND (a.status<>'pending' OR a.source_stale=1 OR NEW.idem_key<>a.task_id OR NOT EXISTS(
  SELECT 1 FROM crm_activity_automation_execution_version r
  WHERE r.tenant=a.tenant AND r.rule_id=a.rule_id AND r.version=a.rule_version
 ))
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_RULE_NOT_ENABLED_OR_STALE'); END;
DROP TRIGGER crm_activity_automation_task_lease_guard;
CREATE TRIGGER crm_activity_automation_task_lease_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id
 -- Lease validation applies to executable versions only. The independent
 -- rule guard denies disabled/stale versions even with a valid lease.
 AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version r
  WHERE r.tenant=a.tenant AND r.rule_id=a.rule_id AND r.version=a.rule_version)
 AND (a.cancel_request_id IS NOT NULL OR a.lease_request_id IS NOT NEW.request_id
      OR a.lease_actor IS NOT NEW.actor OR a.lease_until_unix_millis<=unixepoch('now')*1000)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_TASK_LEASE_REQUIRED'); END;

-- The currently assigned human may transfer their undecided slot to another
-- existing active admin for this exact run only. No rights or expiry are granted.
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
 PRIMARY KEY(tenant,run_seq,slot),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq)
);
CREATE TRIGGER crm_activity_automation_delegation_immutable_update
BEFORE UPDATE ON crm_activity_automation_approval_delegations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DELEGATION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_delegation_immutable_delete
BEFORE DELETE ON crm_activity_automation_approval_delegations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_DELEGATION_IMMUTABLE'); END;

-- One immutable automatic transfer per run, separate from a human delegation
-- receipt namespace. This row never represents a vote or a permission grant.
CREATE TABLE crm_activity_automation_approval_escalations (
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 slot INTEGER NOT NULL CHECK(slot IN (1,2)),
 approver TEXT NOT NULL,
 member_version INTEGER NOT NULL CHECK(member_version>0),
 request_id TEXT NOT NULL,
 at_unix_millis INTEGER NOT NULL CHECK(at_unix_millis>0),
 PRIMARY KEY(tenant,run_seq),
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_approval_gates(tenant,run_seq)
);
CREATE TRIGGER crm_activity_automation_escalation_immutable_update
BEFORE UPDATE ON crm_activity_automation_approval_escalations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_IMMUTABLE'); END;
CREATE TRIGGER crm_activity_automation_escalation_immutable_delete
BEFORE DELETE ON crm_activity_automation_approval_escalations
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_IMMUTABLE'); END;

DROP VIEW crm_activity_automation_approval_state;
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

CREATE VIEW crm_activity_automation_escalation_ready AS
 SELECT g.tenant,g.run_seq,g.escalation_slot,g.escalation_approver,g.escalation_member_version,g.escalation_due_unix_millis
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
CREATE TRIGGER crm_activity_automation_escalation_guard
BEFORE INSERT ON crm_activity_automation_approval_escalations
WHEN NOT EXISTS(SELECT 1 FROM crm_activity_automation_escalation_ready g
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.escalation_slot=NEW.slot
 AND g.escalation_approver=NEW.approver AND g.escalation_member_version=NEW.member_version
 AND NEW.at_unix_millis>=g.escalation_due_unix_millis
 AND NEW.at_unix_millis<=(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_ESCALATION_NOT_ALLOWED'); END;

-- Only new transitions are recorded. Historical attempts are not invented.
CREATE TABLE crm_activity_automation_step_history (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 tenant TEXT NOT NULL,
 run_seq INTEGER NOT NULL,
 attempt INTEGER NOT NULL CHECK(attempt>=0),
 kind TEXT NOT NULL CHECK(kind IN ('claimed','waiting_time','wait_released','started','lease_expired',
  'rejected','retryable','unknown','committed','cancelled','source_stale','condition_false','condition_unknown','approval_delegated','approval_granted','approval_rejected','approval_escalated','approval_expired')),
 request_id TEXT NOT NULL,
 at_unix_millis INTEGER NOT NULL CHECK(at_unix_millis>=0),
 error_code TEXT NOT NULL DEFAULT '',
 FOREIGN KEY(tenant,run_seq) REFERENCES crm_activity_automation_runs(tenant,seq)
);
CREATE INDEX idx_crm_automation_step_history_run ON crm_activity_automation_step_history(tenant,run_seq,seq);
-- Expiration is an observed terminal approval transition, not an execution
-- attempt or a fabricated historical decision. One immutable event per run.
CREATE UNIQUE INDEX idx_crm_automation_approval_expired_once
 ON crm_activity_automation_step_history(tenant,run_seq) WHERE kind='approval_expired';
CREATE TRIGGER crm_activity_automation_approval_expiry_guard
BEFORE INSERT ON crm_activity_automation_step_history
WHEN NEW.kind='approval_expired' AND NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.gate_status='expired'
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
 a.task_id,datetime('now'),NEW.request_id,'service:crm-automation'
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

-- The cursor is owned by the last visited tenant, not by an unclassified
-- global CRM row. An empty table is the wrap boundary. Removing that tenant
-- removes its cursor, and a later tick safely restarts the keyset traversal.
CREATE TABLE crm_activity_automation_schedule_cursor (
 id INTEGER PRIMARY KEY CHECK(id=1),
 tenant TEXT NOT NULL REFERENCES crm_tenants(id) ON DELETE CASCADE
);

DROP TRIGGER crm_activity_automation_approval_decision_guard;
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
 AND ((NEW.slot=1 AND NEW.actor=COALESCE(NULLIF(g.first_delegate,''),g.first_approver) AND g.first_decision IS NULL)
 OR (NEW.slot=2 AND NEW.actor=COALESCE(NULLIF(g.second_delegate,''),g.second_approver) AND g.mode<>'single'
  AND g.second_decision IS NULL AND (g.mode='parallel' OR g.first_decision='approve')))
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 AND NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts t WHERE t.tenant=a.tenant AND t.key=a.task_id)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_run_requests r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_delegations l WHERE l.tenant=NEW.tenant AND l.idem_key=NEW.idem_key)
)
BEGIN SELECT RAISE(ABORT,'AUTOMATION_APPROVAL_DECISION_NOT_ALLOWED'); END;
CREATE TRIGGER crm_activity_automation_delegation_guard
BEFORE INSERT ON crm_activity_automation_approval_delegations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_activity_automation_approval_state g
 JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq
 WHERE g.tenant=NEW.tenant AND g.run_seq=NEW.run_seq AND g.gate_status='waiting_approval'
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
 a.task_id,datetime('now'),NEW.request_id,NEW.actor
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.run_seq,0,'approval_delegated',NEW.request_id,NEW.decided_at_unix_millis);
END;
CREATE TRIGGER crm_activity_automation_escalation_audit
AFTER INSERT ON crm_activity_automation_approval_escalations
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'activities.automation.approval.escalate',
 a.task_id,datetime('now'),NEW.request_id,'service:crm-automation'
 FROM crm_activity_automation_runs a WHERE a.tenant=NEW.tenant AND a.seq=NEW.run_seq;
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.run_seq,0,'approval_escalated',NEW.request_id,NEW.at_unix_millis);
END;
CREATE TRIGGER crm_activity_automation_step_approval
AFTER INSERT ON crm_activity_automation_approval_decisions
BEGIN
 INSERT INTO crm_activity_automation_step_history(tenant,run_seq,attempt,kind,request_id,at_unix_millis)
 VALUES(NEW.tenant,NEW.run_seq,0,CASE NEW.decision WHEN 'approve' THEN 'approval_granted' ELSE 'approval_rejected' END,
 NEW.request_id,NEW.decided_at_unix_millis);
END;

-- A timer is not a Deal event: verify its exact anchored occurrence against the
-- immutable publication and original explicit Account before any Task insert.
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

CREATE TRIGGER crm_activity_automation_schedule_task_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS(SELECT 1 FROM crm_activity_automation_runs a
 WHERE a.tenant=NEW.tenant AND a.task_id=NEW.id AND a.source_schedule_millis>0
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_schedule_authority v
  WHERE v.tenant=a.tenant AND v.run_seq=a.seq AND v.account_id=NEW.account_id))
BEGIN SELECT RAISE(ABORT,'AUTOMATION_SCHEDULE_SOURCE_INVALID'); END;

-- Fail atomically at claim, rather than consuming an invalid timer occurrence.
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

-- Immutable enabled publication windows: an ordinary edit cannot discard
-- committed owner events or due ticks that the native callback has not seen.
CREATE VIEW crm_activity_automation_dispatch_versions AS
 WITH revisions AS (
 SELECT v.tenant,v.rule_id AS id,v.version,c.version AS current_version,
 json_extract(v.state,'$.trigger') AS trigger,
 COALESCE(json_extract(v.state,'$.published_at_unix_nanos'),CASE WHEN v.version=c.version THEN c.published_at_unix_nanos END) AS published_at_unix_nanos,
 COALESCE(json_extract(v.state,'$.published_after_deal_event_rowid'),CASE WHEN v.version=c.version THEN c.published_after_deal_event_rowid END) AS published_after_deal_event_rowid,
 COALESCE(json_extract(v.state,'$.published_after_case_event_rowid'),CASE WHEN v.version=c.version THEN c.published_after_case_event_rowid END) AS published_after_case_event_rowid,
 COALESCE(json_extract(v.state,'$.published_after_health_rowid'),CASE WHEN v.version=c.version THEN c.published_after_health_rowid END) AS published_after_health_rowid,
 COALESCE(json_extract(v.state,'$.published_after_task_receipt_rowid'),CASE WHEN v.version=c.version THEN c.published_after_task_receipt_rowid END) AS published_after_task_receipt_rowid,
 COALESCE(json_extract(v.state,'$.schedule_start_millis'),CASE WHEN v.version=c.version THEN c.schedule_start_millis END) AS schedule_start_millis,
 COALESCE(json_extract(v.state,'$.schedule_interval_seconds'),CASE WHEN v.version=c.version THEN c.schedule_interval_seconds END) AS schedule_interval_seconds,
 COALESCE(json_extract(v.state,'$.schedule_calendar_frequency'),CASE WHEN v.version=c.version THEN c.schedule_calendar_frequency END) AS schedule_calendar_frequency,
 COALESCE(json_extract(v.state,'$.schedule_occurrences_json'),CASE WHEN v.version=c.version THEN c.schedule_occurrences_json END) AS schedule_occurrences_json,
 json_extract(n.state,'$.published_at_unix_nanos') AS next_published_at_unix_nanos,
 json_extract(n.state,'$.published_after_deal_event_rowid') AS next_published_after_deal_event_rowid,
 json_extract(n.state,'$.published_after_case_event_rowid') AS next_published_after_case_event_rowid,
 json_extract(n.state,'$.published_after_health_rowid') AS next_published_after_health_rowid,
 json_extract(n.state,'$.published_after_task_receipt_rowid') AS next_published_after_task_receipt_rowid,
 json_extract(v.state,'$.published_after_import_result_seq') AS published_after_import_result_seq,
 json_extract(n.state,'$.published_after_import_result_seq') AS next_published_after_import_result_seq
 FROM crm_activity_automation_rule_versions v
 JOIN crm_activity_automation_rules c ON c.tenant=v.tenant AND c.id=v.rule_id
 JOIN crm_activity_automation_execution_version x ON x.tenant=v.tenant AND x.rule_id=v.rule_id AND x.version=v.version
 LEFT JOIN crm_activity_automation_rule_versions n ON n.tenant=v.tenant AND n.rule_id=v.rule_id AND n.version=v.version+1
 WHERE v.publisher_member_version>0
 )
 SELECT *,
 CASE trigger WHEN 'schedule_due' THEN (published_at_unix_nanos+999999)/1000000
 WHEN 'deal_created' THEN published_after_deal_event_rowid WHEN 'deal_changed' THEN published_after_deal_event_rowid
 WHEN 'case_assignment_changed' THEN published_after_case_event_rowid
 WHEN 'health_threshold_crossed' THEN published_after_health_rowid
 WHEN 'task_assignment_changed' THEN published_after_task_receipt_rowid
 WHEN 'import_finished' THEN published_after_import_result_seq ELSE 0 END AS start_position,
 CASE trigger WHEN 'schedule_due' THEN (next_published_at_unix_nanos+999999)/1000000
 WHEN 'deal_created' THEN next_published_after_deal_event_rowid WHEN 'deal_changed' THEN next_published_after_deal_event_rowid
 WHEN 'case_assignment_changed' THEN next_published_after_case_event_rowid
 WHEN 'health_threshold_crossed' THEN next_published_after_health_rowid
 WHEN 'task_assignment_changed' THEN next_published_after_task_receipt_rowid
 WHEN 'import_finished' THEN next_published_after_import_result_seq ELSE 0 END AS end_position
 FROM revisions;

-- An overdue episode begins at the first contiguous open Task revision with
-- the same deadline. Original immutable owner receipts identify a reschedule
-- or reopen; unrelated edits do not re-arm a consumed episode.
ALTER TABLE crm_activity_automation_runs ADD COLUMN source_overdue_task_id TEXT NOT NULL DEFAULT '';
ALTER TABLE crm_activity_automation_runs ADD COLUMN source_overdue_episode INTEGER NOT NULL DEFAULT 0
 CHECK(source_overdue_episode>=0 AND ((source_overdue_episode=0 AND source_overdue_task_id='') OR
 (source_overdue_episode>0 AND source_type='task_overdue' AND source_overdue_task_id<>'' AND source_overdue_episode<=source_version)));
CREATE UNIQUE INDEX crm_automation_overdue_episode_once
 ON crm_activity_automation_runs(tenant,rule_id,source_overdue_task_id,source_overdue_episode)
 WHERE source_overdue_episode>0;
CREATE TRIGGER crm_activity_automation_overdue_episode_immutable
 BEFORE UPDATE ON crm_activity_automation_runs
 WHEN NEW.source_overdue_task_id IS NOT OLD.source_overdue_task_id OR NEW.source_overdue_episode IS NOT OLD.source_overdue_episode
 BEGIN SELECT RAISE(ABORT,'AUTOMATION_SOURCE_EVENT_IMMUTABLE'); END;
CREATE VIEW crm_activity_automation_overdue_episodes AS
 SELECT t.tenant,t.id,t.version,t.state,
 CAST(json_extract(t.state,'$.due_at_unix_nanos') AS INTEGER) AS due_nanos,
 COALESCE((SELECT MAX(CAST(json_extract(p.state,'$.version') AS INTEGER))
 FROM crm_activity_task_receipts p WHERE p.tenant=t.tenant AND json_valid(p.state)
 AND json_extract(p.state,'$.task_id')=t.id AND json_extract(p.state,'$.version')<t.version
 AND (json_extract(p.state,'$.status') IS NOT 'open'
 OR json_extract(p.state,'$.due_at_unix_nanos') IS NOT json_extract(t.state,'$.due_at_unix_nanos'))),0)+1 AS episode
 FROM crm_activity_task_records t
 WHERE json_extract(t.state,'$.status')='open' AND json_type(t.state,'$.due_at_unix_nanos')='integer';
DROP TRIGGER crm_activity_automation_task_overdue_source_guard;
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

-- New runs pin a relative Task deadline, not the time spent waiting for
-- orchestration. The first acquired effect attempt fixes the absolute anchor.
-- Legacy Task intent and receipts retain their original absolute deadline.
ALTER TABLE crm_activity_automation_runs ADD COLUMN task_due_delay_seconds INTEGER NOT NULL DEFAULT 0
 CHECK(task_due_delay_seconds BETWEEN 0 AND 31536000);
ALTER TABLE crm_activity_automation_runs ADD COLUMN task_due_anchor_millis INTEGER NOT NULL DEFAULT 0
 CHECK(task_due_anchor_millis>=0 AND (task_due_anchor_millis=0 OR task_due_delay_seconds>0));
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
