-- C108/P378: source policy is versioned by the existing source owner.
DROP TRIGGER crm_web_chat_intake_config_immutable;
DROP TRIGGER crm_web_chat_source_update_guard;
CREATE TRIGGER crm_web_chat_source_update_guard BEFORE UPDATE ON crm_web_chat_sources BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id
 OR NEW.site_origin<>OLD.site_origin OR NEW.label<>OLD.label OR NEW.adapter_identity<>OLD.adapter_identity
 OR NEW.version<>OLD.version+1 OR (NEW.enabled=OLD.enabled AND NEW.auto_case_queue_id IS OLD.auto_case_queue_id)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 OR (NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id AND NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_SOURCE_VERSION_OR_AUTHORITY') END;
END;
DROP TRIGGER crm_web_chat_source_update_receipt;
CREATE TRIGGER crm_web_chat_source_update_receipt AFTER UPDATE ON crm_web_chat_sources BEGIN
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,
 operation,actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,NEW.version,'set_enabled',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
 THEN 'communications.web_chat.source.configure_intake' ELSE 'communications.web_chat.source.set_enabled' END,
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
DROP TRIGGER crm_phone_intake_config_immutable;
DROP TRIGGER crm_phone_source_update_guard;
CREATE TRIGGER crm_phone_source_update_guard BEFORE UPDATE ON crm_phone_sources BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.channel<>OLD.channel OR NEW.label<>OLD.label OR NEW.adapter_identity<>OLD.adapter_identity OR NEW.version<>OLD.version+1 OR (NEW.enabled=OLD.enabled AND NEW.auto_case_queue_id IS OLD.auto_case_queue_id)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 OR (NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id AND NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1))
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_SOURCE_FENCE') END;
END;
DROP TRIGGER crm_phone_source_update_receipt;
CREATE TRIGGER crm_phone_source_update_receipt AFTER UPDATE ON crm_phone_sources BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,'set_enabled',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
 THEN 'communications.phone.source.configure_intake' ELSE 'communications.phone.source.set_enabled' END,
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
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
   AND e.actor_identity=s.adapter_identity AND NEW.actor=s.adapter_identity AND s.enabled=1 AND s.version=e.source_version
   AND u.active=1 AND u.role='admin' AND s.auto_case_queue_id=NEW.queue_id
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id
   AND cp.version=NEW.communication_contact_version))
 THEN RAISE(ABORT,'SUPPORT_COMMUNICATION_ORIGIN_FENCE') END;
END;
