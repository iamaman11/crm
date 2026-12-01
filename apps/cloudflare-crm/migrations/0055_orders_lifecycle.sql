-- Orders is the sole owner of order state. Quote data is captured as an
-- immutable typed snapshot; Sales Quote history is never modified.
CREATE TABLE crm_order_records (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  status TEXT NOT NULL CHECK(status IN (
    'confirmed','fulfillment_pending','fulfilled','cancellation_pending','cancelled'
  )),
  quote_id TEXT NOT NULL,
  quote_revision INTEGER NOT NULL CHECK(quote_revision > 0),
  account_id TEXT,
  quote_snapshot TEXT NOT NULL CHECK(json_valid(quote_snapshot) AND json_type(quote_snapshot)='object'),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos > 0),
  updated_at_unix_nanos INTEGER NOT NULL CHECK(updated_at_unix_nanos >= created_at_unix_nanos),
  PRIMARY KEY(tenant,order_id),
  UNIQUE(tenant,quote_id,quote_revision)
);
CREATE TABLE crm_order_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  action TEXT NOT NULL CHECK(action IN (
    'create','change','fulfillment_requested','fulfillment_outcome',
    'cancellation_requested','cancellation_outcome'
  )),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at_unix_nanos INTEGER NOT NULL CHECK(occurred_at_unix_nanos > 0),
  quote_id TEXT NOT NULL,
  quote_revision INTEGER NOT NULL CHECK(quote_revision > 0),
  account_id TEXT,
  quote_snapshot TEXT NOT NULL CHECK(json_valid(quote_snapshot) AND json_type(quote_snapshot)='object'),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  idempotency_digest TEXT NOT NULL CHECK(length(idempotency_digest)=64),
  PRIMARY KEY(tenant,order_id,version),
  UNIQUE(tenant,idempotency_key)
);
CREATE INDEX idx_crm_order_events_history ON crm_order_events(tenant,order_id,version);
CREATE INDEX idx_crm_order_records_status ON crm_order_records(tenant,status,order_id);
CREATE TRIGGER crm_order_record_insert_guard BEFORE INSERT ON crm_order_records
WHEN NOT EXISTS(
  SELECT 1 FROM crm_order_events e
   WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id AND e.version=NEW.version
     AND json_extract(e.snapshot,'$.status')=NEW.status
     AND e.quote_id=NEW.quote_id AND e.quote_revision=NEW.quote_revision
     AND e.account_id IS NEW.account_id AND e.quote_snapshot=NEW.quote_snapshot
     AND e.snapshot=NEW.snapshot
) BEGIN
  SELECT RAISE(ABORT,'ORDERS_RECORD_INSERT_REQUIRES_EVENT');
END;
CREATE TRIGGER crm_order_event_guard BEFORE INSERT ON crm_order_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((
    SELECT MAX(version)+1 FROM crm_order_events
    WHERE tenant=NEW.tenant AND order_id=NEW.order_id
  ),1) THEN RAISE(ABORT,'ORDERS_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.version=1 AND (
    NEW.action<>'create'
    OR json_extract(NEW.snapshot,'$.status')<>'confirmed'
    OR json_extract(NEW.snapshot,'$.version')<>1
    OR json_extract(NEW.snapshot,'$.order_id')<>NEW.order_id
    OR json_extract(NEW.snapshot,'$.account_id') IS NOT NEW.account_id
    OR json_extract(NEW.snapshot,'$.quote.status')<>'accepted'
    OR json_extract(NEW.snapshot,'$.quote.quote.quote_id')<>NEW.quote_id
    OR json_extract(NEW.snapshot,'$.quote.quote.revision')<>NEW.quote_revision
  ) THEN RAISE(ABORT,'ORDERS_ACCEPTED_QUOTE_REQUIRED') END;
  SELECT CASE WHEN NEW.version>1 AND NOT EXISTS (
    SELECT 1 FROM crm_order_events previous
    WHERE previous.tenant=NEW.tenant AND previous.order_id=NEW.order_id
      AND previous.version=NEW.version-1
      AND previous.quote_id=NEW.quote_id
      AND previous.quote_revision=NEW.quote_revision
      AND previous.account_id IS NEW.account_id
      AND previous.quote_snapshot=NEW.quote_snapshot
      AND NEW.occurred_at_unix_nanos>=previous.occurred_at_unix_nanos
  ) THEN RAISE(ABORT,'ORDERS_EVENT_SEQUENCE_CONFLICT') END;
END;
CREATE TRIGGER crm_order_event_immutable_update BEFORE UPDATE ON crm_order_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_event_immutable_delete BEFORE DELETE ON crm_order_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_record_insert AFTER INSERT ON crm_order_events BEGIN
  INSERT INTO crm_order_records(
    tenant,order_id,version,status,quote_id,quote_revision,account_id,quote_snapshot,snapshot,
    created_at_unix_nanos,updated_at_unix_nanos
  ) VALUES(
    NEW.tenant,NEW.order_id,NEW.version,json_extract(NEW.snapshot,'$.status'),
    NEW.quote_id,NEW.quote_revision,NEW.account_id,NEW.quote_snapshot,NEW.snapshot,
    json_extract(NEW.snapshot,'$.created_at_unix_nanos'),
    json_extract(NEW.snapshot,'$.updated_at_unix_nanos')
  )
  ON CONFLICT(tenant,order_id) DO UPDATE SET
    version=excluded.version,status=excluded.status,snapshot=excluded.snapshot,
    updated_at_unix_nanos=excluded.updated_at_unix_nanos
  WHERE excluded.version=crm_order_records.version+1;
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'orders.'||NEW.action,NEW.order_id,
    datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_order_record_guard BEFORE UPDATE ON crm_order_records BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.order_id IS NOT OLD.order_id
    OR NEW.quote_id IS NOT OLD.quote_id OR NEW.quote_revision IS NOT OLD.quote_revision
    OR NEW.account_id IS NOT OLD.account_id
    OR NEW.quote_snapshot IS NOT OLD.quote_snapshot
    OR NEW.version<>OLD.version+1
    OR NOT EXISTS(SELECT 1 FROM crm_order_events e
      WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id AND e.version=NEW.version
        AND e.snapshot=NEW.snapshot)
    THEN RAISE(ABORT,'ORDERS_RECORD_UPDATE_REQUIRES_EVENT') END;
END;
CREATE TRIGGER crm_order_record_immutable_delete BEFORE DELETE ON crm_order_records BEGIN
  SELECT RAISE(ABORT,'ORDERS_RECORD_RETAINED');
END;

CREATE TABLE crm_order_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_order_receipt_insert_guard BEFORE INSERT ON crm_order_receipts
WHEN NOT EXISTS(
  SELECT 1 FROM crm_order_events e
   WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id AND e.version=NEW.version
     AND e.idempotency_key=NEW.key AND e.idempotency_digest=NEW.digest
     AND e.snapshot=NEW.state AND e.request_id=NEW.request_id
) BEGIN
  SELECT RAISE(ABORT,'ORDERS_RECEIPT_INSERT_REQUIRES_EVENT');
END;
CREATE TRIGGER crm_order_receipt_create AFTER INSERT ON crm_order_events BEGIN
  INSERT INTO crm_order_receipts(tenant,key,order_id,version,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idempotency_key,NEW.order_id,NEW.version,NEW.idempotency_digest,
    NEW.snapshot,NEW.request_id,NEW.request_id,datetime('now'));
END;
CREATE TRIGGER crm_order_receipt_immutable_update BEFORE UPDATE ON crm_order_receipts BEGIN
  SELECT RAISE(ABORT,'ORDERS_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_receipt_immutable_delete BEFORE DELETE ON crm_order_receipts BEGIN
  SELECT RAISE(ABORT,'ORDERS_RECEIPT_RETAINED');
END;
