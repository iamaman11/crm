-- P379: retain the original case-link event streams and direct receipt digests.
-- A group association is keyed by its observed participant within the thread.

ALTER TABLE crm_web_chat_case_links ADD COLUMN participant_source_id TEXT;
CREATE INDEX crm_web_chat_participant_case_history
 ON crm_web_chat_case_links(tenant,thread_id,participant_source_id,base_version);
DROP TRIGGER crm_web_chat_group_case_guard;
DROP TRIGGER crm_web_chat_case_link_guard;
DROP VIEW crm_web_chat_current_case_links;
CREATE VIEW crm_web_chat_current_case_links AS
 SELECT l.tenant,l.thread_id,l.case_id,l.party_id FROM crm_web_chat_case_links l
 WHERE l.participant_source_id IS NULL AND NOT EXISTS(SELECT 1 FROM crm_web_chat_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.participant_source_id IS NULL
 AND newer.base_version>l.base_version);
CREATE VIEW crm_web_chat_participant_case_links AS
 SELECT l.tenant,l.thread_id,l.participant_source_id,l.case_id,l.party_id FROM crm_web_chat_case_links l
 WHERE l.participant_source_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_web_chat_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.participant_source_id=l.participant_source_id
 AND newer.base_version>l.base_version);
CREATE TRIGGER crm_web_chat_case_link_guard BEFORE INSERT ON crm_web_chat_case_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t
   JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
   AND l.participant_source_id=COALESCE(NEW.participant_source_id,t.participant_source_id)
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version
   AND ((t.group_conversation=0 AND NEW.participant_source_id IS NULL)
     OR (t.group_conversation=1 AND NEW.participant_source_id IS NOT NULL AND EXISTS(
       SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.source_id=t.source_id
       AND e.thread_id=t.thread_id AND e.participant_source_id=NEW.participant_source_id AND e.kind='visitor'))))
 OR (NEW.case_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c
   WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.party_id=NEW.party_id AND c.version=NEW.case_version))
 OR NEW.case_id IS (SELECT l.case_id FROM crm_web_chat_case_links l
   WHERE l.tenant=NEW.tenant AND l.thread_id=NEW.thread_id AND l.participant_source_id IS NEW.participant_source_id
   ORDER BY l.base_version DESC LIMIT 1)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_CASE_LINK_FENCE') END;
END;

ALTER TABLE crm_phone_case_links ADD COLUMN participant_source_id TEXT;
CREATE INDEX crm_phone_participant_case_history
 ON crm_phone_case_links(tenant,thread_id,participant_source_id,base_version);
DROP TRIGGER crm_phone_group_case_guard;
DROP TRIGGER crm_phone_case_link_guard;
DROP VIEW crm_phone_current_case_links;
CREATE VIEW crm_phone_current_case_links AS
 SELECT l.tenant,l.thread_id,l.case_id,l.party_id FROM crm_phone_case_links l
 WHERE l.participant_source_id IS NULL AND NOT EXISTS(SELECT 1 FROM crm_phone_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.participant_source_id IS NULL
 AND newer.base_version>l.base_version);
CREATE VIEW crm_phone_participant_case_links AS
 SELECT l.tenant,l.thread_id,l.participant_source_id,l.case_id,l.party_id FROM crm_phone_case_links l
 WHERE l.participant_source_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_phone_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.participant_source_id=l.participant_source_id
 AND newer.base_version>l.base_version);
CREATE TRIGGER crm_phone_case_link_guard BEFORE INSERT ON crm_phone_case_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t
   JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
   AND l.participant_source_id=COALESCE(NEW.participant_source_id,t.participant_source_id)
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version
   AND ((t.group_conversation=0 AND NEW.participant_source_id IS NULL)
     OR (t.group_conversation=1 AND NEW.participant_source_id IS NOT NULL AND EXISTS(
       SELECT 1 FROM crm_phone_events e WHERE e.tenant=t.tenant AND e.source_id=t.source_id
       AND e.thread_id=t.thread_id AND e.participant_source_id=NEW.participant_source_id AND e.disposition='advance'))))
 OR (NEW.case_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c
   WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.party_id=NEW.party_id AND c.version=NEW.case_version))
 OR NEW.case_id IS (SELECT l.case_id FROM crm_phone_case_links l
   WHERE l.tenant=NEW.tenant AND l.thread_id=NEW.thread_id AND l.participant_source_id IS NEW.participant_source_id
   ORDER BY l.base_version DESC LIMIT 1)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_CASE_LINK_FENCE') END;
END;
