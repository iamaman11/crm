-- W6.3: one coordination per exact commercial period and kind.
-- Existing manual signals and immutable history remain unchanged.
CREATE UNIQUE INDEX idx_cs_renewal_commercial_period
ON crm_customer_success_renewal_records (
  tenant,
  json_extract(state,'$.commercial_period.subscription_id'),
  json_extract(state,'$.commercial_period.start_unix_nanos'),
  json_extract(state,'$.commercial_period.end_unix_nanos'),
  opportunity_kind
)
WHERE json_type(state,'$.commercial_period')='object';

CREATE TRIGGER crm_cs_renewal_commercial_period_insert_guard
BEFORE INSERT ON crm_customer_success_renewal_records
WHEN json_type(NEW.state,'$.commercial_period') IS NOT NULL
BEGIN
  SELECT CASE WHEN
    json_type(NEW.state,'$.commercial_period') IS NOT 'object'
    OR json_type(NEW.state,'$.commercial_period.subscription_id') IS NOT 'text'
    OR length(trim(json_extract(NEW.state,'$.commercial_period.subscription_id')))=0
    OR json_type(NEW.state,'$.commercial_period.contract_id') IS NOT 'text'
    OR length(trim(json_extract(NEW.state,'$.commercial_period.contract_id')))=0
    OR json_type(NEW.state,'$.commercial_period.subscription_version') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.subscription_version')<=0
    OR json_type(NEW.state,'$.commercial_period.contract_version') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.contract_version')<=0
    OR json_type(NEW.state,'$.commercial_period.contract_revision') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.contract_revision')<=0
    OR json_type(NEW.state,'$.commercial_period.line_index') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.line_index') NOT BETWEEN 0 AND 4294967295
    OR json_type(NEW.state,'$.commercial_period.start_unix_nanos') IS NOT 'integer'
    OR json_type(NEW.state,'$.commercial_period.end_unix_nanos') IS NOT 'integer'
    OR json_extract(NEW.state,'$.commercial_period.start_unix_nanos')<=0
    OR json_extract(NEW.state,'$.commercial_period.end_unix_nanos')
       <=json_extract(NEW.state,'$.commercial_period.start_unix_nanos')
    OR json_extract(NEW.state,'$.commercial_period.start_unix_nanos')/86400000000000
       IS NOT NEW.period_start_epoch_day
    OR json_extract(NEW.state,'$.commercial_period.end_unix_nanos')/86400000000000
       IS NOT NEW.period_end_epoch_day
  THEN RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_INVALID') END;
END;

CREATE TRIGGER crm_cs_renewal_commercial_period_update_guard
BEFORE UPDATE ON crm_customer_success_renewal_records
WHEN json_extract(NEW.state,'$.commercial_period')
  IS NOT json_extract(OLD.state,'$.commercial_period')
BEGIN SELECT RAISE(ABORT,'CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_IMMUTABLE'); END;
