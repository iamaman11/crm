-- Independent contract history; Orders and Sales are typed read-only sources.
-- Each event is the atomic CAS, exact snapshot, immutable receipt and audit.
CREATE TABLE crm_contract_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  contract_id TEXT NOT NULL CHECK(length(trim(contract_id))>0),
  version INTEGER NOT NULL CHECK(version>0),
  order_id TEXT NOT NULL,
  order_version INTEGER NOT NULL CHECK(order_version>0),
  account_id TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  quote_revision INTEGER NOT NULL CHECK(quote_revision>0),
  action TEXT NOT NULL CHECK(action IN ('create','execute','amend','terminate')),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at INTEGER NOT NULL CHECK(occurred_at>0),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  idempotency_digest TEXT NOT NULL CHECK(length(idempotency_digest)=64),
  PRIMARY KEY(tenant,contract_id,version),
  UNIQUE(tenant,idempotency_key)
);
-- One permanent contract lineage per source Order, including after termination.
CREATE UNIQUE INDEX idx_crm_contract_order_lineage
  ON crm_contract_events(tenant,order_id) WHERE version=1;
CREATE INDEX idx_crm_contract_history ON crm_contract_events(tenant,contract_id,version);
CREATE TABLE crm_contract_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
  contract_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,key),
  FOREIGN KEY(tenant,contract_id,version) REFERENCES crm_contract_events(tenant,contract_id,version)
);
CREATE TRIGGER crm_contract_event_guard BEFORE INSERT ON crm_contract_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_contract_events
    WHERE tenant=NEW.tenant AND contract_id=NEW.contract_id),1)
    THEN RAISE(ABORT,'CONTRACTS_VERSION_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.snapshot,'$.contract_id') IS NOT NEW.contract_id
    OR json_extract(NEW.snapshot,'$.version') IS NOT NEW.version
    OR json_extract(NEW.snapshot,'$.source.order_id') IS NOT NEW.order_id
    OR json_extract(NEW.snapshot,'$.source.version') IS NOT NEW.order_version
    OR json_extract(NEW.snapshot,'$.source.account_id') IS NOT NEW.account_id
    OR json_extract(NEW.snapshot,'$.source.quote.quote.quote_id') IS NOT NEW.quote_id
    OR json_extract(NEW.snapshot,'$.source.quote.quote.revision') IS NOT NEW.quote_revision
    OR json_extract(NEW.snapshot,'$.source.quote.status') IS NOT 'accepted'
    OR json_extract(NEW.snapshot,'$.source.status') NOT IN ('confirmed','fulfilled')
    THEN RAISE(ABORT,'CONTRACTS_SOURCE_INVALID') END;
  SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'create'
    OR json_type(NEW.snapshot,'$.execution') IS NOT 'null'
    OR json_type(NEW.snapshot,'$.termination') IS NOT 'null'
    OR json_array_length(NEW.snapshot,'$.revisions')<>1)
    THEN RAISE(ABORT,'CONTRACTS_CREATE_INVALID') END;
  SELECT CASE WHEN NEW.version>1 AND (NEW.action='create' OR NOT EXISTS(
    SELECT 1 FROM crm_contract_events p WHERE p.tenant=NEW.tenant AND p.contract_id=NEW.contract_id
      AND p.version=NEW.version-1 AND p.order_id=NEW.order_id
      AND p.order_version=NEW.order_version AND p.account_id=NEW.account_id
      AND p.quote_id=NEW.quote_id AND p.quote_revision=NEW.quote_revision
      AND json_extract(p.snapshot,'$.source')=json_extract(NEW.snapshot,'$.source')
      AND NEW.occurred_at>=p.occurred_at
  )) THEN RAISE(ABORT,'CONTRACTS_EVENT_SEQUENCE_CONFLICT') END;
END;
CREATE TRIGGER crm_contract_event_immutable_update BEFORE UPDATE ON crm_contract_events BEGIN
  SELECT RAISE(ABORT,'CONTRACTS_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_contract_event_immutable_delete BEFORE DELETE ON crm_contract_events BEGIN
  SELECT RAISE(ABORT,'CONTRACTS_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_contract_receipt_guard BEFORE INSERT ON crm_contract_receipts
WHEN NOT EXISTS(SELECT 1 FROM crm_contract_events e WHERE e.tenant=NEW.tenant
 AND e.contract_id=NEW.contract_id AND e.version=NEW.version AND e.idempotency_key=NEW.key
 AND e.idempotency_digest=NEW.digest AND e.snapshot=NEW.state AND e.request_id=NEW.original_request_id)
BEGIN SELECT RAISE(ABORT,'CONTRACTS_RECEIPT_REQUIRES_EVENT'); END;
CREATE TRIGGER crm_contract_event_commit AFTER INSERT ON crm_contract_events BEGIN
  INSERT INTO crm_contract_receipts(tenant,key,contract_id,version,digest,state,original_request_id)
  VALUES(NEW.tenant,NEW.idempotency_key,NEW.contract_id,NEW.version,NEW.idempotency_digest,NEW.snapshot,NEW.request_id);
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'contracts.'||NEW.action,NEW.contract_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_contract_receipt_immutable_update BEFORE UPDATE ON crm_contract_receipts BEGIN
  SELECT RAISE(ABORT,'CONTRACTS_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_contract_receipt_immutable_delete BEFORE DELETE ON crm_contract_receipts BEGIN
  SELECT RAISE(ABORT,'CONTRACTS_RECEIPT_IMMUTABLE');
END;
