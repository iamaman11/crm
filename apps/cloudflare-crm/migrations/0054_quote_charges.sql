-- Quote charges and Catalog configuration pins are normalized as immutable
-- Sales-owned evidence alongside each quote event. The original JSON snapshot
-- remains the authoritative replay payload; these rows provide indexed evidence.

CREATE TABLE crm_sales_quote_charges (
  tenant TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  line_index INTEGER NOT NULL CHECK(line_index>=0),
  charge_id TEXT NOT NULL CHECK(length(trim(charge_id)) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK(kind IN ('tax','fee')),
  label TEXT NOT NULL CHECK(length(trim(label)) BETWEEN 1 AND 240),
  amount_minor_units INTEGER NOT NULL CHECK(amount_minor_units>=0),
  currency_code TEXT NOT NULL CHECK(length(currency_code)=3 AND currency_code=upper(currency_code)),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('governed_input','source_backed_result')),
  source_reference TEXT NOT NULL CHECK(length(trim(source_reference)) BETWEEN 1 AND 240),
  source_version INTEGER NOT NULL CHECK(source_version>0),
  evidence_ref TEXT NOT NULL CHECK(length(trim(evidence_ref)) BETWEEN 1 AND 500),
  rounding_policy TEXT NOT NULL CHECK(rounding_policy='EXACT_MINOR_UNITS_V1'),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  PRIMARY KEY(tenant,quote_id,quote_version,line_index,charge_id),
  FOREIGN KEY(tenant,quote_id,quote_version)
    REFERENCES crm_sales_quote_events(tenant,quote_id,version)
);

CREATE INDEX idx_crm_sales_quote_charges_lookup
  ON crm_sales_quote_charges(tenant,quote_id,quote_version,line_index);

CREATE TABLE crm_sales_quote_configuration_snapshots (
  tenant TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  quote_version INTEGER NOT NULL,
  line_index INTEGER NOT NULL CHECK(line_index>=0),
  configuration_id TEXT NOT NULL,
  configuration_version_id TEXT NOT NULL,
  configuration_version_number INTEGER NOT NULL CHECK(configuration_version_number>0),
  catalog_item_id TEXT NOT NULL,
  catalog_item_version_id TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  PRIMARY KEY(tenant,quote_id,quote_version,line_index),
  FOREIGN KEY(tenant,quote_id,quote_version)
    REFERENCES crm_sales_quote_events(tenant,quote_id,version)
);

CREATE INDEX idx_crm_sales_quote_configuration_pin
  ON crm_sales_quote_configuration_snapshots(tenant,configuration_id,configuration_version_id);

CREATE TRIGGER crm_sales_quote_charge_snapshot_guard
BEFORE INSERT ON crm_sales_quote_events BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1
    FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
    JOIN json_each(line.value,'$.charges') AS charge
    WHERE COALESCE(json_type(charge.value,'$.charge_id'),'')<>'text'
       OR length(trim(COALESCE(json_extract(charge.value,'$.charge_id'),''))) NOT BETWEEN 1 AND 120
       OR COALESCE(json_type(charge.value,'$.label'),'')<>'text'
       OR length(trim(COALESCE(json_extract(charge.value,'$.label'),''))) NOT BETWEEN 1 AND 240
       OR COALESCE(json_extract(charge.value,'$.kind'),'') NOT IN ('tax','fee')
       OR COALESCE(json_type(charge.value,'$.amount_minor'),'')<>'text'
       OR length(COALESCE(json_extract(charge.value,'$.amount_minor'),'')) NOT BETWEEN 1 AND 19
       OR CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER)<0
       OR CAST(CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER) AS TEXT)
            <>json_extract(charge.value,'$.amount_minor')
       OR COALESCE(json_extract(charge.value,'$.currency_code'),'')<>json_extract(NEW.snapshot,'$.calculation.currency_code')
       OR COALESCE(json_extract(charge.value,'$.source_kind'),'') NOT IN ('governed_input','source_backed_result')
       OR length(trim(COALESCE(json_extract(charge.value,'$.source_reference'),''))) NOT BETWEEN 1 AND 240
       OR COALESCE(json_type(charge.value,'$.source_version'),'')<>'integer'
       OR COALESCE(json_extract(charge.value,'$.source_version'),0)<=0
       OR length(trim(COALESCE(json_extract(charge.value,'$.evidence_ref'),''))) NOT BETWEEN 1 AND 500
       OR COALESCE(json_extract(charge.value,'$.rounding_policy'),'')<>'EXACT_MINOR_UNITS_V1'
  ) THEN RAISE(ABORT,'SALES_QUOTE_CHARGE_EVIDENCE_INVALID') END;

  SELECT CASE WHEN COALESCE((
    SELECT SUM(CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER))
    FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
    JOIN json_each(line.value,'$.charges') AS charge
  ),0)<>CAST(json_extract(NEW.snapshot,'$.calculation.charges_minor') AS INTEGER)
  THEN RAISE(ABORT,'SALES_QUOTE_CHARGE_TOTAL_MISMATCH') END;

  SELECT CASE WHEN COALESCE((
    SELECT SUM(CASE WHEN json_extract(charge.value,'$.kind')='tax'
      THEN CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER) ELSE 0 END)
    FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
    JOIN json_each(line.value,'$.charges') AS charge
  ),0)<>CAST(json_extract(NEW.snapshot,'$.calculation.tax_minor') AS INTEGER)
  THEN RAISE(ABORT,'SALES_QUOTE_TAX_TOTAL_MISMATCH') END;

  SELECT CASE WHEN COALESCE((
    SELECT SUM(CASE WHEN json_extract(charge.value,'$.kind')='fee'
      THEN CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER) ELSE 0 END)
    FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
    JOIN json_each(line.value,'$.charges') AS charge
  ),0)<>CAST(json_extract(NEW.snapshot,'$.calculation.fee_minor') AS INTEGER)
  THEN RAISE(ABORT,'SALES_QUOTE_FEE_TOTAL_MISMATCH') END;

  SELECT CASE WHEN CAST(json_extract(NEW.snapshot,'$.calculation.net_minor') AS INTEGER)
    <> CAST(json_extract(NEW.snapshot,'$.calculation.gross_minor') AS INTEGER)
      - CAST(json_extract(NEW.snapshot,'$.calculation.discount_minor') AS INTEGER)
      + CAST(json_extract(NEW.snapshot,'$.calculation.charges_minor') AS INTEGER)
  THEN RAISE(ABORT,'SALES_QUOTE_NET_TOTAL_MISMATCH') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
    WHERE json_type(line.value,'$.price.configuration')='object'
      AND (
        COALESCE(json_type(line.value,'$.price.configuration.configuration_id'),'')<>'text'
        OR length(trim(json_extract(line.value,'$.price.configuration.configuration_id')))=0
        OR COALESCE(json_type(line.value,'$.price.configuration.configuration_version_id'),'')<>'text'
        OR length(trim(json_extract(line.value,'$.price.configuration.configuration_version_id')))=0
        OR COALESCE(json_type(line.value,'$.price.configuration.configuration_version_number'),'')<>'integer'
        OR json_extract(line.value,'$.price.configuration.configuration_version_number')<=0
        OR json_extract(line.value,'$.price.configuration.catalog_item_id')
            <>json_extract(line.value,'$.price.catalog_item_id')
        OR json_extract(line.value,'$.price.configuration.catalog_item_version_id')
            <>json_extract(line.value,'$.price.catalog_item_version_id')
        OR json_type(line.value,'$.price.configuration.selected_option_ids')<>'array'
        OR json_type(line.value,'$.price.configuration.selected_options')<>'array'
      )
  ) THEN RAISE(ABORT,'SALES_QUOTE_CONFIGURATION_SNAPSHOT_INVALID') END;
END;

CREATE TRIGGER crm_sales_quote_charge_snapshot_insert
AFTER INSERT ON crm_sales_quote_events BEGIN
  INSERT INTO crm_sales_quote_charges(
    tenant,quote_id,quote_version,line_index,charge_id,kind,label,
    amount_minor_units,currency_code,source_kind,source_reference,source_version,
    evidence_ref,rounding_policy,snapshot
  )
  SELECT NEW.tenant,NEW.quote_id,NEW.version,CAST(line.key AS INTEGER),
    json_extract(charge.value,'$.charge_id'),
    json_extract(charge.value,'$.kind'),
    json_extract(charge.value,'$.label'),
    CAST(json_extract(charge.value,'$.amount_minor') AS INTEGER),
    json_extract(charge.value,'$.currency_code'),
    json_extract(charge.value,'$.source_kind'),
    json_extract(charge.value,'$.source_reference'),
    CAST(json_extract(charge.value,'$.source_version') AS INTEGER),
    json_extract(charge.value,'$.evidence_ref'),
    json_extract(charge.value,'$.rounding_policy'),
    charge.value
  FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
  JOIN json_each(line.value,'$.charges') AS charge;

  INSERT INTO crm_sales_quote_configuration_snapshots(
    tenant,quote_id,quote_version,line_index,configuration_id,
    configuration_version_id,configuration_version_number,catalog_item_id,
    catalog_item_version_id,snapshot
  )
  SELECT NEW.tenant,NEW.quote_id,NEW.version,CAST(line.key AS INTEGER),
    json_extract(line.value,'$.price.configuration.configuration_id'),
    json_extract(line.value,'$.price.configuration.configuration_version_id'),
    CAST(json_extract(line.value,'$.price.configuration.configuration_version_number') AS INTEGER),
    json_extract(line.value,'$.price.configuration.catalog_item_id'),
    json_extract(line.value,'$.price.configuration.catalog_item_version_id'),
    json_extract(line.value,'$.price.configuration')
  FROM json_each(NEW.snapshot,'$.calculation.lines') AS line
  WHERE json_type(line.value,'$.price.configuration')='object';
END;

CREATE TRIGGER crm_sales_quote_charges_immutable_update
BEFORE UPDATE ON crm_sales_quote_charges BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_CHARGE_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_charges_immutable_delete
BEFORE DELETE ON crm_sales_quote_charges BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_CHARGE_RETAINED');
END;
CREATE TRIGGER crm_sales_quote_configuration_immutable_update
BEFORE UPDATE ON crm_sales_quote_configuration_snapshots BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_CONFIGURATION_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_configuration_immutable_delete
BEFORE DELETE ON crm_sales_quote_configuration_snapshots BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_CONFIGURATION_RETAINED');
END;
