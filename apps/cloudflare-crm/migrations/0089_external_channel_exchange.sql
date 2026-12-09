-- Contact preferences supplement, never replace, the original Consent owner.
CREATE TABLE crm_contact_preference_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 idem_key TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 resource_version INTEGER NOT NULL CHECK(resource_version>0),
 command_digest TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key)
);
CREATE TRIGGER crm_contact_preference_receipt_no_update BEFORE UPDATE ON crm_contact_preference_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PREFERENCE_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_contact_preference_receipt_no_delete BEFORE DELETE ON crm_contact_preference_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PREFERENCE_RECEIPT_RETAINED'); END;
CREATE TABLE crm_contact_preferences (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 preference_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('telegram','email','web_chat','sms','telephony')),
 preference TEXT NOT NULL CHECK(preference IN ('none','preferred','avoid')),
 include_support INTEGER NOT NULL CHECK(include_support IN (0,1)),
 timezone TEXT,
 quiet_start INTEGER,
 quiet_end INTEGER,
 daily_limit INTEGER CHECK(daily_limit IS NULL OR daily_limit BETWEEN 1 AND 4294967295),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,preference_id),
 UNIQUE(tenant,party_id,channel),
 CHECK((timezone IS NULL AND quiet_start IS NULL AND quiet_end IS NULL)
 OR (timezone IS NOT NULL AND length(timezone) BETWEEN 1 AND 128
 AND quiet_start IS NOT NULL AND quiet_end IS NOT NULL
 AND quiet_start BETWEEN 0 AND 1439 AND quiet_end BETWEEN 0 AND 1439 AND quiet_start<>quiet_end))
);
CREATE TRIGGER crm_contact_preference_insert_guard BEFORE INSERT ON crm_contact_preferences BEGIN
 SELECT CASE WHEN NEW.version<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_PREFERENCE_AUTHORITY') END;
END;
CREATE TRIGGER crm_contact_preference_update_guard BEFORE UPDATE ON crm_contact_preferences BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.preference_id<>OLD.preference_id OR NEW.party_id<>OLD.party_id
 OR NEW.channel<>OLD.channel OR NEW.version<>OLD.version+1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_PREFERENCE_UPDATE_FENCE') END;
END;
CREATE TRIGGER crm_contact_preference_no_delete BEFORE DELETE ON crm_contact_preferences
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PREFERENCE_RETAINED'); END;
CREATE TRIGGER crm_contact_preference_insert_receipt AFTER INSERT ON crm_contact_preferences BEGIN
 INSERT INTO crm_contact_preference_receipts(tenant,idem_key,actor_identity,resource_id,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.preference_id,NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.preferences.save',NEW.preference_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_contact_preference_update_receipt AFTER UPDATE ON crm_contact_preferences BEGIN
 INSERT INTO crm_contact_preference_receipts(tenant,idem_key,actor_identity,resource_id,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.preference_id,NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.preferences.save',NEW.preference_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;


-- Authoritative start facts, not delivery evidence. Track from migration activation.
-- An attempt is counted only by a successful atomic effect-start transition.
CREATE TABLE crm_contact_attempt_starts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 party_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('telegram','web_chat','sms')),
 operation_id TEXT NOT NULL,
 operation_version INTEGER NOT NULL CHECK(operation_version>0),
 started_at INTEGER NOT NULL CHECK(started_at>=0),
 PRIMARY KEY(tenant,party_id,channel,operation_id,operation_version)
);
CREATE INDEX crm_contact_attempts_rolling_window ON crm_contact_attempt_starts(tenant,party_id,channel,started_at);
CREATE TRIGGER crm_contact_attempt_no_update BEFORE UPDATE ON crm_contact_attempt_starts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CONTACT_ATTEMPT_IMMUTABLE'); END;
CREATE TRIGGER crm_contact_attempt_no_delete BEFORE DELETE ON crm_contact_attempt_starts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CONTACT_ATTEMPT_RETAINED'); END;
-- Both the Rust decision and the atomic owner write use this same current
-- snapshot. The minute fence is needed only for a configured quiet window;
-- the rolling count is needed only for a configured frequency limit.
CREATE VIEW crm_contact_support_preferences AS
 SELECT p.*,unixepoch('now') AS checked_at,
 CASE WHEN p.daily_limit IS NULL THEN 0 ELSE (
  SELECT COUNT(*) FROM crm_contact_attempt_starts a WHERE a.tenant=p.tenant
  AND a.party_id=p.party_id AND a.channel=p.channel
  AND a.started_at>unixepoch('now')-86400 AND a.started_at<=unixepoch('now')
 ) END AS recent_starts
 FROM crm_contact_preferences p WHERE p.include_support=1;
CREATE VIEW crm_contact_support_revision AS
 SELECT tenant,party_id,channel,json_array(preference_id,CAST(version AS TEXT),
 CASE WHEN timezone IS NULL THEN NULL ELSE CAST(checked_at/60 AS TEXT) END,
 CASE WHEN daily_limit IS NULL THEN NULL ELSE CAST(recent_starts AS TEXT) END) AS revision
 FROM crm_contact_support_preferences;

-- Wave 9D: original Communications owner, external calendar observations only.
-- No internal appointments, provider credentials or transport side effects.
CREATE TABLE crm_external_calendar_sources (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 source_id TEXT NOT NULL,
 label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
 adapter_identity TEXT NOT NULL CHECK(adapter_identity LIKE 'service:%'),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id)
);

CREATE TABLE crm_external_calendar_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 idem_key TEXT NOT NULL,
 source_id TEXT NOT NULL,
 operation TEXT NOT NULL CHECK(operation IN ('register','set_enabled','observe','queue_change','transition_change','link_activity')),
 resource_version INTEGER NOT NULL CHECK(resource_version>0),
 actor_identity TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 disposition TEXT CHECK(disposition IN ('advance','replay','older','conflict')),
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_external_calendar_sources(tenant,source_id)
);

CREATE TRIGGER crm_ext_calendar_receipt_no_update BEFORE UPDATE ON crm_external_calendar_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_ext_calendar_receipt_no_delete BEFORE DELETE ON crm_external_calendar_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_ext_calendar_source_insert_guard BEFORE INSERT ON crm_external_calendar_sources BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.enabled<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.adapter_identity
   AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_SOURCE_UNAUTHORIZED') END;
END;
CREATE TRIGGER crm_ext_calendar_source_update_guard BEFORE UPDATE ON crm_external_calendar_sources BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id
 OR NEW.label<>OLD.label OR NEW.adapter_identity<>OLD.adapter_identity
 OR NEW.version<>OLD.version+1 OR NEW.enabled=OLD.enabled
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_SOURCE_VERSION_OR_AUTHORITY') END;
END;
CREATE TRIGGER crm_ext_calendar_source_no_delete BEFORE DELETE ON crm_external_calendar_sources
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_SOURCE_RETAINED'); END;

CREATE TRIGGER crm_ext_calendar_source_insert_receipt AFTER INSERT ON crm_external_calendar_sources BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'register',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.source.register',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_ext_calendar_source_update_receipt AFTER UPDATE ON crm_external_calendar_sources BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'set_enabled',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.source.set_enabled',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Immutable event log. Only advance observations contribute to the projection.
-- Late and conflicting observations remain distinguishable from accepted data.
CREATE TABLE crm_external_calendar_observations (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 external_event_id TEXT NOT NULL,
 observation_id TEXT NOT NULL,
 provider_revision INTEGER NOT NULL CHECK(provider_revision>0),
 source_version INTEGER NOT NULL CHECK(source_version>0),
 base_revision INTEGER CHECK(base_revision>0),
 cancelled INTEGER NOT NULL CHECK(cancelled IN (0,1)),
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
 disposition TEXT NOT NULL CHECK(disposition IN ('advance','replay','older','conflict')),
 observed_at INTEGER NOT NULL CHECK(observed_at>=0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 observation_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,observation_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_external_calendar_sources(tenant,source_id)
);
CREATE UNIQUE INDEX crm_ext_calendar_advance_once ON crm_external_calendar_observations
 (tenant,source_id,external_event_id,provider_revision) WHERE disposition='advance';
CREATE INDEX crm_ext_calendar_history ON crm_external_calendar_observations
 (tenant,source_id,external_event_id,observation_id);

CREATE VIEW crm_external_calendar_events AS
 SELECT o.* FROM crm_external_calendar_observations o WHERE o.disposition='advance'
 AND NOT EXISTS(SELECT 1 FROM crm_external_calendar_observations n
   WHERE n.tenant=o.tenant AND n.source_id=o.source_id AND n.external_event_id=o.external_event_id
   AND n.disposition='advance' AND n.provider_revision>o.provider_revision);

CREATE TRIGGER crm_ext_calendar_observation_guard BEFORE INSERT ON crm_external_calendar_observations BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_external_calendar_sources s JOIN crm_users u
   ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
   WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.enabled=1
   AND s.version=NEW.source_version AND s.adapter_identity=NEW.actor_identity
   AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_SOURCE_UNAUTHORIZED') END;
 SELECT CASE WHEN NEW.base_revision IS NOT (SELECT provider_revision FROM crm_external_calendar_events
   WHERE tenant=NEW.tenant AND source_id=NEW.source_id AND external_event_id=NEW.external_event_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_VERSION_CONFLICT') END;
 SELECT CASE WHEN NEW.disposition IS NOT (
   CASE WHEN NEW.base_revision IS NULL THEN 'advance'
   WHEN NEW.provider_revision<NEW.base_revision THEN 'older'
   WHEN NEW.provider_revision=NEW.base_revision THEN
     CASE WHEN NEW.snapshot=(SELECT snapshot FROM crm_external_calendar_events
       WHERE tenant=NEW.tenant AND source_id=NEW.source_id AND external_event_id=NEW.external_event_id)
       THEN 'replay' ELSE 'conflict' END
   WHEN NEW.cancelled=0 AND (SELECT cancelled FROM crm_external_calendar_events
       WHERE tenant=NEW.tenant AND source_id=NEW.source_id AND external_event_id=NEW.external_event_id)=1
     THEN 'conflict'
   ELSE 'advance' END)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_DISPOSITION_CONFLICT') END;
END;

CREATE TRIGGER crm_ext_calendar_observation_receipt AFTER INSERT ON crm_external_calendar_observations BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id,disposition)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'observe',NEW.provider_revision,
 NEW.actor_identity,NEW.command_digest,NEW.request_id,NEW.disposition);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.observe',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_ext_calendar_observation_no_update BEFORE UPDATE ON crm_external_calendar_observations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_OBSERVATION_IMMUTABLE'); END;
CREATE TRIGGER crm_ext_calendar_observation_no_delete BEFORE DELETE ON crm_external_calendar_observations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_OBSERVATION_IMMUTABLE'); END;

-- External change intents: immutable desired snapshot and stable operation
-- ID. Started/unknown are never eligible for another begin.
CREATE TABLE crm_external_calendar_changes (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 intent_id TEXT NOT NULL,
 external_event_id TEXT NOT NULL,
 base_revision INTEGER NOT NULL CHECK(base_revision>0),
 source_version INTEGER NOT NULL CHECK(source_version>0),
 desired TEXT NOT NULL CHECK(json_valid(desired)),
 state TEXT NOT NULL CHECK(state IN ('queued','started','unknown','confirmed','rejected','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 requested_by TEXT NOT NULL,
 provider_receipt_id TEXT,
 result_observation_id TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,intent_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_external_calendar_sources(tenant,source_id),
 FOREIGN KEY(tenant,source_id,result_observation_id)
   REFERENCES crm_external_calendar_observations(tenant,source_id,observation_id),
 CHECK((state IN ('confirmed','rejected'))=(provider_receipt_id IS NOT NULL)),
 CHECK((state='confirmed')=(result_observation_id IS NOT NULL))
);
CREATE UNIQUE INDEX crm_ext_calendar_one_pending_change ON crm_external_calendar_changes
 (tenant,source_id,external_event_id) WHERE state IN ('queued','started','unknown');
CREATE UNIQUE INDEX crm_ext_calendar_unique_provider_receipt ON crm_external_calendar_changes
 (tenant,source_id,provider_receipt_id) WHERE provider_receipt_id IS NOT NULL;
CREATE INDEX crm_ext_calendar_changes_event ON crm_external_calendar_changes
 (tenant,source_id,external_event_id,intent_id);
CREATE TRIGGER crm_ext_calendar_change_insert_guard BEFORE INSERT ON crm_external_calendar_changes BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1 OR NEW.requested_by<>NEW.actor_identity
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_external_calendar_sources s WHERE s.tenant=NEW.tenant
   AND s.source_id=NEW.source_id AND s.enabled=1 AND s.version=NEW.source_version)
 OR NOT EXISTS(SELECT 1 FROM crm_external_calendar_events e WHERE e.tenant=NEW.tenant
   AND e.source_id=NEW.source_id AND e.external_event_id=NEW.external_event_id
   AND e.provider_revision=NEW.base_revision AND e.cancelled=0 AND e.snapshot<>NEW.desired)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_QUEUE_FENCE') END;
END;

CREATE TRIGGER crm_ext_calendar_change_update_guard BEFORE UPDATE ON crm_external_calendar_changes BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id
 OR NEW.intent_id<>OLD.intent_id OR NEW.external_event_id<>OLD.external_event_id
 OR NEW.base_revision<>OLD.base_revision OR NEW.source_version<>OLD.source_version
 OR NEW.desired<>OLD.desired OR NEW.requested_by<>OLD.requested_by OR NEW.version<>OLD.version+1
 OR NOT ((OLD.state='queued' AND NEW.state IN ('started','cancelled'))
      OR (OLD.state='started' AND NEW.state IN ('unknown','confirmed','rejected'))
      OR (OLD.state='unknown' AND NEW.state IN ('confirmed','rejected')))
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_TRANSITION') END;
 -- Human operator may cancel only unstarted intent or classify a possibly
 -- started one as unknown. Only mapped service may report provider outcomes.
 SELECT CASE WHEN NOT (
   EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
     AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
     AND NEW.state IN ('cancelled','unknown'))
   OR EXISTS(SELECT 1 FROM crm_external_calendar_sources s JOIN crm_users u
      ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
      WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.adapter_identity=NEW.actor_identity
      AND s.enabled=1 AND u.active=1 AND u.role='admin'
      AND NEW.state IN ('started','unknown','confirmed','rejected'))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_AUTHORITY') END;
 -- The begin linearization point rechecks source generation, original
 -- operator membership and exact accepted provider revision.
 SELECT CASE WHEN NEW.state='started' AND (
   NOT EXISTS(SELECT 1 FROM crm_external_calendar_sources s WHERE s.tenant=NEW.tenant
     AND s.source_id=NEW.source_id AND s.enabled=1 AND s.version=NEW.source_version)
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.requested_by
     AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
   OR NOT EXISTS(SELECT 1 FROM crm_external_calendar_events e WHERE e.tenant=NEW.tenant
     AND e.source_id=NEW.source_id AND e.external_event_id=NEW.external_event_id
     AND e.provider_revision=NEW.base_revision AND e.cancelled=0))
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_BEGIN_FENCE') END;
 SELECT CASE WHEN NEW.state='confirmed' AND NOT EXISTS(
   SELECT 1 FROM crm_external_calendar_observations e WHERE e.tenant=NEW.tenant
     AND e.source_id=NEW.source_id AND e.external_event_id=NEW.external_event_id
     AND e.observation_id=NEW.result_observation_id AND e.disposition='advance'
     AND e.provider_revision>NEW.base_revision AND e.snapshot=NEW.desired)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_RESULT_MISMATCH') END;
END;

CREATE TRIGGER crm_ext_calendar_change_no_delete BEFORE DELETE ON crm_external_calendar_changes
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_CHANGE_RETAINED'); END;
CREATE TRIGGER crm_ext_calendar_change_insert_receipt AFTER INSERT ON crm_external_calendar_changes BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'queue_change',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.change.queue',
 NEW.intent_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_ext_calendar_change_update_receipt AFTER UPDATE ON crm_external_calendar_changes BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'transition_change',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.change.'||NEW.state,
 NEW.intent_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Link is local metadata, not a calendar booking. Original Activities
-- ownership and visibility are checked by the Rust owner at read/write.
CREATE TABLE crm_external_calendar_activity_links (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 external_event_id TEXT NOT NULL,
 task_id TEXT,
 interaction_id TEXT,
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,external_event_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_external_calendar_sources(tenant,source_id),
 FOREIGN KEY(tenant,task_id) REFERENCES crm_activity_task_records(tenant,id),
 FOREIGN KEY(tenant,interaction_id) REFERENCES crm_activity_interactions(tenant,id),
 CHECK(task_id IS NULL OR interaction_id IS NULL)
);
CREATE TRIGGER crm_ext_calendar_link_insert_guard BEFORE INSERT ON crm_external_calendar_activity_links BEGIN
 SELECT CASE WHEN NEW.version<>1 OR (NEW.task_id IS NULL AND NEW.interaction_id IS NULL)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_external_calendar_events e WHERE e.tenant=NEW.tenant
   AND e.source_id=NEW.source_id AND e.external_event_id=NEW.external_event_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_LINK_FENCE') END;
END;
CREATE TRIGGER crm_ext_calendar_link_update_guard BEFORE UPDATE ON crm_external_calendar_activity_links BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id
 OR NEW.external_event_id<>OLD.external_event_id OR NEW.version<>OLD.version+1
 OR (NEW.task_id IS OLD.task_id AND NEW.interaction_id IS OLD.interaction_id)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_CALENDAR_LINK_FENCE') END;
END;
CREATE TRIGGER crm_ext_calendar_link_no_delete BEFORE DELETE ON crm_external_calendar_activity_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALENDAR_LINK_RETAINED'); END;

CREATE TRIGGER crm_ext_calendar_link_insert_receipt AFTER INSERT ON crm_external_calendar_activity_links BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'link_activity',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.link_activity',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_ext_calendar_link_update_receipt AFTER UPDATE ON crm_external_calendar_activity_links BEGIN
 INSERT INTO crm_external_calendar_receipts(tenant,idem_key,source_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,'link_activity',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.calendar.link_activity',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Web Chat: local site enrollment and source-scoped immutable transcript.
CREATE TABLE crm_web_chat_sources (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 source_id TEXT NOT NULL,
 site_origin TEXT NOT NULL,
 label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
 adapter_identity TEXT NOT NULL CHECK(adapter_identity LIKE 'service:%'),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id),
 UNIQUE(tenant,site_origin)
);
CREATE TABLE crm_web_chat_receipts (
 tenant TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 source_id TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 resource_version INTEGER NOT NULL CHECK(resource_version>0),
 operation TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_web_chat_sources(tenant,source_id)
);
CREATE TRIGGER crm_web_chat_receipt_no_update BEFORE UPDATE ON crm_web_chat_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_web_chat_receipt_no_delete BEFORE DELETE ON crm_web_chat_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_web_chat_source_insert_guard BEFORE INSERT ON crm_web_chat_sources BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.enabled<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.adapter_identity
   AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_SOURCE_UNAUTHORIZED') END;
END;
CREATE TRIGGER crm_web_chat_source_update_guard BEFORE UPDATE ON crm_web_chat_sources BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id
 OR NEW.site_origin<>OLD.site_origin OR NEW.label<>OLD.label OR NEW.adapter_identity<>OLD.adapter_identity
 OR NEW.version<>OLD.version+1 OR NEW.enabled=OLD.enabled
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_SOURCE_VERSION_OR_AUTHORITY') END;
END;
CREATE TRIGGER crm_web_chat_source_no_delete BEFORE DELETE ON crm_web_chat_sources
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_SOURCE_RETAINED'); END;

CREATE TRIGGER crm_web_chat_source_insert_receipt AFTER INSERT ON crm_web_chat_sources BEGIN
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,
 operation,actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,NEW.version,'register',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.source.register',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_web_chat_source_update_receipt AFTER UPDATE ON crm_web_chat_sources BEGIN
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,
 operation,actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,NEW.version,'set_enabled',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.source.set_enabled',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Source-wide read access follows live tenant membership. Service accounts
-- cannot read other sources, and human workers cannot impersonate adapters.
CREATE VIEW crm_web_chat_source_readers AS
 SELECT s.tenant,s.source_id,u.email AS identity
 FROM crm_web_chat_sources s JOIN crm_users u ON u.tenant_id=s.tenant AND u.active=1
 WHERE u.email NOT LIKE 'service:%' OR
 (s.enabled=1 AND s.adapter_identity=u.email AND u.role='admin');

CREATE TABLE crm_web_chat_threads (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 provider_thread_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 latest_provider_sequence INTEGER NOT NULL CHECK(latest_provider_sequence>0),
 last_activity INTEGER NOT NULL CHECK(last_activity>=0),
 handling TEXT NOT NULL CHECK(handling IN ('bot','waiting','human')),
 assigned_identity TEXT,
 PRIMARY KEY(tenant,thread_id),
 UNIQUE(tenant,source_id,provider_thread_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_web_chat_sources(tenant,source_id),
 CHECK((handling='human')=(assigned_identity IS NOT NULL))
);
CREATE INDEX crm_web_chat_threads_recent ON crm_web_chat_threads(tenant,last_activity DESC,thread_id DESC);
CREATE TABLE crm_web_chat_events (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 provider_thread_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 entry_id TEXT NOT NULL,
 provider_event_id TEXT NOT NULL,
 provider_sequence INTEGER NOT NULL CHECK(provider_sequence>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 source_version INTEGER NOT NULL CHECK(source_version>0),
 base_version INTEGER CHECK(base_version>0),
 kind TEXT NOT NULL CHECK(kind IN ('visitor','bot','handoff')),
 provider_message_id TEXT,
 body_ciphertext BLOB,
 nonce BLOB,
 key_version INTEGER,
 attachments_json TEXT CHECK(attachments_json IS NULL OR (json_valid(attachments_json) AND json_type(attachments_json)='array' AND json_array_length(attachments_json)<=32)),
 payload_digest TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,provider_event_id),
 UNIQUE(tenant,entry_id),
 UNIQUE(tenant,thread_id,provider_sequence),
 UNIQUE(tenant,thread_id,provider_message_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_web_chat_sources(tenant,source_id),
 CHECK((kind='handoff' AND provider_message_id IS NULL AND body_ciphertext IS NULL
     AND nonce IS NULL AND key_version IS NULL AND attachments_json IS NULL)
 OR (kind IN ('visitor','bot') AND provider_message_id IS NOT NULL
     AND body_ciphertext IS NOT NULL AND nonce IS NOT NULL AND key_version IS NOT NULL
     AND length(body_ciphertext)>=16 AND length(nonce)=12 AND key_version>0))
);
CREATE INDEX crm_web_chat_event_sequence ON crm_web_chat_events(tenant,thread_id,provider_sequence);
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
        OR t.participant_source_id<>NEW.participant_source_id))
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
CREATE TRIGGER crm_web_chat_event_apply AFTER INSERT ON crm_web_chat_events BEGIN
 INSERT INTO crm_web_chat_threads(tenant,source_id,thread_id,provider_thread_id,participant_source_id,
 version,latest_provider_sequence,last_activity,handling,assigned_identity)
 VALUES(NEW.tenant,NEW.source_id,NEW.thread_id,NEW.provider_thread_id,NEW.participant_source_id,
 1,NEW.provider_sequence,NEW.occurred_at,CASE WHEN NEW.kind='handoff' THEN 'waiting' ELSE 'bot' END,NULL)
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
CREATE TRIGGER crm_web_chat_event_no_update BEFORE UPDATE ON crm_web_chat_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_web_chat_event_no_delete BEFORE DELETE ON crm_web_chat_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_EVENT_IMMUTABLE'); END;
-- Operator commands are append-only; their trigger applies assignment/read,
-- and commits the same receipt and audit as ingress. No GET performs a write.
CREATE TABLE crm_web_chat_operator_events (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 base_version INTEGER NOT NULL CHECK(base_version>0),
 operation TEXT NOT NULL CHECK(operation IN ('assign','read')),
 employee_identity TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_web_chat_threads(tenant,thread_id),
 CHECK((operation='assign')=(employee_identity IS NOT NULL))
);
CREATE TABLE crm_web_chat_read_positions (
 tenant TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 identity TEXT NOT NULL,
 read_version INTEGER NOT NULL CHECK(read_version>0),
 PRIMARY KEY(tenant,thread_id,identity),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_web_chat_threads(tenant,thread_id)
);
CREATE TRIGGER crm_web_chat_operator_guard BEFORE INSERT ON crm_web_chat_operator_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.active=1 AND u.email NOT LIKE 'service:%'
   AND (NEW.operation='read' OR u.role='admin'))
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant
   AND t.source_id=NEW.source_id AND t.thread_id=NEW.thread_id AND t.version=NEW.base_version)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_OPERATOR_FENCE') END;
 SELECT CASE WHEN NEW.operation='assign' AND (
   NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.employee_identity
     AND u.active=1 AND u.email NOT LIKE 'service:%')
   OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
     AND t.handling IN ('waiting','human') AND t.assigned_identity IS NOT NEW.employee_identity))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_ASSIGNMENT_INVALID') END;
END;
CREATE TRIGGER crm_web_chat_operator_apply AFTER INSERT ON crm_web_chat_operator_events BEGIN
 UPDATE crm_web_chat_threads SET version=version+1,
 handling=CASE WHEN NEW.operation='assign' THEN 'human' ELSE handling END,
 assigned_identity=CASE WHEN NEW.operation='assign' THEN NEW.employee_identity ELSE assigned_identity END
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_web_chat_read_positions(tenant,thread_id,identity,read_version)
 SELECT NEW.tenant,NEW.thread_id,NEW.actor_identity,NEW.base_version+1 WHERE NEW.operation='read'
 ON CONFLICT(tenant,thread_id,identity) DO UPDATE SET read_version=excluded.read_version;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,
 NEW.operation,NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.'||NEW.operation,
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_web_chat_operator_no_update BEFORE UPDATE ON crm_web_chat_operator_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_OPERATOR_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_web_chat_operator_no_delete BEFORE DELETE ON crm_web_chat_operator_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_OPERATOR_EVENT_IMMUTABLE'); END;

-- Explicit human reply authority on a shared site; no new membership owner.
CREATE TABLE crm_web_chat_reply_grants (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 employee_identity TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,employee_identity),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_web_chat_sources(tenant,source_id)
);

CREATE TRIGGER crm_web_chat_reply_grant_insert_guard BEFORE INSERT ON crm_web_chat_reply_grants BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.enabled<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.employee_identity AND u.active=1 AND u.email NOT LIKE 'service:%'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_GRANT_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_reply_grant_insert_receipt AFTER INSERT ON crm_web_chat_reply_grants BEGIN
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,NEW.version,'reply_grant',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.reply_grant',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_web_chat_reply_grant_update_guard BEFORE UPDATE ON crm_web_chat_reply_grants BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.employee_identity<>OLD.employee_identity OR NEW.version<>OLD.version+1 OR NEW.enabled=OLD.enabled
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.employee_identity AND u.active=1 AND u.email NOT LIKE 'service:%'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_GRANT_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_reply_grant_update_receipt AFTER UPDATE ON crm_web_chat_reply_grants BEGIN
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,NEW.version,'reply_grant',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.reply_grant',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_web_chat_reply_grant_no_delete BEFORE DELETE ON crm_web_chat_reply_grants
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_GRANT_RETAINED'); END;

-- One reviewed endpoint link per source participant, shared by its threads.
-- Only the original ContactPoint can provide verified endpoint evidence.
CREATE TABLE crm_web_chat_participant_links (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 base_version INTEGER NOT NULL CHECK(base_version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,participant_source_id),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_web_chat_threads(tenant,thread_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_web_chat_sources(tenant,source_id)
);
CREATE TRIGGER crm_web_chat_link_guard BEFORE INSERT ON crm_web_chat_participant_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND t.source_id=NEW.source_id AND t.participant_source_id=NEW.participant_source_id AND t.version=NEW.base_version)
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
   AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_LINK_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_link_apply AFTER INSERT ON crm_web_chat_participant_links BEGIN
 UPDATE crm_web_chat_threads SET version=version+1 WHERE tenant=NEW.tenant
   AND source_id=NEW.source_id AND participant_source_id=NEW.participant_source_id;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,'link_participant',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.link_participant',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_web_chat_link_no_update BEFORE UPDATE ON crm_web_chat_participant_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_LINK_IMMUTABLE'); END;
CREATE TRIGGER crm_web_chat_link_no_delete BEFORE DELETE ON crm_web_chat_participant_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_LINK_RETAINED'); END;

-- Read-only dependency fence for the original Consent/Privacy/ContactPoint
-- owners. Rust evaluates the policy; the SQL write compares this exact
-- version snapshot so an intervening withdrawal or restriction cannot race.
CREATE VIEW crm_web_chat_reply_policy AS
 SELECT t.tenant,t.thread_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp
    WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='web_chat')
 ) AS revision
 FROM crm_web_chat_threads t LEFT JOIN crm_web_chat_participant_links l
 ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id;

CREATE TABLE crm_web_chat_replies (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 reply_id TEXT NOT NULL,
 employee_identity TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 grant_version INTEGER NOT NULL CHECK(grant_version>0),
 membership_version INTEGER NOT NULL CHECK(membership_version>0),
 thread_version INTEGER NOT NULL CHECK(thread_version>0),
 policy_revision TEXT NOT NULL,
 body_ciphertext BLOB NOT NULL CHECK(length(body_ciphertext)>=16),
 nonce BLOB NOT NULL CHECK(length(nonce)=12),
 key_version INTEGER NOT NULL CHECK(key_version>0),
 state TEXT NOT NULL CHECK(state IN ('queued','started','unknown','confirmed','rejected','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 queued_at INTEGER NOT NULL,
 provider_receipt_id TEXT,
 provider_message_id TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,reply_id),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_web_chat_threads(tenant,thread_id),
 FOREIGN KEY(tenant,source_id,employee_identity) REFERENCES crm_web_chat_reply_grants(tenant,source_id,employee_identity),
 CHECK((state IN ('confirmed','rejected'))=(provider_receipt_id IS NOT NULL)),
 CHECK((state='confirmed')=(provider_message_id IS NOT NULL))
);
CREATE UNIQUE INDEX crm_web_chat_reply_provider_receipt ON crm_web_chat_replies(tenant,source_id,provider_receipt_id) WHERE provider_receipt_id IS NOT NULL;
CREATE UNIQUE INDEX crm_web_chat_reply_provider_message ON crm_web_chat_replies(tenant,thread_id,provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX crm_web_chat_reply_pending ON crm_web_chat_replies(tenant,thread_id) WHERE state IN ('queued','started','unknown');
CREATE INDEX crm_web_chat_reply_timeline ON crm_web_chat_replies(tenant,thread_id,queued_at,reply_id);
CREATE TRIGGER crm_web_chat_reply_insert_guard BEFORE INSERT ON crm_web_chat_replies BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1 OR NEW.actor_identity<>NEW.employee_identity
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t JOIN crm_web_chat_sources s
   ON s.tenant=t.tenant AND s.source_id=t.source_id
   JOIN crm_web_chat_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=NEW.employee_identity
   JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=NEW.employee_identity
   JOIN crm_web_chat_reply_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id
   AND t.handling='human' AND t.assigned_identity=NEW.employee_identity AND t.version=NEW.thread_version
   AND s.enabled=1 AND s.version=NEW.source_version AND g.enabled=1 AND g.version=NEW.grant_version
   AND u.active=1 AND u.email NOT LIKE 'service:%' AND u.version=NEW.membership_version AND p.revision=NEW.policy_revision
   AND EXISTS(SELECT 1 FROM crm_web_chat_events e WHERE e.tenant=t.tenant AND e.thread_id=t.thread_id AND e.kind='visitor'))
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_QUEUE_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_reply_update_guard BEFORE UPDATE ON crm_web_chat_replies BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.thread_id<>OLD.thread_id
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
   JOIN crm_web_chat_reply_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id
   AND t.handling='human' AND t.assigned_identity=NEW.employee_identity
   AND s.enabled=1 AND s.version=NEW.source_version AND g.enabled=1 AND g.version=NEW.grant_version
   AND u.active=1 AND u.version=NEW.membership_version AND p.revision=NEW.policy_revision
 ) THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_BEGIN_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_reply_no_delete BEFORE DELETE ON crm_web_chat_replies
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_REPLY_RETAINED'); END;

CREATE TRIGGER crm_web_chat_reply_insert_receipt AFTER INSERT ON crm_web_chat_replies BEGIN
 UPDATE crm_web_chat_threads SET version=version+1,last_activity=max(last_activity,NEW.queued_at)
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.reply_id,NEW.version,'queue_reply',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.reply.'||NEW.state,
 NEW.reply_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_web_chat_reply_update_receipt AFTER UPDATE ON crm_web_chat_replies BEGIN
 UPDATE crm_web_chat_threads SET version=version+1
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.reply_id,NEW.version,'transition_reply',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.reply.'||NEW.state,
 NEW.reply_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Communications owns only the association. Support retains its original
-- Case, history, status, queue and commercial scope. Clear is an audited
-- event; a prior link is not silently overwritten or deleted.
CREATE TABLE crm_web_chat_case_links (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 base_version INTEGER NOT NULL CHECK(base_version>0),
 case_id TEXT,
 case_version INTEGER,
 party_id TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,thread_id,base_version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_web_chat_threads(tenant,thread_id),
 CHECK((case_id IS NULL)=(case_version IS NULL))
);
CREATE VIEW crm_web_chat_current_case_links AS
 SELECT l.tenant,l.thread_id,l.case_id,l.party_id FROM crm_web_chat_case_links l
 WHERE NOT EXISTS(SELECT 1 FROM crm_web_chat_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.base_version>l.base_version);
CREATE TRIGGER crm_web_chat_case_link_guard BEFORE INSERT ON crm_web_chat_case_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_web_chat_threads t
   JOIN crm_web_chat_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 OR (NEW.case_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c
   WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.party_id=NEW.party_id AND c.version=NEW.case_version))
 OR NEW.case_id IS (SELECT l.case_id FROM crm_web_chat_current_case_links l WHERE l.tenant=NEW.tenant AND l.thread_id=NEW.thread_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_CASE_LINK_FENCE') END;
END;
CREATE TRIGGER crm_web_chat_case_link_apply AFTER INSERT ON crm_web_chat_case_links BEGIN
 UPDATE crm_web_chat_threads SET version=version+1 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_web_chat_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,'case_link',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.web_chat.case_link',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_web_chat_case_link_no_update BEFORE UPDATE ON crm_web_chat_case_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_CASE_LINK_IMMUTABLE'); END;
CREATE TRIGGER crm_web_chat_case_link_no_delete BEFORE DELETE ON crm_web_chat_case_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_WEB_CHAT_CASE_LINK_RETAINED'); END;

-- One chronological read projection of source observations and local reply
-- intents. Provider sequence is only a deterministic observation tie-breaker.
-- Reply timestamps always mean queue time, never claimed delivery time.
CREATE VIEW crm_web_chat_timeline AS
 SELECT e.tenant,e.source_id,e.thread_id,e.entry_id,e.occurred_at AS sort_at,
 'event:'||printf('%019d',e.provider_sequence)||':'||e.entry_id AS sort_key,
 e.provider_event_id,e.provider_sequence,e.kind,e.provider_message_id,
 e.body_ciphertext,e.nonce,e.key_version,e.attachments_json,NULL AS reply_id,NULL AS employee_identity,
 NULL AS reply_state,NULL AS reply_version,NULL AS provider_receipt_id
 FROM crm_web_chat_events e
 UNION ALL
 SELECT r.tenant,r.source_id,r.thread_id,'reply:'||r.reply_id,r.queued_at,
 'reply:'||r.reply_id,NULL,NULL,'reply',r.provider_message_id,
 r.body_ciphertext,r.nonce,r.key_version,NULL,r.reply_id,r.employee_identity,r.state,r.version,r.provider_receipt_id
 FROM crm_web_chat_replies r;
CREATE INDEX crm_web_chat_event_chronology ON crm_web_chat_events(tenant,thread_id,occurred_at,provider_sequence);

-- SMS and telephony share one narrow signed phone-channel boundary, not a
-- generalized provider engine. Provider observations never initiate a send/call.
CREATE TABLE crm_phone_sources (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 source_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('sms','telephony')),
 label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
 adapter_identity TEXT NOT NULL CHECK(adapter_identity LIKE 'service:%'),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id)
);
CREATE VIEW crm_phone_source_readers AS
 SELECT s.tenant,s.source_id,u.email AS identity FROM crm_phone_sources s
 JOIN crm_users u ON u.tenant_id=s.tenant AND u.active=1
 WHERE u.email NOT LIKE 'service:%' OR (s.enabled=1 AND s.adapter_identity=u.email AND u.role='admin');
CREATE TABLE crm_phone_receipts (
 tenant TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 source_id TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 thread_id TEXT,
 operation TEXT NOT NULL CHECK(operation IN ('register','set_enabled','observe','reply_grant','link_participant','assign','queue_reply','transition_reply','case_link','read','authorize_media','revoke_media','observe_media')),
 resource_version INTEGER NOT NULL CHECK(resource_version>0),
 disposition TEXT CHECK(disposition IN ('advance','replay','older','conflict')),
 actor_identity TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id),
 CHECK((operation='observe')=(thread_id IS NOT NULL)),
 CHECK((operation='observe')=(disposition IS NOT NULL))
);
CREATE TRIGGER crm_phone_receipt_no_update BEFORE UPDATE ON crm_phone_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_receipt_no_delete BEFORE DELETE ON crm_phone_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_phone_source_insert_guard BEFORE INSERT ON crm_phone_sources BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.enabled<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_SOURCE_FENCE') END;
END;
CREATE TRIGGER crm_phone_source_insert_receipt AFTER INSERT ON crm_phone_sources BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,'register',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.source.register',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_phone_source_update_guard BEFORE UPDATE ON crm_phone_sources BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.channel<>OLD.channel OR NEW.label<>OLD.label OR NEW.adapter_identity<>OLD.adapter_identity OR NEW.version<>OLD.version+1 OR NEW.enabled=OLD.enabled
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.adapter_identity AND u.active=1 AND u.role='admin'))
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_SOURCE_FENCE') END;
END;
CREATE TRIGGER crm_phone_source_update_receipt AFTER UPDATE ON crm_phone_sources BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,'set_enabled',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.source.set_enabled',
 NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_phone_source_no_delete BEFORE DELETE ON crm_phone_sources
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_SOURCE_RETAINED'); END;
CREATE TABLE crm_phone_threads (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 provider_thread_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 last_activity INTEGER NOT NULL CHECK(last_activity>=0),
 assigned_identity TEXT,
 assignment_version INTEGER NOT NULL DEFAULT 0 CHECK(assignment_version>=0),
 inbound_count INTEGER NOT NULL DEFAULT 0 CHECK(inbound_count>=0),
 PRIMARY KEY(tenant,thread_id),
 UNIQUE(tenant,source_id,provider_thread_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id)
);
CREATE INDEX crm_phone_threads_recent ON crm_phone_threads(tenant,last_activity DESC,thread_id DESC);
CREATE TABLE crm_phone_events (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 provider_thread_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 record_id TEXT NOT NULL,
 provider_record_id TEXT NOT NULL,
 provider_event_id TEXT NOT NULL,
 provider_revision INTEGER NOT NULL CHECK(provider_revision>0),
 base_revision INTEGER CHECK(base_revision>0),
 source_version INTEGER NOT NULL CHECK(source_version>0),
 channel TEXT NOT NULL CHECK(channel IN ('sms','telephony')),
 direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
 status TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 disposition TEXT NOT NULL CHECK(disposition IN ('advance','replay','older','conflict')),
 body_ciphertext BLOB,
 nonce BLOB,
 key_version INTEGER,
 body_digest TEXT,
 payload_digest TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,provider_event_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id),
 CHECK((channel='sms' AND status IN ('accepted','delivered','read','bounced','failed'))
 OR (channel='telephony' AND status IN ('ringing','answered','ended','no_answer'))),
 CHECK((body_ciphertext IS NULL AND nonce IS NULL AND key_version IS NULL AND body_digest IS NULL)
 OR (channel='sms' AND body_ciphertext IS NOT NULL AND nonce IS NOT NULL AND key_version IS NOT NULL
 AND length(body_ciphertext)>=16 AND length(nonce)=12 AND key_version>0 AND body_digest IS NOT NULL))
);
CREATE UNIQUE INDEX crm_phone_event_accepted_revision ON crm_phone_events(tenant,record_id,provider_revision) WHERE disposition='advance';
CREATE INDEX crm_phone_record_history ON crm_phone_events(tenant,record_id,provider_revision,provider_event_id);
CREATE INDEX crm_phone_thread_events ON crm_phone_events(tenant,thread_id,record_id);
CREATE INDEX crm_phone_provider_message_lookup ON crm_phone_events(tenant,source_id,thread_id,provider_record_id,provider_revision) WHERE disposition='advance';
CREATE INDEX crm_phone_thread_chronology ON crm_phone_events(tenant,thread_id,occurred_at,record_id) WHERE disposition='advance';
CREATE VIEW crm_phone_records AS
 SELECT e.*,
 EXISTS(SELECT 1 FROM crm_phone_events c WHERE c.tenant=e.tenant AND c.record_id=e.record_id
 AND c.disposition='conflict') AS has_conflict
 FROM crm_phone_events e WHERE e.disposition='advance' AND NOT EXISTS(
 SELECT 1 FROM crm_phone_events newer WHERE newer.tenant=e.tenant AND newer.record_id=e.record_id
 AND newer.disposition='advance' AND newer.provider_revision>e.provider_revision);
-- Body comes from the newest accepted nonempty observation. A callback
-- without a body does not erase it. Conflicting/older payloads are not served.
CREATE VIEW crm_phone_record_bodies AS
 SELECT e.tenant,e.record_id,e.body_ciphertext,e.nonce,e.key_version,e.body_digest
 FROM crm_phone_events e WHERE e.disposition='advance' AND e.body_ciphertext IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM crm_phone_events newer WHERE newer.tenant=e.tenant AND newer.record_id=e.record_id
 AND newer.disposition='advance' AND newer.body_ciphertext IS NOT NULL AND newer.provider_revision>e.provider_revision);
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
   AND (t.source_id<>NEW.source_id OR t.provider_thread_id<>NEW.provider_thread_id OR t.participant_source_id<>NEW.participant_source_id))
 OR EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.record_id=NEW.record_id
   AND (r.source_id<>NEW.source_id OR r.thread_id<>NEW.thread_id OR r.provider_record_id<>NEW.provider_record_id
   OR r.direction<>NEW.direction OR r.channel<>NEW.channel))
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
CREATE TRIGGER crm_phone_event_apply AFTER INSERT ON crm_phone_events BEGIN
 INSERT INTO crm_phone_threads(tenant,source_id,thread_id,provider_thread_id,participant_source_id,version,last_activity,inbound_count)
 VALUES(NEW.tenant,NEW.source_id,NEW.thread_id,NEW.provider_thread_id,NEW.participant_source_id,1,NEW.occurred_at,
 CASE WHEN NEW.direction='inbound' AND NEW.base_revision IS NULL THEN 1 ELSE 0 END)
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
CREATE TRIGGER crm_phone_event_no_update BEFORE UPDATE ON crm_phone_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_event_no_delete BEFORE DELETE ON crm_phone_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_EVENT_IMMUTABLE'); END;

-- Only existing verified Phone ContactPoint evidence can associate a source
-- participant. This owner does not create, verify or change ContactPoints.
CREATE TABLE crm_phone_participant_links (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 participant_source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 base_version INTEGER NOT NULL CHECK(base_version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,participant_source_id),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id)
);
CREATE TRIGGER crm_phone_link_guard BEFORE INSERT ON crm_phone_participant_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND t.source_id=NEW.source_id AND t.participant_source_id=NEW.participant_source_id AND t.version=NEW.base_version)
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
   AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_LINK_FENCE') END;
END;
CREATE TRIGGER crm_phone_link_apply AFTER INSERT ON crm_phone_participant_links BEGIN
 UPDATE crm_phone_threads SET version=version+1 WHERE tenant=NEW.tenant AND source_id=NEW.source_id
   AND participant_source_id=NEW.participant_source_id;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,'link_participant',NEW.base_version+1,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.link_participant',NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_phone_link_no_update BEFORE UPDATE ON crm_phone_participant_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_LINK_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_link_no_delete BEFORE DELETE ON crm_phone_participant_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_LINK_RETAINED'); END;

CREATE TABLE crm_phone_assignment_events (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 base_version INTEGER NOT NULL CHECK(base_version>0),
 employee_identity TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,thread_id,base_version),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id)
);
CREATE TRIGGER crm_phone_assignment_guard BEFORE INSERT ON crm_phone_assignment_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.employee_identity
   AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id
   AND t.source_id=NEW.source_id AND t.version=NEW.base_version AND t.assigned_identity IS NOT NEW.employee_identity)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_ASSIGNMENT_FENCE') END;
END;
CREATE TRIGGER crm_phone_assignment_apply AFTER INSERT ON crm_phone_assignment_events BEGIN
 UPDATE crm_phone_threads SET assigned_identity=NEW.employee_identity,assignment_version=assignment_version+1,version=version+1
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,'assign',NEW.base_version+1,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.assign',NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_phone_assignment_no_update BEFORE UPDATE ON crm_phone_assignment_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_ASSIGNMENT_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_assignment_no_delete BEFORE DELETE ON crm_phone_assignment_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_ASSIGNMENT_RETAINED'); END;

CREATE TABLE crm_sms_reply_grants (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 employee_identity TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,employee_identity),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id)
);

CREATE TRIGGER crm_sms_grant_insert_guard BEFORE INSERT ON crm_sms_reply_grants BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.enabled<>1
 OR NOT EXISTS(SELECT 1 FROM crm_phone_sources s WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.channel='sms')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.employee_identity AND u.active=1 AND u.email NOT LIKE 'service:%'))
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_GRANT_FENCE') END;
END;
CREATE TRIGGER crm_sms_grant_insert_receipt AFTER INSERT ON crm_sms_reply_grants BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,'reply_grant',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.sms.reply_grant',NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_sms_grant_update_guard BEFORE UPDATE ON crm_sms_reply_grants BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.employee_identity<>OLD.employee_identity OR NEW.version<>OLD.version+1 OR NEW.enabled=OLD.enabled
 OR NOT EXISTS(SELECT 1 FROM crm_phone_sources s WHERE s.tenant=NEW.tenant AND s.source_id=NEW.source_id AND s.channel='sms')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.enabled=1 AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.employee_identity AND u.active=1 AND u.email NOT LIKE 'service:%'))
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_GRANT_FENCE') END;
END;
CREATE TRIGGER crm_sms_grant_update_receipt AFTER UPDATE ON crm_sms_reply_grants BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.source_id,'reply_grant',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.sms.reply_grant',NEW.source_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_sms_grant_no_delete BEFORE DELETE ON crm_sms_reply_grants
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SMS_GRANT_RETAINED'); END;

-- Compare the original owner versions across authorization and commit. This
-- is a read dependency fence, not a second Consent evaluator.
CREATE VIEW crm_sms_reply_policy AS
 SELECT t.tenant,t.thread_id,l.party_id,l.contact_point_id,json_array(
  l.party_id,l.contact_point_id,
  (SELECT CAST(cp.version AS TEXT) FROM crm_contact_point_records cp WHERE cp.tenant=t.tenant AND cp.id=l.contact_point_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=t.tenant AND party_id=l.party_id ORDER BY id)),
  (SELECT revision FROM crm_contact_support_revision p WHERE p.tenant=t.tenant AND p.party_id=l.party_id AND p.channel='sms')
 ) AS revision
 FROM crm_phone_threads t JOIN crm_phone_participant_links l
 ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id;

CREATE TABLE crm_sms_replies (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 reply_id TEXT NOT NULL,
 employee_identity TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 grant_version INTEGER NOT NULL CHECK(grant_version>0),
 membership_version INTEGER NOT NULL CHECK(membership_version>0),
 assignment_version INTEGER NOT NULL CHECK(assignment_version>0),
 thread_version INTEGER NOT NULL CHECK(thread_version>0),
 policy_revision TEXT NOT NULL,
 body_ciphertext BLOB NOT NULL CHECK(length(body_ciphertext)>=16),
 nonce BLOB NOT NULL CHECK(length(nonce)=12),
 key_version INTEGER NOT NULL CHECK(key_version>0),
 state TEXT NOT NULL CHECK(state IN ('queued','started','unknown','confirmed','rejected','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 queued_at INTEGER NOT NULL CHECK(queued_at>=0),
 provider_receipt_id TEXT,
 provider_message_id TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,reply_id),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id),
 FOREIGN KEY(tenant,source_id,employee_identity) REFERENCES crm_sms_reply_grants(tenant,source_id,employee_identity),
 CHECK((state IN ('confirmed','rejected'))=(provider_receipt_id IS NOT NULL)),
 CHECK((state='confirmed')=(provider_message_id IS NOT NULL))
);
CREATE UNIQUE INDEX crm_sms_reply_provider_receipt ON crm_sms_replies(tenant,source_id,provider_receipt_id) WHERE provider_receipt_id IS NOT NULL;
CREATE UNIQUE INDEX crm_sms_reply_provider_message ON crm_sms_replies(tenant,thread_id,provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX crm_sms_reply_pending ON crm_sms_replies(tenant,thread_id) WHERE state IN ('queued','started','unknown');
CREATE INDEX crm_sms_reply_history ON crm_sms_replies(tenant,thread_id,queued_at,reply_id);
CREATE VIEW crm_sms_reply_authority AS
 SELECT t.tenant,t.thread_id,t.source_id,g.employee_identity,s.version AS source_version,
 g.version AS grant_version,u.version AS membership_version,t.assignment_version,t.version AS thread_version,p.revision AS policy_revision
 FROM crm_phone_threads t JOIN crm_phone_sources s ON s.tenant=t.tenant AND s.source_id=t.source_id
 JOIN crm_sms_reply_grants g ON g.tenant=t.tenant AND g.source_id=t.source_id AND g.employee_identity=t.assigned_identity
 JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=g.employee_identity
 JOIN crm_sms_reply_policy p ON p.tenant=t.tenant AND p.thread_id=t.thread_id
 WHERE s.channel='sms' AND s.enabled=1 AND g.enabled=1 AND u.active=1 AND u.email NOT LIKE 'service:%'
 AND EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=t.tenant AND r.thread_id=t.thread_id AND r.direction='inbound');
CREATE TRIGGER crm_sms_reply_insert_guard BEFORE INSERT ON crm_sms_replies BEGIN
 SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1 OR NEW.actor_identity<>NEW.employee_identity
 OR NOT EXISTS(SELECT 1 FROM crm_sms_reply_authority a WHERE a.tenant=NEW.tenant AND a.thread_id=NEW.thread_id
   AND a.source_id=NEW.source_id AND a.employee_identity=NEW.employee_identity AND a.source_version=NEW.source_version
   AND a.grant_version=NEW.grant_version AND a.membership_version=NEW.membership_version
   AND a.assignment_version=NEW.assignment_version AND a.thread_version=NEW.thread_version AND a.policy_revision=NEW.policy_revision)
 THEN RAISE(ABORT,'COMMUNICATIONS_SMS_QUEUE_FENCE') END;
END;
CREATE TRIGGER crm_sms_reply_update_guard BEFORE UPDATE ON crm_sms_replies BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.thread_id<>OLD.thread_id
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
   SELECT 1 FROM crm_sms_reply_authority a WHERE a.tenant=NEW.tenant AND a.thread_id=NEW.thread_id
   AND a.source_id=NEW.source_id AND a.employee_identity=NEW.employee_identity AND a.source_version=NEW.source_version
   AND a.grant_version=NEW.grant_version AND a.membership_version=NEW.membership_version AND a.assignment_version=NEW.assignment_version
   AND a.policy_revision=NEW.policy_revision
 ) THEN RAISE(ABORT,'COMMUNICATIONS_SMS_BEGIN_FENCE') END;
 SELECT CASE WHEN NEW.state='confirmed' AND EXISTS(
   SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.thread_id=NEW.thread_id
   AND r.provider_record_id=NEW.provider_message_id AND r.direction<>'outbound'
 ) THEN RAISE(ABORT,'COMMUNICATIONS_SMS_PROVIDER_MESSAGE_CONFLICT') END;
END;
CREATE TRIGGER crm_sms_reply_no_delete BEFORE DELETE ON crm_sms_replies
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SMS_REPLY_RETAINED'); END;

CREATE TRIGGER crm_sms_reply_insert_receipt AFTER INSERT ON crm_sms_replies BEGIN
 UPDATE crm_phone_threads SET version=version+1,last_activity=max(last_activity,NEW.queued_at)
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.reply_id,'queue_reply',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.sms.reply.'||NEW.state,
 NEW.reply_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_sms_reply_update_receipt AFTER UPDATE ON crm_sms_replies BEGIN
 UPDATE crm_phone_threads SET version=version+1
 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.reply_id,'transition_reply',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.sms.reply.'||NEW.state,
 NEW.reply_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TABLE crm_phone_case_links (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 base_version INTEGER NOT NULL CHECK(base_version>0),
 case_id TEXT,
 case_version INTEGER,
 party_id TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,thread_id,base_version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id),
 CHECK((case_id IS NULL)=(case_version IS NULL))
);
CREATE VIEW crm_phone_current_case_links AS
 SELECT l.tenant,l.thread_id,l.case_id,l.party_id FROM crm_phone_case_links l
 WHERE NOT EXISTS(SELECT 1 FROM crm_phone_case_links newer
 WHERE newer.tenant=l.tenant AND newer.thread_id=l.thread_id AND newer.base_version>l.base_version);
CREATE TRIGGER crm_phone_case_link_guard BEFORE INSERT ON crm_phone_case_links BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t
   JOIN crm_phone_participant_links l ON l.tenant=t.tenant AND l.source_id=t.source_id AND l.participant_source_id=t.participant_source_id
   JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id
   WHERE t.tenant=NEW.tenant AND t.thread_id=NEW.thread_id AND t.source_id=NEW.source_id AND t.version=NEW.base_version
   AND l.party_id=NEW.party_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_version)
 OR (NEW.case_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c
   WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.party_id=NEW.party_id AND c.version=NEW.case_version))
 OR NEW.case_id IS (SELECT l.case_id FROM crm_phone_current_case_links l WHERE l.tenant=NEW.tenant AND l.thread_id=NEW.thread_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_CASE_LINK_FENCE') END;
END;
CREATE TRIGGER crm_phone_case_link_apply AFTER INSERT ON crm_phone_case_links BEGIN
 UPDATE crm_phone_threads SET version=version+1 WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id;
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,resource_version,operation,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,NEW.base_version+1,'case_link',
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.case_link',
 NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_phone_case_link_no_update BEFORE UPDATE ON crm_phone_case_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_CASE_LINK_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_case_link_no_delete BEFORE DELETE ON crm_phone_case_links
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_CASE_LINK_RETAINED'); END;


-- Read positions belong to individual humans; marking one does not bump the
-- shared thread version or mark another employee's history as read.
CREATE TABLE crm_phone_read_positions (
 tenant TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 identity TEXT NOT NULL,
 inbound_count INTEGER NOT NULL CHECK(inbound_count>=0),
 PRIMARY KEY(tenant,thread_id,identity),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id)
);
CREATE TABLE crm_phone_read_events (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 base_version INTEGER NOT NULL CHECK(base_version>0),
 inbound_count INTEGER NOT NULL CHECK(inbound_count>=0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id)
);
CREATE TRIGGER crm_phone_read_guard BEFORE INSERT ON crm_phone_read_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_phone_threads t WHERE t.tenant=NEW.tenant AND t.source_id=NEW.source_id
   AND t.thread_id=NEW.thread_id AND t.version=NEW.base_version AND t.inbound_count=NEW.inbound_count)
 THEN RAISE(ABORT,'COMMUNICATIONS_PHONE_READ_FENCE') END;
END;
CREATE TRIGGER crm_phone_read_apply AFTER INSERT ON crm_phone_read_events BEGIN
 INSERT INTO crm_phone_read_positions(tenant,thread_id,identity,inbound_count)
 VALUES(NEW.tenant,NEW.thread_id,NEW.actor_identity,NEW.inbound_count)
 ON CONFLICT(tenant,thread_id,identity) DO UPDATE SET inbound_count=max(inbound_count,excluded.inbound_count);
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.thread_id,'read',NEW.base_version,NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.phone.read',NEW.thread_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_phone_read_no_update BEFORE UPDATE ON crm_phone_read_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_READ_IMMUTABLE'); END;
CREATE TRIGGER crm_phone_read_no_delete BEFORE DELETE ON crm_phone_read_events
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_PHONE_READ_RETAINED'); END;

-- Correlation uses only an explicit confirmed original provider message ID
-- in the same source, thread and outbound direction. No inference by text,
-- time or phone number; no deletion of the original evidence.
CREATE VIEW crm_phone_timeline AS
 SELECT r.tenant,r.source_id,r.thread_id,r.record_id AS entry_id,r.occurred_at AS sort_at,
 r.record_id AS observation_id,NULL AS reply_id
 FROM crm_phone_records r WHERE NOT EXISTS(
 SELECT 1 FROM crm_sms_replies q WHERE q.tenant=r.tenant AND q.source_id=r.source_id
 AND q.thread_id=r.thread_id AND q.state='confirmed' AND q.provider_message_id=r.provider_record_id
 AND r.direction='outbound' AND r.channel='sms')
 UNION ALL
 SELECT q.tenant,q.source_id,q.thread_id,'reply:'||q.reply_id,q.queued_at,r.record_id,q.reply_id
 FROM crm_sms_replies q LEFT JOIN crm_phone_records r
 ON r.tenant=q.tenant AND r.source_id=q.source_id AND r.thread_id=q.thread_id AND r.direction='outbound'
 AND r.channel='sms' AND q.state='confirmed' AND r.provider_record_id=q.provider_message_id;

-- Call artifact reference authorization is not an authorization to record a
-- call or download content. File bytes/scan/retention actions remain with the
-- original file owner. Expiry is an access fence, not an erasure assertion.
CREATE TABLE crm_call_media_authorizations (
 tenant TEXT NOT NULL,
 source_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 record_id TEXT NOT NULL,
 authorization_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('recording','transcript')),
 reader_identity TEXT NOT NULL CHECK(reader_identity NOT LIKE 'service:%'),
 reader_version INTEGER NOT NULL CHECK(reader_version>0),
 authority_reference TEXT NOT NULL CHECK(length(authority_reference) BETWEEN 1 AND 128),
 party_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 policy_revision TEXT NOT NULL,
 access_until INTEGER NOT NULL,
 created_at INTEGER NOT NULL CHECK(created_at>=0 AND access_until>created_at),
 revoked INTEGER NOT NULL CHECK(revoked IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,authorization_id),
 FOREIGN KEY(tenant,thread_id) REFERENCES crm_phone_threads(tenant,thread_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_phone_sources(tenant,source_id)
);
CREATE INDEX crm_call_media_by_record ON crm_call_media_authorizations(tenant,record_id,authorization_id);
CREATE TRIGGER crm_call_media_authorize_guard BEFORE INSERT ON crm_call_media_authorizations BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.revoked<>0 OR NEW.access_until<=unixepoch('now')*1000000000
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.reader_identity AND u.active=1 AND u.version=NEW.reader_version)
 OR NOT EXISTS(SELECT 1 FROM crm_phone_records r WHERE r.tenant=NEW.tenant AND r.source_id=NEW.source_id
   AND r.thread_id=NEW.thread_id AND r.record_id=NEW.record_id AND r.channel='telephony' AND r.status='ended')
 OR NOT EXISTS(SELECT 1 FROM crm_sms_reply_policy p JOIN crm_contact_point_records cp
   ON cp.tenant=p.tenant AND cp.id=p.contact_point_id AND cp.party_id=p.party_id
   WHERE p.tenant=NEW.tenant AND p.thread_id=NEW.thread_id AND p.party_id=NEW.party_id
   AND p.contact_point_id=NEW.contact_point_id AND cp.version=NEW.contact_version AND p.revision=NEW.policy_revision)
 THEN RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_AUTHORIZATION_FENCE') END;
END;
CREATE TRIGGER crm_call_media_revoke_guard BEFORE UPDATE ON crm_call_media_authorizations BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.source_id<>OLD.source_id OR NEW.thread_id<>OLD.thread_id
 OR NEW.record_id<>OLD.record_id OR NEW.authorization_id<>OLD.authorization_id OR NEW.kind<>OLD.kind
 OR NEW.reader_identity<>OLD.reader_identity OR NEW.reader_version<>OLD.reader_version OR NEW.authority_reference<>OLD.authority_reference
 OR NEW.party_id<>OLD.party_id OR NEW.contact_point_id<>OLD.contact_point_id OR NEW.contact_version<>OLD.contact_version
 OR NEW.policy_revision<>OLD.policy_revision OR NEW.access_until<>OLD.access_until OR NEW.created_at<>OLD.created_at
 OR OLD.revoked<>0 OR NEW.revoked<>1 OR NEW.version<>OLD.version+1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_REVOCATION_FENCE') END;
END;
CREATE TRIGGER crm_call_media_authorization_no_delete BEFORE DELETE ON crm_call_media_authorizations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_AUTHORIZATION_RETAINED'); END;

CREATE TRIGGER crm_call_media_authorize_receipt AFTER INSERT ON crm_call_media_authorizations BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.authorization_id,'authorize_media',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.call_media.authorize',
 NEW.authorization_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_call_media_revoke_receipt AFTER UPDATE ON crm_call_media_authorizations BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.authorization_id,'revoke_media',NEW.version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.call_media.revoke',
 NEW.authorization_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TABLE crm_call_media_observations (
 tenant TEXT NOT NULL,
 authorization_id TEXT NOT NULL,
 source_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 authorization_version INTEGER NOT NULL CHECK(authorization_version>0),
 provider_event_id TEXT NOT NULL,
 provider_artifact_id TEXT NOT NULL,
 media_type TEXT NOT NULL CHECK(length(media_type) BETWEEN 3 AND 255),
 size_bytes INTEGER CHECK(size_bytes>=0),
 observed_at INTEGER NOT NULL CHECK(observed_at>=0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,authorization_id),
 UNIQUE(tenant,source_id,provider_event_id),
 FOREIGN KEY(tenant,authorization_id) REFERENCES crm_call_media_authorizations(tenant,authorization_id)
);
CREATE TRIGGER crm_call_media_observe_guard BEFORE INSERT ON crm_call_media_observations BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_call_media_authorizations a
 JOIN crm_phone_sources s ON s.tenant=a.tenant AND s.source_id=a.source_id
 JOIN crm_users u ON u.tenant_id=s.tenant AND u.email=s.adapter_identity
 JOIN crm_users reader ON reader.tenant_id=a.tenant AND reader.email=a.reader_identity
 JOIN crm_sms_reply_policy p ON p.tenant=a.tenant AND p.thread_id=a.thread_id AND p.revision=a.policy_revision
 JOIN crm_phone_records r ON r.tenant=a.tenant AND r.record_id=a.record_id AND r.thread_id=a.thread_id
 WHERE a.tenant=NEW.tenant AND a.authorization_id=NEW.authorization_id
 AND a.source_id=NEW.source_id AND a.version=NEW.authorization_version AND a.revoked=0
 AND a.access_until>NEW.observed_at AND a.access_until>unixepoch('now')*1000000000
 AND s.enabled=1 AND s.version=NEW.source_version AND s.adapter_identity=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND reader.active=1 AND reader.version=a.reader_version AND r.channel='telephony' AND r.status='ended'
 AND ((a.kind='recording' AND NEW.media_type LIKE 'audio/%')
   OR (a.kind='transcript' AND NEW.media_type IN ('text/plain','text/vtt','application/json')))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_OBSERVATION_FENCE') END;
END;
CREATE TRIGGER crm_call_media_observe_receipt AFTER INSERT ON crm_call_media_observations BEGIN
 INSERT INTO crm_phone_receipts(tenant,idem_key,source_id,resource_id,operation,resource_version,
 actor_identity,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.source_id,NEW.authorization_id,'observe_media',NEW.authorization_version,
 NEW.actor_identity,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.call_media.observe',
 NEW.authorization_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_call_media_observation_no_update BEFORE UPDATE ON crm_call_media_observations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_OBSERVATION_IMMUTABLE'); END;
CREATE TRIGGER crm_call_media_observation_no_delete BEFORE DELETE ON crm_call_media_observations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CALL_MEDIA_OBSERVATION_RETAINED'); END;

-- Reusable composition text belongs to Communications, not a campaign or
-- provider engine. No customer merge fields, automatic delivery or identity
-- assertion. The final edited body still goes through original queue/Consent.
CREATE TABLE crm_message_composition_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 idem_key TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 operation TEXT NOT NULL CHECK(operation IN ('template','signature')),
 resource_version INTEGER NOT NULL CHECK(resource_version>0),
 command_digest TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,idem_key)
);
CREATE TRIGGER crm_composition_receipt_no_update BEFORE UPDATE ON crm_message_composition_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_composition_receipt_no_delete BEFORE DELETE ON crm_message_composition_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_RECEIPT_RETAINED'); END;
CREATE TABLE crm_message_templates (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 template_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('telegram','email','web_chat','sms')),
 locale TEXT NOT NULL CHECK(length(locale) BETWEEN 2 AND 35),
 title TEXT NOT NULL CHECK(length(trim(title)) BETWEEN 1 AND 120),
 subject TEXT CHECK(subject IS NULL OR (channel='email' AND length(CAST(subject AS BLOB))<=998)),
 body TEXT NOT NULL CHECK(length(trim(body))>0 AND length(body)<=CASE channel WHEN 'sms' THEN 1600 WHEN 'telegram' THEN 4096 WHEN 'web_chat' THEN 16000 ELSE 65536 END AND length(CAST(body AS BLOB))<=65536),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,template_id)
);
CREATE INDEX crm_message_templates_catalog ON crm_message_templates(tenant,channel,locale,template_id);
CREATE TABLE crm_employee_signatures (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 signature_id TEXT NOT NULL,
 employee_identity TEXT NOT NULL CHECK(employee_identity NOT LIKE 'service:%'),
 channel TEXT NOT NULL CHECK(channel IN ('telegram','email','web_chat','sms')),
 locale TEXT NOT NULL CHECK(length(locale) BETWEEN 2 AND 35),
 body TEXT NOT NULL CHECK(length(body)<=1000 AND (enabled=0 OR length(trim(body))>0)),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 version INTEGER NOT NULL CHECK(version>0),
 actor_identity TEXT NOT NULL CHECK(actor_identity=employee_identity),
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,signature_id),
 UNIQUE(tenant,employee_identity,channel,locale)
);

CREATE TRIGGER crm_template_insert_guard BEFORE INSERT ON crm_message_templates BEGIN
 SELECT CASE WHEN NEW.version<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_WRITE_FENCE') END;
END;
CREATE TRIGGER crm_template_insert_receipt AFTER INSERT ON crm_message_templates BEGIN
 INSERT INTO crm_message_composition_receipts(tenant,idem_key,actor_identity,resource_id,operation,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.template_id,'template',NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.composition.template',NEW.template_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_template_update_guard BEFORE UPDATE ON crm_message_templates BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.template_id<>OLD.template_id OR NEW.channel<>OLD.channel OR NEW.locale<>OLD.locale OR NEW.version<>OLD.version+1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_WRITE_FENCE') END;
END;
CREATE TRIGGER crm_template_update_receipt AFTER UPDATE ON crm_message_templates BEGIN
 INSERT INTO crm_message_composition_receipts(tenant,idem_key,actor_identity,resource_id,operation,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.template_id,'template',NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.composition.template',NEW.template_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_template_no_delete BEFORE DELETE ON crm_message_templates
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_RETAINED'); END;

CREATE TRIGGER crm_signature_insert_guard BEFORE INSERT ON crm_employee_signatures BEGIN
 SELECT CASE WHEN NEW.version<>1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.email=NEW.employee_identity AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_WRITE_FENCE') END;
END;
CREATE TRIGGER crm_signature_insert_receipt AFTER INSERT ON crm_employee_signatures BEGIN
 INSERT INTO crm_message_composition_receipts(tenant,idem_key,actor_identity,resource_id,operation,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.signature_id,'signature',NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.composition.signature',NEW.signature_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_signature_update_guard BEFORE UPDATE ON crm_employee_signatures BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.signature_id<>OLD.signature_id OR NEW.employee_identity<>OLD.employee_identity OR NEW.channel<>OLD.channel OR NEW.locale<>OLD.locale OR NEW.version<>OLD.version+1
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.email=NEW.employee_identity AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_WRITE_FENCE') END;
END;
CREATE TRIGGER crm_signature_update_receipt AFTER UPDATE ON crm_employee_signatures BEGIN
 INSERT INTO crm_message_composition_receipts(tenant,idem_key,actor_identity,resource_id,operation,resource_version,command_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.actor_identity,NEW.signature_id,'signature',NEW.version,NEW.command_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.composition.signature',NEW.signature_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_signature_no_delete BEFORE DELETE ON crm_employee_signatures
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_COMPOSITION_RETAINED'); END;



-- Atomic frequency reservation and immutable Party identity at effect start.
CREATE TRIGGER crm_contact_sms_start_guard BEFORE UPDATE ON crm_sms_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM crm_contact_support_preferences p WHERE p.tenant=NEW.tenant AND p.channel='sms'
  AND p.party_id IN (SELECT party_id FROM crm_sms_reply_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND party_id IS NOT NULL)
  AND (p.preference='avoid' OR (p.daily_limit IS NOT NULL AND p.recent_starts>=p.daily_limit))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CONTACT_PREFERENCE_FENCE') END;
END;
CREATE TRIGGER crm_contact_sms_start_fact AFTER UPDATE ON crm_sms_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 INSERT INTO crm_contact_attempt_starts(tenant,party_id,channel,operation_id,operation_version,started_at)
 SELECT NEW.tenant,party_id,'sms',NEW.reply_id,NEW.version,unixepoch('now') FROM (SELECT party_id FROM crm_sms_reply_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND party_id IS NOT NULL);
END;

-- Atomic frequency reservation and immutable Party identity at effect start.
CREATE TRIGGER crm_contact_web_chat_start_guard BEFORE UPDATE ON crm_web_chat_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM crm_contact_support_preferences p WHERE p.tenant=NEW.tenant AND p.channel='web_chat'
  AND p.party_id IN (SELECT party_id FROM crm_web_chat_reply_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND party_id IS NOT NULL)
  AND (p.preference='avoid' OR (p.daily_limit IS NOT NULL AND p.recent_starts>=p.daily_limit))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CONTACT_PREFERENCE_FENCE') END;
END;
CREATE TRIGGER crm_contact_web_chat_start_fact AFTER UPDATE ON crm_web_chat_replies
WHEN OLD.state='queued' AND NEW.state='started' BEGIN
 INSERT INTO crm_contact_attempt_starts(tenant,party_id,channel,operation_id,operation_version,started_at)
 SELECT NEW.tenant,party_id,'web_chat',NEW.reply_id,NEW.version,unixepoch('now') FROM (SELECT party_id FROM crm_web_chat_reply_policy WHERE tenant=NEW.tenant AND thread_id=NEW.thread_id AND party_id IS NOT NULL);
END;

-- Atomic frequency reservation and immutable Party identity at effect start.
CREATE TRIGGER crm_contact_telegram_start_guard BEFORE UPDATE ON crm_telegram_outbox
WHEN OLD.state='claimed' AND NEW.state='sending' BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM crm_contact_support_preferences p WHERE p.tenant=NEW.tenant AND p.channel='telegram'
  AND p.party_id IN (SELECT DISTINCT p.party_id FROM crm_telegram_conversations c JOIN crm_telegram_conversations p ON p.tenant=c.tenant AND p.peer_user_id=c.peer_user_id WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.conversation_id AND p.party_id IS NOT NULL)
  AND (p.preference='avoid' OR (p.daily_limit IS NOT NULL AND p.recent_starts>=p.daily_limit))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_CONTACT_PREFERENCE_FENCE') END;
END;
CREATE TRIGGER crm_contact_telegram_start_fact AFTER UPDATE ON crm_telegram_outbox
WHEN OLD.state='claimed' AND NEW.state='sending' BEGIN
 INSERT INTO crm_contact_attempt_starts(tenant,party_id,channel,operation_id,operation_version,started_at)
 SELECT NEW.tenant,party_id,'telegram',NEW.outbox_id,NEW.version,unixepoch('now') FROM (SELECT DISTINCT p.party_id FROM crm_telegram_conversations c JOIN crm_telegram_conversations p ON p.tenant=c.tenant AND p.peer_user_id=c.peer_user_id WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.conversation_id AND p.party_id IS NOT NULL);
END;

-- Versioned local draft lifecycle; do not rewrite frozen 0082 or its
-- creation receipts. The original draft remains the stable thread root.
-- A discard is a logical removal from all operational projections, not
-- physical erasure of retained business history.
CREATE TABLE crm_email_draft_revisions (
 tenant TEXT NOT NULL,
 account_id TEXT NOT NULL,
 draft_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>1),
 operation TEXT NOT NULL CHECK(operation IN ('draft.update','draft.discard')),
 ciphertext BLOB,
 nonce BLOB,
 key_version INTEGER,
 changed_at INTEGER NOT NULL CHECK(changed_at>=0),
 actor_identity TEXT NOT NULL CHECK(actor_identity NOT LIKE 'service:%'),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
 payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
 PRIMARY KEY(tenant,account_id,draft_id,version),
 UNIQUE(tenant,idempotency_key),
 FOREIGN KEY(tenant,account_id,draft_id) REFERENCES crm_email_drafts(tenant,account_id,draft_id),
 CHECK((operation='draft.update' AND ciphertext IS NOT NULL AND length(ciphertext)>=16
   AND nonce IS NOT NULL AND length(nonce)=12 AND key_version IS NOT NULL AND key_version>0)
 OR (operation='draft.discard' AND ciphertext IS NULL AND nonce IS NULL AND key_version IS NULL))
);
CREATE VIEW crm_email_current_drafts AS
 SELECT d.tenant,d.account_id,d.draft_id,d.thread_id,d.parent_draft_id,d.parent_observation_id,
 d.party_id,d.contact_point_id,d.contact_point_version,d.customer_account_id,d.customer_account_version,
 COALESCE(r.ciphertext,d.ciphertext) ciphertext,COALESCE(r.nonce,d.nonce) nonce,
 COALESCE(r.key_version,d.key_version) key_version,d.state,COALESCE(r.version,d.version) version,
 d.created_at,COALESCE(r.changed_at,d.created_at) updated_at,d.actor_identity
 FROM crm_email_drafts d LEFT JOIN crm_email_draft_revisions r
 ON r.tenant=d.tenant AND r.account_id=d.account_id AND r.draft_id=d.draft_id
 AND r.version=(SELECT max(v.version) FROM crm_email_draft_revisions v
  WHERE v.tenant=d.tenant AND v.account_id=d.account_id AND v.draft_id=d.draft_id)
 WHERE r.operation IS NULL OR r.operation='draft.update';
CREATE VIEW crm_email_all_mutation_receipts AS
 SELECT tenant,idempotency_key,operation,account_id,resource_id,resource_version,actor_identity,payload_digest,original_request_id
 FROM crm_email_mutation_receipts
 UNION ALL
 SELECT tenant,idempotency_key,operation,account_id,draft_id,version,actor_identity,payload_digest,request_id
 FROM crm_email_draft_revisions;
CREATE TRIGGER crm_email_revision_guard BEFORE INSERT ON crm_email_draft_revisions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_email_current_drafts d
  JOIN crm_email_account_access x ON x.tenant=d.tenant AND x.account_id=d.account_id
  WHERE d.tenant=NEW.tenant AND d.account_id=NEW.account_id AND d.draft_id=NEW.draft_id
  AND d.version=NEW.version-1 AND d.actor_identity=NEW.actor_identity
  AND x.identity=NEW.actor_identity AND x.can_reply=1 AND NEW.changed_at>=d.updated_at)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_REVISION_FENCE') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_email_mutation_receipts r
  WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
END;
CREATE TRIGGER crm_email_original_receipt_revision_key_guard BEFORE INSERT ON crm_email_mutation_receipts
WHEN EXISTS(SELECT 1 FROM crm_email_draft_revisions r WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_email_revision_no_update BEFORE UPDATE ON crm_email_draft_revisions
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_email_revision_no_delete BEFORE DELETE ON crm_email_draft_revisions
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_email_revision_audit AFTER INSERT ON crm_email_draft_revisions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.'||NEW.operation,
 NEW.draft_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
-- The stable thread can outlive a discarded root. New continuations may
-- reference only a currently visible parent, never a discarded draft.
CREATE TRIGGER crm_email_active_parent_guard BEFORE INSERT ON crm_email_drafts
WHEN NEW.parent_draft_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_email_current_drafts d
 WHERE d.tenant=NEW.tenant AND d.account_id=NEW.account_id AND d.draft_id=NEW.parent_draft_id)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_PARENT_DISCARDED'); END;
