-- Original crm.catalog owner: immutable item/Price Book versions and exact price entries.
-- This migration deliberately references the existing Account owner; it does not create Account data.

CREATE TABLE crm_catalog_item_records (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  current_version_id TEXT NOT NULL,
  current_version_number INTEGER NOT NULL CHECK(current_version_number > 0),
  published_version_id TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  kind TEXT NOT NULL CHECK(kind IN ('product','service')),
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  family TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','inactive','retired')),
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos >= 0),
  published_at_unix_nanos INTEGER,
  state TEXT NOT NULL CHECK(json_valid(state)),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  PRIMARY KEY(tenant,id),
  UNIQUE(tenant,sku)
);

CREATE TRIGGER crm_catalog_item_record_version_guard
BEFORE UPDATE ON crm_catalog_item_records
WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
 OR NEW.version<>OLD.version+1
 OR (NEW.current_version_id=OLD.current_version_id
     AND NEW.current_version_number<>OLD.current_version_number)
 OR (NEW.current_version_id<>OLD.current_version_id
     AND NEW.current_version_number<>OLD.current_version_number+1)
 OR (NEW.published_version_id IS NOT OLD.published_version_id
     AND (NEW.published_version_id IS NOT NEW.current_version_id
          OR NEW.published_at_unix_nanos IS NULL))
 OR (NEW.published_version_id IS OLD.published_version_id
     AND NEW.published_at_unix_nanos IS NOT OLD.published_at_unix_nanos)
BEGIN SELECT RAISE(ABORT,'CATALOG_ITEM_VERSION_CONFLICT'); END;

CREATE TABLE crm_catalog_item_versions (
  tenant TEXT NOT NULL,
  item_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK(version_number > 0),
  kind TEXT NOT NULL CHECK(kind IN ('product','service')),
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  family TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','inactive','retired')),
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos >= 0),
  published_at_unix_nanos INTEGER,
  PRIMARY KEY(tenant,version_id),
  UNIQUE(tenant,item_id,version_number),
  UNIQUE(tenant,item_id,version_id),
  FOREIGN KEY(tenant,item_id) REFERENCES crm_catalog_item_records(tenant,id)
);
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
 OR NEW.published_at_unix_nanos IS NULL BEGIN
  SELECT RAISE(ABORT,'CATALOG_PUBLISHED_ITEM_VERSION_IMMUTABLE');
END;
CREATE TRIGGER crm_catalog_item_version_retain
BEFORE DELETE ON crm_catalog_item_versions BEGIN
  SELECT RAISE(ABORT,'CATALOG_ITEM_VERSION_RETAINED');
END;
CREATE TRIGGER crm_catalog_item_record_retain
BEFORE DELETE ON crm_catalog_item_records BEGIN
  SELECT RAISE(ABORT,'CATALOG_ITEM_RETAINED');
END;

CREATE INDEX idx_crm_catalog_item_versions_history
  ON crm_catalog_item_versions(tenant,item_id,version_number);

CREATE TRIGGER crm_catalog_item_create_version
AFTER INSERT ON crm_catalog_item_records BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL
  );
END;

CREATE TRIGGER crm_catalog_item_next_version
AFTER UPDATE OF current_version_id ON crm_catalog_item_records
WHEN NEW.current_version_id <> OLD.current_version_id BEGIN
  INSERT INTO crm_catalog_item_versions(
    tenant,item_id,version_id,version_number,kind,sku,name,description,
    category,family,unit,lifecycle,created_at_unix_nanos,published_at_unix_nanos
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.kind,NEW.sku,NEW.name,NEW.description,NEW.category,NEW.family,
    NEW.unit,NEW.lifecycle,NEW.created_at_unix_nanos,NULL
  );
END;

CREATE TRIGGER crm_catalog_item_publish_version
AFTER UPDATE OF published_version_id ON crm_catalog_item_records
WHEN NEW.published_version_id IS NOT NULL
 AND NEW.published_version_id IS NOT OLD.published_version_id BEGIN
  UPDATE crm_catalog_item_versions
     SET published_at_unix_nanos=NEW.published_at_unix_nanos
   WHERE tenant=NEW.tenant AND item_id=NEW.id
     AND version_id=NEW.published_version_id
     AND published_at_unix_nanos IS NULL;
END;

CREATE TABLE crm_catalog_price_book_records (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  current_version_id TEXT NOT NULL,
  current_version_number INTEGER NOT NULL CHECK(current_version_number > 0),
  published_version_id TEXT,
  version INTEGER NOT NULL CHECK(version > 0),
  name TEXT NOT NULL,
  search_name TEXT NOT NULL,
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos >= 0),
  published_at_unix_nanos INTEGER,
  state TEXT NOT NULL CHECK(json_valid(state)),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  PRIMARY KEY(tenant,id)
);

CREATE TRIGGER crm_catalog_price_book_record_version_guard
BEFORE UPDATE ON crm_catalog_price_book_records
WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
 OR NEW.version<>OLD.version+1
 OR (NEW.current_version_id=OLD.current_version_id
     AND NEW.current_version_number<>OLD.current_version_number)
 OR (NEW.current_version_id<>OLD.current_version_id
     AND NEW.current_version_number<>OLD.current_version_number+1)
 OR (NEW.published_version_id IS NOT OLD.published_version_id
     AND (NEW.published_version_id IS NOT NEW.current_version_id
          OR NEW.published_at_unix_nanos IS NULL))
 OR (NEW.published_version_id IS OLD.published_version_id
     AND NEW.published_at_unix_nanos IS NOT OLD.published_at_unix_nanos)
BEGIN SELECT RAISE(ABORT,'CATALOG_PRICE_BOOK_VERSION_CONFLICT'); END;

CREATE TABLE crm_catalog_price_book_versions (
  tenant TEXT NOT NULL,
  price_book_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL CHECK(version_number > 0),
  name TEXT NOT NULL,
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos >= 0),
  published_at_unix_nanos INTEGER,
  PRIMARY KEY(tenant,version_id),
  UNIQUE(tenant,price_book_id,version_number),
  UNIQUE(tenant,price_book_id,version_id),
  FOREIGN KEY(tenant,price_book_id) REFERENCES crm_catalog_price_book_records(tenant,id)
);
CREATE TRIGGER crm_catalog_price_book_version_immutable
BEFORE UPDATE ON crm_catalog_price_book_versions
WHEN OLD.published_at_unix_nanos IS NOT NULL
 OR NEW.tenant IS NOT OLD.tenant OR NEW.price_book_id IS NOT OLD.price_book_id
 OR NEW.version_id IS NOT OLD.version_id OR NEW.version_number IS NOT OLD.version_number
 OR NEW.name IS NOT OLD.name
 OR NEW.created_at_unix_nanos IS NOT OLD.created_at_unix_nanos
 OR NEW.published_at_unix_nanos IS NULL BEGIN
  SELECT RAISE(ABORT,'CATALOG_PUBLISHED_PRICE_BOOK_VERSION_IMMUTABLE');
END;
CREATE TRIGGER crm_catalog_price_book_version_retain
BEFORE DELETE ON crm_catalog_price_book_versions BEGIN
  SELECT RAISE(ABORT,'CATALOG_PRICE_BOOK_VERSION_RETAINED');
END;
CREATE TRIGGER crm_catalog_price_book_record_retain
BEFORE DELETE ON crm_catalog_price_book_records BEGIN
  SELECT RAISE(ABORT,'CATALOG_PRICE_BOOK_RETAINED');
END;

CREATE INDEX idx_crm_catalog_price_book_versions_history
  ON crm_catalog_price_book_versions(tenant,price_book_id,version_number);

CREATE TRIGGER crm_catalog_price_book_create_version
AFTER INSERT ON crm_catalog_price_book_records BEGIN
  INSERT INTO crm_catalog_price_book_versions(
    tenant,price_book_id,version_id,version_number,name,created_at_unix_nanos,published_at_unix_nanos
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.name,NEW.created_at_unix_nanos,NULL
  );
END;

CREATE TRIGGER crm_catalog_price_book_next_version
AFTER UPDATE OF current_version_id ON crm_catalog_price_book_records
WHEN NEW.current_version_id <> OLD.current_version_id BEGIN
  INSERT INTO crm_catalog_price_book_versions(
    tenant,price_book_id,version_id,version_number,name,created_at_unix_nanos,published_at_unix_nanos
  ) VALUES(
    NEW.tenant,NEW.id,NEW.current_version_id,NEW.current_version_number,
    NEW.name,NEW.created_at_unix_nanos,NULL
  );
END;

CREATE TABLE crm_catalog_price_entries (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  id TEXT NOT NULL,
  price_book_id TEXT NOT NULL,
  price_book_version_id TEXT NOT NULL,
  catalog_item_id TEXT NOT NULL,
  catalog_item_version_id TEXT NOT NULL,
  currency_code TEXT NOT NULL CHECK(length(currency_code)=3 AND currency_code GLOB '[A-Z][A-Z][A-Z]'),
  unit_amount_minor_units INTEGER NOT NULL CHECK(unit_amount_minor_units >= 0),
  quantity_min_micros INTEGER NOT NULL CHECK(quantity_min_micros > 0),
  quantity_max_micros INTEGER,
  effective_from_unix_nanos INTEGER NOT NULL CHECK(effective_from_unix_nanos >= 0),
  effective_to_unix_nanos INTEGER,
  customer_account_id TEXT,
  segment_id TEXT,
  channel_id TEXT,
  state TEXT NOT NULL CHECK(json_valid(state)),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  created_at_unix_nanos INTEGER NOT NULL CHECK(created_at_unix_nanos >= 0),
  PRIMARY KEY(tenant,id),
  CHECK(quantity_max_micros IS NULL OR quantity_max_micros > quantity_min_micros),
  CHECK(effective_to_unix_nanos IS NULL OR effective_to_unix_nanos > effective_from_unix_nanos),
  FOREIGN KEY(tenant,price_book_id,price_book_version_id)
    REFERENCES crm_catalog_price_book_versions(tenant,price_book_id,version_id),
  FOREIGN KEY(tenant,catalog_item_id,catalog_item_version_id)
    REFERENCES crm_catalog_item_versions(tenant,item_id,version_id),
  FOREIGN KEY(tenant,customer_account_id)
    REFERENCES crm_account_records(tenant,id)
);
CREATE INDEX idx_crm_catalog_price_lookup
  ON crm_catalog_price_entries(
    tenant,price_book_id,price_book_version_id,catalog_item_id,catalog_item_version_id,
    currency_code,effective_from_unix_nanos
  );
CREATE INDEX idx_crm_catalog_price_context
  ON crm_catalog_price_entries(tenant,customer_account_id,segment_id,channel_id);

CREATE TRIGGER crm_catalog_price_book_publish_version
AFTER UPDATE OF published_version_id ON crm_catalog_price_book_records
WHEN NEW.published_version_id IS NOT NULL
 AND NEW.published_version_id IS NOT OLD.published_version_id BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_price_entries
     WHERE tenant=NEW.tenant AND price_book_id=NEW.id
       AND price_book_version_id=NEW.published_version_id
  ) THEN RAISE(ABORT,'CATALOG_PRICE_BOOK_EMPTY') END;
  UPDATE crm_catalog_price_book_versions
     SET published_at_unix_nanos=NEW.published_at_unix_nanos
   WHERE tenant=NEW.tenant AND price_book_id=NEW.id
     AND version_id=NEW.published_version_id
     AND published_at_unix_nanos IS NULL;
END;

CREATE TRIGGER crm_catalog_price_entry_version_active
BEFORE INSERT ON crm_catalog_price_entries BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_item_versions
    WHERE tenant=NEW.tenant AND item_id=NEW.catalog_item_id
      AND version_id=NEW.catalog_item_version_id
      AND published_at_unix_nanos IS NOT NULL AND lifecycle='active'
  ) THEN RAISE(ABORT,'CATALOG_ITEM_NOT_AVAILABLE') END;
END;

CREATE TRIGGER crm_catalog_price_entry_current_item_active
BEFORE INSERT ON crm_catalog_price_entries BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_item_records r
    JOIN crm_catalog_item_versions v
      ON v.tenant=r.tenant AND v.item_id=r.id
     AND v.version_id=r.published_version_id
    WHERE r.tenant=NEW.tenant AND r.id=NEW.catalog_item_id
      AND v.lifecycle='active'
  ) THEN RAISE(ABORT,'CATALOG_ITEM_NOT_AVAILABLE') END;
END;

CREATE TRIGGER crm_catalog_price_entry_account_active
BEFORE INSERT ON crm_catalog_price_entries
WHEN NEW.customer_account_id IS NOT NULL BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_account_records
     WHERE tenant=NEW.tenant AND id=NEW.customer_account_id
  ) THEN RAISE(ABORT,'CATALOG_CUSTOMER_ACCOUNT_NOT_FOUND') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_account_records
     WHERE tenant=NEW.tenant AND id=NEW.customer_account_id
       AND json_extract(state,'$.status')='active'
  ) THEN RAISE(ABORT,'CATALOG_CUSTOMER_ACCOUNT_INACTIVE') END;
END;

CREATE TRIGGER crm_catalog_price_entry_versions
BEFORE INSERT ON crm_catalog_price_entries BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_price_book_versions
     WHERE tenant=NEW.tenant AND price_book_id=NEW.price_book_id
       AND version_id=NEW.price_book_version_id
       AND published_at_unix_nanos IS NULL
  ) THEN RAISE(ABORT,'CATALOG_PRICE_BOOK_VERSION_NOT_DRAFT') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_catalog_item_versions
     WHERE tenant=NEW.tenant AND item_id=NEW.catalog_item_id
       AND version_id=NEW.catalog_item_version_id
       AND published_at_unix_nanos IS NOT NULL
  ) THEN RAISE(ABORT,'CATALOG_ITEM_VERSION_NOT_PUBLISHED') END;
END;

CREATE TRIGGER crm_catalog_price_entry_immutable
BEFORE UPDATE ON crm_catalog_price_entries BEGIN
  SELECT RAISE(ABORT,'CATALOG_PRICE_ENTRY_IMMUTABLE');
END;
CREATE TRIGGER crm_catalog_price_entry_retain
BEFORE DELETE ON crm_catalog_price_entries BEGIN
  SELECT RAISE(ABORT,'CATALOG_PRICE_ENTRY_RETAINED');
END;

CREATE TRIGGER crm_catalog_price_entry_overlap
BEFORE INSERT ON crm_catalog_price_entries
WHEN EXISTS (
  SELECT 1 FROM crm_catalog_price_entries existing
   WHERE existing.tenant=NEW.tenant
     AND existing.price_book_id=NEW.price_book_id
     AND existing.price_book_version_id=NEW.price_book_version_id
     AND existing.catalog_item_id=NEW.catalog_item_id
     AND existing.catalog_item_version_id=NEW.catalog_item_version_id
     AND existing.customer_account_id IS NEW.customer_account_id
     AND existing.segment_id IS NEW.segment_id
     AND existing.channel_id IS NEW.channel_id
     AND existing.effective_from_unix_nanos < COALESCE(NEW.effective_to_unix_nanos,9223372036854775807)
     AND NEW.effective_from_unix_nanos < COALESCE(existing.effective_to_unix_nanos,9223372036854775807)
     AND existing.quantity_min_micros < COALESCE(NEW.quantity_max_micros,9223372036854775807)
     AND NEW.quantity_min_micros < COALESCE(existing.quantity_max_micros,9223372036854775807)
) BEGIN
  SELECT RAISE(ABORT,'CATALOG_PRICE_ENTRY_OVERLAP');
END;

CREATE TABLE crm_catalog_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
  owner_type TEXT NOT NULL CHECK(owner_type IN ('item','price_book','price_entry')),
  resource_id TEXT NOT NULL,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  state TEXT NOT NULL CHECK(json_valid(state)),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
  created_at TEXT NOT NULL CHECK(length(trim(created_at))>0),
  PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_catalog_receipt_immutable
BEFORE UPDATE ON crm_catalog_receipts BEGIN
  SELECT RAISE(ABORT,'CATALOG_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER crm_catalog_receipt_retain
BEFORE DELETE ON crm_catalog_receipts BEGIN
  SELECT RAISE(ABORT,'CATALOG_RECEIPT_RETAINED');
END;

CREATE INDEX idx_crm_catalog_receipts_resource
  ON crm_catalog_receipts(tenant,owner_type,resource_id);

CREATE TRIGGER crm_catalog_item_create_audit
AFTER INSERT ON crm_catalog_item_records BEGIN
  INSERT INTO crm_catalog_receipts(tenant,key,owner_type,resource_id,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idem_key,'item',NEW.id,NEW.idem_digest,NEW.state,NEW.request_id,NEW.request_id,datetime('now'));
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'catalog.item.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_catalog_item_update_audit
AFTER UPDATE ON crm_catalog_item_records BEGIN
  INSERT INTO crm_catalog_receipts(tenant,key,owner_type,resource_id,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idem_key,'item',NEW.id,NEW.idem_digest,NEW.state,NEW.request_id,NEW.request_id,datetime('now'));
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE WHEN NEW.published_version_id IS NOT OLD.published_version_id
         THEN 'catalog.item.publish' ELSE 'catalog.item.update' END,
    NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_catalog_price_book_create_audit
AFTER INSERT ON crm_catalog_price_book_records BEGIN
  INSERT INTO crm_catalog_receipts(tenant,key,owner_type,resource_id,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idem_key,'price_book',NEW.id,NEW.idem_digest,NEW.state,NEW.request_id,NEW.request_id,datetime('now'));
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'catalog.price_book.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_catalog_price_book_update_audit
AFTER UPDATE ON crm_catalog_price_book_records BEGIN
  INSERT INTO crm_catalog_receipts(tenant,key,owner_type,resource_id,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idem_key,'price_book',NEW.id,NEW.idem_digest,NEW.state,NEW.request_id,NEW.request_id,datetime('now'));
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE WHEN NEW.published_version_id IS NOT OLD.published_version_id
         THEN 'catalog.price_book.publish' ELSE 'catalog.price_book.version.create' END,
    NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_catalog_price_entry_audit
AFTER INSERT ON crm_catalog_price_entries BEGIN
  INSERT INTO crm_catalog_receipts(tenant,key,owner_type,resource_id,digest,state,request_id,original_request_id,created_at)
  VALUES(NEW.tenant,NEW.idem_key,'price_entry',NEW.id,NEW.idem_digest,NEW.state,NEW.request_id,NEW.request_id,datetime('now'));
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'catalog.price_entry.create',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
