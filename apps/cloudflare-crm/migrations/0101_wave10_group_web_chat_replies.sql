-- P379: a group reply must address an observed, verified visitor.
ALTER TABLE crm_web_chat_replies ADD COLUMN participant_source_id TEXT;
DROP TRIGGER crm_web_chat_group_reply_guard;
CREATE VIEW crm_web_chat_recipient_policy AS
 SELECT p.tenant,p.thread_id,NULL AS participant_source_id,p.party_id,p.contact_point_id,p.revision
 FROM crm_web_chat_reply_policy p JOIN crm_web_chat_threads t ON t.tenant=p.tenant AND t.thread_id=p.thread_id
 WHERE t.group_conversation=0
 UNION ALL
 SELECT t.tenant,t.thread_id,l.participant_source_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='web_chat')
 ) AS revision
 FROM crm_web_chat_threads t JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
 WHERE t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant
   AND e.source_id=t.source_id AND e.thread_id=t.thread_id AND e.participant_source_id=l.participant_source_id
   AND e.kind='visitor');
DROP TRIGGER crm_web_chat_reply_insert_guard;
CREATE TRIGGER crm_web_chat_reply_insert_guard BEFORE INSERT ON crm_web_chat_replies BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1 OR NEW.actor_identity<>NEW.employee_identity
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t JOIN crm_web_chat_sources s
   ON s.tenant=t.tenant AND s.source_id=t.source_id
   JOIN crm_web_chat_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=NEW.employee_identity
   JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=NEW.employee_identity
   JOIN crm_web_chat_recipient_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id AND p.participant_source_id IS NEW.participant_source_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id
   AND t.handling='human' AND t.assigned_identity=NEW.employee_identity AND t.version=NEW.thread_version
   AND s.enabled=1 AND s.version=NEW.source_version AND g.enabled=1 AND g.version=NEW.grant_version
   AND u.active=1 AND u.email NOT LIKE 'service:%' AND u.version=NEW.membership_version AND p.revision=NEW.policy_revision
   AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.thread_id=t.thread_id AND e.kind='visitor'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_QUEUE_FENCE') END;
END;
DROP TRIGGER crm_web_chat_reply_update_guard;
CREATE TRIGGER crm_web_chat_reply_update_guard BEFORE UPDATE ON crm_web_chat_replies BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.thread_id<>OLD.thread_id
 OR NEW.participant_source_id IS NOT OLD.participant_source_id
 OR NEW.reply_id<>OLD.reply_id OR NEW.employee_identity<>OLD.employee_identity
 OR NEW.source_version<>OLD.source_version OR NEW.grant_version<>OLD.grant_version
 OR NEW.membership_version<>OLD.membership_version OR NEW.thread_version<>OLD.thread_version
 OR NEW.body_ciphertext<>OLD.body_ciphertext OR NEW.nonce<>OLD.nonce OR NEW.key_version<>OLD.key_version
 OR NEW.queued_at<>OLD.queued_at OR NEW.version<>OLD.version+1
 OR NOT ((OLD.state='queued' AND NEW.state IN ('started','cancelled'))
      OR (OLD.state='started' AND NEW.state IN ('unknown','confirmed','rejected'))
      OR (OLD.state='unknown' AND NEW.state IN ('confirmed','rejected')))
 OR (NEW.state<>'started' AND NEW.policy_revision<>OLD.policy_revision)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_TRANSITION') END;
 SELECT CASE WHEN NOT (
  EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.email NOT LIKE 'service:%' AND (u.role='admin' OR u.email=NEW.employee_identity)
   AND NEW.state IN ('cancelled','unknown'))
  OR EXISTS(SELECT 1 FROM crm_web_chat_sources s JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.adapter_identity=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND (NEW.state IN ('unknown','confirmed','rejected') OR (s.enabled=1 AND NEW.state='started')))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_AUTHORITY') END;
 SELECT CASE WHEN NEW.state='confirmed' AND EXISTS(
   SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=NEW.tenant AND e.thread_id=NEW.thread_id
   AND e.provider_message_id=NEW.provider_message_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_PROVIDER_MESSAGE_CONFLICT') END;
 SELECT CASE WHEN NEW.state='started' AND NOT EXISTS(
   SELECT 1 FROM crm_web_chat_threads t JOIN crm_web_chat_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id
   JOIN crm_web_chat_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=NEW.employee_identity
   JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=NEW.employee_identity
   JOIN crm_web_chat_recipient_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id AND p.participant_source_id IS NEW.participant_source_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id
   AND t.handling='human' AND t.assigned_identity=NEW.employee_identity
   AND s.enabled=1 AND s.version=NEW.source_version AND g.enabled=1 AND g.version=NEW.grant_version
   AND u.active=1 AND u.version=NEW.membership_version AND p.revision=NEW.policy_revision
 ) THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_BEGIN_FENCE') END;
END;
DROP TRIGGER crm_contact_web_chat_start_guard;
CREATE TRIGGER crm_contact_web_chat_start_guard BEFORE UPDATE ON crm_web_chat_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM crm_contact_support_preferences p WHERE p.tenant=NEW.tenant AND p.channel='web_chat'
  AND p.party_id IN (SELECT party_id FROM crm_web_chat_recipient_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND participant_source_id IS NEW.participant_source_id AND party_id IS NOT NULL)
  AND (p.preference='avoid' OR (p.daily_limit IS NOT NULL AND p.recent_starts>=p.daily_limit))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CONTACT_PREFERENCE_FENCE') END;
END;
DROP TRIGGER crm_contact_web_chat_start_fact;
CREATE TRIGGER crm_contact_web_chat_start_fact AFTER UPDATE ON crm_web_chat_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 INSERT INTO crm_contact_attempt_starts(tenant,party_id,channel,operation_id,operation_version,started_at)
 SELECT NEW.tenant,party_id,'web_chat',NEW.reply_id,NEW.version,unixepoch('now') FROM (SELECT party_id FROM crm_web_chat_recipient_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND participant_source_id IS NEW.participant_source_id AND party_id IS NOT NULL);
END;
