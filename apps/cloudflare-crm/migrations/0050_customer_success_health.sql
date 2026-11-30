-- #526: Customer Success owns plans, onboarding milestones, health snapshots and their receipts.
-- Account remains the canonical owner; the composite foreign keys are tenant-scoped.
CREATE TABLE crm_customer_success_plans (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 account_version INTEGER NOT NULL CHECK(account_version>0),
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200),
 desired_outcome TEXT NOT NULL CHECK(length(trim(desired_outcome)) BETWEEN 1 AND 2000),
 owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 1 AND 320),
 status TEXT NOT NULL CHECK(status IN ('draft','active','completed','cancelled')),
 renewal_date_epoch_days INTEGER CHECK(renewal_date_epoch_days IS NULL OR renewal_date_epoch_days>=0),
 renewal_stage TEXT NOT NULL CHECK(renewal_stage IN ('unspecified','planning','review','decision','renewed','not_renewing')),
 renewal_risk TEXT NOT NULL CHECK(renewal_risk IN ('unspecified','none','low','medium','high','critical')),
 renewal_blockers TEXT NOT NULL CHECK(json_valid(renewal_blockers) AND json_type(renewal_blockers)='array'),
 renewal_next_action TEXT,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 created_at INTEGER NOT NULL CHECK(created_at>=0),
 updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 CHECK(json_extract(state,'$.plan_id') IS id AND
       json_extract(state,'$.account_id') IS account_id AND
       json_extract(state,'$.account_version') IS account_version AND
       json_extract(state,'$.name') IS name AND
       json_extract(state,'$.desired_outcome') IS desired_outcome AND
       json_extract(state,'$.owner_identity') IS owner_identity AND
       json_extract(state,'$.status') IS status AND
       json_extract(state,'$.renewal_date_epoch_days') IS renewal_date_epoch_days AND
       json_extract(state,'$.renewal_stage') IS renewal_stage AND
       json_extract(state,'$.renewal_risk') IS renewal_risk AND
       json_extract(state,'$.renewal_blockers') IS json(renewal_blockers) AND
       json_extract(state,'$.renewal_next_action') IS renewal_next_action AND
       json_extract(state,'$.version') IS version AND
       json_extract(state,'$.created_at_unix_nanos') IS created_at AND
       json_extract(state,'$.updated_at_unix_nanos') IS updated_at)
);
CREATE INDEX crm_customer_success_plans_account
 ON crm_customer_success_plans(tenant,account_id,id);

CREATE TABLE crm_customer_success_milestones (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 plan_id TEXT NOT NULL,
 title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 200),
 owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 1 AND 320),
 due_at INTEGER CHECK(due_at IS NULL OR due_at>=0),
 status TEXT NOT NULL CHECK(status IN ('not_started','in_progress','blocked','completed','cancelled')),
 completion_evidence TEXT,
 last_reason TEXT,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 created_at INTEGER NOT NULL CHECK(created_at>=0),
 updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id),
 CHECK(json_extract(state,'$.milestone_id') IS id AND
       json_extract(state,'$.plan_id') IS plan_id AND
       json_extract(state,'$.title') IS title AND
       json_extract(state,'$.owner_identity') IS owner_identity AND
       json_extract(state,'$.due_at_unix_nanos') IS due_at AND
       json_extract(state,'$.status') IS status AND
       json_extract(state,'$.completion_evidence') IS completion_evidence AND
       json_extract(state,'$.last_reason') IS last_reason AND
       json_extract(state,'$.version') IS version AND
       json_extract(state,'$.created_at_unix_nanos') IS created_at AND
       json_extract(state,'$.updated_at_unix_nanos') IS updated_at),
 CHECK(status<>'completed' OR COALESCE(length(trim(completion_evidence)),0)>0),
 CHECK(status NOT IN ('blocked','cancelled') OR COALESCE(length(trim(last_reason)),0)>0)
);
CREATE INDEX crm_customer_success_milestones_plan
 ON crm_customer_success_milestones(tenant,plan_id,id);

CREATE TABLE crm_customer_success_health_snapshots (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 plan_id TEXT,
 rubric_version TEXT NOT NULL CHECK(rubric_version='cs-health-v1'),
 status TEXT NOT NULL CHECK(status IN ('complete','insufficient_data')),
 score INTEGER CHECK(score IS NULL OR score BETWEEN 0 AND 100),
 band TEXT NOT NULL CHECK(band IN ('healthy','watch','at_risk','unknown')),
 healthy_threshold INTEGER NOT NULL CHECK(healthy_threshold BETWEEN 1 AND 100),
 watch_threshold INTEGER NOT NULL CHECK(watch_threshold BETWEEN 0 AND 99),
 inputs TEXT NOT NULL CHECK(json_valid(inputs) AND json_type(inputs)='object'),
 state TEXT NOT NULL CHECK(json_valid(state)),
 version INTEGER NOT NULL CHECK(version=1),
 created_at INTEGER NOT NULL CHECK(created_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 FOREIGN KEY(tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id),
 CHECK(healthy_threshold>watch_threshold),
 CHECK((status='complete' AND score IS NOT NULL AND band<>'unknown') OR
       (status='insufficient_data' AND score IS NULL AND band='unknown')),
 CHECK(json_extract(state,'$.snapshot_id') IS id AND
       json_extract(state,'$.account_id') IS account_id AND
       json_extract(state,'$.plan_id') IS plan_id AND
       json_extract(state,'$.rubric_version') IS rubric_version AND
       json_extract(state,'$.status') IS status AND
       json_extract(state,'$.score') IS score AND
       json_extract(state,'$.band') IS band AND
       json_extract(state,'$.healthy_threshold') IS healthy_threshold AND
       json_extract(state,'$.watch_threshold') IS watch_threshold AND
       json_extract(state,'$.version') IS version AND
       json_extract(state,'$.created_at_unix_nanos') IS created_at),
 CHECK(json_extract(inputs,'$.account.account_id') IS account_id)
);
CREATE INDEX crm_customer_success_health_account
 ON crm_customer_success_health_snapshots(tenant,account_id,created_at DESC,id DESC);
CREATE INDEX crm_customer_success_health_plan
 ON crm_customer_success_health_snapshots(tenant,plan_id,created_at DESC,id DESC);

CREATE TABLE crm_customer_success_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 resource_kind TEXT NOT NULL CHECK(resource_kind IN ('plan','milestone','health_snapshot')),
 resource_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
 PRIMARY KEY(tenant,key),
 UNIQUE(tenant,resource_kind,resource_id,version)
);

CREATE TABLE crm_customer_success_events (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 aggregate_kind TEXT NOT NULL CHECK(aggregate_kind IN ('plan','milestone')),
 aggregate_id TEXT NOT NULL,
 plan_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 action TEXT NOT NULL CHECK(action IN ('create','update')),
 state TEXT NOT NULL CHECK(json_valid(state)),
 actor TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,aggregate_kind,aggregate_id,version),
 FOREIGN KEY(tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id)
);
CREATE INDEX crm_customer_success_plan_history
 ON crm_customer_success_events(tenant,plan_id,occurred_at DESC,aggregate_kind,aggregate_id,version DESC);

CREATE TRIGGER crm_customer_success_plan_insert_guard
BEFORE INSERT ON crm_customer_success_plans BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'draft' OR NEW.created_at<>NEW.updated_at
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_CREATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a
  WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND a.version=NEW.account_version
   AND json_extract(a.state,'$.status')='active')
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ACCOUNT_VERSION_STALE') END;
END;

CREATE TRIGGER crm_customer_success_plan_update_guard
BEFORE UPDATE ON crm_customer_success_plans BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
  OR NEW.account_id IS NOT OLD.account_id OR NEW.account_version<>OLD.account_version
  OR NEW.created_at<>OLD.created_at OR NEW.version<>OLD.version+1
  OR NEW.updated_at<OLD.updated_at
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a
  WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND a.version=NEW.account_version)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ACCOUNT_VERSION_STALE') END;
 SELECT CASE WHEN NOT (
  (OLD.status='draft' AND NEW.status IN ('draft','active','cancelled')) OR
  (OLD.status='active' AND NEW.status IN ('active','completed','cancelled'))
 ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_TRANSITION_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_plan_insert_history
AFTER INSERT ON crm_customer_success_plans BEGIN
 INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
 VALUES(NEW.tenant,'plan',NEW.id,NEW.id,NEW.version,'create',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'plan',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.plan.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_plan_update_history
AFTER UPDATE ON crm_customer_success_plans BEGIN
 INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
 VALUES(NEW.tenant,'plan',NEW.id,NEW.id,NEW.version,'update',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'plan',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.plan.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_milestone_insert_guard
BEFORE INSERT ON crm_customer_success_milestones BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'not_started' OR NEW.created_at<>NEW.updated_at
  OR NEW.completion_evidence IS NOT NULL OR NEW.last_reason IS NOT NULL
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_CREATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_customer_success_plans p
  WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id AND p.status IN ('draft','active'))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_NOT_ACTIVE') END;
END;

CREATE TRIGGER crm_customer_success_milestone_update_guard
BEFORE UPDATE ON crm_customer_success_milestones BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
  OR NEW.plan_id IS NOT OLD.plan_id OR NEW.created_at<>OLD.created_at
  OR NEW.version<>OLD.version+1 OR NEW.updated_at<OLD.updated_at
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_customer_success_plans p
  WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id AND p.status IN ('draft','active'))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_NOT_ACTIVE') END;
 SELECT CASE WHEN NOT (
  (OLD.status='not_started' AND NEW.status IN ('not_started','in_progress','blocked','cancelled')) OR
  (OLD.status='in_progress' AND NEW.status IN ('in_progress','blocked','completed','cancelled')) OR
  (OLD.status='blocked' AND NEW.status IN ('blocked','in_progress','cancelled'))
 ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_TRANSITION_DENIED') END;
 SELECT CASE WHEN NEW.status='completed' AND
  (OLD.status<>'in_progress' OR COALESCE(length(trim(NEW.completion_evidence)),0)=0 OR NEW.last_reason IS NOT NULL)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_REQUIRED') END;
 SELECT CASE WHEN NEW.status IN ('blocked','cancelled') AND COALESCE(length(trim(NEW.last_reason)),0)=0
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_REASON_REQUIRED') END;
 SELECT CASE WHEN OLD.status='blocked' AND NEW.status='in_progress'
  AND length(trim(NEW.last_reason))=0
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_REASON_REQUIRED') END;
 SELECT CASE WHEN NEW.completion_evidence IS NOT OLD.completion_evidence AND
  NOT (OLD.status='in_progress' AND NEW.status='completed')
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_IMMUTABLE') END;
 SELECT CASE WHEN NEW.last_reason IS NOT OLD.last_reason AND NOT (
  (NEW.status IN ('blocked','cancelled') AND COALESCE(length(trim(NEW.last_reason)),0)>0) OR
  (OLD.status='blocked' AND NEW.status='in_progress' AND length(trim(NEW.last_reason))>0) OR
  (OLD.status='not_started' AND NEW.status='in_progress' AND NEW.last_reason IS NULL) OR
  (OLD.status='in_progress' AND NEW.status='completed' AND NEW.last_reason IS NULL)
 ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_REASON_INVALID') END;
END;

CREATE TRIGGER crm_customer_success_milestone_insert_history
AFTER INSERT ON crm_customer_success_milestones BEGIN
 INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
 VALUES(NEW.tenant,'milestone',NEW.id,NEW.plan_id,NEW.version,'create',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'milestone',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.milestone.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_milestone_update_history
AFTER UPDATE ON crm_customer_success_milestones BEGIN
 INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
 VALUES(NEW.tenant,'milestone',NEW.id,NEW.plan_id,NEW.version,'update',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'milestone',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.milestone.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_health_insert_guard
BEFORE INSERT ON crm_customer_success_health_snapshots BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a
  WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_ACCOUNT_NOT_FOUND') END;
 SELECT CASE WHEN NEW.plan_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_customer_success_plans p
  WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id AND p.account_id=NEW.account_id)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_ACCOUNT_MISMATCH') END;
 SELECT CASE WHEN COALESCE(json_extract(NEW.inputs,'$.account.version'),0)<=0
  OR json_extract(NEW.inputs,'$.account.account_id') IS NOT NEW.account_id
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_INPUT_INVALID') END;
END;

CREATE TRIGGER crm_customer_success_health_insert_receipt
AFTER INSERT ON crm_customer_success_health_snapshots BEGIN
 INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'health_snapshot',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.health.refresh',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_plans_no_delete BEFORE DELETE ON crm_customer_success_plans
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_milestones_no_delete BEFORE DELETE ON crm_customer_success_milestones
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_health_no_update BEFORE UPDATE ON crm_customer_success_health_snapshots
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_health_no_delete BEFORE DELETE ON crm_customer_success_health_snapshots
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_events_no_update BEFORE UPDATE ON crm_customer_success_events
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_events_no_delete BEFORE DELETE ON crm_customer_success_events
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_receipts_no_update BEFORE UPDATE ON crm_customer_success_receipts
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_receipts_no_delete BEFORE DELETE ON crm_customer_success_receipts
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RECEIPT_IMMUTABLE'); END;
