-- Versioned, immutable Catalog configuration definitions.
-- Every event pins one exact published Catalog item version. A publish event
-- is a second immutable receipt for the same configuration version.

CREATE TABLE crm_catalog_configuration_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  configuration_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK(version_number > 0),
  item_id TEXT NOT NULL,
  item_version_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('create','publish')),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  published_at_unix_nanos INTEGER,
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  occurred_at_unix_nanos INTEGER NOT NULL CHECK(occurred_at_unix_nanos >= 0),
  PRIMARY KEY(tenant,configuration_id,version_number,action),
  UNIQUE(tenant,version_id,action),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,item_id,item_version_id)
    REFERENCES crm_catalog_item_versions(tenant,item_id,version_id),
  CHECK((action='create' AND published_at_unix_nanos IS NULL)
     OR (action='publish' AND published_at_unix_nanos IS NOT NULL))
);

CREATE INDEX idx_crm_catalog_configuration_item
  ON crm_catalog_configuration_events(tenant,item_id,item_version_id,version_number);

CREATE INDEX idx_crm_catalog_configuration_history
  ON crm_catalog_configuration_events(tenant,configuration_id,version_number,action);

CREATE TRIGGER crm_catalog_configuration_create_guard
BEFORE INSERT ON crm_catalog_configuration_events
WHEN NEW.action='create' BEGIN
  SELECT CASE WHEN NEW.version_number <> COALESCE((
    SELECT MAX(version_number)+1 FROM crm_catalog_configuration_events
     WHERE tenant=NEW.tenant AND configuration_id=NEW.configuration_id AND action='create'
  ),1) THEN RAISE(ABORT,'CATALOG_CONFIGURATION_VERSION_CONFLICT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_item_versions
     WHERE tenant=NEW.tenant AND item_id=NEW.item_id
       AND version_id=NEW.item_version_id AND published_at_unix_nanos IS NOT NULL
  ) THEN RAISE(ABORT,'CATALOG_CONFIGURATION_ITEM_VERSION_NOT_PUBLISHED') END;
END;

CREATE TRIGGER crm_catalog_configuration_publish_guard
BEFORE INSERT ON crm_catalog_configuration_events
WHEN NEW.action='publish' BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_configuration_events prior
     WHERE prior.tenant=NEW.tenant
       AND prior.configuration_id=NEW.configuration_id
       AND prior.version_number=NEW.version_number
       AND prior.version_id=NEW.version_id
       AND prior.item_id=NEW.item_id
       AND prior.item_version_id=NEW.item_version_id
       AND prior.action='create'
       AND json_remove(prior.snapshot,'$.published_at_unix_nanos')
           = json_remove(NEW.snapshot,'$.published_at_unix_nanos')
  ) THEN RAISE(ABORT,'CATALOG_CONFIGURATION_PUBLISH_SOURCE_MISMATCH') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM crm_catalog_configuration_events
     WHERE tenant=NEW.tenant AND configuration_id=NEW.configuration_id
       AND version_number=NEW.version_number AND action='publish'
  ) THEN RAISE(ABORT,'CATALOG_CONFIGURATION_ALREADY_PUBLISHED') END;
  SELECT CASE WHEN NEW.version_number <> (
    SELECT MAX(version_number) FROM crm_catalog_configuration_events
     WHERE tenant=NEW.tenant AND configuration_id=NEW.configuration_id AND action='create'
  ) THEN RAISE(ABORT,'CATALOG_CONFIGURATION_NOT_CURRENT') END;
END;

CREATE TRIGGER crm_catalog_configuration_event_immutable
BEFORE UPDATE ON crm_catalog_configuration_events BEGIN
  SELECT RAISE(ABORT,'CATALOG_CONFIGURATION_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_catalog_configuration_event_retain
BEFORE DELETE ON crm_catalog_configuration_events BEGIN
  SELECT RAISE(ABORT,'CATALOG_CONFIGURATION_EVENT_RETAINED');
END;

CREATE TRIGGER crm_catalog_configuration_event_audit
AFTER INSERT ON crm_catalog_configuration_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(
    lower(hex(randomblob(16))),NEW.tenant,
    CASE WHEN NEW.action='publish'
      THEN 'catalog.configuration.publish'
      ELSE 'catalog.configuration.create' END,
    NEW.configuration_id,datetime('now'),NEW.request_id,NEW.actor
  );
END;
