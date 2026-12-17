-- Transaction-time eligibility for the existing Orders create operation.
-- A read-only join of original Sales and Account evidence, no copied state.
-- Keep the existing accepted-revision semantics: a later revision does not
-- silently replace the exact customer-accepted revision requested by Orders.
CREATE VIEW crm_order_create_authority AS
SELECT q.tenant,q.quote_id,q.revision AS quote_revision,
 q.version AS accepted_event_version,
 q.occurred_at_unix_nanos AS accepted_event_at_unix_nanos,
 q.request_id AS accepted_request_id,
 json_extract(q.snapshot,'$.calculation.lines[0].price.customer_account_id') AS account_id
FROM crm_sales_quote_events q
WHERE q.action='accept' AND q.status='accepted' AND q.acceptance_evidence IS NOT NULL
 AND q.version=(SELECT MAX(p.version) FROM crm_sales_quote_events p
 WHERE p.tenant=q.tenant AND p.quote_id=q.quote_id AND p.revision=q.revision)
 AND json_type(q.snapshot,'$.calculation.lines[0].price')='object'
 AND (json_extract(q.snapshot,'$.calculation.lines[0].price.customer_account_id') IS NULL
 OR EXISTS(SELECT 1 FROM crm_account_records a
 WHERE a.tenant=q.tenant AND a.id=json_extract(q.snapshot,'$.calculation.lines[0].price.customer_account_id')
 AND json_extract(a.state,'$.status')='active'));
