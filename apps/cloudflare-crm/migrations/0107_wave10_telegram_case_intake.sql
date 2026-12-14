-- P378: reuse MTProto source identity and original Support owner, never a human impersonation.
ALTER TABLE crm_telegram_accounts ADD COLUMN auto_case_queue_id TEXT;
CREATE TRIGGER crm_telegram_intake_config_guard BEFORE INSERT ON crm_telegram_accounts
WHEN NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_QUEUE_INVALID'); END;
CREATE TRIGGER crm_telegram_intake_config_immutable BEFORE UPDATE ON crm_telegram_accounts
WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_CONFIG_IMMUTABLE'); END;
ALTER TABLE crm_telegram_messages ADD COLUMN intake_contact_version INTEGER;
ALTER TABLE crm_telegram_messages ADD COLUMN intake_session_generation INTEGER;
CREATE INDEX crm_telegram_intake_pending ON crm_telegram_messages(tenant,conversation_id,message_id) WHERE intake_contact_version IS NOT NULL;
CREATE VIEW crm_telegram_intake_authority AS
 SELECT a.tenant,a.account_id,c.conversation_id,c.peer_user_id,c.party_id,c.contact_point_id,cp.version contact_version,a.session_generation,a.auto_case_queue_id queue_id
 FROM crm_telegram_accounts a JOIN crm_telegram_conversations c ON c.tenant=a.tenant AND c.account_id=a.account_id
 JOIN crm_contact_point_records cp ON cp.tenant=c.tenant AND cp.id=c.contact_point_id AND cp.party_id=c.party_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=a.created_by AND u.active=1 AND u.role='admin'
 JOIN crm_telegram_account_readers r ON r.tenant=a.tenant AND r.account_id=a.account_id AND r.identity=a.created_by
 JOIN crm_support_queues q ON q.tenant=a.tenant AND q.id=a.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE a.status IN ('active','sync_gap') AND c.status<>'suppressed'
 AND json_extract(cp.state,'$.kind')='messaging' AND json_extract(cp.state,'$.status')='active'
 AND json_extract(cp.state,'$.verification.state')='verified'
 AND json_extract(cp.state,'$.normalized_value')='telegram:'||CAST(c.peer_user_id AS TEXT)
 AND (json_extract(cp.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_from_unix_nanos') AS INTEGER)<=unixepoch('now')*1000000000)
 AND (json_extract(cp.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_until_unix_nanos') AS INTEGER)>unixepoch('now')*1000000000);

CREATE TRIGGER crm_telegram_intake_pin_guard BEFORE INSERT ON crm_telegram_messages
WHEN NEW.intake_contact_version IS NOT NULL OR NEW.intake_session_generation IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.direction<>'inbound' OR NEW.origin<>'telegram' OR NEW.state='tombstoned'
 OR NEW.recorded_by<>'service:telegram-runtime' OR NOT EXISTS(
 SELECT 1 FROM crm_telegram_intake_authority a WHERE a.tenant=NEW.tenant AND a.conversation_id=NEW.conversation_id
 AND a.contact_version=NEW.intake_contact_version AND a.session_generation=NEW.intake_session_generation AND a.peer_user_id=NEW.sender_user_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_PIN_FENCE') END;
END;
CREATE TRIGGER crm_telegram_intake_pin_immutable BEFORE UPDATE ON crm_telegram_messages
WHEN NEW.intake_contact_version IS NOT OLD.intake_contact_version OR NEW.intake_session_generation IS NOT OLD.intake_session_generation
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_PIN_IMMUTABLE'); END;
CREATE VIEW crm_telegram_intake_records AS
 SELECT a.tenant,a.account_id source_id,m.message_id record_id,a.party_id,a.contact_point_id,a.contact_version,a.queue_id,
 m.request_id,'service:telegram-runtime' actor_identity
 FROM crm_telegram_messages m JOIN crm_telegram_intake_authority a ON a.tenant=m.tenant AND a.conversation_id=m.conversation_id
 WHERE m.intake_contact_version=a.contact_version AND m.intake_session_generation=a.session_generation
 AND m.direction='inbound' AND m.origin='telegram' AND m.state<>'tombstoned' AND m.sender_user_id=a.peer_user_id
 AND m.recorded_by='service:telegram-runtime';

DROP TRIGGER crm_support_case_insert_guard;
CREATE TRIGGER crm_support_case_insert_guard BEFORE INSERT ON crm_support_cases BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'open' OR NEW.event_kind<>'create' OR NEW.reason<>'' OR NEW.note_text<>'' OR NEW.created_at<>NEW.updated_at OR NOT ((NEW.portal_intake_grant_id IS NULL AND (EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') OR (NEW.communication_channel='telegram' AND NEW.actor='service:telegram-runtime' AND EXISTS(SELECT 1 FROM crm_telegram_intake_records x WHERE x.tenant=NEW.tenant AND x.source_id=NEW.communication_source_id AND x.record_id=NEW.communication_record_id AND x.party_id=NEW.party_id AND x.contact_version=NEW.communication_contact_version AND x.queue_id=NEW.queue_id AND x.request_id=NEW.request_id)))) OR (NEW.portal_intake_grant_id IS NOT NULL AND EXISTS (SELECT 1 FROM crm_support_portal_grant_authority g JOIN crm_support_cases root ON root.tenant=g.tenant AND root.id=g.case_id
 WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.portal_intake_grant_id AND g.subject=NEW.actor AND g.allow_intake=1
 AND g.expires_at>NEW.created_at AND (g.valid_from IS NULL OR g.valid_from<=NEW.created_at*1000000000)
 AND (g.valid_until IS NULL OR g.valid_until>NEW.created_at*1000000000)
 AND NEW.party_id=g.party_id AND NEW.account_id IS root.account_id AND NEW.queue_id=root.queue_id
 AND NEW.priority='normal' AND NEW.assignee IS NULL AND NEW.commercial_scope IS NULL
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1)))) OR NOT (NEW.account_id IS NULL OR EXISTS (SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND (NEW.party_id IS NULL OR EXISTS (SELECT 1 FROM json_each(a.state,'$.party_associations') p WHERE json_extract(p.value,'$.party_id')=NEW.party_id)))) OR NOT EXISTS (SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1 AND q.team_id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND (NEW.assignee IS NULL OR EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') r JOIN crm_users u ON u.email=r.value AND u.tenant_id=t.tenant WHERE u.email=NEW.assignee AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))) THEN RAISE(ABORT,'SUPPORT_CASE_CREATE_INVALID') END;
END;
DROP TRIGGER crm_support_communication_origin_guard;
CREATE TRIGGER crm_support_communication_origin_guard BEFORE INSERT ON crm_support_cases
WHEN NEW.communication_channel IS NOT NULL OR NEW.communication_source_id IS NOT NULL
 OR NEW.communication_record_id IS NOT NULL OR NEW.communication_contact_version IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.communication_channel IS NULL OR NEW.communication_channel NOT IN ('web_chat','sms','telephony','telegram')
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
 WHERE NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=x.tenant AND c.communication_channel='telegram' AND c.communication_source_id=x.source_id AND c.communication_record_id=x.record_id);
