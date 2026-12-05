-- W6.2.1: contract-owned serviced instance ledger. Each append produces
-- an immutable receipt and audit in the same statement; no Case or Order
-- history is rewritten. Nanosecond facts are stored as exact integers.
CREATE TABLE crm_service_instance_events (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 instance_id TEXT NOT NULL CHECK(length(trim(instance_id))>0),
 version INTEGER NOT NULL CHECK(version>0),
 contract_id TEXT NOT NULL,
 registered_contract_version INTEGER NOT NULL CHECK(registered_contract_version>0),
 contract_revision INTEGER NOT NULL CHECK(contract_revision>0),
 account_id TEXT NOT NULL,
 line_index INTEGER NOT NULL CHECK(line_index>=0),
 serial TEXT CHECK(serial IS NULL OR length(trim(serial)) BETWEEN 1 AND 254),
 action TEXT NOT NULL CHECK(action IN ('register','delivery','installation','acceptance','extend')),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>0),
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
 idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
 idempotency_digest TEXT NOT NULL CHECK(length(idempotency_digest)=64),
 PRIMARY KEY(tenant,instance_id,version),
 UNIQUE(tenant,idempotency_key),
 FOREIGN KEY(tenant,contract_id,registered_contract_version)
   REFERENCES crm_contract_events(tenant,contract_id,version)
);
CREATE INDEX crm_service_instance_contract_line ON crm_service_instance_events(tenant,contract_id,line_index,instance_id,version);
CREATE UNIQUE INDEX crm_service_instance_serial ON crm_service_instance_events(tenant,contract_id,line_index,serial)
 WHERE version=1 AND serial IS NOT NULL;
CREATE TABLE crm_service_instance_receipts (
 tenant TEXT NOT NULL,
 key TEXT NOT NULL,
 instance_id TEXT NOT NULL,
 version INTEGER NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key),
 FOREIGN KEY(tenant,instance_id,version) REFERENCES crm_service_instance_events(tenant,instance_id,version)
);
CREATE VIEW crm_service_instances_current AS
 SELECT e.* FROM crm_service_instance_events e
 WHERE e.version=(SELECT MAX(p.version) FROM crm_service_instance_events p
                  WHERE p.tenant=e.tenant AND p.instance_id=e.instance_id);
CREATE TRIGGER crm_service_instance_guard BEFORE INSERT ON crm_service_instance_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_service_instance_events
    WHERE tenant=NEW.tenant AND instance_id=NEW.instance_id),1)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR json_extract(NEW.snapshot,'$.instance.instance_id') IS NOT NEW.instance_id
 OR json_extract(NEW.snapshot,'$.instance.contract_id') IS NOT NEW.contract_id
 OR json_extract(NEW.snapshot,'$.instance.contract_revision') IS NOT NEW.contract_revision
 OR json_extract(NEW.snapshot,'$.instance.line.line_index') IS NOT NEW.line_index
 OR json_extract(NEW.snapshot,'$.instance.serial') IS NOT NEW.serial
 OR json_extract(NEW.snapshot,'$.registered_contract_version') IS NOT NEW.registered_contract_version
 OR json_extract(NEW.snapshot,'$.account_id') IS NOT NEW.account_id
 OR json_extract(NEW.snapshot,'$.version') IS NOT NEW.version
 OR json_extract(NEW.snapshot,'$.updated_at') IS NOT NEW.occurred_at
 THEN RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_CONFLICT') END;
 SELECT CASE WHEN NEW.version=1 AND (
    NEW.action<>'register'
    OR json_extract(NEW.snapshot,'$.created_at') IS NOT NEW.occurred_at
    OR COALESCE(json_array_length(NEW.snapshot,'$.extensions'),0)<>0
    OR json_type(NEW.snapshot,'$.instance.evidence') IS NOT 'object'
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.instance.evidence') WHERE type<>'null')
    OR NOT EXISTS(SELECT 1 FROM crm_contract_events c
       JOIN json_each(c.snapshot,'$.source.quote.quote.calculation.lines') item
       WHERE c.tenant=NEW.tenant AND c.contract_id=NEW.contract_id AND c.account_id=NEW.account_id
       AND c.version=NEW.registered_contract_version
       AND c.version=(SELECT MAX(h.version) FROM crm_contract_events h WHERE h.tenant=c.tenant AND h.contract_id=c.contract_id)
       AND c.occurred_at<=NEW.occurred_at
       AND json_extract(c.snapshot,'$.execution.recorded_at')<=NEW.occurred_at
       AND (json_extract(c.snapshot,'$.termination.effective_at') IS NULL OR json_extract(c.snapshot,'$.termination.effective_at')>NEW.occurred_at)
       AND NEW.contract_revision=(SELECT json_extract(r.value,'$.version') FROM json_each(c.snapshot,'$.revisions') r
          WHERE json_extract(r.value,'$.terms.effective_from')<=NEW.occurred_at ORDER BY r.key DESC LIMIT 1)
       AND NEW.occurred_at<(SELECT json_extract(r.value,'$.terms.expires_at') FROM json_each(c.snapshot,'$.revisions') r
          WHERE json_extract(r.value,'$.version')=NEW.contract_revision)
       AND item.key=NEW.line_index
       AND json_extract(item.value,'$.price.catalog_item_id')=json_extract(NEW.snapshot,'$.instance.line.catalog_item_id')
       AND json_extract(item.value,'$.price.catalog_item_version_id')=json_extract(NEW.snapshot,'$.instance.line.catalog_item_version_id')
       AND json_extract(item.value,'$.price.price_book_version_id')=json_extract(NEW.snapshot,'$.instance.line.price_book_version_id')
       AND (SELECT COUNT(*) FROM crm_service_instance_events p
            WHERE p.tenant=NEW.tenant AND p.contract_id=NEW.contract_id AND p.line_index=NEW.line_index AND p.version=1)
           < CAST(json_extract(item.value,'$.price.quantity_micros') AS INTEGER)/1000000
    )) THEN RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_REGISTER_INVALID') END;
 SELECT CASE WHEN NEW.version>1 AND NEW.action<>'extend' AND (
    NEW.action='register'
    OR NOT EXISTS(SELECT 1 FROM crm_service_instance_events p
      WHERE p.tenant=NEW.tenant AND p.instance_id=NEW.instance_id AND p.version=NEW.version-1
      AND NEW.occurred_at>=p.occurred_at
      AND json_remove(p.snapshot,'$.version','$.updated_at','$.instance.evidence.'||NEW.action)
        =json_remove(NEW.snapshot,'$.version','$.updated_at','$.instance.evidence.'||NEW.action)
      AND json_type(p.snapshot,'$.instance.evidence.'||NEW.action)='null')
    OR json_type(NEW.snapshot,'$.instance.evidence.'||NEW.action) IS NOT 'object'
    OR json_type(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.occurred_at') IS NOT 'integer'
    OR json_extract(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.occurred_at')<=0
    OR json_extract(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.occurred_at')>NEW.occurred_at
    OR json_extract(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.recorded_at') IS NOT NEW.occurred_at
    OR json_type(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.reference') IS NOT 'text'
    OR length(trim(json_extract(NEW.snapshot,'$.instance.evidence.'||NEW.action||'.reference'))) NOT BETWEEN 1 AND 254
    OR json_extract(NEW.snapshot,'$.instance.evidence.delivery.occurred_at')>json_extract(NEW.snapshot,'$.instance.evidence.installation.occurred_at')
    OR json_extract(NEW.snapshot,'$.instance.evidence.delivery.occurred_at')>json_extract(NEW.snapshot,'$.instance.evidence.acceptance.occurred_at')
    OR json_extract(NEW.snapshot,'$.instance.evidence.installation.occurred_at')>json_extract(NEW.snapshot,'$.instance.evidence.acceptance.occurred_at')
 ) THEN RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_EVIDENCE_INVALID') END;
 SELECT CASE WHEN NEW.action='extend' AND (
   NEW.version<=1
   OR json_type(NEW.snapshot,'$.extensions') IS NOT 'array'
   OR json_array_length(NEW.snapshot,'$.extensions')<1
   OR json_type(NEW.snapshot,'$.extensions[#-1].terms') IS NOT 'object'
   OR json_type(NEW.snapshot,'$.extensions[#-1].previous_end') IS NOT 'integer'
   OR json_type(NEW.snapshot,'$.extensions[#-1].extended_end') IS NOT 'integer'
   OR json_extract(NEW.snapshot,'$.extensions[#-1].extended_end')<=json_extract(NEW.snapshot,'$.extensions[#-1].previous_end')
   OR json_extract(NEW.snapshot,'$.extensions[#-1].extended_end')<=NEW.occurred_at
   OR json_extract(NEW.snapshot,'$.extensions[#-1].recorded_at') IS NOT NEW.occurred_at
   OR json_type(NEW.snapshot,'$.extensions[#-1].reason') IS NOT 'text'
   OR length(trim(json_extract(NEW.snapshot,'$.extensions[#-1].reason'))) NOT BETWEEN 1 AND 1000
   OR NOT EXISTS(SELECT 1 FROM crm_service_instance_events p
      WHERE p.tenant=NEW.tenant AND p.instance_id=NEW.instance_id AND p.version=NEW.version-1
      AND NEW.occurred_at>=p.occurred_at
      AND json_extract(p.snapshot,'$.warranty') IS NOT NULL
      AND json_remove(p.snapshot,'$.version','$.updated_at','$.extensions')=json_remove(NEW.snapshot,'$.version','$.updated_at','$.extensions')
      AND json_array_length(NEW.snapshot,'$.extensions')=COALESCE(json_array_length(p.snapshot,'$.extensions'),0)+1
      AND json_remove(json_extract(NEW.snapshot,'$.extensions'),'$[#-1]')=COALESCE(json_extract(p.snapshot,'$.extensions'),'[]')
      AND json_extract(NEW.snapshot,'$.extensions[#-1].contract_revision')>COALESCE(json_extract(p.snapshot,'$.extensions[#-1].contract_revision'),p.contract_revision)
      AND (json_extract(p.snapshot,'$.extensions[#-1].extended_end') IS NULL OR json_extract(p.snapshot,'$.extensions[#-1].extended_end')=json_extract(NEW.snapshot,'$.extensions[#-1].previous_end')))
   OR NOT EXISTS(SELECT 1 FROM crm_contract_events c
      WHERE c.tenant=NEW.tenant AND c.contract_id=NEW.contract_id AND c.account_id=NEW.account_id
      AND c.version=json_extract(NEW.snapshot,'$.extensions[#-1].contract_version')
      AND c.version=(SELECT MAX(h.version) FROM crm_contract_events h WHERE h.tenant=c.tenant AND h.contract_id=c.contract_id)
      AND c.occurred_at<=NEW.occurred_at
      AND json_extract(c.snapshot,'$.execution.recorded_at')<=NEW.occurred_at
      AND (json_extract(c.snapshot,'$.termination.effective_at') IS NULL OR json_extract(c.snapshot,'$.termination.effective_at')>NEW.occurred_at)
      AND json_extract(NEW.snapshot,'$.extensions[#-1].contract_revision')=(SELECT json_extract(r.value,'$.version') FROM json_each(c.snapshot,'$.revisions') r
          WHERE json_extract(r.value,'$.terms.effective_from')<=NEW.occurred_at ORDER BY r.key DESC LIMIT 1)
      AND NEW.occurred_at<(SELECT json_extract(r.value,'$.terms.expires_at') FROM json_each(c.snapshot,'$.revisions') r
          WHERE json_extract(r.value,'$.version')=json_extract(NEW.snapshot,'$.extensions[#-1].contract_revision')))
 ) THEN RAISE(ABORT,'CONTRACTS_WARRANTY_EXTENSION_INVALID') END;
END;
CREATE TRIGGER crm_service_instance_receipt_guard BEFORE INSERT ON crm_service_instance_receipts
WHEN NOT EXISTS(SELECT 1 FROM crm_service_instance_events e
 WHERE e.tenant=NEW.tenant AND e.instance_id=NEW.instance_id AND e.version=NEW.version
 AND e.idempotency_key=NEW.key AND e.idempotency_digest=NEW.digest
 AND e.snapshot=NEW.state AND e.request_id=NEW.original_request_id)
BEGIN SELECT RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_RECEIPT_INVALID'); END;
CREATE TRIGGER crm_service_instance_commit AFTER INSERT ON crm_service_instance_events BEGIN
 INSERT INTO crm_service_instance_receipts(tenant,key,instance_id,version,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,NEW.instance_id,NEW.version,NEW.idempotency_digest,NEW.snapshot,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'contracts.service_instance.'||NEW.action,NEW.instance_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_service_instance_event_update BEFORE UPDATE ON crm_service_instance_events
BEGIN SELECT RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_IMMUTABLE'); END;
CREATE TRIGGER crm_service_instance_event_delete BEFORE DELETE ON crm_service_instance_events
BEGIN SELECT RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_IMMUTABLE'); END;
CREATE TRIGGER crm_service_instance_receipt_update BEFORE UPDATE ON crm_service_instance_receipts
BEGIN SELECT RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_IMMUTABLE'); END;
CREATE TRIGGER crm_service_instance_receipt_delete BEFORE DELETE ON crm_service_instance_receipts
BEGIN SELECT RAISE(ABORT,'CONTRACTS_SERVICE_INSTANCE_IMMUTABLE'); END;

-- Case intake pins the selected current instance version and its registered
-- warranty terms. Later evidence never rewrites an existing case snapshot.
CREATE TRIGGER crm_case_service_instance_scope_guard BEFORE INSERT ON crm_support_cases
WHEN json_type(NEW.commercial_scope,'$.instance_warranty')='object'
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_service_instances_current i
   WHERE i.tenant=NEW.tenant
     AND i.instance_id=json_extract(NEW.commercial_scope,'$.instance_warranty.instance_id')
     AND i.version=json_extract(NEW.commercial_scope,'$.instance_warranty.version')
     AND i.account_id=json_extract(NEW.commercial_scope,'$.account_id')
     AND i.contract_id=json_extract(NEW.commercial_scope,'$.contract_id')
     AND i.line_index=json_extract(NEW.commercial_scope,'$.line.line_index')
     AND i.registered_contract_version=json_extract(NEW.commercial_scope,'$.instance_warranty.registered_contract_version')
     AND i.contract_revision=json_extract(NEW.commercial_scope,'$.instance_warranty.contract_revision')
     AND i.serial IS json_extract(NEW.commercial_scope,'$.instance_warranty.serial')
     AND i.occurred_at<=json_extract(NEW.commercial_scope,'$.as_of')
     AND COALESCE(json_extract(i.snapshot,'$.extensions[#-1].warranty_source'),json_extract(i.snapshot,'$.warranty_source'))=json_extract(NEW.commercial_scope,'$.instance_warranty.warranty_source')
     AND COALESCE(json_extract(i.snapshot,'$.extensions[#-1].terms'),json_extract(i.snapshot,'$.warranty')) IS json_extract(NEW.commercial_scope,'$.instance_warranty.terms')
     AND json_extract(i.snapshot,'$.extensions[#-1]') IS json_extract(NEW.commercial_scope,'$.instance_warranty.extension')
     AND json_extract(NEW.commercial_scope,'$.instance_warranty.evaluation.as_of')=json_extract(NEW.commercial_scope,'$.as_of')
 ) THEN RAISE(ABORT,'SUPPORT_CASE_SERVICE_INSTANCE_CONFLICT') END;
END;
