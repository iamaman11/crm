-- Cost and margin rule are immutable fields of existing versioned owners.
-- NULL on legacy rows means unknown/unconfigured; never invent a backfill.
ALTER TABLE crm_catalog_item_versions ADD COLUMN cost_schedule TEXT
 CHECK(cost_schedule IS NULL OR (json_valid(cost_schedule) AND json_type(cost_schedule)='object'));
ALTER TABLE crm_catalog_price_book_versions ADD COLUMN minimum_margin_bps INTEGER
 CHECK(minimum_margin_bps IS NULL OR minimum_margin_bps BETWEEN 0 AND 10000);

DROP TRIGGER crm_catalog_item_create_version;
CREATE TRIGGER crm_catalog_item_create_version
AFTER INSERT ON crm_catalog_item_records BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,service_terms,cost_schedule
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.service_terms'),json_extract(NEW.state,'$.cost_schedule')
  );
END;

DROP TRIGGER crm_catalog_item_next_version;
CREATE TRIGGER crm_catalog_item_next_version
AFTER UPDATE OF current_version_id ON crm_catalog_item_records
WHEN NEW.current_version_id <> OLD.current_version_id BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos,service_terms,cost_schedule
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.service_terms'),json_extract(NEW.state,'$.cost_schedule')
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
 OR NEW.cost_schedule IS NOT OLD.cost_schedule
 OR NEW.published_at_unix_nanos IS NULL BEGIN
  SELECT RAISE(ABORT,'CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE');
END;

CREATE TRIGGER crm_catalog_item_cost_publish_guard
BEFORE UPDATE OF published_version_id ON crm_catalog_item_records
WHEN NEW.published_version_id IS NOT OLD.published_version_id
 AND NOT EXISTS (SELECT 1 FROM crm_catalog_item_versions v
    WHERE v.tenant=NEW.tenant AND v.item_id=NEW.id AND v.version_id=NEW.current_version_id
    AND v.cost_schedule IS json_extract(NEW.state,'$.cost_schedule'))
BEGIN SELECT RAISE(ABORT,'CATALOG_COST_SOURCE_MISMATCH'); END;

DROP TRIGGER crm_catalog_price_book_create_version;
CREATE TRIGGER crm_catalog_price_book_create_version
AFTER INSERT ON crm_catalog_price_book_records BEGIN
  INSERT INTO crm_catalog_price_book_versions(
    tenant,price_book_id,version_id,version_number,name,created_at_unix_nanos,published_at_unix_nanos,minimum_margin_bps
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.name,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.minimum_margin_bps')
  );
END;

DROP TRIGGER crm_catalog_price_book_next_version;
CREATE TRIGGER crm_catalog_price_book_next_version
AFTER UPDATE OF current_version_id ON crm_catalog_price_book_records
WHEN NEW.current_version_id <> OLD.current_version_id BEGIN
  INSERT INTO crm_catalog_price_book_versions(
    tenant,price_book_id,version_id,version_number,name,created_at_unix_nanos,published_at_unix_nanos,minimum_margin_bps
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.name,NEW.created_at_unix_nanos,NULL,json_extract(NEW.state,'$.minimum_margin_bps')
  );
END;

DROP TRIGGER crm_catalog_price_book_version_immutable;
CREATE TRIGGER crm_catalog_price_book_version_immutable
BEFORE UPDATE ON crm_catalog_price_book_versions
WHEN OLD.published_at_unix_nanos IS NOT NULL
 OR NEW.tenant IS NOT OLD.tenant OR NEW.price_book_id IS NOT OLD.price_book_id
 OR NEW.version_id IS NOT OLD.version_id OR NEW.version_number IS NOT OLD.version_number
 OR NEW.name IS NOT OLD.name
 OR NEW.minimum_margin_bps IS NOT OLD.minimum_margin_bps
 OR NEW.created_at_unix_nanos IS NOT OLD.created_at_unix_nanos
 OR NEW.published_at_unix_nanos IS NULL BEGIN
  SELECT RAISE(ABORT,'CATALOG_PUBLISHED_PRICE_BOOK_VERSION_IMMUTABLE');
END;

CREATE TRIGGER crm_catalog_margin_rule_publish_guard
BEFORE UPDATE OF published_version_id ON crm_catalog_price_book_records
WHEN NEW.published_version_id IS NOT OLD.published_version_id
 AND NOT EXISTS (SELECT 1 FROM crm_catalog_price_book_versions v
    WHERE v.tenant=NEW.tenant AND v.price_book_id=NEW.id AND v.version_id=NEW.current_version_id
    AND v.minimum_margin_bps IS json_extract(NEW.state,'$.minimum_margin_bps'))
BEGIN SELECT RAISE(ABORT,'CATALOG_MARGIN_RULE_SOURCE_MISMATCH'); END;
