-- P379: resolve individual observed participants through original source-scoped links.
-- Group-level recipient/Case authority is not inferred from these links.
CREATE INDEX crm_web_chat_participant_observation ON crm_web_chat_events(tenant,source_id,participant_source_id,thread_id) WHERE kind='visitor';
DROP TRIGGER crm_web_chat_group_link_guard;
DROP TRIGGER crm_web_chat_link_guard;
CREATE TRIGGER crm_web_chat_link_guard BEFORE INSERT ON crm_web_chat_participant_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND ((t.group_conversation=0 AND t.participant_source_id=NEW.participant_source_id)
     OR (t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_web_chat_events e
       WHERE e.tenant=t.tenant AND e.source_id=t.source_id AND e.thread_id=t.thread_id
       AND e.participant_source_id=NEW.participant_source_id AND e.kind='visitor'))))
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
   AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_LINK_FENCE') END;
END;
DROP TRIGGER crm_web_chat_link_apply;
CREATE TRIGGER crm_web_chat_link_apply AFTER INSERT ON crm_web_chat_participant_links BEGIN
 UPDATE crm_web_chat_threads SET version=version+1 WHERE crm_web_chat_threads.tenant=NEW.tenant AND crm_web_chat_threads.source_id=NEW.source_id
   AND ((crm_web_chat_threads.group_conversation=0 AND crm_web_chat_threads.participant_source_id=NEW.participant_source_id)
     OR (crm_web_chat_threads.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_web_chat_events e
       WHERE e.tenant=crm_web_chat_threads.tenant AND e.source_id=crm_web_chat_threads.source_id AND e.thread_id=crm_web_chat_threads.thread_id
       AND e.participant_source_id=NEW.participant_source_id AND e.kind='visitor')));
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,'link_participant',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.link_participant',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE INDEX crm_phone_participant_observation ON crm_phone_events(tenant,source_id,participant_source_id,thread_id) WHERE disposition='advance';
DROP TRIGGER crm_phone_group_link_guard;
DROP TRIGGER crm_phone_link_guard;
CREATE TRIGGER crm_phone_link_guard BEFORE INSERT ON crm_phone_participant_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND ((t.group_conversation=0 AND t.participant_source_id=NEW.participant_source_id)
     OR (t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_phone_events e
       WHERE e.tenant=t.tenant AND e.source_id=t.source_id AND e.thread_id=t.thread_id
       AND e.participant_source_id=NEW.participant_source_id AND e.disposition='advance'))))
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
   AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_LINK_FENCE') END;
END;
DROP TRIGGER crm_phone_link_apply;
CREATE TRIGGER crm_phone_link_apply AFTER INSERT ON crm_phone_participant_links BEGIN
 UPDATE crm_phone_threads SET version=version+1 WHERE crm_phone_threads.tenant=NEW.tenant AND crm_phone_threads.source_id=NEW.source_id
   AND ((crm_phone_threads.group_conversation=0 AND crm_phone_threads.participant_source_id=NEW.participant_source_id)
     OR (crm_phone_threads.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_phone_events e
       WHERE e.tenant=crm_phone_threads.tenant AND e.source_id=crm_phone_threads.source_id AND e.thread_id=crm_phone_threads.thread_id
       AND e.participant_source_id=NEW.participant_source_id AND e.disposition='advance')));
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,'link_participant',NEW.base_version+1,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.link_participant',NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
