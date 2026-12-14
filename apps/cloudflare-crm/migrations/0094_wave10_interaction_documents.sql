-- Immutable Activities references to original issued Document artifacts.
-- No duplicate artifact bytes, file owner, or mutable attachment registry.
CREATE VIEW crm_activity_document_sources AS
 SELECT d.tenant,d.document_id,d.version,d.account_id,
 CASE json_extract(d.state,'$.facts.source.kind')
 WHEN 'quote' THEN (SELECT q.deal_id FROM crm_sales_quote_events q
   WHERE q.tenant=d.tenant AND q.quote_id=d.source_id AND q.version=d.source_version)
 WHEN 'order' THEN (SELECT q.deal_id FROM crm_order_events o
   JOIN crm_sales_quote_events q ON q.tenant=o.tenant AND q.quote_id=o.quote_id AND q.revision=o.quote_revision
   WHERE o.tenant=d.tenant AND o.order_id=d.source_id AND o.version=d.source_version
     AND o.account_id=d.account_id ORDER BY q.version DESC LIMIT 1)
 WHEN 'contract' THEN (SELECT q.deal_id FROM crm_contract_events c
   JOIN crm_sales_quote_events q ON q.tenant=c.tenant AND q.quote_id=c.quote_id AND q.revision=c.quote_revision
   WHERE c.tenant=d.tenant AND c.contract_id=d.source_id AND c.version=d.source_version
     AND c.account_id=d.account_id ORDER BY q.version DESC LIMIT 1)
 END AS deal_id
 FROM crm_document_events d WHERE d.status='issued';

CREATE TRIGGER crm_activity_interaction_document_guard
BEFORE INSERT ON crm_activity_interactions
WHEN json_type(NEW.state,'$.documents') IS NOT NULL
BEGIN
 SELECT CASE WHEN json_type(NEW.state,'$.documents')<>'array'
   OR json_array_length(NEW.state,'$.documents') NOT BETWEEN 1 AND 8
   OR json_extract(NEW.state,'$.kind')='telegram'
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
       AND u.email=NEW.actor AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
   OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.documents') a
       WHERE json_type(a.value,'$.document_id') IS NOT 'text'
          OR json_type(a.value,'$.version') IS NOT 'integer'
          OR json_type(a.value,'$.sha256') IS NOT 'text'
          OR length(json_extract(a.value,'$.sha256'))<>64
          OR json_extract(a.value,'$.sha256') GLOB '*[^0-9a-f]*'
          OR NOT EXISTS(SELECT 1 FROM crm_activity_document_sources d
             WHERE d.tenant=NEW.tenant AND d.account_id=NEW.account_id
               AND d.document_id=json_extract(a.value,'$.document_id')
               AND d.version=json_extract(a.value,'$.version')
               AND (NEW.deal_id IS NULL OR d.deal_id=NEW.deal_id)
               AND NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p
                 WHERE p.tenant=d.tenant AND p.document_id=d.document_id
                   AND (json_extract(p.state,'$.quarantined')=1
                     OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)
                        <=CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)))))
   OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.documents') a
       GROUP BY json_extract(a.value,'$.document_id'),json_extract(a.value,'$.version') HAVING COUNT(*)>1)
 THEN RAISE(ABORT,'ACTIVITIES_INTERACTION_DOCUMENT_FENCE') END;
END;
