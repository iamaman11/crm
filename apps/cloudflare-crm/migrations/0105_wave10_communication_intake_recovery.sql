-- C108/P378: pin intake eligibility in the original immutable observation.
-- Existing observations are not retroactively made eligible.
ALTER TABLE crm_web_chat_events ADD COLUMN intake_contact_version INTEGER;
ALTER TABLE crm_phone_events ADD COLUMN intake_contact_version INTEGER;
CREATE INDEX crm_web_chat_intake_pending ON crm_web_chat_events(tenant,source_id,entry_id) WHERE intake_contact_version IS NOT NULL;
CREATE INDEX crm_phone_intake_pending ON crm_phone_events(tenant,source_id,record_id) WHERE intake_contact_version IS NOT NULL;
CREATE TRIGGER crm_web_chat_intake_observation_guard BEFORE INSERT ON crm_web_chat_events
WHEN NEW.intake_contact_version IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_web_chat_sources s JOIN crm_web_chat_participant_links l ON l.tenant=s.tenant AND l.source_id=s.source_id AND l.participant_source_id=NEW.participant_source_id
 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id
 WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.version=NEW.source_version AND s.enabled=1
 AND s.auto_case_queue_id IS NOT NULL AND cp.version=NEW.intake_contact_version AND NEW.kind='visitor')
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_OBSERVATION_FENCE'); END;
CREATE TRIGGER crm_phone_intake_observation_guard BEFORE INSERT ON crm_phone_events
WHEN NEW.intake_contact_version IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_phone_sources s JOIN crm_phone_participant_links l ON l.tenant=s.tenant AND l.source_id=s.source_id AND l.participant_source_id=NEW.participant_source_id
 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id
 WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.version=NEW.source_version AND s.enabled=1
 AND s.auto_case_queue_id IS NOT NULL AND cp.version=NEW.intake_contact_version AND NEW.direction='inbound' AND NEW.disposition='advance' AND NEW.base_revision IS NULL)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_INTAKE_OBSERVATION_FENCE'); END;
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
   AND e.actor_identity=s.adapter_identity AND NEW.actor=s.adapter_identity AND s.enabled=1 AND s.version=e.source_version
   AND u.active=1 AND u.role='admin' AND s.auto_case_queue_id=NEW.queue_id
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id
   AND cp.version=NEW.communication_contact_version AND e.intake_contact_version=cp.version))
 OR (NEW.communication_channel IN ('sms','telephony') AND NOT EXISTS(
   SELECT 1 FROM crm_phone_events e
   JOIN crm_phone_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id AND s.channel=e.channel
   JOIN crm_phone_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE e.tenant=NEW.tenant AND e.source_id=NEW.communication_source_id
   AND e.record_id=NEW.communication_record_id AND e.channel=NEW.communication_channel
   AND e.direction='inbound' AND e.disposition='advance' AND e.base_revision IS NULL
   AND e.actor_identity=s.adapter_identity AND NEW.actor=s.adapter_identity AND s.enabled=1 AND s.version=e.source_version
   AND u.active=1 AND u.role='admin' AND s.auto_case_queue_id=NEW.queue_id
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id
   AND cp.version=NEW.communication_contact_version AND e.intake_contact_version=cp.version))
 THEN RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_FENCE') END;
END;

CREATE TABLE crm_communication_intake_cursor (
 id INTEGER PRIMARY KEY CHECK(id=1),
 channel TEXT NOT NULL, tenant TEXT NOT NULL, source_id TEXT NOT NULL, record_id TEXT NOT NULL
);
CREATE VIEW crm_communication_intake_pending AS
 SELECT 'web_chat' channel,e.tenant,e.source_id,e.entry_id record_id,e.actor_identity,e.request_id
 FROM crm_web_chat_events e JOIN crm_web_chat_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id
 JOIN crm_web_chat_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id AND cp.version=e.intake_contact_version
 JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity AND u.active=1 AND u.role='admin'
 JOIN crm_support_queues q ON q.tenant=s.tenant AND q.id=s.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE e.intake_contact_version IS NOT NULL AND e.kind='visitor' AND s.enabled=1 AND s.version=e.source_version
 AND s.adapter_identity=e.actor_identity AND NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=e.tenant AND c.communication_channel='web_chat' AND c.communication_source_id=e.source_id AND c.communication_record_id=e.entry_id)
 UNION ALL
 SELECT e.channel,e.tenant,e.source_id,e.record_id,e.actor_identity,e.request_id
 FROM crm_phone_events e JOIN crm_phone_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id AND s.channel=e.channel
 JOIN crm_phone_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id AND cp.version=e.intake_contact_version
 JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity AND u.active=1 AND u.role='admin'
 JOIN crm_support_queues q ON q.tenant=s.tenant AND q.id=s.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE e.intake_contact_version IS NOT NULL AND e.direction='inbound' AND e.disposition='advance' AND e.base_revision IS NULL
 AND s.enabled=1 AND s.version=e.source_version AND s.adapter_identity=e.actor_identity
 AND NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=e.tenant AND c.communication_channel=e.channel AND c.communication_source_id=e.source_id AND c.communication_record_id=e.record_id);
