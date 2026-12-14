-- C108/P378: original Support Case owns immutable communication provenance.
-- An absent queue means explicit manual intake only.
ALTER TABLE crm_web_chat_sources ADD COLUMN auto_case_queue_id TEXT;
CREATE TRIGGER crm_web_chat_intake_config_guard BEFORE INSERT ON crm_web_chat_sources
WHEN NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_QUEUE_INVALID'); END;
CREATE TRIGGER crm_web_chat_intake_config_immutable BEFORE UPDATE ON crm_web_chat_sources
WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_CONFIG_IMMUTABLE'); END;

ALTER TABLE crm_support_cases ADD COLUMN communication_channel TEXT;
ALTER TABLE crm_support_cases ADD COLUMN communication_source_id TEXT;
ALTER TABLE crm_support_cases ADD COLUMN communication_record_id TEXT;
ALTER TABLE crm_support_cases ADD COLUMN communication_contact_version INTEGER;
CREATE UNIQUE INDEX crm_support_case_communication_origin
 ON crm_support_cases(tenant,communication_channel,communication_source_id,communication_record_id)
 WHERE communication_record_id IS NOT NULL;
CREATE TRIGGER crm_support_communication_origin_guard BEFORE INSERT ON crm_support_cases
WHEN NEW.communication_channel IS NOT NULL OR NEW.communication_source_id IS NOT NULL
 OR NEW.communication_record_id IS NOT NULL OR NEW.communication_contact_version IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.communication_channel IS NOT 'web_chat'
 OR NEW.portal_intake_grant_id IS NOT NULL OR NEW.account_id IS NOT NULL
 OR NEW.party_id IS NULL OR NEW.assignee IS NOT NULL
 OR NOT EXISTS(
   SELECT 1 FROM crm_web_chat_events e
   JOIN crm_web_chat_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id
   JOIN crm_web_chat_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE e.tenant=NEW.tenant AND e.source_id=NEW.communication_source_id
   AND e.entry_id=NEW.communication_record_id AND e.kind='visitor'
   AND e.actor_identity=s.adapter_identity AND NEW.actor=s.adapter_identity AND s.enabled=1
   AND u.active=1 AND u.role='admin' AND s.auto_case_queue_id=NEW.queue_id
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id
   AND cp.version=NEW.communication_contact_version)
 THEN RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_FENCE') END;
END;
CREATE TRIGGER crm_support_communication_origin_immutable BEFORE UPDATE ON crm_support_cases
WHEN NEW.communication_channel IS NOT OLD.communication_channel
 OR NEW.communication_source_id IS NOT OLD.communication_source_id
 OR NEW.communication_record_id IS NOT OLD.communication_record_id
 OR NEW.communication_contact_version IS NOT OLD.communication_contact_version
BEGIN SELECT RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_IMMUTABLE'); END;
