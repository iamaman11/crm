-- Original Contracts owner. Plans and subscription events are immutable.
-- Application commands use an INSERT ... SELECT CAS; triggers additionally
-- fence the observed Contract head and bind every event to its exact receipt.
-- No cross-owner SQL, scheduled billing or implicit entitlement grant.
CREATE TABLE crm_subscription_plan_revisions (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  plan_id TEXT NOT NULL CHECK(length(trim(plan_id))>0),
  version INTEGER NOT NULL CHECK(version>0),
  catalog_item_id TEXT NOT NULL,
  catalog_item_version_id TEXT NOT NULL,
  price_book_version_id TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at INTEGER NOT NULL CHECK(occurred_at>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  idempotency_digest TEXT NOT NULL CHECK(length(idempotency_digest)=64),
  PRIMARY KEY(tenant,plan_id,version),
  UNIQUE(tenant,idempotency_key)
);
CREATE TABLE crm_subscription_plan_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(json_valid(state)),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,key),
  FOREIGN KEY(tenant,plan_id,version) REFERENCES crm_subscription_plan_revisions(tenant,plan_id,version)
);
CREATE TRIGGER crm_subscription_plan_guard BEFORE INSERT ON crm_subscription_plan_revisions BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_subscription_plan_revisions
    WHERE tenant=NEW.tenant AND plan_id=NEW.plan_id),1)
    THEN RAISE(ABORT,'SUBSCRIPTION_PLAN_VERSION_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.snapshot,'$.plan_id') IS NOT NEW.plan_id
    OR json_extract(NEW.snapshot,'$.version') IS NOT NEW.version
    OR json_extract(NEW.snapshot,'$.catalog_item_id') IS NOT NEW.catalog_item_id
    OR json_extract(NEW.snapshot,'$.catalog_item_version_id') IS NOT NEW.catalog_item_version_id
    OR json_extract(NEW.snapshot,'$.price_book_version_id') IS NOT NEW.price_book_version_id
    OR json_type(NEW.snapshot,'$.grants') IS NOT 'array'
    OR json_array_length(NEW.snapshot,'$.grants') NOT BETWEEN 1 AND 100
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.grants') g
      WHERE json_type(g.value,'$.code') IS NOT 'text'
        OR length(trim(json_extract(g.value,'$.code')))=0
        OR json_type(g.value,'$.unit') IS NOT 'text'
        OR length(trim(json_extract(g.value,'$.unit')))=0
        OR json_type(g.value,'$.limit') IS NOT 'integer'
        OR json_extract(g.value,'$.limit')<=0)
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.grants') g
      GROUP BY json_extract(g.value,'$.code') HAVING COUNT(*)>1)
    THEN RAISE(ABORT,'SUBSCRIPTION_PLAN_SNAPSHOT_INVALID') END;
END;
CREATE TRIGGER crm_subscription_plan_receipt_guard BEFORE INSERT ON crm_subscription_plan_receipts
WHEN NOT EXISTS(SELECT 1 FROM crm_subscription_plan_revisions p
  WHERE p.tenant=NEW.tenant AND p.plan_id=NEW.plan_id AND p.version=NEW.version
    AND p.snapshot=NEW.state AND p.idempotency_key=NEW.key
    AND p.idempotency_digest=NEW.digest AND p.request_id=NEW.original_request_id)
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_PLAN_RECEIPT_REQUIRES_EVENT'); END;
CREATE TRIGGER crm_subscription_plan_commit AFTER INSERT ON crm_subscription_plan_revisions BEGIN
  INSERT INTO crm_subscription_plan_receipts(tenant,key,plan_id,version,digest,state,original_request_id)
  VALUES(NEW.tenant,NEW.idempotency_key,NEW.plan_id,NEW.version,NEW.idempotency_digest,NEW.snapshot,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'subscriptions.plan.publish',NEW.plan_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_subscription_plan_immutable_update BEFORE UPDATE ON crm_subscription_plan_revisions
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_PLAN_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_plan_immutable_delete BEFORE DELETE ON crm_subscription_plan_revisions
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_PLAN_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_plan_receipt_immutable_update BEFORE UPDATE ON crm_subscription_plan_receipts
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_PLAN_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_plan_receipt_immutable_delete BEFORE DELETE ON crm_subscription_plan_receipts
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_PLAN_RECEIPT_IMMUTABLE'); END;

CREATE TABLE crm_subscription_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  subscription_id TEXT NOT NULL CHECK(length(trim(subscription_id))>0),
  version INTEGER NOT NULL CHECK(version>0),
  contract_id TEXT NOT NULL,
  contract_version INTEGER NOT NULL CHECK(contract_version>0),
  observed_contract_version INTEGER NOT NULL CHECK(observed_contract_version>=contract_version),
  account_id TEXT NOT NULL,
  line_index INTEGER NOT NULL CHECK(line_index>=0),
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL CHECK(plan_version>0),
  period_start INTEGER NOT NULL CHECK(period_start>0),
  period_end INTEGER NOT NULL CHECK(period_end>period_start),
  action TEXT NOT NULL CHECK(action IN ('create','activate','suspend','resume','terminate','change_plan','renew_period','record_usage')),
  usage_code TEXT,
  usage_unit TEXT,
  usage_amount INTEGER,
  usage_reference TEXT,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at INTEGER NOT NULL CHECK(occurred_at>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  idempotency_digest TEXT NOT NULL CHECK(length(idempotency_digest)=64),
  PRIMARY KEY(tenant,subscription_id,version),
  UNIQUE(tenant,idempotency_key),
  FOREIGN KEY(tenant,contract_id,contract_version) REFERENCES crm_contract_events(tenant,contract_id,version),
  FOREIGN KEY(tenant,contract_id,observed_contract_version) REFERENCES crm_contract_events(tenant,contract_id,version),
  FOREIGN KEY(tenant,plan_id,plan_version) REFERENCES crm_subscription_plan_revisions(tenant,plan_id,version),
  CHECK((action='record_usage' AND usage_code IS NOT NULL AND length(trim(usage_code))>0
      AND usage_unit IS NOT NULL AND length(trim(usage_unit))>0
      AND usage_amount IS NOT NULL AND usage_amount>0
      AND usage_reference IS NOT NULL AND length(trim(usage_reference))>0)
    OR (action<>'record_usage' AND usage_code IS NULL AND usage_unit IS NULL
      AND usage_amount IS NULL AND usage_reference IS NULL))
);
-- One permanent subscription lineage per contracted source line. A new
-- period is an event, never a second subscription that resets consumption.
CREATE UNIQUE INDEX idx_crm_subscription_lineage
  ON crm_subscription_events(tenant,contract_id,line_index) WHERE version=1;
CREATE UNIQUE INDEX idx_crm_subscription_usage_reference
  ON crm_subscription_events(tenant,subscription_id,usage_code,usage_reference) WHERE action='record_usage';
CREATE INDEX idx_crm_subscription_account ON crm_subscription_events(tenant,account_id,subscription_id,version);
CREATE INDEX idx_crm_subscription_contract ON crm_subscription_events(tenant,contract_id,subscription_id,version);
CREATE TABLE crm_subscription_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(json_valid(state)),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,key),
  FOREIGN KEY(tenant,subscription_id,version) REFERENCES crm_subscription_events(tenant,subscription_id,version)
);
CREATE TRIGGER crm_subscription_event_guard BEFORE INSERT ON crm_subscription_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_subscription_events
    WHERE tenant=NEW.tenant AND subscription_id=NEW.subscription_id),1)
    THEN RAISE(ABORT,'SUBSCRIPTION_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.observed_contract_version IS NOT (SELECT MAX(version) FROM crm_contract_events
    WHERE tenant=NEW.tenant AND contract_id=NEW.contract_id)
    THEN RAISE(ABORT,'SUBSCRIPTION_CONTRACT_VERSION_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.snapshot,'$.subscription_id') IS NOT NEW.subscription_id
    OR json_extract(NEW.snapshot,'$.version') IS NOT NEW.version
    OR json_extract(NEW.snapshot,'$.source.contract_id') IS NOT NEW.contract_id
    OR json_extract(NEW.snapshot,'$.source.contract_version') IS NOT NEW.contract_version
    OR json_extract(NEW.snapshot,'$.source.account_id') IS NOT NEW.account_id
    OR json_extract(NEW.snapshot,'$.source.line_index') IS NOT NEW.line_index
    OR json_extract(NEW.snapshot,'$.plan.plan_id') IS NOT NEW.plan_id
    OR json_extract(NEW.snapshot,'$.plan.version') IS NOT NEW.plan_version
    OR json_extract(NEW.snapshot,'$.period.start') IS NOT NEW.period_start
    OR json_extract(NEW.snapshot,'$.period.end') IS NOT NEW.period_end
    OR json_extract(NEW.snapshot,'$.updated_at') IS NOT NEW.occurred_at
    OR json_type(NEW.snapshot,'$.balances') IS NOT 'object'
    OR json_extract(NEW.snapshot,'$.state') NOT IN ('draft','active','suspended','terminated')
    OR NOT EXISTS(SELECT 1 FROM crm_contract_events c WHERE c.tenant=NEW.tenant
      AND c.contract_id=NEW.contract_id AND c.version=NEW.contract_version AND c.account_id=NEW.account_id
      AND json_extract(NEW.snapshot,'$.source.order_id')=c.order_id
      AND json_extract(NEW.snapshot,'$.source.order_version')=c.order_version
      AND json_extract(NEW.snapshot,'$.source.quote_id')=c.quote_id
      AND json_extract(NEW.snapshot,'$.source.quote_revision')=c.quote_revision)
    OR NOT EXISTS(SELECT 1 FROM crm_subscription_plan_revisions p WHERE p.tenant=NEW.tenant
      AND p.plan_id=NEW.plan_id AND p.version=NEW.plan_version
      AND json(p.snapshot)=json(json_extract(NEW.snapshot,'$.plan'))
      AND p.catalog_item_id=json_extract(NEW.snapshot,'$.source.catalog_item_id')
      AND p.catalog_item_version_id=json_extract(NEW.snapshot,'$.source.catalog_item_version_id')
      AND p.price_book_version_id=json_extract(NEW.snapshot,'$.source.price_book_version_id'))
    THEN RAISE(ABORT,'SUBSCRIPTION_SNAPSHOT_INVALID') END;
  SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'create'
    OR json_extract(NEW.snapshot,'$.state') IS NOT 'draft'
    OR json_extract(NEW.snapshot,'$.created_at') IS NOT NEW.occurred_at
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.balances')))
    THEN RAISE(ABORT,'SUBSCRIPTION_CREATE_INVALID') END;
  SELECT CASE WHEN NEW.version>1 AND (NEW.action='create' OR NOT EXISTS(
    SELECT 1 FROM crm_subscription_events p WHERE p.tenant=NEW.tenant
      AND p.subscription_id=NEW.subscription_id AND p.version=NEW.version-1
      AND p.contract_id=NEW.contract_id AND p.account_id=NEW.account_id AND p.line_index=NEW.line_index
      AND json_extract(p.snapshot,'$.created_at')=json_extract(NEW.snapshot,'$.created_at')
      AND NEW.occurred_at>=p.occurred_at
      AND json_extract(p.snapshot,'$.state')<>'terminated'
      AND (CASE NEW.action
        WHEN 'activate' THEN json_extract(p.snapshot,'$.state')='draft' AND json_extract(NEW.snapshot,'$.state')='active'
        WHEN 'suspend' THEN json_extract(p.snapshot,'$.state')='active' AND json_extract(NEW.snapshot,'$.state')='suspended'
        WHEN 'resume' THEN json_extract(p.snapshot,'$.state')='suspended' AND json_extract(NEW.snapshot,'$.state')='active'
        WHEN 'terminate' THEN json_extract(NEW.snapshot,'$.state')='terminated'
        ELSE json_extract(p.snapshot,'$.state')=json_extract(NEW.snapshot,'$.state')
      END)
      AND (NEW.action IN ('change_plan','renew_period') OR
        (p.plan_id=NEW.plan_id AND p.plan_version=NEW.plan_version
          AND json_extract(p.snapshot,'$.source')=json_extract(NEW.snapshot,'$.source')))
      AND (CASE WHEN NEW.action='renew_period' THEN
        NEW.period_start>=p.period_end AND NEW.occurred_at>=p.period_end
        AND NOT EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.balances'))
        ELSE p.period_start=NEW.period_start AND p.period_end=NEW.period_end END)
      AND (NEW.action IN ('record_usage','renew_period')
        OR json_extract(p.snapshot,'$.balances')=json_extract(NEW.snapshot,'$.balances'))
  )) THEN RAISE(ABORT,'SUBSCRIPTION_EVENT_SEQUENCE_CONFLICT') END;
  -- The owner validates effective terms; independently reject a malformed
  -- usage snapshot that overdraws, changes another balance or resets usage.
  SELECT CASE WHEN NEW.action='record_usage' AND NOT EXISTS(
    SELECT 1 FROM crm_subscription_events p
    JOIN json_each(NEW.snapshot,'$.plan.grants') g ON json_extract(g.value,'$.code')=NEW.usage_code
    JOIN json_each(NEW.snapshot,'$.balances') b ON b.key=NEW.usage_code
    WHERE p.tenant=NEW.tenant AND p.subscription_id=NEW.subscription_id AND p.version=NEW.version-1
      AND json_extract(p.snapshot,'$.state')='active'
      AND NEW.occurred_at>=NEW.period_start AND NEW.occurred_at<NEW.period_end
      AND json_extract(g.value,'$.unit')=NEW.usage_unit
      AND json_extract(b.value,'$.unit')=NEW.usage_unit
      AND json_type(b.value,'$.used')='integer'
      AND json_extract(b.value,'$.used')=NEW.usage_amount+COALESCE((
        SELECT json_extract(old.value,'$.used') FROM json_each(p.snapshot,'$.balances') old WHERE old.key=NEW.usage_code),0)
      AND json_extract(b.value,'$.used')<=json_extract(g.value,'$.limit')
      AND NOT EXISTS(SELECT 1 FROM json_each(p.snapshot,'$.balances') old
        WHERE old.key<>NEW.usage_code AND NOT EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.balances') fresh
          WHERE fresh.key=old.key AND fresh.value=old.value))
      AND NOT EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.balances') fresh
        WHERE fresh.key<>NEW.usage_code AND NOT EXISTS(SELECT 1 FROM json_each(p.snapshot,'$.balances') old
          WHERE old.key=fresh.key AND old.value=fresh.value))
  ) THEN RAISE(ABORT,'SUBSCRIPTION_USAGE_INVALID') END;
END;
CREATE TRIGGER crm_subscription_receipt_guard BEFORE INSERT ON crm_subscription_receipts
WHEN NOT EXISTS(SELECT 1 FROM crm_subscription_events e
  WHERE e.tenant=NEW.tenant AND e.subscription_id=NEW.subscription_id AND e.version=NEW.version
    AND e.snapshot=NEW.state AND e.idempotency_key=NEW.key
    AND e.idempotency_digest=NEW.digest AND e.request_id=NEW.original_request_id)
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_RECEIPT_REQUIRES_EVENT'); END;
CREATE TRIGGER crm_subscription_event_commit AFTER INSERT ON crm_subscription_events BEGIN
  INSERT INTO crm_subscription_receipts(tenant,key,subscription_id,version,digest,state,original_request_id)
  VALUES(NEW.tenant,NEW.idempotency_key,NEW.subscription_id,NEW.version,NEW.idempotency_digest,NEW.snapshot,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'subscriptions.'||NEW.action,NEW.subscription_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_subscription_event_immutable_update BEFORE UPDATE ON crm_subscription_events
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_event_immutable_delete BEFORE DELETE ON crm_subscription_events
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_receipt_immutable_update BEFORE UPDATE ON crm_subscription_receipts
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_subscription_receipt_immutable_delete BEFORE DELETE ON crm_subscription_receipts
BEGIN SELECT RAISE(ABORT,'SUBSCRIPTION_RECEIPT_IMMUTABLE'); END;
