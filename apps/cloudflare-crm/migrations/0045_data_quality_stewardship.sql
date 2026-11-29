-- Persisted Data Quality governance, exact Party-version evaluations and finding stewardship.
-- crm_party_records and crm_users remain the only Party and human membership authorities.

CREATE TABLE crm_data_quality_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
 operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 80),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL CHECK(length(original_request_id)>0),
 PRIMARY KEY(tenant,key)
);

CREATE TABLE crm_data_quality_rule_set_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 actor TEXT NOT NULL CHECK(length(actor)>0),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,idem_key)
);

CREATE TABLE crm_data_quality_completeness_profile_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 rule_set_version_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 actor TEXT NOT NULL CHECK(length(actor)>0),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,rule_set_version_id)
  REFERENCES crm_data_quality_rule_set_versions(tenant,id)
);

CREATE TABLE crm_data_quality_evaluation_jobs (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 party_version INTEGER NOT NULL CHECK(party_version>0),
 rule_set_version_id TEXT NOT NULL,
 profile_version_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version=1),
 created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 actor TEXT NOT NULL CHECK(length(actor)>0),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,party_id,party_version,rule_set_version_id,profile_version_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,rule_set_version_id)
  REFERENCES crm_data_quality_rule_set_versions(tenant,id),
 FOREIGN KEY(tenant,profile_version_id)
  REFERENCES crm_data_quality_completeness_profile_versions(tenant,id)
);

CREATE TABLE crm_data_quality_evaluation_inputs (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_data_quality_evaluation_jobs(tenant,id)
);

CREATE TABLE crm_data_quality_rule_outcomes (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 outcome_id TEXT NOT NULL,
 rule_key TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,outcome_id),
 UNIQUE(tenant,job_id,rule_key),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_data_quality_evaluation_jobs(tenant,id)
);

CREATE TABLE crm_data_quality_completeness_results (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id),
 UNIQUE(tenant,id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_data_quality_evaluation_jobs(tenant,id)
);

CREATE TABLE crm_data_quality_findings (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 rule_set_version_id TEXT NOT NULL,
 rule_key TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 version INTEGER NOT NULL CHECK(version>0),
 last_action TEXT NOT NULL CHECK(last_action IN ('open','observe','assign','acknowledge','waive','remediate')),
 idem_key TEXT,
 idem_digest TEXT,
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 actor TEXT NOT NULL CHECK(length(actor)>0),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,party_id,rule_set_version_id,rule_key),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,rule_set_version_id)
  REFERENCES crm_data_quality_rule_set_versions(tenant,id)
);

CREATE TABLE crm_data_quality_finding_observations (
 tenant TEXT NOT NULL,
 finding_id TEXT NOT NULL,
 id TEXT NOT NULL,
 party_version INTEGER NOT NULL CHECK(party_version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 actor TEXT NOT NULL CHECK(length(actor)>0),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,finding_id,party_version),
 FOREIGN KEY(tenant,finding_id) REFERENCES crm_data_quality_findings(tenant,id)
);

CREATE INDEX idx_crm_dq_jobs_party
 ON crm_data_quality_evaluation_jobs(tenant,party_id,created_at_unix_nanos);
CREATE INDEX idx_crm_dq_findings_party
 ON crm_data_quality_findings(tenant,party_id,id);
CREATE INDEX idx_crm_dq_findings_assignee
 ON crm_data_quality_findings(tenant,json_extract(state,'$.assigned_actor_id'),id);
CREATE INDEX idx_crm_dq_observations_finding
 ON crm_data_quality_finding_observations(tenant,finding_id,party_version);

CREATE TRIGGER crm_data_quality_receipt_immutable_update
BEFORE UPDATE ON crm_data_quality_receipts
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_receipt_immutable_delete
BEFORE DELETE ON crm_data_quality_receipts
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_data_quality_rule_set_insert
AFTER INSERT ON crm_data_quality_rule_set_versions
BEGIN
 INSERT INTO crm_data_quality_receipts(tenant,key,operation,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,'publish_rule_set',NEW.idem_digest,
  json_object('rule_set_version_id',NEW.id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.rule_set.publish',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_data_quality_rule_set_immutable_update
BEFORE UPDATE ON crm_data_quality_rule_set_versions
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RULE_SET_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_rule_set_immutable_delete
BEFORE DELETE ON crm_data_quality_rule_set_versions
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RULE_SET_IMMUTABLE'); END;

CREATE TRIGGER crm_data_quality_profile_insert
AFTER INSERT ON crm_data_quality_completeness_profile_versions
BEGIN
 INSERT INTO crm_data_quality_receipts(tenant,key,operation,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,'publish_completeness_profile',NEW.idem_digest,
  json_object('completeness_profile_version_id',NEW.id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.completeness_profile.publish',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_data_quality_profile_immutable_update
BEFORE UPDATE ON crm_data_quality_completeness_profile_versions
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_PROFILE_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_profile_immutable_delete
BEFORE DELETE ON crm_data_quality_completeness_profile_versions
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_PROFILE_IMMUTABLE'); END;

CREATE TRIGGER crm_data_quality_job_guard
BEFORE INSERT ON crm_data_quality_evaluation_jobs
WHEN NOT EXISTS(
 SELECT 1 FROM crm_party_records p
 WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id AND p.version=NEW.party_version
) OR NOT EXISTS(
 SELECT 1 FROM crm_data_quality_completeness_profile_versions c
 WHERE c.tenant=NEW.tenant AND c.id=NEW.profile_version_id
 AND c.rule_set_version_id=NEW.rule_set_version_id
) OR NOT EXISTS(
 SELECT 1 FROM crm_data_quality_rule_set_versions r
 WHERE r.tenant=NEW.tenant AND r.id=NEW.rule_set_version_id
)
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_EVALUATION_SOURCE_STALE'); END;
CREATE TRIGGER crm_data_quality_job_insert
AFTER INSERT ON crm_data_quality_evaluation_jobs
BEGIN
 INSERT INTO crm_data_quality_receipts(tenant,key,operation,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,'request_evaluation',NEW.idem_digest,
  json_object('evaluation_job_id',NEW.id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.evaluation.complete',
  NEW.party_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_data_quality_job_immutable_update
BEFORE UPDATE ON crm_data_quality_evaluation_jobs
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_EVALUATION_JOB_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_job_immutable_delete
BEFORE DELETE ON crm_data_quality_evaluation_jobs
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_EVALUATION_JOB_IMMUTABLE'); END;

CREATE TRIGGER crm_data_quality_input_immutable_update
BEFORE UPDATE ON crm_data_quality_evaluation_inputs
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_EVALUATION_INPUT_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_input_immutable_delete
BEFORE DELETE ON crm_data_quality_evaluation_inputs
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_EVALUATION_INPUT_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_outcome_immutable_update
BEFORE UPDATE ON crm_data_quality_rule_outcomes
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RULE_OUTCOME_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_outcome_immutable_delete
BEFORE DELETE ON crm_data_quality_rule_outcomes
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_RULE_OUTCOME_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_completeness_immutable_update
BEFORE UPDATE ON crm_data_quality_completeness_results
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_COMPLETENESS_RESULT_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_completeness_immutable_delete
BEFORE DELETE ON crm_data_quality_completeness_results
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_COMPLETENESS_RESULT_IMMUTABLE'); END;

CREATE TRIGGER crm_data_quality_finding_insert_guard
BEFORE INSERT ON crm_data_quality_findings
WHEN json_extract(NEW.state,'$.assigned_actor_id') IS NOT NULL
 AND NOT EXISTS(
  SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=json_extract(NEW.state,'$.assigned_actor_id')
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
 )
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN'); END;
CREATE TRIGGER crm_data_quality_finding_insert
AFTER INSERT ON crm_data_quality_findings
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.finding.open',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_data_quality_finding_update_guard
BEFORE UPDATE ON crm_data_quality_findings
WHEN NEW.id IS NOT OLD.id OR NEW.tenant IS NOT OLD.tenant
 OR NEW.party_id IS NOT OLD.party_id OR NEW.rule_set_version_id IS NOT OLD.rule_set_version_id
 OR NEW.rule_key IS NOT OLD.rule_key OR NEW.version<>OLD.version+1
 OR NEW.last_action NOT IN ('observe','assign','acknowledge','waive','remediate')
 OR (NEW.last_action IN ('assign','acknowledge','waive') AND (NEW.idem_key IS NULL OR length(NEW.idem_key) NOT BETWEEN 8 AND 120
  OR NEW.idem_digest IS NULL OR length(NEW.idem_digest)<>64))
 OR NEW.request_id IS NULL OR length(NEW.request_id)=0
 OR NEW.actor IS NULL OR length(NEW.actor)=0
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_FINDING_VERSION_CONFLICT'); END;
CREATE TRIGGER crm_data_quality_finding_assignee_guard
BEFORE UPDATE ON crm_data_quality_findings
WHEN json_extract(NEW.state,'$.assigned_actor_id') IS NOT NULL
 AND NOT EXISTS(
  SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=json_extract(NEW.state,'$.assigned_actor_id')
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
 )
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN'); END;
CREATE TRIGGER crm_data_quality_finding_admin_actor_guard
BEFORE UPDATE ON crm_data_quality_findings
WHEN NEW.last_action IN ('assign','acknowledge','waive')
 AND NOT EXISTS(
  SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND u.role='admin'
 )
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_ADMIN_REQUIRED'); END;
CREATE TRIGGER crm_data_quality_finding_steward_guard
BEFORE UPDATE ON crm_data_quality_findings
WHEN NEW.last_action IN ('acknowledge','waive')
 AND (NEW.actor LIKE 'service:%'
  OR NEW.actor IS NOT json_extract(OLD.state,'$.assigned_actor_id')
  OR NOT EXISTS(
   SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
    AND u.email=NEW.actor AND u.active=1 AND u.role='admin'
  ))
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_STEWARD_ACTOR_MISMATCH'); END;
CREATE TRIGGER crm_data_quality_finding_update_receipt
AFTER UPDATE ON crm_data_quality_findings
WHEN NEW.last_action IN ('assign','acknowledge','waive')
BEGIN
 INSERT INTO crm_data_quality_receipts(tenant,key,operation,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.last_action,NEW.idem_digest,
  json_object('finding_id',NEW.id,'version',NEW.version,'state',NEW.state,'actor',NEW.actor),NEW.request_id);
END;
CREATE TRIGGER crm_data_quality_finding_update_audit
AFTER UPDATE ON crm_data_quality_findings
WHEN NEW.last_action IN ('remediate','assign','acknowledge','waive')
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.finding.'||NEW.last_action,
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_data_quality_observation_current_guard
BEFORE INSERT ON crm_data_quality_finding_observations
WHEN NOT EXISTS(
 SELECT 1 FROM crm_data_quality_findings f
 WHERE f.tenant=NEW.tenant AND f.id=NEW.finding_id
 AND json_extract(f.state,'$.current_observation_id')=NEW.id
)
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_STALE_OBSERVATION'); END;
CREATE TRIGGER crm_data_quality_observation_insert
AFTER INSERT ON crm_data_quality_finding_observations
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'data_quality.finding.observe',
  NEW.finding_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_data_quality_observation_immutable_update
BEFORE UPDATE ON crm_data_quality_finding_observations
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_OBSERVATION_IMMUTABLE'); END;
CREATE TRIGGER crm_data_quality_observation_immutable_delete
BEFORE DELETE ON crm_data_quality_finding_observations
BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_OBSERVATION_IMMUTABLE'); END;
