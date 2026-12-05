-- W6.3: retain the original coordination owner and immutable ledger.
-- SQLite cannot drop a table-level UNIQUE constraint. Rebuild only these
-- three tables, with the original constraints, indexes and triggers, while
-- separating legacy signal identity from exact commercial period identity.
-- Copy the original snapshots and receipts verbatim; no business writes,
-- no synthetic audit, no foreign_keys=OFF, no persistent shadow tables.
PRAGMA defer_foreign_keys=ON;

CREATE TABLE crm_customer_success_renewal_records_w63 (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL CHECK(
    length(id)=72 AND substr(id,1,8)='renewal-' AND
    substr(id,9) NOT GLOB '*[^0-9a-f]*'
  ),
  plan_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_version INTEGER NOT NULL CHECK(account_version>0),
  plan_version INTEGER NOT NULL CHECK(plan_version>0),
  opportunity_kind TEXT NOT NULL CHECK(opportunity_kind IN ('renewal','expansion','churn')),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('manual','health_snapshot','risk_evaluation','customer_review')),
  source_id TEXT NOT NULL CHECK(length(trim(source_id)) BETWEEN 1 AND 240),
  source_version INTEGER NOT NULL CHECK(source_version>0),
  period_start_epoch_day INTEGER NOT NULL CHECK(period_start_epoch_day>=0),
  period_end_epoch_day INTEGER NOT NULL CHECK(period_end_epoch_day>=period_start_epoch_day),
  due_date_epoch_day INTEGER NOT NULL CHECK(due_date_epoch_day>=0),
  owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 3 AND 254),
  decision TEXT NOT NULL CHECK(decision IN (
    'open','proceed','deferred','no_go','renewed','not_renewing',
    'expanded','not_expanded','churned','retained'
  )),
  next_action TEXT NOT NULL CHECK(length(trim(next_action)) BETWEEN 1 AND 500),
  reason TEXT,
  evidence TEXT,
  linked_deal_id TEXT,
  linked_deal_version INTEGER,
  linked_deal_status_snapshot TEXT,
  linked_deal_updated_at INTEGER,
  supersedes_record_id TEXT,
  version INTEGER NOT NULL CHECK(version>0),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64 AND idem_digest NOT GLOB '*[^0-9a-f]*'),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  PRIMARY KEY(tenant,id),
  UNIQUE(tenant,idem_key),
  UNIQUE(tenant,supersedes_record_id),
  FOREIGN KEY(tenant,plan_id) REFERENCES crm_customer_success_plans(tenant,id),
  FOREIGN KEY(tenant,supersedes_record_id) REFERENCES crm_customer_success_renewal_records_w63(tenant,id),
  CHECK(
    (opportunity_kind='renewal' AND decision IN
      ('open','proceed','deferred','no_go','renewed','not_renewing'))
    OR
    (opportunity_kind='expansion' AND decision IN
      ('open','proceed','deferred','no_go','expanded','not_expanded'))
    OR
    (opportunity_kind='churn' AND decision IN
      ('open','proceed','deferred','no_go','churned','retained'))
  ),
  CHECK(decision NOT IN ('no_go','renewed','not_renewing','expanded','not_expanded','churned','retained')
    OR (length(trim(coalesce(reason,'')))>0 AND length(trim(coalesce(evidence,'')))>0)),
  CHECK(
    (linked_deal_id IS NULL AND linked_deal_version IS NULL
      AND linked_deal_status_snapshot IS NULL AND linked_deal_updated_at IS NULL)
    OR
    (linked_deal_id IS NOT NULL AND length(trim(linked_deal_id))>0
      AND linked_deal_version IS NOT NULL AND linked_deal_version>0
      AND linked_deal_status_snapshot IS NOT NULL AND linked_deal_status_snapshot IN ('open','won','lost')
      AND linked_deal_updated_at IS NOT NULL AND linked_deal_updated_at>=0)
  ),
  CHECK(supersedes_record_id IS NULL OR supersedes_record_id<>id),
  CHECK(json_extract(state,'$.record_id') IS id),
  CHECK(json_extract(state,'$.plan_id') IS plan_id),
  CHECK(json_extract(state,'$.account_id') IS account_id),
  CHECK(json_extract(state,'$.account_version') IS account_version),
  CHECK(json_extract(state,'$.plan_version') IS plan_version),
  CHECK(json_extract(state,'$.opportunity_kind') IS opportunity_kind),
  CHECK(json_extract(state,'$.source_kind') IS source_kind),
  CHECK(json_extract(state,'$.source_id') IS source_id),
  CHECK(json_extract(state,'$.source_version') IS source_version),
  CHECK(json_extract(state,'$.period_start_epoch_day') IS period_start_epoch_day),
  CHECK(json_extract(state,'$.period_end_epoch_day') IS period_end_epoch_day),
  CHECK(json_extract(state,'$.due_date_epoch_day') IS due_date_epoch_day),
  CHECK(json_extract(state,'$.owner_identity') IS owner_identity),
  CHECK(json_extract(state,'$.decision') IS decision),
  CHECK(json_extract(state,'$.next_action') IS next_action),
  CHECK(json_extract(state,'$.reason') IS reason),
  CHECK(reason IS NULL OR json_type(state,'$.reason')='text'),
  CHECK(json_extract(state,'$.evidence') IS evidence),
  CHECK(evidence IS NULL OR json_type(state,'$.evidence')='text'),
  CHECK(json_type(state,'$.linked_deal_snapshot') IS 'null' OR json_type(state,'$.linked_deal_snapshot')='object'),
  CHECK(json_extract(state,'$.linked_deal_snapshot.deal_id') IS linked_deal_id),
  CHECK(json_extract(state,'$.linked_deal_snapshot.version') IS linked_deal_version),
  CHECK(json_extract(state,'$.linked_deal_snapshot.status') IS linked_deal_status_snapshot),
  CHECK(json_extract(state,'$.linked_deal_snapshot.updated_at_unix_nanos') IS linked_deal_updated_at),
  CHECK(json_extract(state,'$.supersedes_record_id') IS supersedes_record_id),
  CHECK(json_extract(state,'$.version') IS version),
  CHECK(json_extract(state,'$.created_at_unix_nanos') IS created_at),
  CHECK(json_extract(state,'$.updated_at_unix_nanos') IS updated_at)
);

CREATE TABLE crm_customer_success_renewal_versions_w63 (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  action TEXT NOT NULL CHECK(action IN ('create','update')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64 AND idem_digest NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY(tenant,record_id,version),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,record_id) REFERENCES crm_customer_success_renewal_records_w63(tenant,id),
  CHECK(json_extract(state,'$.record_id') IS record_id),
  CHECK(json_extract(state,'$.version') IS version)
);

CREATE TABLE crm_customer_success_renewal_receipts_w63 (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  resource_kind TEXT NOT NULL CHECK(resource_kind='renewal_coordination'),
  resource_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  PRIMARY KEY(tenant,key),
  FOREIGN KEY(tenant,resource_id) REFERENCES crm_customer_success_renewal_records_w63(tenant,id),
  CHECK(json_extract(state,'$.record_id') IS resource_id),
  CHECK(json_extract(state,'$.version') IS version)
);

INSERT INTO crm_customer_success_renewal_records_w63 SELECT * FROM crm_customer_success_renewal_records ORDER BY rowid;
INSERT INTO crm_customer_success_renewal_versions_w63 SELECT * FROM crm_customer_success_renewal_versions ORDER BY rowid;
INSERT INTO crm_customer_success_renewal_receipts_w63 SELECT * FROM crm_customer_success_renewal_receipts ORDER BY rowid;

DROP TRIGGER crm_customer_success_review_key_guard;
DROP TRIGGER crm_customer_success_risk_key_guard;
DROP TRIGGER crm_customer_success_risk_request_guard;
DROP TRIGGER crm_customer_success_legacy_receipt_key_guard;
DROP TRIGGER crm_customer_success_renewal_record_insert_guard;
DROP TRIGGER crm_customer_success_renewal_record_update_guard;
DROP TRIGGER crm_customer_success_renewal_record_no_delete;
DROP TRIGGER crm_customer_success_renewal_version_insert_guard;
DROP TRIGGER crm_customer_success_renewal_version_no_update;
DROP TRIGGER crm_customer_success_renewal_version_no_delete;
DROP TRIGGER crm_customer_success_renewal_receipt_insert_guard;
DROP TRIGGER crm_customer_success_renewal_receipt_no_update;
DROP TRIGGER crm_customer_success_renewal_receipt_no_delete;
DROP TRIGGER crm_customer_success_renewal_record_create_history;
DROP TRIGGER crm_customer_success_renewal_record_update_history;

DROP TABLE crm_customer_success_renewal_receipts;
DROP TABLE crm_customer_success_renewal_versions;
DROP TABLE crm_customer_success_renewal_records;

ALTER TABLE crm_customer_success_renewal_records_w63 RENAME TO crm_customer_success_renewal_records;
ALTER TABLE crm_customer_success_renewal_versions_w63 RENAME TO crm_customer_success_renewal_versions;
ALTER TABLE crm_customer_success_renewal_receipts_w63 RENAME TO crm_customer_success_renewal_receipts;

CREATE INDEX idx_cs_renewal_queue_due
  ON crm_customer_success_renewal_records(tenant,due_date_epoch_day,owner_identity);
CREATE INDEX idx_cs_renewal_queue_decision
  ON crm_customer_success_renewal_records(tenant,decision,opportunity_kind,due_date_epoch_day);
CREATE INDEX idx_cs_renewal_source
  ON crm_customer_success_renewal_records(tenant,plan_id,source_kind,source_id,source_version);
CREATE INDEX idx_cs_renewal_supersedes
  ON crm_customer_success_renewal_records(tenant,supersedes_record_id);
CREATE INDEX idx_cs_renewal_deal
  ON crm_customer_success_renewal_records(tenant,linked_deal_id);
CREATE INDEX idx_cs_renewal_versions_history
  ON crm_customer_success_renewal_versions(tenant,record_id,version DESC);
CREATE INDEX idx_cs_renewal_receipts_resource
  ON crm_customer_success_renewal_receipts(tenant,resource_kind,resource_id,version);

-- Preserve the exact old uniqueness rule for records without a commercial binding.
CREATE UNIQUE INDEX idx_cs_renewal_unbound_signal
ON crm_customer_success_renewal_records(
  tenant,plan_id,opportunity_kind,source_kind,source_id,source_version,
  period_start_epoch_day,period_end_epoch_day
)
WHERE json_type(state,'$.commercial_period') IS NULL;

-- Cross-owner idempotency is tenant-wide inside Customer Success. Recreate
-- the existing guards with the renewal owner included in both directions.
DROP TRIGGER IF EXISTS crm_customer_success_review_key_guard;
CREATE TRIGGER crm_customer_success_review_key_guard
BEFORE INSERT ON crm_customer_success_review_versions BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_records
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

DROP TRIGGER IF EXISTS crm_customer_success_risk_key_guard;
CREATE TRIGGER crm_customer_success_risk_key_guard
BEFORE INSERT ON crm_customer_success_risk_evaluations BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_records
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

DROP TRIGGER IF EXISTS crm_customer_success_risk_request_guard;
CREATE TRIGGER crm_customer_success_risk_request_guard
BEFORE INSERT ON crm_customer_success_risk_requests BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_records
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

DROP TRIGGER IF EXISTS crm_customer_success_legacy_receipt_key_guard;
CREATE TRIGGER crm_customer_success_legacy_receipt_key_guard
BEFORE INSERT ON crm_customer_success_receipts BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_records
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_renewal_record_insert_guard
BEFORE INSERT ON crm_customer_success_renewal_records BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_customer_success_plans p
    WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id
      AND p.account_id=NEW.account_id AND p.account_version=NEW.account_version
      AND p.version=NEW.plan_version AND p.status='active'
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_PLAN_CONTEXT_STALE') END;

  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_users u
    WHERE u.tenant_id=NEW.tenant AND lower(u.email)=lower(NEW.owner_identity) AND u.active=1
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_OWNER_NOT_ACTIVE') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_users u
    WHERE u.tenant_id=NEW.tenant AND lower(u.email)=lower(NEW.actor) AND u.active=1
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_ACTOR_NOT_ACTIVE') END;

  SELECT CASE WHEN NEW.source_kind='health_snapshot' AND NOT EXISTS(
    SELECT 1 FROM crm_customer_success_health_snapshots h
    WHERE h.tenant=NEW.tenant AND h.id=NEW.source_id
      AND h.account_id=NEW.account_id AND h.plan_id=NEW.plan_id AND h.status='complete'
      AND h.version=NEW.source_version
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH') END;

  SELECT CASE WHEN NEW.source_kind='customer_review' AND NOT EXISTS(
    SELECT 1 FROM crm_customer_success_review_versions r
    WHERE r.tenant=NEW.tenant AND r.kind='customer_review' AND r.id=NEW.source_id
      AND r.account_id=NEW.account_id AND r.version=NEW.source_version
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH') END;

  SELECT CASE WHEN NEW.source_kind='risk_evaluation' AND (
    instr(NEW.source_id,':')<=1
    OR instr(substr(NEW.source_id,instr(NEW.source_id,':')+1),':')>0
    OR NOT EXISTS(
      SELECT 1 FROM crm_customer_success_risk_evaluations e
      WHERE e.tenant=NEW.tenant
        AND e.playbook_id=substr(NEW.source_id,1,instr(NEW.source_id,':')-1)
        AND e.playbook_version=NEW.source_version
        AND e.snapshot_id=substr(NEW.source_id,instr(NEW.source_id,':')+1)
        AND e.account_id=NEW.account_id
    )
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_SOURCE_CONTEXT_MISMATCH') END;

  SELECT CASE WHEN NEW.supersedes_record_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records previous
    WHERE previous.tenant=NEW.tenant AND previous.id=NEW.supersedes_record_id
      AND previous.plan_id=NEW.plan_id AND previous.account_id=NEW.account_id
      AND previous.opportunity_kind=NEW.opportunity_kind
      AND json_type(previous.state,'$.commercial_period') IS NULL
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_SCOPE_MISMATCH') END;
  SELECT CASE WHEN NEW.supersedes_record_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records child
    WHERE child.tenant=NEW.tenant AND child.supersedes_record_id=NEW.supersedes_record_id
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_ALREADY_SUPERSEDED') END;

  SELECT CASE WHEN NEW.linked_deal_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records linked
    WHERE linked.tenant=NEW.tenant AND linked.linked_deal_id=NEW.linked_deal_id
      AND linked.id IS NOT NEW.supersedes_record_id
      AND NOT EXISTS(
        SELECT 1 FROM crm_customer_success_renewal_records child
        WHERE child.tenant=linked.tenant AND child.supersedes_record_id=linked.id
      )
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_CONFLICT') END;

  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_renewal_record_update_guard
BEFORE UPDATE ON crm_customer_success_renewal_records BEGIN
  SELECT CASE WHEN
    NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id OR NEW.plan_id IS NOT OLD.plan_id OR
    NEW.account_id IS NOT OLD.account_id OR
    ((NEW.account_version IS NOT OLD.account_version OR NEW.plan_version IS NOT OLD.plan_version)
      AND (json_type(OLD.state,'$.commercial_period') IS NOT 'object'
        OR NEW.account_version<OLD.account_version OR NEW.plan_version<OLD.plan_version)) OR
    NEW.opportunity_kind IS NOT OLD.opportunity_kind OR
    NEW.source_kind IS NOT OLD.source_kind OR NEW.source_id IS NOT OLD.source_id OR
    NEW.source_version IS NOT OLD.source_version OR
    NEW.period_start_epoch_day IS NOT OLD.period_start_epoch_day OR
    NEW.period_end_epoch_day IS NOT OLD.period_end_epoch_day OR
    NEW.created_at IS NOT OLD.created_at OR
    NEW.supersedes_record_id IS NOT OLD.supersedes_record_id OR
    (OLD.linked_deal_id IS NOT NULL AND (
      NEW.linked_deal_id IS NOT OLD.linked_deal_id OR
      NEW.linked_deal_version IS NOT OLD.linked_deal_version OR
      NEW.linked_deal_status_snapshot IS NOT OLD.linked_deal_status_snapshot OR
      NEW.linked_deal_updated_at IS NOT OLD.linked_deal_updated_at
    )) OR
    (OLD.linked_deal_id IS NULL AND NEW.linked_deal_id IS NULL AND (
      NEW.linked_deal_version IS NOT OLD.linked_deal_version OR
      NEW.linked_deal_status_snapshot IS NOT OLD.linked_deal_status_snapshot OR
      NEW.linked_deal_updated_at IS NOT OLD.linked_deal_updated_at
    ))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_IDENTITY_IMMUTABLE') END;

  SELECT CASE WHEN NEW.version<>OLD.version+1 OR NEW.updated_at<=OLD.updated_at
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.idem_key=OLD.idem_key
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_NEW_IDEMPOTENCY_KEY_REQUIRED') END;
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records child
    WHERE child.tenant=OLD.tenant AND child.supersedes_record_id=OLD.id
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_SUPERSEDED') END;
  SELECT CASE WHEN OLD.linked_deal_id IS NULL AND NEW.linked_deal_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records linked
    WHERE linked.tenant=NEW.tenant AND linked.linked_deal_id=NEW.linked_deal_id
      AND linked.id<>NEW.id
      AND NOT EXISTS(
        SELECT 1 FROM crm_customer_success_renewal_records child
        WHERE child.tenant=linked.tenant AND child.supersedes_record_id=linked.id
      )
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_CONFLICT') END;
  SELECT CASE WHEN OLD.decision IN
    ('no_go','renewed','not_renewing','expanded','not_expanded','churned','retained')
    THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_DECISION_FINAL') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_customer_success_plans p
    WHERE p.tenant=NEW.tenant AND p.id=NEW.plan_id
      AND p.account_id=NEW.account_id AND p.account_version=NEW.account_version
      AND p.version=NEW.plan_version AND p.status='active'
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_PLAN_CONTEXT_STALE') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_users u
    WHERE u.tenant_id=NEW.tenant AND lower(u.email)=lower(NEW.owner_identity) AND u.active=1
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_OWNER_NOT_ACTIVE') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_users u
    WHERE u.tenant_id=NEW.tenant AND lower(u.email)=lower(NEW.actor) AND u.active=1
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_ACTOR_NOT_ACTIVE') END;

  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_renewal_record_no_delete
BEFORE DELETE ON crm_customer_success_renewal_records BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_IMMUTABLE');
END;

CREATE TRIGGER crm_customer_success_renewal_version_insert_guard
BEFORE INSERT ON crm_customer_success_renewal_versions BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_records r
    WHERE r.tenant=NEW.tenant AND r.id=NEW.record_id AND r.version=NEW.version
      AND r.state=NEW.state AND r.idem_key=NEW.idem_key AND r.idem_digest=NEW.idem_digest
      AND r.request_id=NEW.request_id AND r.actor=NEW.actor
      AND NEW.occurred_at=CASE WHEN NEW.version=1 THEN r.created_at ELSE r.updated_at END
      AND NEW.action=CASE WHEN NEW.version=1 THEN 'create' ELSE 'update' END
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_VERSION_RECEIPT_MISMATCH') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts
    WHERE tenant=NEW.tenant AND key=NEW.idem_key)
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_renewal_version_no_update
BEFORE UPDATE ON crm_customer_success_renewal_versions BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_HISTORY_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_renewal_version_no_delete
BEFORE DELETE ON crm_customer_success_renewal_versions BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_HISTORY_IMMUTABLE');
END;

CREATE TRIGGER crm_customer_success_renewal_receipt_insert_guard
BEFORE INSERT ON crm_customer_success_renewal_receipts BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_customer_success_renewal_versions v
    WHERE v.tenant=NEW.tenant AND v.record_id=NEW.resource_id
      AND v.version=NEW.version AND v.state=NEW.state
      AND v.request_id=NEW.original_request_id
  ) THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_RECEIPT_MISMATCH') END;
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_customer_success_receipts
    WHERE tenant=NEW.tenant AND key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_review_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_risk_requests
    WHERE tenant=NEW.tenant AND idem_key=NEW.key)
  OR EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions
    WHERE tenant=NEW.tenant AND idem_key=NEW.key
      AND NOT (record_id=NEW.resource_id AND version=NEW.version))
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT') END;
END;

CREATE TRIGGER crm_customer_success_renewal_receipt_no_update
BEFORE UPDATE ON crm_customer_success_renewal_receipts BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_customer_success_renewal_receipt_no_delete
BEFORE DELETE ON crm_customer_success_renewal_receipts BEGIN
  SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_RECEIPT_IMMUTABLE');
END;

CREATE TRIGGER crm_customer_success_renewal_record_create_history
AFTER INSERT ON crm_customer_success_renewal_records BEGIN
  INSERT INTO crm_customer_success_renewal_versions(
    tenant,record_id,version,action,state,actor,request_id,occurred_at,idem_key,idem_digest
  ) VALUES(NEW.tenant,NEW.id,NEW.version,'create',NEW.state,NEW.actor,NEW.request_id,
    NEW.created_at,NEW.idem_key,NEW.idem_digest);
  INSERT INTO crm_customer_success_renewal_receipts(
    tenant,key,digest,resource_kind,resource_id,version,state,original_request_id,created_at,actor
  ) VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'renewal_coordination',NEW.id,NEW.version,
    NEW.state,NEW.request_id,NEW.created_at,NEW.actor);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.renewal.create',
    NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_customer_success_renewal_record_update_history
AFTER UPDATE ON crm_customer_success_renewal_records BEGIN
  INSERT INTO crm_customer_success_renewal_versions(
    tenant,record_id,version,action,state,actor,request_id,occurred_at,idem_key,idem_digest
  ) VALUES(NEW.tenant,NEW.id,NEW.version,'update',NEW.state,NEW.actor,NEW.request_id,
    NEW.updated_at,NEW.idem_key,NEW.idem_digest);
  INSERT INTO crm_customer_success_renewal_receipts(
    tenant,key,digest,resource_kind,resource_id,version,state,original_request_id,created_at,actor
  ) VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'renewal_coordination',NEW.id,NEW.version,
    NEW.state,NEW.request_id,NEW.updated_at,NEW.actor);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_success.renewal.update',
    NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- W6.3: one coordination per exact commercial period and kind.
-- Existing manual signals and immutable history remain unchanged.
CREATE UNIQUE INDEX idx_cs_renewal_commercial_period
ON crm_customer_success_renewal_records (
  tenant,
  json_extract(state,'$.commercial_period.subscription_id'),
  json_extract(state,'$.commercial_period.start_unix_nanos'),
  json_extract(state,'$.commercial_period.end_unix_nanos'),
  opportunity_kind
)
WHERE json_type(state,'$.commercial_period')='object';

CREATE TRIGGER crm_cs_renewal_commercial_period_insert_guard
BEFORE INSERT ON crm_customer_success_renewal_records
WHEN json_type(NEW.state,'$.commercial_period') IS NOT NULL
BEGIN
  SELECT CASE WHEN
    json_type(NEW.state,'$.commercial_period') IS NOT 'object'
    OR json_type(NEW.state,'$.commercial_period.subscription_id') IS NOT 'text'
    OR length(trim(json_extract(NEW.state,'$.commercial_period.subscription_id')))=0
    OR json_type(NEW.state,'$.commercial_period.contract_id') IS NOT 'text'
    OR length(trim(json_extract(NEW.state,'$.commercial_period.contract_id')))=0
    OR json_type(NEW.state,'$.commercial_period.subscription_version') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.subscription_version')<=0
    OR json_type(NEW.state,'$.commercial_period.contract_version') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.contract_version')<=0
    OR json_type(NEW.state,'$.commercial_period.contract_revision') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.contract_revision')<=0
    OR json_type(NEW.state,'$.commercial_period.line_index') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.line_index') NOT BETWEEN 0 AND 4294967295
    OR json_type(NEW.state,'$.commercial_period.start_unix_nanos') IS NOT 'integer'
    OR json_type(NEW.state,'$.commercial_period.end_unix_nanos') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.start_unix_nanos')<=0
    OR json_extract(NEW.state,'$.commercial_period.end_unix_nanos')
       <=json_extract(NEW.state,'$.commercial_period.start_unix_nanos')
    OR json_extract(NEW.state,'$.commercial_period.start_unix_nanos')/86400000000000
       IS NOT NEW.period_start_epoch_day
    OR json_extract(NEW.state,'$.commercial_period.end_unix_nanos')/86400000000000
       IS NOT NEW.period_end_epoch_day
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_INVALID') END;
END;

CREATE TRIGGER crm_cs_renewal_commercial_period_update_guard
BEFORE UPDATE ON crm_customer_success_renewal_records
WHEN json_extract(NEW.state,'$.commercial_period')
  IS NOT json_extract(OLD.state,'$.commercial_period')
BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_IMMUTABLE'); END;
