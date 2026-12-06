-- Order-owned operator evidence. Existing Orders, quote snapshots and receipts
-- are untouched. Each event is also its immutable receipt and contains the
-- exact constant-size projection at commit. Each evidence event is stored
-- exactly once; historical receipt pages are reconstructed by version.
-- Source identities are never recycled.
CREATE TABLE crm_order_settlement_events (
  tenant TEXT NOT NULL,
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>=2),
  order_version INTEGER NOT NULL CHECK(order_version>0),
  action TEXT NOT NULL CHECK(action IN ('record','review','correct','void')),
  source TEXT NOT NULL CHECK(source IN ('bank_statement','erp_export','other_external_record')),
  source_reference TEXT NOT NULL CHECK(length(trim(source_reference)) BETWEEN 1 AND 500),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  event TEXT NOT NULL CHECK(json_valid(event) AND json_type(event)='object'),
  PRIMARY KEY(tenant,order_id,version),
  UNIQUE(tenant,idempotency_key),
  FOREIGN KEY(tenant,order_id) REFERENCES crm_order_records(tenant,order_id)
);
CREATE UNIQUE INDEX crm_order_settlement_source_identity
  ON crm_order_settlement_events(tenant,source,source_reference)
  WHERE action='record';
CREATE INDEX crm_order_settlement_reference_history
  ON crm_order_settlement_events(tenant,order_id,source,source_reference,version);
CREATE TRIGGER crm_order_settlement_insert_guard
BEFORE INSERT ON crm_order_settlement_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((
    SELECT MAX(version)+1 FROM crm_order_settlement_events
      WHERE tenant=NEW.tenant AND order_id=NEW.order_id
  ),2) OR NOT EXISTS(
    SELECT 1 FROM crm_order_records
      WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND version=NEW.order_version
  ) THEN RAISE(ABORT,'ORDERS_SETTLEMENT_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.action<>'record' AND NOT EXISTS(
    SELECT 1 FROM crm_order_settlement_events e
      WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id
        AND e.source=NEW.source AND e.source_reference=NEW.source_reference
        AND e.action='record'
  ) THEN RAISE(ABORT,'ORDERS_SETTLEMENT_REFERENCE_MISSING') END;
  SELECT CASE WHEN (
    SELECT e.action FROM crm_order_settlement_events e
      WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id
        AND e.source=NEW.source AND e.source_reference=NEW.source_reference
      ORDER BY e.version DESC LIMIT 1
  )='void' THEN RAISE(ABORT,'ORDERS_SETTLEMENT_REFERENCE_VOID') END;
  SELECT CASE WHEN NEW.version>2 AND NOT EXISTS(
    SELECT 1 FROM crm_order_settlement_events e
      WHERE e.tenant=NEW.tenant AND e.order_id=NEW.order_id
        AND e.version=NEW.version-1
        AND json_extract(e.state,'$.order_total_minor')=json_extract(NEW.state,'$.order_total_minor')
        AND json_extract(e.state,'$.currency_code')=json_extract(NEW.state,'$.currency_code')
        AND json_extract(e.state,'$.currency_precision')=json_extract(NEW.state,'$.currency_precision')
        AND json_extract(e.event,'$.recorded_at_unix_nanos')<=json_extract(NEW.event,'$.recorded_at_unix_nanos')
  ) THEN RAISE(ABORT,'ORDERS_SETTLEMENT_HISTORY_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_order_records o WHERE o.tenant=NEW.tenant AND o.order_id=NEW.order_id
      AND CAST(json_extract(o.quote_snapshot,'$.quote.calculation.net_minor') AS INTEGER)=
        json_extract(NEW.state,'$.order_total_minor')
      AND json_extract(o.quote_snapshot,'$.quote.calculation.currency_code')=
        json_extract(NEW.state,'$.currency_code')
      AND json_extract(o.quote_snapshot,'$.quote.calculation.currency_precision')=
        json_extract(NEW.state,'$.currency_precision')
  ) THEN RAISE(ABORT,'ORDERS_SETTLEMENT_ORDER_TOTAL_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.state,'$.version') IS NOT NEW.version
    OR json_extract(NEW.state,'$.order_id') IS NOT NEW.order_id
    OR json_extract(NEW.state,'$.order_version') IS NOT NEW.order_version
    OR json_extract(NEW.event,'$.version') IS NOT NEW.version
    OR json_extract(NEW.event,'$.order_version') IS NOT NEW.order_version
    OR json_extract(NEW.event,'$.action') IS NOT NEW.action
    OR json_extract(NEW.event,'$.source') IS NOT NEW.source
    OR json_extract(NEW.event,'$.source_reference') IS NOT NEW.source_reference
    OR json_extract(NEW.event,'$.actor') IS NOT NEW.actor
    OR json_extract(NEW.event,'$.request_id') IS NOT NEW.request_id
    OR json_type(NEW.state,'$.events') IS NOT NULL
    OR json_type(NEW.state,'$.active_count') IS NOT 'integer'
    OR json_type(NEW.state,'$.currency_mismatch_count') IS NOT 'integer'
    OR json_type(NEW.state,'$.recorded_minor') IS NOT 'integer'
    OR json_extract(NEW.state,'$.active_count') NOT BETWEEN 0 AND NEW.version-1
    OR json_extract(NEW.state,'$.currency_mismatch_count') NOT BETWEEN 0 AND json_extract(NEW.state,'$.active_count')
    OR json_extract(NEW.state,'$.recorded_minor')<0
    OR json_extract(NEW.state,'$.last_recorded_at_unix_nanos') IS NOT json_extract(NEW.event,'$.recorded_at_unix_nanos')
    THEN RAISE(ABORT,'ORDERS_SETTLEMENT_SNAPSHOT_INVALID') END;
END;
CREATE TRIGGER crm_order_settlement_immutable_update
BEFORE UPDATE ON crm_order_settlement_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_SETTLEMENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_settlement_immutable_delete
BEFORE DELETE ON crm_order_settlement_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_SETTLEMENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_settlement_audit
AFTER INSERT ON crm_order_settlement_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'orders.settlement.'||NEW.action,
    NEW.order_id,datetime('now'),NEW.request_id,NEW.actor);
END;
