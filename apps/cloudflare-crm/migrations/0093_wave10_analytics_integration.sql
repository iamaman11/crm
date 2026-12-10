-- Frozen bridge-only evidence for already-scanned open deals outside the
-- quota period/scope. Original source counts, formula and reports stay intact.
-- Historical reports are deliberately not backfilled.
CREATE TABLE crm_sales_performance_bridge_context (
 tenant TEXT NOT NULL,
 report_id TEXT NOT NULL,
 deal_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,report_id,deal_id),
 FOREIGN KEY(tenant,report_id) REFERENCES crm_sales_performance_reports(tenant,id) ON DELETE CASCADE,
 CHECK(json_extract(state,'$.deal_id')=deal_id),
 CHECK(json_extract(state,'$.disposition') IN ('outside_period','outside_scope'))
);
-- Bound current order economics cohort selection with original-owner indexes.
CREATE INDEX idx_crm_order_economics_period ON crm_order_records(tenant,created_at_unix_nanos,order_id);
CREATE INDEX idx_crm_order_economics_account_period ON crm_order_records(tenant,account_id,created_at_unix_nanos,order_id);
