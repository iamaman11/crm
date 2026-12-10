-- W10B: purpose-bound scheduled preparation of an original CRM Task.
-- No transport, external delivery status or second Activities owner.
CREATE TABLE crm_purpose_contact_intents (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 purpose TEXT NOT NULL,
 subject TEXT NOT NULL,
 assignee_identity TEXT NOT NULL,
 assignee_version INTEGER NOT NULL CHECK(assignee_version>0),
 publisher_identity TEXT NOT NULL,
 publisher_version INTEGER NOT NULL CHECK(publisher_version>0),
 task_id TEXT NOT NULL,
 due_at INTEGER NOT NULL CHECK(due_at>0),
 next_check_at INTEGER NOT NULL CHECK(next_check_at>=due_at),
 state TEXT NOT NULL CHECK(state IN ('queued','claimed','completed','denied','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 policy_revision TEXT,
 outcome_code TEXT NOT NULL,
 task_request_id TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,task_id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,contact_point_id) REFERENCES crm_contact_point_records(tenant,id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 CHECK((state='completed')=(task_request_id IS NOT NULL)),
 CHECK(state<>'claimed' OR policy_revision IS NOT NULL)
);
CREATE INDEX crm_purpose_contact_due ON crm_purpose_contact_intents(state,next_check_at,tenant,id);
CREATE INDEX crm_purpose_contact_party ON crm_purpose_contact_intents(tenant,party_id,id);

CREATE TABLE crm_purpose_contact_events (
 tenant TEXT NOT NULL,
 intent_id TEXT NOT NULL,
 version INTEGER NOT NULL,
 state TEXT NOT NULL,
 outcome_code TEXT NOT NULL,
 task_request_id TEXT,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,intent_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,intent_id) REFERENCES crm_purpose_contact_intents(tenant,id)
);
CREATE TABLE crm_purpose_contact_effects (
 tenant TEXT NOT NULL,
 intent_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 task_id TEXT NOT NULL,
 task_request_id TEXT NOT NULL,
 started_at INTEGER NOT NULL,
 PRIMARY KEY(tenant,intent_id),
 UNIQUE(tenant,task_id),
 FOREIGN KEY(tenant,intent_id) REFERENCES crm_purpose_contact_intents(tenant,id),
 FOREIGN KEY(tenant,task_id) REFERENCES crm_activity_task_records(tenant,id)
);
CREATE INDEX crm_purpose_contact_frequency ON crm_purpose_contact_effects(tenant,party_id,started_at);

-- Current versions are a fence, not a second implementation of Consent.
CREATE VIEW crm_purpose_contact_policy AS
 SELECT i.tenant,i.id,json_array(
  (SELECT CAST(version AS TEXT) FROM crm_party_records WHERE tenant=i.tenant AND id=i.party_id),
  (SELECT CAST(version AS TEXT) FROM crm_account_records WHERE tenant=i.tenant AND id=i.account_id),
  (SELECT CAST(version AS TEXT) FROM crm_contact_point_records WHERE tenant=i.tenant AND id=i.contact_point_id AND party_id=i.party_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_consent_records WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT CAST(version AS TEXT) FROM crm_contact_preferences WHERE tenant=i.tenant AND party_id=i.party_id AND channel='email'),
  (SELECT COUNT(*) FROM crm_purpose_contact_effects WHERE tenant=i.tenant AND party_id=i.party_id
   AND started_at>unixepoch('now')-86400 AND started_at<=unixepoch('now')),
  unixepoch('now')
 ) AS revision,
 EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.publisher_identity
  AND u.active=1 AND u.role='admin' AND u.version=i.publisher_version AND u.email NOT LIKE 'service:%')
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.assignee_identity
  AND u.active=1 AND u.version=i.assignee_version AND u.email NOT LIKE 'service:%') AS authority
 FROM crm_purpose_contact_intents i;

CREATE VIEW crm_proactive_email_preferences AS
 SELECT p.*,unixepoch('now') AS checked_at,
 (SELECT COUNT(*) FROM crm_purpose_contact_effects e WHERE e.tenant=p.tenant
 AND e.party_id=p.party_id AND e.started_at>unixepoch('now')-86400
 AND e.started_at<=unixepoch('now')) AS recent_starts
 FROM crm_contact_preferences p WHERE p.channel='email';

CREATE TRIGGER crm_purpose_contact_insert_guard BEFORE INSERT ON crm_purpose_contact_intents BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.state<>'queued' OR NEW.actor_identity<>NEW.publisher_identity
 OR NEW.policy_revision IS NOT NULL OR NEW.task_request_id IS NOT NULL
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.publisher_identity
  AND u.role='admin' AND u.active=1 AND u.version=NEW.publisher_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignee_identity
  AND u.active=1 AND u.version=NEW.assignee_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records p WHERE p.tenant=NEW.tenant
  AND p.id=NEW.contact_point_id AND p.party_id=NEW.party_id)
 THEN RAISE(ABORT,'PURPOSE_CONTACT_QUEUE_FENCE') END;
END;

CREATE TRIGGER crm_purpose_contact_update_guard BEFORE UPDATE ON crm_purpose_contact_intents BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.party_id<>OLD.party_id
 OR NEW.contact_point_id<>OLD.contact_point_id OR NEW.account_id<>OLD.account_id OR NEW.purpose<>OLD.purpose
 OR NEW.subject<>OLD.subject OR NEW.assignee_identity<>OLD.assignee_identity OR NEW.assignee_version<>OLD.assignee_version
 OR NEW.publisher_identity<>OLD.publisher_identity OR NEW.publisher_version<>OLD.publisher_version
 OR NEW.task_id<>OLD.task_id OR NEW.due_at<>OLD.due_at OR NEW.version<>OLD.version+1
 OR OLD.state NOT IN ('queued','claimed')
 OR (NEW.state='cancelled' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))
 OR (NEW.state<>'cancelled' AND NEW.actor_identity<>'service:crm-automation')
 OR (NEW.state IN ('claimed','denied') AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_policy p WHERE p.tenant=NEW.tenant
  AND p.id=NEW.id AND (NEW.state='denied' OR p.authority=1) AND p.revision=NEW.policy_revision))
 OR (NEW.state='completed' AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e
  JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id
  WHERE e.tenant=NEW.tenant AND e.intent_id=NEW.id AND e.task_request_id=NEW.task_request_id))
 OR (NEW.state<>'completed' AND EXISTS(SELECT 1 FROM crm_purpose_contact_effects e
  WHERE e.tenant=NEW.tenant AND e.intent_id=NEW.id))
 THEN RAISE(ABORT,'PURPOSE_CONTACT_TRANSITION_FENCE') END;
END;
CREATE TRIGGER crm_purpose_contact_no_delete BEFORE DELETE ON crm_purpose_contact_intents
BEGIN SELECT RAISE(ABORT,'PURPOSE_CONTACT_RETAINED'); END;
CREATE TRIGGER crm_purpose_contact_events_no_update BEFORE UPDATE ON crm_purpose_contact_events
BEGIN SELECT RAISE(ABORT,'PURPOSE_CONTACT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_purpose_contact_events_no_delete BEFORE DELETE ON crm_purpose_contact_events
BEGIN SELECT RAISE(ABORT,'PURPOSE_CONTACT_EVENT_RETAINED'); END;
CREATE TRIGGER crm_purpose_contact_effects_no_update BEFORE UPDATE ON crm_purpose_contact_effects
BEGIN SELECT RAISE(ABORT,'PURPOSE_CONTACT_EFFECT_IMMUTABLE'); END;
CREATE TRIGGER crm_purpose_contact_effects_no_delete BEFORE DELETE ON crm_purpose_contact_effects
BEGIN SELECT RAISE(ABORT,'PURPOSE_CONTACT_EFFECT_RETAINED'); END;
CREATE TRIGGER crm_purpose_contact_insert_event AFTER INSERT ON crm_purpose_contact_intents BEGIN
 INSERT INTO crm_purpose_contact_events VALUES(NEW.tenant,NEW.id,NEW.version,NEW.state,NEW.outcome_code,
  NEW.task_request_id,NEW.actor_identity,NEW.request_id,NEW.idem_key,NEW.command_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.purpose_contact.queued',NEW.id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_purpose_contact_update_event AFTER UPDATE ON crm_purpose_contact_intents BEGIN
 INSERT INTO crm_purpose_contact_events VALUES(NEW.tenant,NEW.id,NEW.version,NEW.state,NEW.outcome_code,
  NEW.task_request_id,NEW.actor_identity,NEW.request_id,NEW.idem_key,NEW.command_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.purpose_contact.'||NEW.state,NEW.id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Narrow cross-owner atomic fence: only this reserved internal action key
-- and system actor. Ordinary manual and Automation Tasks are unchanged.
CREATE TRIGGER crm_purpose_contact_task_guard BEFORE INSERT ON crm_activity_task_records
WHEN NEW.id LIKE 'purpose-contact-%' BEGIN
 SELECT CASE WHEN NEW.actor<>'service:crm-automation' OR NEW.idem_key<>NEW.id OR NOT EXISTS(SELECT 1 FROM crm_purpose_contact_intents i
 JOIN crm_purpose_contact_policy p ON p.tenant=i.tenant AND p.id=i.id
 WHERE i.tenant=NEW.tenant AND i.task_id=NEW.id AND i.account_id=NEW.account_id
 AND i.state='claimed' AND p.authority=1 AND p.revision=i.policy_revision)
 THEN RAISE(ABORT,'PURPOSE_CONTACT_EFFECT_FENCE') END;
END;
CREATE TRIGGER crm_purpose_contact_task_effect AFTER INSERT ON crm_activity_task_records
WHEN NEW.actor='service:crm-automation' AND NEW.id LIKE 'purpose-contact-%' BEGIN
 INSERT INTO crm_purpose_contact_effects(tenant,intent_id,party_id,task_id,task_request_id,started_at)
 SELECT tenant,id,party_id,NEW.id,NEW.request_id,unixepoch('now')
 FROM crm_purpose_contact_intents WHERE tenant=NEW.tenant AND task_id=NEW.id;
END;

-- Immutable Sales cadence editions: compare-and-append, never rewrite a version.
CREATE TABLE crm_sales_cadence_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 cadence_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,cadence_id,version),
 UNIQUE(tenant,idem_key)
);
CREATE TRIGGER crm_sales_cadence_publish_guard BEFORE INSERT ON crm_sales_cadence_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_cadence_versions
 WHERE tenant=NEW.tenant AND cadence_id=NEW.cadence_id),1)
 OR json_extract(NEW.state,'$.cadence_id') IS NOT NEW.cadence_id
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_CADENCE_PUBLISH_FENCE') END;
END;
CREATE TRIGGER crm_sales_cadence_no_update BEFORE UPDATE ON crm_sales_cadence_versions
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_VERSION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_cadence_no_delete BEFORE DELETE ON crm_sales_cadence_versions
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_VERSION_RETAINED'); END;
CREATE TRIGGER crm_sales_cadence_publish_audit AFTER INSERT ON crm_sales_cadence_versions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.cadence.publish',NEW.cadence_id,
 datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Immutable segment capture; the original Account owner supplies exact source versions.
CREATE TABLE crm_sales_marketing_segments (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 segment_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,segment_id,version),
 UNIQUE(tenant,idem_key)
);
CREATE TRIGGER crm_marketing_segment_capture_guard BEFORE INSERT ON crm_sales_marketing_segments BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_marketing_segments
 WHERE tenant=NEW.tenant AND segment_id=NEW.segment_id),1)
 OR json_extract(NEW.state,'$.segment_id') IS NOT NEW.segment_id
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.selection.kind') NOT IN ('static','dynamic')
 OR json_array_length(NEW.state,'$.members')>500
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.members') m WHERE NOT EXISTS(
  SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant
   AND a.id=json_extract(m.value,'$.account_id') AND a.version=json_extract(m.value,'$.account_version')
   AND a.primary_party=json_extract(m.value,'$.party_id')
 ))
 OR (json_extract(NEW.state,'$.selection.kind')='static' AND (
  json_array_length(NEW.state,'$.selection.account_ids')<>json_array_length(NEW.state,'$.members')
  OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.selection.account_ids') s WHERE NOT EXISTS(
   SELECT 1 FROM json_each(NEW.state,'$.members') m WHERE json_extract(m.value,'$.account_id')=s.value
  ))
 ))
 OR (json_extract(NEW.state,'$.selection.kind')='dynamic' AND (
  (SELECT COUNT(*) FROM crm_account_records a WHERE a.tenant=NEW.tenant
   AND (json_extract(NEW.state,'$.selection.status') IS NULL OR json_extract(a.state,'$.status')=json_extract(NEW.state,'$.selection.status'))
   AND (json_extract(NEW.state,'$.selection.search')='' OR instr(a.search_name,json_extract(NEW.state,'$.selection.search_key'))>0
    OR instr(a.id,json_extract(NEW.state,'$.selection.search'))>0))<>json_array_length(NEW.state,'$.members')
  OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.members') m JOIN crm_account_records a
   ON a.tenant=NEW.tenant AND a.id=json_extract(m.value,'$.account_id')
   WHERE (json_extract(NEW.state,'$.selection.status') IS NOT NULL AND json_extract(a.state,'$.status')<>json_extract(NEW.state,'$.selection.status'))
   OR (json_extract(NEW.state,'$.selection.search')<>'' AND instr(a.search_name,json_extract(NEW.state,'$.selection.search_key'))=0
    AND instr(a.id,json_extract(NEW.state,'$.selection.search'))=0))
 ))
 THEN RAISE(ABORT,'SALES_SEGMENT_CAPTURE_FENCE') END;
END;
CREATE TRIGGER crm_marketing_segment_no_update BEFORE UPDATE ON crm_sales_marketing_segments
BEGIN SELECT RAISE(ABORT,'SALES_SEGMENT_VERSION_IMMUTABLE'); END;
CREATE TRIGGER crm_marketing_segment_no_delete BEFORE DELETE ON crm_sales_marketing_segments
BEGIN SELECT RAISE(ABORT,'SALES_SEGMENT_VERSION_RETAINED'); END;
CREATE TRIGGER crm_marketing_segment_capture_audit AFTER INSERT ON crm_sales_marketing_segments BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.marketing.segment.capture',NEW.segment_id,
 datetime('now'),NEW.request_id,NEW.actor_identity);
END;
