-- Catalog defaults belong to the exact immutable item version, not its head.
-- Legacy versions retain NULL and legacy receipts retain their original bytes.
ALTER TABLE crm_catalog_item_versions ADD COLUMN service_terms TEXT
 CHECK(service_terms IS NULL OR (json_valid(service_terms) AND json_type(service_terms)='object'));

DROP TRIGGER crm_catalog_item_create_version;
CREATE TRIGGER crm_catalog_item_create_version
AFTER INSERT ON crm_catalog_item_records BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,service_terms
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.service_terms')
  );
END;

DROP TRIGGER crm_catalog_item_next_version;
CREATE TRIGGER crm_catalog_item_next_version
AFTER UPDATE OF current_version_id ON crm_catalog_item_records
WHEN NEW.current_version_id <> OLD.current_version_id BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,service_terms
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.service_terms')
  );
END;

DROP TRIGGER crm_catalog_item_version_immutable;
CREATE TRIGGER crm_catalog_item_version_immutable
BEFORE UPDATE ON crm_catalog_item_versions
WHEN OLD.published_at_unix_nanos IS NOT NULL
 OR NEW.tenant IS NOT OLD.tenant OR NEW.item_id IS NOT OLD.item_id
 OR NEW.version_id IS NOT OLD.version_id OR NEW.version_number IS NOT OLD.version_number
 OR NEW.kind IS NOT OLD.kind OR NEW.sku IS NOT OLD.sku OR NEW.name IS NOT OLD.name
 OR NEW.description IS NOT OLD.description OR NEW.category IS NOT OLD.category
 OR NEW.family IS NOT OLD.family OR NEW.unit IS NOT OLD.unit
 OR NEW.lifecycle IS NOT OLD.lifecycle
 OR NEW.created_at_unix_nanos IS NOT OLD.created_at_unix_nanos
 OR NEW.service_terms IS NOT OLD.service_terms
 OR NEW.published_at_unix_nanos IS NULL BEGIN
  SELECT RAISE(ABORT,'CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE');
END;

CREATE TRIGGER crm_catalog_item_service_terms_publish_guard
BEFORE UPDATE OF published_version_id ON crm_catalog_item_records
WHEN NEW.published_version_id IS NOT OLD.published_version_id
 AND NOT EXISTS (SELECT 1 FROM crm_catalog_item_versions v
    WHERE v.tenant=NEW.tenant AND v.item_id=NEW.id AND v.version_id=NEW.current_version_id
    AND v.service_terms IS json_extract(NEW.state,'$.service_terms'))
BEGIN SELECT RAISE(ABORT,'CATALOG_SERVICE_TERMS_SOURCE_MISMATCH'); END;
