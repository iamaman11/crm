-- The original Sales event is the single point of commercial review commit.
-- Recheck the human reviewer's current tenant membership at the write boundary,
-- independently of the earlier signed Access check and immutable revision CAS.
CREATE TRIGGER crm_sales_quote_review_live_authority
BEFORE INSERT ON crm_sales_quote_events
WHEN NEW.action IN ('approve','reject')
 AND NOT EXISTS (
   SELECT 1 FROM crm_users u
   WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor
     AND u.active=1 AND u.role='admin'
     AND u.email NOT LIKE 'service:%'
     AND u.email<>NEW.author
 )
BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_REVIEWER_AUTHORITY_MISSING');
END;
