-- P379: immutable explicit SMS recipient; direct replies keep their existing meaning.
ALTER TABLE crm_sms_replies ADD COLUMN participant_source_id TEXT;
DROP TRIGGER crm_phone_group_reply_guard;
DROP TRIGGER crm_phone_group_reply_begin_guard;
-- The original direct policy remains available to call-media consumers.
CREATE VIEW crm_sms_recipient_policy AS
 SELECT p.tenant,p.thread_id,NULL AS participant_source_id,p.party_id,p.contact_point_id,p.revision
 FROM crm_sms_reply_policy p JOIN crm_phone_threads t ON t.tenant=p.tenant AND t.thread_id=p.thread_id
 WHERE t.group_conversation=0
 UNION ALL
 SELECT t.tenant,t.thread_id,l.participant_source_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='sms')
 ) AS revision
 FROM crm_phone_threads t JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id
 WHERE t.group_conversation=1 AND EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=t.tenant
   AND r.source_id=t.source_id AND r.thread_id=t.thread_id AND r.participant_source_id=l.participant_source_id
   AND r.channel='sms' AND r.direction='inbound');
DROP VIEW crm_sms_reply_authority;
CREATE VIEW crm_sms_reply_authority AS
 SELECT t.tenant,t.thread_id,t.source_id,g.employee_identity,s.version AS source_version,
 g.version AS grant_version,u.version AS membership_version,t.assignment_version,t.version AS thread_version,p.revision AS policy_revision,p.participant_source_id
 FROM crm_phone_threads t JOIN crm_phone_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id
 JOIN crm_sms_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=t.assigned_identity
 JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=g.employee_identity
 JOIN crm_sms_recipient_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id
 WHERE s.channel='sms' AND s.enabled=1 AND g.enabled=1 AND u.active=1 AND u.email NOT LIKE 'service:%'
 AND EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=t.tenant AND r.thread_id=t.thread_id AND r.direction='inbound');
DROP TRIGGER crm_sms_reply_insert_guard;
CREATE TRIGGER crm_sms_reply_insert_guard BEFORE INSERT ON crm_sms_replies BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1 OR NEW.actor_identity<>NEW.employee_identity
 OR NOT EXISTS(SELECT 1 FROM crm_sms_reply_authority a WHERE a.tenant=NEW.tenant AND a.thread_id=NEW.thread_id AND a.participant_source_id IS NEW.participant_source_id
   AND a.source_id=NEW.source_id AND a.employee_identity=NEW.employee_identity AND a.source_version=NEW.source_version
   AND a.grant_version=NEW.grant_version AND a.membership_version=NEW.membership_version
   AND a.assignment_version=NEW.assignment_version AND a.thread_version=NEW.thread_version AND a.policy_revision=NEW.policy_revision)
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_QUEUE_FENCE') END;
END;
DROP TRIGGER crm_sms_reply_update_guard;
CREATE TRIGGER crm_sms_reply_update_guard BEFORE UPDATE ON crm_sms_replies BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.thread_id<>OLD.thread_id
 OR NEW.participant_source_id IS NOT OLD.participant_source_id
 OR NEW.reply_id<>OLD.reply_id OR NEW.employee_identity<>OLD.employee_identity
 OR NEW.source_version<>OLD.source_version OR NEW.grant_version<>OLD.grant_version OR NEW.membership_version<>OLD.membership_version
 OR NEW.assignment_version<>OLD.assignment_version OR NEW.thread_version<>OLD.thread_version
 OR NEW.body_ciphertext<>OLD.body_ciphertext OR NEW.nonce<>OLD.nonce OR NEW.key_version<>OLD.key_version
 OR NEW.queued_at<>OLD.queued_at OR NEW.version<>OLD.version+1
 OR NOT ((OLD.state='queued' AND NEW.state IN ('started','cancelled'))
      OR (OLD.state='started' AND NEW.state IN ('unknown','confirmed','rejected'))
      OR (OLD.state='unknown' AND NEW.state IN ('confirmed','rejected')))
 OR (NEW.state<>'started' AND NEW.policy_revision<>OLD.policy_revision)
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_TRANSITION_FENCE') END;
 SELECT CASE WHEN NOT (
  EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.email NOT LIKE 'service:%' AND (u.role='admin' OR u.email=NEW.employee_identity)
   AND NEW.state IN ('cancelled','unknown'))
  OR EXISTS(SELECT 1 FROM crm_phone_sources s JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.channel='sms' AND s.adapter_identity=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND (NEW.state IN ('unknown','confirmed','rejected') OR (s.enabled=1 AND NEW.state='started')))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_SMS_REPLY_AUTHORITY') END;
 SELECT CASE WHEN NEW.state='started' AND NOT EXISTS(
   SELECT 1 FROM crm_sms_reply_authority a WHERE a.tenant=NEW.tenant AND a.thread_id=NEW.thread_id AND a.participant_source_id IS NEW.participant_source_id
   AND a.source_id=NEW.source_id AND a.employee_identity=NEW.employee_identity AND a.source_version=NEW.source_version
   AND a.grant_version=NEW.grant_version AND a.membership_version=NEW.membership_version AND a.assignment_version=NEW.assignment_version
   AND a.policy_revision=NEW.policy_revision
 ) THEN RAISE(ABORT,'COMMUNICATIONS_SMS_BEGIN_FENCE') END;
 SELECT CASE WHEN NEW.state='confirmed' AND EXISTS(
   SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.thread_id=NEW.thread_id
   AND r.provider_record_id=NEW.provider_message_id AND (r.direction<>'outbound'
   OR (NEW.participant_source_id IS NOT NULL AND r.participant_source_id<>NEW.participant_source_id))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_SMS_PROVIDER_MESSAGE_CONFLICT') END;
END;
DROP TRIGGER crm_contact_sms_start_guard;
CREATE TRIGGER crm_contact_sms_start_guard BEFORE UPDATE ON crm_sms_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM crm_contact_support_preferences p WHERE p.tenant=NEW.tenant AND p.channel='sms'
  AND p.party_id IN (SELECT party_id FROM crm_sms_recipient_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND participant_source_id IS NEW.participant_source_id AND party_id IS NOT NULL)
  AND (p.preference='avoid' OR (p.daily_limit IS NOT NULL AND p.recent_starts>=p.daily_limit))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CONTACT_PREFERENCE_FENCE') END;
END;
DROP TRIGGER crm_contact_sms_start_fact;
CREATE TRIGGER crm_contact_sms_start_fact AFTER UPDATE ON crm_sms_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 INSERT INTO crm_contact_attempt_starts(tenant,party_id,channel,operation_id,operation_version,started_at)
 SELECT NEW.tenant,party_id,'sms',NEW.reply_id,NEW.version,unixepoch('now') FROM (SELECT party_id FROM crm_sms_recipient_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND participant_source_id IS NEW.participant_source_id AND party_id IS NOT NULL);
END;
CREATE TRIGGER crm_sms_addressed_observation_guard BEFORE INSERT ON crm_phone_events
WHEN NEW.channel='sms' AND EXISTS(
 SELECT 1 FROM crm_sms_replies q WHERE q.tenant=NEW.tenant AND q.source_id=NEW.source_id AND q.thread_id=NEW.thread_id
 AND q.provider_message_id=NEW.provider_record_id AND q.participant_source_id IS NOT NULL
 AND (NEW.direction<>'outbound' OR NEW.participant_source_id<>q.participant_source_id))
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SMS_PROVIDER_MESSAGE_CONFLICT'); END;
