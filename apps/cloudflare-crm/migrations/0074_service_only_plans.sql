-- Service-only plans do not require invented consumption grants.
-- Preserve existing plan versions, receipts and audit rows.
DROP TRIGGER crm_subscription_plan_guard;
CREATE TRIGGER crm_subscription_plan_guard BEFORE INSERT ON crm_subscription_plan_revisions BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_subscription_plan_revisions
    WHERE tenant=NEW.tenant AND plan_id=NEW.plan_id),1)
    THEN RAISE(ABORT,'SUBSCRIPTION_PLAN_VERSION_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.snapshot,'$.plan_id') IS NOT NEW.plan_id
    OR json_extract(NEW.snapshot,'$.version') IS NOT NEW.version
    OR json_extract(NEW.snapshot,'$.catalog_item_id') IS NOT NEW.catalog_item_id
    OR json_extract(NEW.snapshot,'$.catalog_item_version_id') IS NOT NEW.catalog_item_version_id
    OR json_extract(NEW.snapshot,'$.price_book_version_id') IS NOT NEW.price_book_version_id
    OR json_type(NEW.snapshot,'$.grants') IS NOT 'array'
    OR json_array_length(NEW.snapshot,'$.grants')>100
    OR (json_array_length(NEW.snapshot,'$.grants')=0
        AND json_type(NEW.snapshot,'$.service_terms.sla.defined') IS NOT 'object'
        AND json_type(NEW.snapshot,'$.service_terms.warranty.defined') IS NOT 'object')
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.grants') g
      WHERE json_type(g.value,'$.code') IS NOT 'text'
        OR length(trim(json_extract(g.value,'$.code')))=0
        OR json_type(g.value,'$.unit') IS NOT 'text'
        OR length(trim(json_extract(g.value,'$.unit')))=0
        OR json_type(g.value,'$.limit') IS NOT 'integer'
        OR json_extract(g.value,'$.limit')<=0)
    OR EXISTS(SELECT 1 FROM json_each(NEW.snapshot,'$.grants') g
      GROUP BY json_extract(g.value,'$.code') HAVING COUNT(*)>1)
    THEN RAISE(ABORT,'SUBSCRIPTION_PLAN_SNAPSHOT_INVALID') END;
END;
