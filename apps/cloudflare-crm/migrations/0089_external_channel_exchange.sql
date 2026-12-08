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
