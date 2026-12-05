-- Extend the original immutable subscription event ledger; historical usage
-- remains unlinked. Case linkage is explicit, never inferred from old text.
ALTER TABLE crm_subscription_events ADD COLUMN usage_case_id TEXT
  CHECK(usage_case_id IS NULL OR (action='record_usage'
    AND length(trim(usage_case_id))>0 AND usage_reference IS usage_case_id));

-- One explicitly recorded grant per Case, even across subscription lineages
-- and periods. A generic external usage reference keeps its original scope.
CREATE UNIQUE INDEX idx_crm_subscription_case_grant
  ON crm_subscription_events(tenant,usage_case_id,usage_code)
  WHERE usage_case_id IS NOT NULL;
