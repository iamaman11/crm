-- P379: retain the original phone conversation, while each message or
-- call leg retains its own immutable provider participant. Direct mode
-- preserves the exact preexisting source and receipt contract.
ALTER TABLE crm_phone_threads ADD COLUMN group_conversation INTEGER NOT NULL DEFAULT 0 CHECK(group_conversation IN (0,1));
ALTER TABLE crm_phone_events ADD COLUMN group_conversation INTEGER NOT NULL DEFAULT 0 CHECK(group_conversation IN (0,1));
DROP TRIGGER crm_phone_event_guard;
CREATE TRIGGER crm_phone_event_guard BEFORE INSERT ON crm_phone_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_phone_sources s JOIN crm_users u
   ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.channel=NEW.channel
   AND s.enabled=1 AND s.version=NEW.source_version AND s.adapter_identity=NEW.actor_identity
   AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_SOURCE_UNAUTHORIZED') END;
 SELECT CASE WHEN NEW.base_revision IS NOT (SELECT provider_revision FROM crm_phone_records
   WHERE tenant=NEW.tenant AND record_id=NEW.record_id)
 OR EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND (t.source_id<>NEW.source_id OR t.provider_thread_id<>NEW.provider_thread_id OR t.group_conversation<>NEW.group_conversation
   OR (t.group_conversation=0 AND t.participant_source_id<>NEW.participant_source_id)))
 OR EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.record_id=NEW.record_id
   AND (r.source_id<>NEW.source_id OR r.thread_id<>NEW.thread_id OR r.provider_record_id<>NEW.provider_record_id
   OR r.direction<>NEW.direction OR r.channel<>NEW.channel OR r.participant_source_id<>NEW.participant_source_id))
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_RECORD_FENCE') END;
 -- Exact revision classification is enforced again at the D1 write boundary.
 SELECT CASE WHEN NEW.channel='sms' AND NEW.direction<>'outbound' AND EXISTS(
   SELECT 1 FROM crm_sms_replies r WHERE r.tenant=NEW.tenant AND r.thread_id=NEW.thread_id
   AND r.provider_message_id=NEW.provider_record_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_PROVIDER_MESSAGE_CONFLICT') END;
 SELECT CASE WHEN NEW.disposition<>CASE
   WHEN NEW.base_revision IS NULL THEN 'advance'
   WHEN NEW.provider_revision<NEW.base_revision THEN 'older'
   WHEN NEW.body_digest IS NOT NULL AND EXISTS(SELECT 1 FROM crm_phone_record_bodies b
     WHERE b.tenant=NEW.tenant AND b.record_id=NEW.record_id AND b.body_digest<>NEW.body_digest) THEN 'conflict'
   WHEN NEW.provider_revision=NEW.base_revision THEN CASE WHEN NEW.status=(SELECT status FROM crm_phone_records
     WHERE tenant=NEW.tenant AND record_id=NEW.record_id)
     AND (NEW.body_digest IS NULL OR EXISTS(SELECT 1 FROM crm_phone_record_bodies b
       WHERE b.tenant=NEW.tenant AND b.record_id=NEW.record_id AND b.body_digest=NEW.body_digest))
     THEN 'replay' ELSE 'conflict' END
   WHEN EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.record_id=NEW.record_id
     AND (r.status=NEW.status
       OR (r.channel='sms' AND ((r.status='accepted' AND NEW.status IN ('delivered','read','bounced','failed'))
         OR (r.status='delivered' AND NEW.status='read')))
       OR (r.channel='telephony' AND ((r.status='ringing' AND NEW.status IN ('answered','ended','no_answer'))
         OR (r.status='answered' AND NEW.status='ended'))))) THEN 'advance'
   ELSE 'conflict' END
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_DISPOSITION_CONFLICT') END;
END;
DROP TRIGGER crm_phone_event_apply;
CREATE TRIGGER crm_phone_event_apply AFTER INSERT ON crm_phone_events BEGIN
 INSERT INTO crm_phone_threads(tenant,source_id,thread_id,provider_thread_id,participant_source_id,version,last_activity,inbound_count,group_conversation)
 VALUES(NEW.tenant,NEW.source_id,NEW.thread_id,NEW.provider_thread_id,NEW.participant_source_id,1,NEW.occurred_at,
 CASE WHEN NEW.direction='inbound' AND NEW.base_revision IS NULL THEN 1 ELSE 0 END,NEW.group_conversation)
 ON CONFLICT(tenant,thread_id) DO UPDATE SET version=version+1,
 inbound_count=inbound_count+CASE WHEN NEW.direction='inbound' AND NEW.base_revision IS NULL THEN 1 ELSE 0 END,
 last_activity=CASE WHEN NEW.disposition='advance' THEN max(last_activity,NEW.occurred_at) ELSE last_activity END;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,thread_id,operation,resource_version,
 disposition,actor_identity,command_digest,original_request_id)
 SELECT NEW.tenant,NEW.idem_key,NEW.source_id,NEW.record_id,NEW.thread_id,'observe',t.version,
 NEW.disposition,NEW.actor_identity,NEW.command_digest,NEW.request_id
 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.observe',
 NEW.record_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
DROP TRIGGER crm_phone_link_apply;
CREATE TRIGGER crm_phone_link_apply AFTER INSERT ON crm_phone_participant_links BEGIN
 UPDATE crm_phone_threads SET version=version+1 WHERE tenant=NEW.tenant AND source_id=NEW.source_id
   AND participant_source_id=NEW.participant_source_id AND group_conversation=0;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,'link_participant',NEW.base_version+1,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.link_participant',NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
DROP TRIGGER crm_web_chat_link_apply;
CREATE TRIGGER crm_web_chat_link_apply AFTER INSERT ON crm_web_chat_participant_links BEGIN
 UPDATE crm_web_chat_threads SET version=version+1 WHERE tenant=NEW.tenant
   AND source_id=NEW.source_id AND participant_source_id=NEW.participant_source_id AND group_conversation=0;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,'link_participant',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.link_participant',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_phone_group_mode_immutable BEFORE UPDATE OF group_conversation ON crm_phone_threads
WHEN NEW.group_conversation<>OLD.group_conversation
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_GROUP_MODE_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_group_link_guard BEFORE INSERT ON crm_phone_participant_links
WHEN EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_GROUP_LINK_REQUIRES_PARTICIPANT'); END;
CREATE TRIGGER crm_phone_group_case_guard BEFORE INSERT ON crm_phone_case_links
WHEN EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_GROUP_CASE_REQUIRES_PARTICIPANT'); END;
CREATE TRIGGER crm_phone_group_reply_guard BEFORE INSERT ON crm_sms_replies
WHEN EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SMS_GROUP_REPLY_REQUIRES_POLICY'); END;
CREATE TRIGGER crm_phone_group_reply_begin_guard BEFORE UPDATE ON crm_sms_replies
WHEN NEW.state='started' AND EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SMS_GROUP_REPLY_REQUIRES_POLICY'); END;
