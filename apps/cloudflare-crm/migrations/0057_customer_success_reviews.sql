-- #536: append-only Customer Success review versions and explicit risk evaluations.
-- Account, Party, ContactPoint and Activity IDs are typed owner references.
CREATE TABLE crm_customer_success_review_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 kind TEXT NOT NULL CHECK(kind IN ('stakeholder_map','customer_review','risk_playbook')),
 id TEXT NOT NULL CHECK(length(trim(id))>0),
 account_id TEXT NOT NULL CHECK(length(trim(account_id))>0),
 account_version INTEGER NOT NULL CHECK(account_version>0),
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,kind,id,version),
 UNIQUE(tenant,idem_key),
 CHECK(json_extract(state,'$.account_id') IS account_id),
 CHECK(json_extract(state,'$.account_version') IS account_version),
 CHECK(json_extract(state,'$.version') IS version),
 CHECK((kind='stakeholder_map' AND id=account_id)
    OR (kind='customer_review' AND json_extract(state,'$.review_id') IS id)
    OR (kind='risk_playbook' AND json_extract(state,'$.playbook_id') IS id)),
 CHECK(kind<>'risk_playbook' OR (
   json_extract(state,'$.approved_by') IS actor
   AND json_type(state,'$.score_at_or_below') IS 'integer'
   AND json_extract(state,'$.score_at_or_below') BETWEEN 0 AND 100
 ))
);
CREATE INDEX crm_customer_success_review_account
 ON crm_customer_success_review_versions(tenant,account_id,kind,id,version DESC);

CREATE TRIGGER crm_customer_success_review_version_guard
BEFORE INSERT ON crm_customer_success_review_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)
  FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND kind=NEW.kind AND id=NEW.id),0)+1
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_REVIEW_VERSION_CONFLICT') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND kind=NEW.kind AND id=NEW.id
   AND (account_id<>NEW.account_id OR account_version>NEW.account_version OR occurred_at>NEW.occurred_at
    OR (NEW.kind='customer_review' AND json_extract(state,'$.kind') IS NOT json_extract(NEW.state,'$.kind'))))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_REVIEW_CONTEXT_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_review_version_audit
AFTER INSERT ON crm_customer_success_review_versions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.'||NEW.kind||'.save',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_success_review_version_no_update
BEFORE UPDATE ON crm_customer_success_review_versions
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_REVIEW_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_review_version_no_delete
BEFORE DELETE ON crm_customer_success_review_versions
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_REVIEW_HISTORY_IMMUTABLE'); END;

CREATE TABLE crm_customer_success_risk_evaluations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 account_id TEXT NOT NULL,
 playbook_kind TEXT NOT NULL DEFAULT 'risk_playbook' CHECK(playbook_kind='risk_playbook'),
 playbook_id TEXT NOT NULL,
 playbook_version INTEGER NOT NULL CHECK(playbook_version>0),
 snapshot_id TEXT NOT NULL,
 previous_snapshot_id TEXT,
 decision TEXT NOT NULL CHECK(decision IN ('insufficient_data','below_threshold','already_at_risk','threshold_crossed')),
 task_id TEXT,
 task_version INTEGER CHECK(task_version IS NULL OR task_version>0),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 PRIMARY KEY(tenant,playbook_id,playbook_version,snapshot_id),
 UNIQUE(tenant,idem_key),
 UNIQUE(tenant,task_id),
 FOREIGN KEY(tenant,playbook_kind,playbook_id,playbook_version)
  REFERENCES crm_customer_success_review_versions(tenant,kind,id,version),
 FOREIGN KEY(tenant,snapshot_id) REFERENCES crm_customer_success_health_snapshots(tenant,id),
 FOREIGN KEY(tenant,previous_snapshot_id) REFERENCES crm_customer_success_health_snapshots(tenant,id),
 CHECK((decision='threshold_crossed' AND task_id IS NOT NULL)
    OR (decision<>'threshold_crossed' AND task_id IS NULL AND task_version IS NULL)),
 CHECK(json_extract(state,'$.account_id') IS account_id),
 CHECK(json_extract(state,'$.playbook_id') IS playbook_id),
 CHECK(json_extract(state,'$.playbook_version') IS playbook_version),
 CHECK(json_extract(state,'$.snapshot_id') IS snapshot_id),
 CHECK(json_extract(state,'$.previous_snapshot_id') IS previous_snapshot_id),
 CHECK(json_extract(state,'$.decision') IS decision),
 CHECK(json_extract(state,'$.task_id') IS task_id)
);
CREATE INDEX crm_customer_success_risk_account
 ON crm_customer_success_risk_evaluations(tenant,account_id,playbook_id,playbook_version,snapshot_id);

CREATE TRIGGER crm_customer_success_risk_evaluation_guard
BEFORE INSERT ON crm_customer_success_risk_evaluations BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND kind=NEW.playbook_kind AND id=NEW.playbook_id
   AND version=NEW.playbook_version AND account_id=NEW.account_id
   AND json_extract(state,'$.score_at_or_below') IS json_extract(NEW.state,'$.score_at_or_below'))
  OR NOT EXISTS(SELECT 1 FROM crm_customer_success_health_snapshots
   WHERE tenant=NEW.tenant AND id=NEW.snapshot_id AND account_id=NEW.account_id
   AND score IS json_extract(NEW.state,'$.snapshot_score'))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_CONTEXT_CONFLICT') END;
 SELECT CASE WHEN NEW.previous_snapshot_id IS NOT (
  SELECT prior.id FROM crm_customer_success_health_snapshots prior
  JOIN crm_customer_success_health_snapshots current
   ON current.tenant=prior.tenant AND current.account_id=prior.account_id
  WHERE current.tenant=NEW.tenant AND current.id=NEW.snapshot_id
   AND prior.status='complete'
   AND (prior.created_at<current.created_at OR (prior.created_at=current.created_at AND prior.id<current.id))
  ORDER BY prior.created_at DESC,prior.id DESC LIMIT 1)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_PREDECESSOR_CONFLICT') END;
 SELECT CASE WHEN NEW.decision IS NOT (
  SELECT CASE WHEN current.score IS NULL THEN 'insufficient_data'
   WHEN current.score>json_extract(NEW.state,'$.score_at_or_below') THEN 'below_threshold'
   WHEN prior.score<=json_extract(NEW.state,'$.score_at_or_below') THEN 'already_at_risk'
   ELSE 'threshold_crossed' END
  FROM crm_customer_success_health_snapshots current
  LEFT JOIN crm_customer_success_health_snapshots prior
   ON prior.tenant=current.tenant AND prior.id=NEW.previous_snapshot_id
  WHERE current.tenant=NEW.tenant AND current.id=NEW.snapshot_id)
  OR NEW.task_version IS NOT NULL
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_DECISION_INVALID') END;
END;

CREATE TRIGGER crm_customer_success_risk_evaluation_audit
AFTER INSERT ON crm_customer_success_risk_evaluations BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.risk.evaluate',
  NEW.snapshot_id,datetime('now'),NEW.request_id,NEW.actor);
END;
-- The only permitted update confirms a task created by Activities.
CREATE TRIGGER crm_customer_success_risk_evaluation_update_guard
BEFORE UPDATE ON crm_customer_success_risk_evaluations BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.account_id IS NOT OLD.account_id
  OR NEW.playbook_kind IS NOT OLD.playbook_kind OR NEW.playbook_id IS NOT OLD.playbook_id
  OR NEW.playbook_version IS NOT OLD.playbook_version OR NEW.snapshot_id IS NOT OLD.snapshot_id
  OR NEW.previous_snapshot_id IS NOT OLD.previous_snapshot_id OR NEW.decision IS NOT OLD.decision
  OR NEW.task_id IS NOT OLD.task_id OR NEW.state IS NOT OLD.state OR NEW.idem_key IS NOT OLD.idem_key
  OR NEW.idem_digest IS NOT OLD.idem_digest OR NEW.request_id IS NOT OLD.request_id
  OR NEW.actor IS NOT OLD.actor OR NEW.occurred_at IS NOT OLD.occurred_at
  OR OLD.task_id IS NULL OR OLD.task_version IS NOT NULL OR NEW.task_version IS NULL
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_EVALUATION_IMMUTABLE') END;
END;
CREATE TRIGGER crm_customer_success_risk_evaluation_no_delete
BEFORE DELETE ON crm_customer_success_risk_evaluations
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_EVALUATION_IMMUTABLE'); END;

-- Idempotency keys are scoped to a tenant, including earlier Customer Success
-- mutations. New append-only history must not shadow an existing receipt.
CREATE TRIGGER crm_customer_success_review_key_guard
BEFORE INSERT ON crm_customer_success_review_versions BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
  WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;
CREATE TRIGGER crm_customer_success_risk_key_guard
BEFORE INSERT ON crm_customer_success_risk_evaluations BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
  WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;
CREATE TRIGGER crm_customer_success_legacy_receipt_key_guard
BEFORE INSERT ON crm_customer_success_receipts BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND idem_key=NEW.key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
  WHERE tenant=NEW.tenant AND idem_key=NEW.key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
  WHERE tenant=NEW.tenant AND idem_key=NEW.key)
 THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

-- Every explicitly repeated request has an immutable key binding, even when
-- its crossing already exists. The original evaluation receipt stays intact.
CREATE TABLE crm_customer_success_risk_requests (
 tenant TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 playbook_id TEXT NOT NULL,
 playbook_version INTEGER NOT NULL,
 snapshot_id TEXT NOT NULL,
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,playbook_id,playbook_version,snapshot_id)
  REFERENCES crm_customer_success_risk_evaluations(tenant,playbook_id,playbook_version,snapshot_id)
);
CREATE TRIGGER crm_customer_success_risk_request_guard
BEFORE INSERT ON crm_customer_success_risk_requests BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
  WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
  WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;
CREATE TRIGGER crm_customer_success_risk_request_no_update
BEFORE UPDATE ON crm_customer_success_risk_requests
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_REQUEST_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_success_risk_request_no_delete
BEFORE DELETE ON crm_customer_success_risk_requests
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RISK_REQUEST_IMMUTABLE'); END;
