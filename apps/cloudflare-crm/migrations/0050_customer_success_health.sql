-- #526: Customer Success owns only plans, onboarding, immutable health
-- snapshots and its own receipts/history. Account, Sales, Support and Tasks
-- remain authoritative in their existing owners; no cross-owner SQL/FKs.
CREATE TABLE crm_customer_success_plans (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK(length(trim(account_id)) BETWEEN 1 AND 128),
  account_version INTEGER NOT NULL CHECK(account_version > 0),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 160),
  desired_outcome TEXT NOT NULL CHECK(length(trim(desired_outcome)) BETWEEN 1 AND 4000),
  owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 1 AND 180),
  status TEXT NOT NULL CHECK(status IN ('draft','active','completed','cancelled')),
  renewal_date_epoch_days INTEGER CHECK(renewal_date_epoch_days IS NULL OR renewal_date_epoch_days >= 0),
  renewal_stage TEXT NOT NULL CHECK(renewal_stage IN ('unspecified','planning','review','decision','renewed','not_renewing')),
  renewal_risk TEXT NOT NULL CHECK(renewal_risk IN ('unspecified','none','low','medium','high','critical')),
  renewal_blockers TEXT NOT NULL CHECK(json_valid(renewal_blockers) AND json_type(renewal_blockers)='array'),
  renewal_next_action TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  state TEXT NOT NULL CHECK(json_valid(state)),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest) = 64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  actor TEXT NOT NULL CHECK(length(trim(actor)) > 0),
  PRIMARY KEY (tenant,id),
  CHECK(json_extract(state,'$.plan_id') IS id),
  CHECK(json_extract(state,'$.account_id') IS account_id),
  CHECK(json_extract(state,'$.account_version') IS account_version),
  CHECK(json_extract(state,'$.version') IS version),
  CHECK(json_extract(state,'$.status') IS status),
  CHECK(json_extract(state,'$.created_at_unix_nanos') IS created_at),
  CHECK(json_extract(state,'$.updated_at_unix_nanos') IS updated_at)
);
CREATE INDEX crm_customer_success_plans_account
  ON crm_customer_success_plans(tenant,account_id,updated_at DESC,id);
CREATE INDEX crm_customer_success_plans_status
  ON crm_customer_success_plans(tenant,status,updated_at DESC,id);

CREATE TABLE crm_customer_success_milestones (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 160),
  owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 1 AND 180),
  due_at INTEGER CHECK(due_at IS NULL OR due_at >= 0),
  status TEXT NOT NULL CHECK(status IN ('not_started','in_progress','blocked','completed','cancelled')),
  completion_evidence TEXT,
  last_reason TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  state TEXT NOT NULL CHECK(json_valid(state)),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest) = 64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  actor TEXT NOT NULL CHECK(length(trim(actor)) > 0),
  PRIMARY KEY (tenant,id),
  FOREIGN KEY (tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id),
  CHECK(json_extract(state,'$.milestone_id') IS id),
  CHECK(json_extract(state,'$.plan_id') IS plan_id),
  CHECK(json_extract(state,'$.version') IS version),
  CHECK(json_extract(state,'$.status') IS status),
  CHECK(json_extract(state,'$.created_at_unix_nanos') IS created_at),
  CHECK(json_extract(state,'$.updated_at_unix_nanos') IS updated_at),
  CHECK(status <> 'completed' OR length(trim(COALESCE(completion_evidence,''))) > 0)
);
CREATE INDEX crm_customer_success_milestones_plan
  ON crm_customer_success_milestones(tenant,plan_id,status,due_at,id);

CREATE TABLE crm_customer_success_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  aggregate_kind TEXT NOT NULL CHECK(aggregate_kind IN ('plan','milestone')),
  aggregate_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  action TEXT NOT NULL CHECK(action IN ('create','update')),
  state TEXT NOT NULL CHECK(json_valid(state)),
  actor TEXT NOT NULL,
  occurred_at INTEGER NOT NULL CHECK(occurred_at >= 0),
  request_id TEXT NOT NULL,
  PRIMARY KEY (tenant,aggregate_kind,aggregate_id,version),
  FOREIGN KEY (tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id)
);
CREATE INDEX crm_customer_success_events_plan
  ON crm_customer_success_events(tenant,plan_id,occurred_at,aggregate_kind,aggregate_id);

CREATE TABLE crm_customer_success_health_snapshots (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  account_id TEXT NOT NULL CHECK(length(trim(account_id)) BETWEEN 1 AND 128),
  plan_id TEXT,
  rubric_version TEXT NOT NULL CHECK(rubric_version='cs-health-v1'),
  status TEXT NOT NULL CHECK(status IN ('complete','insufficient_data')),
  score INTEGER CHECK(score IS NULL OR score BETWEEN 0 AND 100),
  band TEXT NOT NULL CHECK(band IN ('healthy','watch','at_risk','unknown')),
  healthy_threshold INTEGER NOT NULL CHECK(healthy_threshold BETWEEN 1 AND 100),
  watch_threshold INTEGER NOT NULL CHECK(watch_threshold BETWEEN 0 AND healthy_threshold),
  inputs TEXT NOT NULL CHECK(json_valid(inputs)),
  state TEXT NOT NULL CHECK(json_valid(state)),
  version INTEGER NOT NULL CHECK(version=1),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  actor TEXT NOT NULL CHECK(length(trim(actor)) > 0),
  PRIMARY KEY (tenant,id),
  FOREIGN KEY (tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id),
  CHECK((status='complete' AND score IS NOT NULL AND band<>'unknown')
     OR (status='insufficient_data' AND score IS NULL AND band='unknown')),
  CHECK(json_extract(state,'$.snapshot_id') IS id),
  CHECK(json_extract(state,'$.account_id') IS account_id),
  CHECK(json_extract(state,'$.rubric_version') IS rubric_version),
  CHECK(json_extract(state,'$.version') IS version),
  CHECK(json_extract(state,'$.created_at_unix_nanos') IS created_at)
);
CREATE INDEX crm_customer_success_health_account
  ON crm_customer_success_health_snapshots(tenant,account_id,created_at DESC,id);
CREATE INDEX crm_customer_success_health_plan
  ON crm_customer_success_health_snapshots(tenant,plan_id,created_at DESC,id);

CREATE TABLE crm_customer_success_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('plan','milestone','health_snapshot')),
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  state TEXT NOT NULL CHECK(json_valid(state)),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY (tenant,key),
  UNIQUE (tenant,resource_kind,resource_id,version)
);

CREATE TRIGGER crm_customer_success_plan_insert_guard
BEFORE INSERT ON crm_customer_success_plans BEGIN
  SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'draft'
    OR NEW.created_at<>NEW.updated_at
    OR NOT EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_CREATE_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_plan_update_guard
BEFORE UPDATE ON crm_customer_success_plans BEGIN
  SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id
    OR NEW.account_id<>OLD.account_id OR NEW.account_version<>OLD.account_version
    OR NEW.created_at<>OLD.created_at OR NEW.version<>OLD.version+1
    OR NEW.updated_at<OLD.updated_at
    OR NOT EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR NOT (
      (OLD.status='draft' AND NEW.status IN ('draft','active','cancelled'))
      OR (OLD.status='active' AND NEW.status IN ('active','completed','cancelled'))
    )
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_UPDATE_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_milestone_insert_guard
BEFORE INSERT ON crm_customer_success_milestones BEGIN
  SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'not_started'
    OR NEW.created_at<>NEW.updated_at
    OR NOT EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR NOT EXISTS(SELECT 1 FROM crm_customer_success_plans p
      WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id AND p.status IN ('draft','active'))
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_CREATE_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_milestone_update_guard
BEFORE UPDATE ON crm_customer_success_milestones BEGIN
  SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.plan_id<>OLD.plan_id
    OR NEW.created_at<>OLD.created_at OR NEW.version<>OLD.version+1
    OR NEW.updated_at<OLD.updated_at
    OR NOT EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR NOT (
      (NEW.status=OLD.status)
      OR (OLD.status='not_started' AND NEW.status IN ('in_progress','blocked','cancelled'))
      OR (OLD.status='in_progress' AND NEW.status IN ('blocked','completed','cancelled'))
      OR (OLD.status='blocked' AND NEW.status IN ('in_progress','cancelled'))
    )
    OR (NEW.status='completed' AND length(trim(COALESCE(NEW.completion_evidence,'')))=0)
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_UPDATE_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_health_insert_guard
BEFORE INSERT ON crm_customer_success_health_snapshots BEGIN
  SELECT CASE WHEN NEW.version<>1
    OR NOT EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR (NEW.plan_id IS NOT NULL AND NOT EXISTS(SELECT 1
      FROM crm_customer_success_plans p
      WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id AND p.account_id=NEW.account_id))
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_CREATE_DENIED') END;
END;

CREATE TRIGGER crm_customer_success_plan_receipt
AFTER INSERT ON crm_customer_success_plans BEGIN
  INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
    VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'plan',NEW.id,NEW.version,NEW.state,NEW.request_id);
  INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
    VALUES(NEW.tenant,'plan',NEW.id,NEW.id,NEW.version,'create',NEW.state,NEW.actor,NEW.created_at,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
    VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.plan.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_plan_update_receipt
AFTER UPDATE ON crm_customer_success_plans BEGIN
  INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
    VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'plan',NEW.id,NEW.version,NEW.state,NEW.request_id);
  INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
    VALUES(NEW.tenant,'plan',NEW.id,NEW.id,NEW.version,'update',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
    VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.plan.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_milestone_receipt
AFTER INSERT ON crm_customer_success_milestones BEGIN
  INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
    VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'milestone',NEW.id,NEW.version,NEW.state,NEW.request_id);
  INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
    VALUES(NEW.tenant,'milestone',NEW.id,NEW.plan_id,NEW.version,'create',NEW.state,NEW.actor,NEW.created_at,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
    VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.milestone.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_milestone_update_receipt
AFTER UPDATE ON crm_customer_success_milestones BEGIN
  INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
    VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'milestone',NEW.id,NEW.version,NEW.state,NEW.request_id);
  INSERT INTO crm_customer_success_events(tenant,aggregate_kind,aggregate_id,plan_id,version,action,state,actor,occurred_at,request_id)
    VALUES(NEW.tenant,'milestone',NEW.id,NEW.plan_id,NEW.version,'update',NEW.state,NEW.actor,NEW.updated_at,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
    VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.milestone.update',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_health_receipt
AFTER INSERT ON crm_customer_success_health_snapshots BEGIN
  INSERT INTO crm_customer_success_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
    VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'health_snapshot',NEW.id,NEW.version,NEW.state,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
    VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.health.refresh',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_no_event_update
BEFORE UPDATE ON crm_customer_success_events BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_no_event_delete
BEFORE DELETE ON crm_customer_success_events BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_no_health_update
BEFORE UPDATE ON crm_customer_success_health_snapshots BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_no_health_delete
BEFORE DELETE ON crm_customer_success_health_snapshots BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_HEALTH_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_no_receipt_update
BEFORE UPDATE ON crm_customer_success_receipts BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_no_receipt_delete
BEFORE DELETE ON crm_customer_success_receipts BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_plan_no_delete
BEFORE DELETE ON crm_customer_success_plans BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_PLAN_RETAINED');
END;
CREATE TRIGGER crm_customer_success_milestone_no_delete
BEFORE DELETE ON crm_customer_success_milestones BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_MILESTONE_RETAINED');
END;
