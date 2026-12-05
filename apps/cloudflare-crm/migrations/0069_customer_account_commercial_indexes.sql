-- Account-scoped keyset reads use the original owner tables.
-- The prior tenant/order and tenant/contract indexes do not constrain account_id.
CREATE INDEX idx_crm_order_account_page
  ON crm_order_records(tenant,account_id,order_id);
CREATE INDEX idx_crm_contract_account_page
  ON crm_contract_events(tenant,account_id,contract_id,version);
