-- Wave 10 P379: explicit immutable group conversation mode in the original
-- Web Chat owner. Previously accepted observations and direct receipt digests
-- remain unchanged. The first participant is context, not a group recipient.
ALTER TABLE crm_web_chat_threads ADD COLUMN group_conversation INTEGER NOT NULL DEFAULT 0 CHECK(group_conversation IN (0,1));
ALTER TABLE crm_web_chat_events ADD COLUMN group_conversation INTEGER NOT NULL DEFAULT 0 CHECK(group_conversation IN (0,1));

DROP TRIGGER crm_web_chat_event_guard;
CREATE TRIGGER crm_web_chat_event_guard BEFORE INSERT ON crm_web_chat_events BEGIN
 -- Validate the bounded canonical metadata at the same commit boundary.
 SELECT CASE WHEN NEW.attachments_json IS NOT NULL AND (
   EXISTS(SELECT 1 FROM json_each(NEW.attachments_json) x WHERE json_type(x.value)<>'object'
     OR (SELECT COUNT(*) FROM json_each(x.value))<>3
     OR COALESCE(json_type(x.value,'$.provider_attachment_id'),'')<>'text'
     OR length(json_extract(x.value,'$.provider_attachment_id')) NOT BETWEEN 1 AND 128
     OR json_extract(x.value,'$.provider_attachment_id') GLOB '*[^A-Za-z0-9._-]*'
     OR COALESCE(json_type(x.value,'$.media_type'),'')<>'text'
     OR length(json_extract(x.value,'$.media_type')) NOT BETWEEN 3 AND 255
     OR json_extract(x.value,'$.media_type') GLOB '*[^a-z0-9/+.-]*'
     OR instr(json_extract(x.value,'$.media_type'),'/')<=1
     OR instr(json_extract(x.value,'$.media_type'),'/')>=length(json_extract(x.value,'$.media_type'))
     OR length(json_extract(x.value,'$.media_type'))-length(replace(json_extract(x.value,'$.media_type'),'/',''))<>1
     OR COALESCE(json_type(x.value,'$.size_bytes'),'') NOT IN ('null','text')
     OR (json_type(x.value,'$.size_bytes')='text' AND
         (CAST(CAST(json_extract(x.value,'$.size_bytes') AS INTEGER) AS TEXT)<>json_extract(x.value,'$.size_bytes')
          OR CAST(json_extract(x.value,'$.size_bytes') AS INTEGER)<0)))
   OR (SELECT COUNT(*) FROM json_each(NEW.attachments_json))<>
      (SELECT COUNT(DISTINCT json_extract(value,'$.provider_attachment_id')) FROM json_each(NEW.attachments_json))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_ATTACHMENT_METADATA_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_web_chat_sources s JOIN crm_users u
   ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.enabled=1
   AND s.version=NEW.source_version AND s.adapter_identity=NEW.actor_identity
   AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_SOURCE_UNAUTHORIZED') END;
 SELECT CASE WHEN NEW.base_version IS NOT (SELECT version FROM crm_web_chat_threads
   WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id)
 OR EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND (t.source_id<>NEW.source_id OR t.provider_thread_id<>NEW.provider_thread_id
        OR t.group_conversation<>NEW.group_conversation
        OR (t.group_conversation=0 AND t.participant_source_id<>NEW.participant_source_id)))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_THREAD_CONFLICT') END;
 -- A delayed bot message preceding handoff is historical; a new bot
 -- message after handoff cannot restart the bot or override assignment.
 SELECT CASE WHEN NEW.provider_message_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM crm_web_chat_replies r WHERE r.tenant=NEW.tenant AND r.thread_id=NEW.thread_id
   AND r.provider_message_id=NEW.provider_message_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_PROVIDER_MESSAGE_CONFLICT') END;
 SELECT CASE WHEN NEW.kind='bot' AND EXISTS(
   SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=NEW.tenant AND e.thread_id=NEW.thread_id
   AND e.kind='handoff' AND e.provider_sequence<=NEW.provider_sequence)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_BOT_AFTER_HANDOFF') END;
 SELECT CASE WHEN NEW.kind='handoff' AND EXISTS(
   SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=NEW.tenant AND e.thread_id=NEW.thread_id
   AND e.kind='bot' AND e.provider_sequence>=NEW.provider_sequence)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_HANDOFF_ORDER_CONFLICT') END;
END;
DROP TRIGGER crm_web_chat_event_apply;
CREATE TRIGGER crm_web_chat_event_apply AFTER INSERT ON crm_web_chat_events BEGIN
 INSERT INTO crm_web_chat_threads(tenant,source_id,thread_id,provider_thread_id,participant_source_id,
 version,latest_provider_sequence,last_activity,handling,assigned_identity,group_conversation)
 VALUES(NEW.tenant,NEW.source_id,NEW.thread_id,NEW.provider_thread_id,NEW.participant_source_id,
 1,NEW.provider_sequence,NEW.occurred_at,CASE WHEN NEW.kind='handoff' THEN 'waiting' ELSE 'bot' END,NULL,NEW.group_conversation)
 ON CONFLICT(tenant,thread_id) DO UPDATE SET
 version=version+1,latest_provider_sequence=max(latest_provider_sequence,NEW.provider_sequence),
 last_activity=max(last_activity,NEW.occurred_at),
 handling=CASE WHEN NEW.kind='handoff' AND handling='bot' THEN 'waiting' ELSE handling END;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 SELECT NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,version,'observe',
 NEW.actor_identity,NEW.command_digest,NEW.request_id
 FROM crm_web_chat_threads WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.observe',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- A group may contain several customers. Do not reuse the individual
-- recipient, consent, or case-link contracts for the whole transcript.
CREATE TRIGGER crm_web_chat_group_link_guard BEFORE INSERT ON crm_web_chat_participant_links
WHEN EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_GROUP_LINK_REQUIRES_PARTICIPANT'); END;
CREATE TRIGGER crm_web_chat_group_case_guard BEFORE INSERT ON crm_web_chat_case_links
WHEN EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_GROUP_CASE_REQUIRES_PARTICIPANT'); END;
CREATE TRIGGER crm_web_chat_group_reply_guard BEFORE INSERT ON crm_web_chat_replies
WHEN EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.group_conversation=1)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_GROUP_REPLY_REQUIRES_POLICY'); END;
CREATE TRIGGER crm_web_chat_group_mode_immutable BEFORE UPDATE OF group_conversation ON crm_web_chat_threads
WHEN NEW.group_conversation<>OLD.group_conversation
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_GROUP_MODE_IMMUTABLE'); END;
