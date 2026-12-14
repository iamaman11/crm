-- P378: the signed adapter must explicitly attest a sender; a From header alone never authorizes Case creation.
ALTER TABLE crm_email_accounts ADD COLUMN auto_case_queue_id TEXT;
ALTER TABLE crm_email_accounts ADD COLUMN intake_config_version INTEGER NOT NULL DEFAULT 1 CHECK(intake_config_version>0);
ALTER TABLE crm_email_observations ADD COLUMN intake_contact_id TEXT;
ALTER TABLE crm_email_observations ADD COLUMN intake_contact_version INTEGER;
ALTER TABLE crm_email_observations ADD COLUMN intake_adapter_version INTEGER;
ALTER TABLE crm_email_observations ADD COLUMN intake_config_version INTEGER;
CREATE INDEX crm_email_intake_pending ON crm_email_observations(tenant,account_id,message_key) WHERE intake_contact_id IS NOT NULL;

CREATE TRIGGER crm_email_intake_account_guard BEFORE INSERT ON crm_email_accounts
WHEN NEW.auto_case_queue_id IS NOT NULL AND (NEW.ingress_adapter_identity IS NULL OR NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1))
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_INTAKE_QUEUE_INVALID'); END;

CREATE VIEW crm_email_intake_records AS
 SELECT o.tenant,o.account_id source_id,o.message_key record_id,cp.party_id,cp.id contact_point_id,
 cp.version contact_version,a.auto_case_queue_id queue_id,o.ingress_request_id request_id,o.ingress_actor_identity actor_identity
 FROM crm_email_observations o JOIN crm_email_accounts a ON a.tenant=o.tenant AND a.account_id=o.account_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=a.ingress_adapter_identity AND u.active=1 AND u.role='admin'
 JOIN crm_contact_point_records cp ON cp.tenant=o.tenant AND cp.id=o.intake_contact_id AND cp.version=o.intake_contact_version
 JOIN crm_support_queues q ON q.tenant=a.tenant AND q.id=a.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE o.direction='inbound' AND o.ingress_key IS NOT NULL AND o.ingress_actor_identity=u.email
 AND o.intake_adapter_version=u.version AND o.intake_config_version=a.intake_config_version
 AND json_extract(cp.state,'$.kind')='email' AND json_extract(cp.state,'$.status')='active'
 AND json_extract(cp.state,'$.verification.state')='verified'
 AND (json_extract(cp.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_from_unix_nanos') AS INTEGER)<=unixepoch('now')*1000000000)
 AND (json_extract(cp.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_until_unix_nanos') AS INTEGER)>unixepoch('now')*1000000000);

-- Insertion and Support commit both check original live contact and authority.
CREATE TRIGGER crm_email_intake_pin_guard AFTER INSERT ON crm_email_observations
WHEN NEW.intake_contact_id IS NOT NULL OR NEW.intake_contact_version IS NOT NULL
 OR NEW.intake_adapter_version IS NOT NULL OR NEW.intake_config_version IS NOT NULL
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_email_intake_records x
 WHERE x.tenant=NEW.tenant AND x.source_id=NEW.account_id AND x.record_id=NEW.message_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_INTAKE_PIN_FENCE') END;
END;

DROP TRIGGER crm_support_communication_origin_guard;
CREATE TRIGGER crm_support_communication_origin_guard BEFORE INSERT ON crm_support_cases
WHEN NEW.communication_channel IS NOT NULL OR NEW.communication_source_id IS NOT NULL
 OR NEW.communication_record_id IS NOT NULL OR NEW.communication_contact_version IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.communication_channel IS NULL OR NEW.communication_channel NOT IN ('web_chat','sms','telephony','telegram','email')
 OR NEW.portal_intake_grant_id IS NOT NULL OR NEW.account_id IS NOT NULL
 OR NEW.party_id IS NULL OR NEW.assignee IS NOT NULL
 OR (NEW.communication_channel='web_chat' AND NOT EXISTS(
   SELECT 1 FROM crm_web_chat_events e
   JOIN crm_web_chat_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id
   JOIN crm_web_chat_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE e.tenant=NEW.tenant AND e.source_id=NEW.communication_source_id
   AND e.entry_id=NEW.communication_record_id AND (e.kind='visitor' OR (e.kind='handoff' AND EXISTS(SELECT 1 FROM crm_web_chat_events v WHERE v.tenant=e.tenant AND v.source_id=e.source_id AND v.thread_id=e.thread_id AND v.participant_source_id=e.participant_source_id AND v.kind='visitor' AND v.provider_sequence<e.provider_sequence)))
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
 OR (NEW.communication_channel='telegram' AND (NEW.actor<>'service:telegram-runtime' OR NOT EXISTS(
 SELECT 1 FROM crm_telegram_intake_records x WHERE x.tenant=NEW.tenant AND x.source_id=NEW.communication_source_id
 AND x.record_id=NEW.communication_record_id AND x.party_id=NEW.party_id AND x.contact_version=NEW.communication_contact_version
 AND x.queue_id=NEW.queue_id AND x.request_id=NEW.request_id)))
 OR (NEW.communication_channel='email' AND NOT EXISTS(
 SELECT 1 FROM crm_email_intake_records x WHERE x.tenant=NEW.tenant AND x.source_id=NEW.communication_source_id
 AND x.record_id=NEW.communication_record_id AND x.party_id=NEW.party_id AND x.contact_version=NEW.communication_contact_version
 AND x.queue_id=NEW.queue_id AND x.request_id=NEW.request_id AND x.actor_identity=NEW.actor))
 THEN RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_FENCE') END;
END;

DROP VIEW crm_communication_intake_pending;
CREATE VIEW crm_communication_intake_pending AS
 SELECT 'web_chat' channel,e.tenant,e.source_id,e.entry_id record_id,e.actor_identity,e.request_id
 FROM crm_web_chat_events e JOIN crm_web_chat_sources s ON s.tenant=e.tenant AND s.source_id=e.source_id
 JOIN crm_web_chat_participant_links l ON l.tenant=e.tenant AND l.source_id=e.source_id AND l.participant_source_id=e.participant_source_id
 JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.party_id=l.party_id AND cp.version=e.intake_contact_version
 JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity AND u.active=1 AND u.role='admin'
 JOIN crm_support_queues q ON q.tenant=s.tenant AND q.id=s.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE e.intake_contact_version IS NOT NULL AND (e.kind='visitor' OR (e.kind='handoff' AND EXISTS(SELECT 1 FROM crm_web_chat_events v WHERE v.tenant=e.tenant AND v.source_id=e.source_id AND v.thread_id=e.thread_id AND v.participant_source_id=e.participant_source_id AND v.kind='visitor' AND v.provider_sequence<e.provider_sequence))) AND s.enabled=1 AND s.version=e.source_version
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
 AND NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=e.tenant AND c.communication_channel=e.channel AND c.communication_source_id=e.source_id AND c.communication_record_id=e.record_id)
 UNION ALL
 SELECT 'telegram',x.tenant,x.source_id,x.record_id,x.actor_identity,x.request_id FROM crm_telegram_intake_records x
 WHERE NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=x.tenant AND c.communication_channel='telegram' AND c.communication_source_id=x.source_id AND c.communication_record_id=x.record_id)
 UNION ALL
 SELECT 'email',x.tenant,x.source_id,x.record_id,x.actor_identity,x.request_id FROM crm_email_intake_records x
 WHERE NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=x.tenant AND c.communication_channel='email' AND c.communication_source_id=x.source_id AND c.communication_record_id=x.record_id);
