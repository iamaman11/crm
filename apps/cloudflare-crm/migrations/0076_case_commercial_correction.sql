-- An audited correction is a new Case version, not a rewrite of history.
-- The pre-existing record CHECK accepts 'note' as a storage envelope. The
-- original receipt/event trigger projects a distinct commercial_correction
-- event with a mandatory reason. This avoids rebuilding FK-linked Case tables.
DROP TRIGGER crm_support_commercial_scope_immutable;
CREATE TRIGGER crm_support_commercial_correction_guard BEFORE UPDATE ON crm_support_cases
WHEN NEW.commercial_scope IS NOT OLD.commercial_scope BEGIN
 SELECT CASE WHEN NEW.event_kind<>'note' OR NEW.status='resolved' OR NEW.account_id IS NULL
  OR length(trim(NEW.note_text)) NOT BETWEEN 1 AND 4000
  OR EXISTS(SELECT 1 FROM crm_subscription_events u WHERE u.tenant=NEW.tenant
    AND u.usage_case_id=NEW.id AND u.usage_case_id IS NOT NULL
    AND (NEW.commercial_scope IS NULL
      OR u.contract_id IS NOT json_extract(NEW.commercial_scope,'$.contract_id')
      OR u.line_index IS NOT json_extract(NEW.commercial_scope,'$.line.line_index')))
  THEN RAISE(ABORT,'SUPPORT_COMMERCIAL_CORRECTION_CONFLICT') END;
END;

CREATE TRIGGER crm_support_commercial_scope_update_guard BEFORE UPDATE ON crm_support_cases
WHEN NEW.commercial_scope IS NOT OLD.commercial_scope AND NEW.commercial_scope IS NOT NULL BEGIN
 SELECT CASE WHEN NEW.account_id IS NULL
  OR json_extract(NEW.commercial_scope,'$.account_id') IS NOT NEW.account_id
  OR json_type(NEW.commercial_scope,'$.line.line_index') IS NOT 'integer'
  OR json_extract(NEW.commercial_scope,'$.line.line_index')<0
  OR json_type(NEW.commercial_scope,'$.as_of') IS NOT 'integer'
  OR CAST(json_extract(NEW.commercial_scope,'$.as_of')/1000000000 AS INTEGER) IS NOT NEW.updated_at
  OR NOT EXISTS (SELECT 1 FROM crm_contract_events e WHERE e.tenant=NEW.tenant
    AND e.account_id=NEW.account_id
    AND e.contract_id=json_extract(NEW.commercial_scope,'$.contract_id')
    AND e.version=json_extract(NEW.commercial_scope,'$.contract_version')
    AND e.version=(SELECT MAX(n.version) FROM crm_contract_events n WHERE n.tenant=e.tenant AND n.contract_id=e.contract_id)
    AND e.occurred_at<=json_extract(NEW.commercial_scope,'$.as_of')
    AND EXISTS (SELECT 1 FROM json_each(e.snapshot,'$.source.quote.quote.calculation.lines') item
      WHERE item.key=json_extract(NEW.commercial_scope,'$.line.line_index')
        AND json_extract(item.value,'$.price.catalog_item_id')=json_extract(NEW.commercial_scope,'$.line.catalog_item_id')
        AND json_extract(item.value,'$.price.catalog_item_version_id')=json_extract(NEW.commercial_scope,'$.line.catalog_item_version_id')
        AND json_extract(item.value,'$.price.price_book_version_id')=json_extract(NEW.commercial_scope,'$.line.price_book_version_id'))
    AND json_extract(NEW.commercial_scope,'$.contract_revision') IS (
      SELECT json_extract(revision.value,'$.version') FROM json_each(e.snapshot,'$.revisions') revision
      WHERE json_extract(revision.value,'$.terms.effective_from')<=json_extract(NEW.commercial_scope,'$.as_of')
      ORDER BY revision.key DESC LIMIT 1)
    AND json_extract(NEW.commercial_scope,'$.contract_state') IS CASE
      WHEN json_extract(e.snapshot,'$.execution.recorded_at') IS NULL
        OR json_extract(e.snapshot,'$.execution.recorded_at')>json_extract(NEW.commercial_scope,'$.as_of') THEN 'draft'
      WHEN json_extract(e.snapshot,'$.termination.effective_at')<=json_extract(NEW.commercial_scope,'$.as_of') THEN 'terminated'
      WHEN json_extract(NEW.commercial_scope,'$.contract_revision') IS NULL THEN 'scheduled'
      WHEN json_extract(NEW.commercial_scope,'$.as_of') >= (
        SELECT json_extract(revision.value,'$.terms.expires_at') FROM json_each(e.snapshot,'$.revisions') revision
        WHERE json_extract(revision.value,'$.version')=json_extract(NEW.commercial_scope,'$.contract_revision')
      ) THEN 'expired'
      ELSE 'active' END)
  OR (json_type(NEW.commercial_scope,'$.sla')='object'
      AND json_extract(NEW.commercial_scope,'$.contract_state') IS NOT 'active')
 THEN RAISE(ABORT,'SUPPORT_COMMERCIAL_SCOPE_CONFLICT') END;
END;

CREATE TRIGGER crm_case_service_instance_scope_update_guard BEFORE UPDATE ON crm_support_cases
WHEN NEW.commercial_scope IS NOT OLD.commercial_scope AND json_type(NEW.commercial_scope,'$.instance_warranty')='object'
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_service_instances_current i
   WHERE i.tenant=NEW.tenant
     AND i.instance_id=json_extract(NEW.commercial_scope,'$.instance_warranty.instance_id')
     AND i.version=json_extract(NEW.commercial_scope,'$.instance_warranty.version')
     AND i.account_id=json_extract(NEW.commercial_scope,'$.account_id')
     AND i.contract_id=json_extract(NEW.commercial_scope,'$.contract_id')
     AND i.line_index=json_extract(NEW.commercial_scope,'$.line.line_index')
     AND i.registered_contract_version=json_extract(NEW.commercial_scope,'$.instance_warranty.registered_contract_version')
     AND i.contract_revision=json_extract(NEW.commercial_scope,'$.instance_warranty.contract_revision')
     AND i.serial IS json_extract(NEW.commercial_scope,'$.instance_warranty.serial')
     AND i.occurred_at<=json_extract(NEW.commercial_scope,'$.as_of')
     AND COALESCE(json_extract(i.snapshot,'$.extensions[#-1].warranty_source'),json_extract(i.snapshot,'$.warranty_source'))=json_extract(NEW.commercial_scope,'$.instance_warranty.warranty_source')
     AND COALESCE(json_extract(i.snapshot,'$.extensions[#-1].terms'),json_extract(i.snapshot,'$.warranty')) IS json_extract(NEW.commercial_scope,'$.instance_warranty.terms')
     AND json_extract(i.snapshot,'$.extensions[#-1]') IS json_extract(NEW.commercial_scope,'$.instance_warranty.extension')
     AND json_extract(NEW.commercial_scope,'$.instance_warranty.evaluation.as_of')=json_extract(NEW.commercial_scope,'$.as_of')
 ) THEN RAISE(ABORT,'SUPPORT_CASE_SERVICE_INSTANCE_CONFLICT') END;
END;

-- The opposite write direction is fenced too: a concurrent correction
-- cannot allow an obsolete line to consume a new entitlement.
CREATE TRIGGER crm_subscription_case_scope_usage_guard BEFORE INSERT ON crm_subscription_events
WHEN NEW.usage_case_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_support_cases sc
   WHERE sc.tenant=NEW.tenant AND sc.id=NEW.usage_case_id
   AND sc.account_id=NEW.account_id
   AND (sc.commercial_scope IS NULL
      OR (NEW.contract_id=json_extract(sc.commercial_scope,'$.contract_id')
          AND NEW.line_index=json_extract(sc.commercial_scope,'$.line.line_index'))))
 THEN RAISE(ABORT,'SUBSCRIPTION_CASE_COMMERCIAL_LINE_MISMATCH') END;
END;

DROP TRIGGER crm_support_case_update_receipt;
CREATE TRIGGER crm_support_case_update_receipt AFTER UPDATE ON crm_support_cases BEGIN
 INSERT INTO crm_support_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'case',NEW.id,NEW.version,json_patch(json_object('id',NEW.id,'party_id',NEW.party_id,'account_id',NEW.account_id,'subject',NEW.subject,'description',NEW.description,'priority',NEW.priority,'status',NEW.status,'queue_id',NEW.queue_id,'team_id',NEW.team_id,'assignee',NEW.assignee,'version',NEW.version,'created_at',NEW.created_at,'updated_at',NEW.updated_at),CASE WHEN NEW.commercial_scope IS NULL THEN '{}' ELSE json_object('commercial_scope',NEW.commercial_scope) END),NEW.request_id);
 INSERT INTO crm_support_case_events(tenant,case_id,version,kind,from_status,to_status,reason,note_text,visibility,actor,occurred_at,request_id)
 VALUES(NEW.tenant,NEW.id,NEW.version,CASE WHEN NEW.commercial_scope IS NOT OLD.commercial_scope THEN 'commercial_correction' ELSE NEW.event_kind END,OLD.status,NEW.status,CASE WHEN NEW.commercial_scope IS NOT OLD.commercial_scope THEN NEW.note_text ELSE NEW.reason END,CASE WHEN NEW.commercial_scope IS NOT OLD.commercial_scope THEN '' ELSE NEW.note_text END,CASE WHEN NEW.event_kind='note' AND NEW.commercial_scope IS OLD.commercial_scope THEN 'internal' ELSE NULL END,NEW.actor,NEW.updated_at,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.case.'||CASE WHEN NEW.commercial_scope IS NOT OLD.commercial_scope THEN 'commercial_correction' ELSE NEW.event_kind END,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Reattaching an SLA to the corrected Case is one atomic batch with a
-- shared signed request and digest, not a free-standing clock reset.
DROP TRIGGER crm_support_case_sla_event_guard;
CREATE TRIGGER crm_support_case_sla_event_guard BEFORE INSERT ON crm_support_case_sla_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_case_sla_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p JOIN crm_support_calendar_versions c
    ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
    WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
    AND p.calendar_id=NEW.calendar_id AND p.calendar_version=NEW.calendar_version AND c.calculation_version=NEW.calculation_version)
 OR EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND
    (e.case_version>NEW.case_version OR e.occurred_at>NEW.occurred_at))
 OR (EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p
      JOIN crm_support_calendar_versions c ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
        AND p.contractual_only=1 AND p.active=1 AND c.active=1
        AND p.priority=sc.priority
        AND p.id=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.policy_id')
        AND p.version=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.version')))
 OR (NOT EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND (NEW.kind IN ('create','attach') OR NOT EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND e.policy_id=NEW.policy_id AND e.policy_version=NEW.policy_version))
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policies_current p JOIN crm_support_calendars_current c
      ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version AND p.active=1 AND c.active=1
      AND p.queue_id=sc.queue_id AND p.priority=sc.priority AND p.contractual_only=0))
 OR (NEW.kind IN ('create','assign','priority','start','resolve','reopen','escalate') AND NOT EXISTS (
    SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
      AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
      AND (sc.event_kind=NEW.kind OR (NEW.kind='escalate' AND sc.event_kind IN ('assign','priority')))
      AND (NEW.kind<>'escalate' OR (sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest))))
 OR (NEW.kind IN ('attach','pause','resume') AND EXISTS (
    SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
    AND NOT (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason)))
 OR (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_case_sla_events p
    WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id)
    AND NOT EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 -- A new event must retain the first recorded breached deadline. A legacy
 -- current snapshot with negative remaining has an implicit breach at its due
 -- date; do not rewrite old rows or infer an earlier lost breach.
 SELECT CASE WHEN
   (NEW.first_response_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT 'integer')
   OR (NEW.resolution_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT 'integer')
   OR EXISTS(SELECT 1 FROM crm_support_case_sla_current p
      WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id
        AND (
          (COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
            CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
               CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END))
          OR
          (COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
            CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
               CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END))
        ))
 THEN RAISE(ABORT,'SUPPORT_SLA_BREACH_HISTORY_CONFLICT') END;
END;
