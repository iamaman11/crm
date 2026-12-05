-- W6.2.1: contractual policies are versioned by Support, separately from
-- the unique operational default for each queue and priority. The queue on
-- a contractual policy is its administrative scope, not an automatic match.
-- Preserve old snapshots, receipts, audit, foreign keys and version history.
ALTER TABLE crm_support_sla_policy_versions
 ADD COLUMN contractual_only INTEGER NOT NULL DEFAULT 0 CHECK(contractual_only IN (0,1));

DROP TRIGGER crm_support_policy_version_guard;
CREATE TRIGGER crm_support_policy_version_guard BEFORE INSERT ON crm_support_sla_policy_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_sla_policy_versions WHERE tenant=NEW.tenant AND id=NEW.id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p WHERE p.tenant=NEW.tenant AND
    ((p.id=NEW.id AND (p.queue_id<>NEW.queue_id OR p.priority<>NEW.priority OR p.contractual_only<>NEW.contractual_only))
     OR (p.id<>NEW.id AND p.queue_id=NEW.queue_id AND p.priority=NEW.priority
       AND p.contractual_only=0 AND NEW.contractual_only=0)))
 OR (NEW.active=1 AND NOT EXISTS (SELECT 1 FROM crm_support_calendars_current c WHERE c.tenant=NEW.tenant AND c.id=NEW.calendar_id AND c.version=NEW.calendar_version AND c.active=1))
 THEN RAISE(ABORT,'SUPPORT_SLA_POLICY_CONFLICT') END;
END;
DROP TRIGGER crm_support_policy_version_receipt;
CREATE TRIGGER crm_support_policy_version_receipt AFTER INSERT ON crm_support_sla_policy_versions BEGIN
 INSERT INTO crm_support_sla_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'policy',NEW.id,NEW.version,
 json_patch(json_object('id',NEW.id,'version',NEW.version,'active',json(CASE WHEN NEW.active=1 THEN 'true' ELSE 'false' END),'queue_id',NEW.queue_id,'priority',NEW.priority,'calendar_id',NEW.calendar_id,'calendar_version',NEW.calendar_version,'first_response_seconds',NEW.first_response_seconds,'resolution_seconds',NEW.resolution_seconds),
   CASE WHEN NEW.contractual_only=1 THEN '{"contractual_only":true}' ELSE '{}' END),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.sla.policy.save',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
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
 OR ((NEW.kind IN ('create','attach') OR NOT EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND e.policy_id=NEW.policy_id AND e.policy_version=NEW.policy_version)) AND
    NOT EXISTS (SELECT 1 FROM crm_support_sla_policies_current p JOIN crm_support_calendars_current c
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
    SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
END;
