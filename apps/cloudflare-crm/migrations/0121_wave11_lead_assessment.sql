-- Preserve existing manual Lead decisions and immutable post-image receipts.
-- The assessment is evidence from the original Sales owner, never a new lifecycle.
ALTER TABLE crm_sales_lead_records ADD COLUMN assessment_json TEXT
 CHECK (assessment_json IS NULL OR (status <> 'new' AND json_valid(assessment_json)));
ALTER TABLE crm_sales_lead_events ADD COLUMN assessment_json TEXT
 CHECK (assessment_json IS NULL OR (status <> 'new' AND json_valid(assessment_json)));

CREATE TRIGGER crm_sales_lead_assessment_immutable
BEFORE UPDATE ON crm_sales_lead_records
WHEN OLD.status <> 'new' AND NEW.assessment_json IS NOT OLD.assessment_json BEGIN
 SELECT RAISE(ABORT,'SALES_LEAD_ASSESSMENT_IMMUTABLE');
END;

DROP TRIGGER crm_sales_lead_changed;
CREATE TRIGGER crm_sales_lead_changed
AFTER UPDATE ON crm_sales_lead_records BEGIN
 INSERT INTO crm_sales_lead_events(tenant,id,original_party_id,name,status,reason,deal_id,version,idem_key,idem_digest,request_id,assessment_json)
 VALUES(NEW.tenant,NEW.id,NEW.original_party_id,NEW.name,NEW.status,NEW.reason,NEW.deal_id,NEW.version,NEW.idem_key,NEW.idem_digest,NEW.request_id,NEW.assessment_json);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE NEW.status WHEN 'qualified' THEN 'sales_leads.qualify' WHEN 'rejected' THEN 'sales_leads.reject' ELSE 'sales_leads.convert' END,
    NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
