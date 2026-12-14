-- C108/P378: extend the same Support intake provenance to SMS and call records.
ALTER TABLE crm_phone_sources ADD COLUMN auto_case_queue_id TEXT;
CREATE TRIGGER crm_phone_intake_config_guard BEFORE INSERT ON crm_phone_sources
WHEN NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_QUEUE_INVALID'); END;
CREATE TRIGGER crm_phone_intake_config_immutable BEFORE UPDATE ON crm_phone_sources
WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_CONFIG_IMMUTABLE'); END;
DROP TRIGGER crm_support_communication_origin_guard;
CREATE TRIGGER crm_support_communication_origin_guard BEFORE INSERT ON crm_support_cases
WHEN NEW.communication_channel IS NOT NULL OR NEW.communication_source_id IS NOT NULL
 OR NEW.communication_record_id IS NOT NULL OR NEW.communication_contact_version IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.communication_channel IS NULL OR NEW.communication_channel NOT IN ('web_chat','sms','telephony')
 OR NEW.portal_intake_grant_id IS NOT NULL OR NEW.account_id IS NOT NULL
 OR NEW.party_id IS NULL OR NEW.assignee IS NOT NULL
 OR (NEW.communication_channel='web_chat' AND NOT EXISTS(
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
   AND cp.version=NEW.communication_contact_version))
 OR (NEW.communication_channel IN ('sms','telephony') AND NOT EXISTS(
   SELECT 1 FROM crm_phone_events e
   JOIN crm_phone_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id AND s.channel=e.channel
   JOIN crm_phone_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE e.tenant=NEW.tenant AND e.source_id=NEW.communication_source_id
   AND e.record_id=NEW.communication_record_id AND e.channel=NEW.communication_channel
   AND e.direction='inbound' AND e.disposition='advance' AND e.base_revision IS NULL
   AND e.actor_identity=s.adapter_identity AND NEW.actor=s.adapter_identity AND s.enabled=1
   AND u.active=1 AND u.role='admin' AND s.auto_case_queue_id=NEW.queue_id
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id
   AND cp.version=NEW.communication_contact_version))
 THEN RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_FENCE') END;
END;
