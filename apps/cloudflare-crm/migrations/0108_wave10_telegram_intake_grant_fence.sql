-- P378: bind an observation to the exact live grant and access-owner revisions.
-- Previously unpinned observations retain their history but cannot acquire authority retrospectively.
ALTER TABLE crm_telegram_messages ADD COLUMN intake_grant_pin TEXT;

CREATE VIEW crm_telegram_intake_grant_authority AS
 SELECT x.*,json_array(g.grant_id,g.version,u.version,tm.version) grant_pin
 FROM crm_telegram_intake_authority x
 JOIN crm_telegram_accounts a ON a.tenant=x.tenant AND a.account_id=x.account_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=a.created_by AND u.active=1 AND u.role='admin'
 JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id AND g.status='active'
 LEFT JOIN crm_access_teams tm ON tm.tenant=g.tenant AND tm.id=g.subject_id AND g.subject_kind='team'
 WHERE (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
 AND ((g.subject_kind='employee' AND g.subject_id=u.email)
 OR (g.subject_kind='team' AND json_extract(tm.state,'$.active')=1 AND EXISTS(
 SELECT 1 FROM json_each(tm.state,'$.member_emails') m WHERE m.value=u.email)));

CREATE TRIGGER crm_telegram_intake_grant_pin_guard BEFORE INSERT ON crm_telegram_messages
WHEN NEW.intake_contact_version IS NOT NULL OR NEW.intake_session_generation IS NOT NULL OR NEW.intake_grant_pin IS NOT NULL
BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_telegram_intake_grant_authority x
 WHERE x.tenant=NEW.tenant AND x.conversation_id=NEW.conversation_id
 AND x.contact_version=NEW.intake_contact_version AND x.session_generation=NEW.intake_session_generation
 AND x.peer_user_id=NEW.sender_user_id AND x.grant_pin=NEW.intake_grant_pin)
 THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_GRANT_FENCE') END;
END;

CREATE TRIGGER crm_telegram_intake_grant_pin_immutable BEFORE UPDATE ON crm_telegram_messages
WHEN NEW.intake_grant_pin IS NOT OLD.intake_grant_pin
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_GRANT_IMMUTABLE'); END;

DROP VIEW crm_telegram_intake_records;
CREATE VIEW crm_telegram_intake_records AS
 SELECT a.tenant,a.account_id source_id,m.message_id record_id,a.party_id,a.contact_point_id,a.contact_version,a.queue_id,
 m.request_id,'service:telegram-runtime' actor_identity
 FROM crm_telegram_messages m JOIN crm_telegram_intake_grant_authority a
 ON a.tenant=m.tenant AND a.conversation_id=m.conversation_id AND a.grant_pin=m.intake_grant_pin
 WHERE m.intake_contact_version=a.contact_version AND m.intake_session_generation=a.session_generation
 AND m.direction='inbound' AND m.origin='telegram' AND m.state<>'tombstoned' AND m.sender_user_id=a.peer_user_id
 AND m.recorded_by='service:telegram-runtime';
