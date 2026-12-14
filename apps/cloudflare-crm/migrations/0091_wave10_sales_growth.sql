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
 cadence_enrollment_id TEXT,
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
 FOREIGN KEY(tenant,cadence_enrollment_id) REFERENCES crm_sales_cadence_enrollments(tenant,id),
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
  unixepoch('now'),
  (SELECT e.version FROM crm_sales_cadence_enrollments e WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id),
  (SELECT s.allowed FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),
  (SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id)
 ) AS revision,
 EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.publisher_identity
  AND u.active=1 AND u.role='admin' AND u.version=i.publisher_version AND u.email NOT LIKE 'service:%')
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.assignee_identity
  AND u.active=1 AND u.version=i.assignee_version AND u.email NOT LIKE 'service:%')
 AND (i.cadence_enrollment_id IS NULL OR EXISTS(SELECT 1 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_safety s ON s.tenant=e.tenant AND s.id=e.id
  WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id AND e.operation_key=i.id AND e.status IN ('claimed','unknown') AND s.allowed=1)) AS authority,
 COALESCE((SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),'active') AS campaign_gate
 FROM crm_purpose_contact_intents i;

CREATE VIEW crm_proactive_email_preferences AS
 SELECT p.*,unixepoch('now') AS checked_at,
 (SELECT COUNT(*) FROM crm_purpose_contact_effects e WHERE e.tenant=p.tenant
 AND e.party_id=p.party_id AND e.started_at>unixepoch('now')-86400
 AND e.started_at<=unixepoch('now')) AS recent_starts
 FROM crm_contact_preferences p WHERE p.channel='email';

CREATE TRIGGER crm_purpose_contact_insert_guard BEFORE INSERT ON crm_purpose_contact_intents BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.state<>'queued'
 OR (NEW.cadence_enrollment_id IS NULL AND (NEW.actor_identity<>NEW.publisher_identity OR NEW.id LIKE 'cadence-%'))
 OR (NEW.cadence_enrollment_id IS NOT NULL AND (NEW.actor_identity<>'service:crm-automation' OR NOT EXISTS(
  SELECT 1 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_safety s ON s.tenant=e.tenant AND s.id=e.id
  WHERE e.tenant=NEW.tenant AND e.id=NEW.cadence_enrollment_id AND e.operation_key=NEW.id AND e.status IN ('claimed','unknown') AND s.allowed=1
   AND e.account_id=NEW.account_id AND e.party_id=NEW.party_id AND e.contact_point_id=NEW.contact_point_id
   AND e.publisher_identity=NEW.publisher_identity AND e.publisher_version=NEW.publisher_version
   AND e.assignee_identity=NEW.assignee_identity AND e.assignee_version=NEW.assignee_version
   AND json_extract(e.state,'$.definition.purpose')=NEW.purpose)))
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
 OR NEW.cadence_enrollment_id IS NOT OLD.cadence_enrollment_id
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
 AND i.state='claimed' AND p.authority=1 AND p.revision=i.policy_revision
 AND CAST(json_extract(NEW.state,'$.due_at_unix_nanos') AS INTEGER) IS i.due_at
 AND (SELECT json_extract(link.value,'$.resource_id') FROM json_each(NEW.state,'$.related_resources') link
      WHERE json_extract(link.value,'$.resource_type')='sales.deal') IS
     (SELECT e.deal_id FROM crm_sales_cadence_enrollments e WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id))
 THEN RAISE(ABORT,'PURPOSE_CONTACT_EFFECT_FENCE') END;
END;
CREATE TRIGGER crm_purpose_contact_task_effect AFTER INSERT ON crm_activity_task_records
WHEN NEW.actor='service:crm-automation' AND NEW.id LIKE 'purpose-contact-%' BEGIN
 INSERT INTO crm_purpose_contact_effects(tenant,intent_id,party_id,task_id,task_request_id,started_at)
 SELECT tenant,id,party_id,NEW.id,NEW.request_id,unixepoch('now')
 FROM crm_purpose_contact_intents WHERE tenant=NEW.tenant AND task_id=NEW.id;
END;

-- Original Communications template owner. Retain the current edition on
-- upgrade and exact post-images thereafter; do not reconstruct lost history.
CREATE TABLE crm_message_template_versions (
 tenant TEXT NOT NULL,
 template_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 channel TEXT NOT NULL,
 locale TEXT NOT NULL,
 title TEXT NOT NULL,
 subject TEXT,
 body TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,template_id,version),
 FOREIGN KEY(tenant,template_id) REFERENCES crm_message_templates(tenant,template_id)
);
INSERT INTO crm_message_template_versions
 SELECT tenant,template_id,version,channel,locale,title,subject,body,enabled,request_id
 FROM crm_message_templates;
CREATE TRIGGER crm_message_template_version_insert_guard BEFORE INSERT ON crm_message_template_versions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_message_templates t
  WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.version=NEW.version
  AND t.channel=NEW.channel AND t.locale=NEW.locale AND t.title=NEW.title
  AND t.subject IS NEW.subject AND t.body=NEW.body AND t.enabled=NEW.enabled AND t.request_id=NEW.request_id)
 THEN RAISE(ABORT,'COMMUNICATIONS_TEMPLATE_VERSION_SOURCE_FENCE') END;
END;
CREATE TRIGGER crm_message_template_version_insert AFTER INSERT ON crm_message_templates BEGIN
 INSERT INTO crm_message_template_versions VALUES(NEW.tenant,NEW.template_id,NEW.version,
  NEW.channel,NEW.locale,NEW.title,NEW.subject,NEW.body,NEW.enabled,NEW.request_id);
END;
CREATE TRIGGER crm_message_template_version_update AFTER UPDATE ON crm_message_templates BEGIN
 INSERT INTO crm_message_template_versions VALUES(NEW.tenant,NEW.template_id,NEW.version,
  NEW.channel,NEW.locale,NEW.title,NEW.subject,NEW.body,NEW.enabled,NEW.request_id);
END;
CREATE TRIGGER crm_message_template_version_no_update BEFORE UPDATE ON crm_message_template_versions
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TEMPLATE_VERSION_IMMUTABLE'); END;
CREATE TRIGGER crm_message_template_version_no_delete BEFORE DELETE ON crm_message_template_versions
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TEMPLATE_VERSION_RETAINED'); END;
CREATE VIEW crm_message_template_available_versions AS
 SELECT v.* FROM crm_message_template_versions v JOIN crm_message_templates t
 ON t.tenant=v.tenant AND t.template_id=v.template_id
 WHERE v.enabled=1 AND t.enabled=1;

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
 OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.steps') s
  WHERE json_type(s.value,'$.action.email_intent') IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_message_template_available_versions t WHERE t.tenant=NEW.tenant AND t.channel='email'
   AND t.template_id=json_extract(s.value,'$.action.email_intent.template_id')
   AND t.version=json_extract(s.value,'$.action.email_intent.template_version')))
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

-- A native Sales participation is not a second Automation engine. The
-- original scheduled hook reconciles a single purpose-contact intent per step.
CREATE TABLE crm_sales_cadence_enrollments (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 cadence_id TEXT NOT NULL,
 cadence_version INTEGER NOT NULL,
 account_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 deal_id TEXT,
 campaign_id TEXT,
 campaign_version INTEGER,
 segment_id TEXT,
 segment_version INTEGER,
 publisher_identity TEXT NOT NULL,
 publisher_version INTEGER NOT NULL CHECK(publisher_version>0),
 assignee_identity TEXT NOT NULL,
 assignee_version INTEGER NOT NULL CHECK(assignee_version>0),
 timezone TEXT NOT NULL,
 started_at INTEGER NOT NULL CHECK(started_at>0),
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 status TEXT NOT NULL CHECK(status IN ('active','paused','claimed','unknown','completed','stopped')),
 operation_key TEXT,
 next_check_at INTEGER NOT NULL,
 last_task_id TEXT,
 last_task_request_id TEXT,
 outcome_code TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 followup_evidence TEXT CHECK(followup_evidence IS NULL OR (json_valid(followup_evidence) AND json_type(followup_evidence)='object')),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,cadence_id,cadence_version) REFERENCES crm_sales_cadence_versions(tenant,cadence_id,version),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,contact_point_id) REFERENCES crm_contact_point_records(tenant,id),
 FOREIGN KEY(tenant,deal_id) REFERENCES crm_sales_deal_records(tenant,id),
 FOREIGN KEY(tenant,campaign_id,campaign_version) REFERENCES crm_sales_marketing_campaigns(tenant,campaign_id,version),
 FOREIGN KEY(tenant,segment_id,segment_version) REFERENCES crm_sales_marketing_segments(tenant,segment_id,version),
 CHECK((segment_id IS NULL)=(segment_version IS NULL)),
 CHECK((campaign_id IS NULL)=(campaign_version IS NULL)),
 CHECK((status IN ('claimed','unknown'))=(operation_key IS NOT NULL)),
 CHECK((last_task_id IS NULL)=(last_task_request_id IS NULL))
);
CREATE UNIQUE INDEX crm_sales_cadence_single_active ON crm_sales_cadence_enrollments(tenant,cadence_id,party_id,contact_point_id)
 WHERE status IN ('active','paused','claimed','unknown');
CREATE INDEX crm_sales_cadence_due ON crm_sales_cadence_enrollments(status,next_check_at,tenant,id);
CREATE INDEX crm_sales_cadence_member_list ON crm_sales_cadence_enrollments(tenant,cadence_id,id);
CREATE INDEX crm_sales_cadence_campaign_list ON crm_sales_cadence_enrollments(tenant,campaign_id,id);
CREATE INDEX crm_sales_cadence_deal_list ON crm_sales_cadence_enrollments(tenant,deal_id,id);
CREATE TABLE crm_sales_cadence_enrollment_events (
 tenant TEXT NOT NULL,
 enrollment_id TEXT NOT NULL,
 version INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 status TEXT NOT NULL,
 assignee_identity TEXT NOT NULL,
 assignee_version INTEGER NOT NULL,
 last_task_id TEXT,
 last_task_request_id TEXT,
 outcome_code TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,enrollment_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,enrollment_id) REFERENCES crm_sales_cadence_enrollments(tenant,id)
);
-- Narrow, read-only stop facts from existing owner records. Only linked
-- inbound observations with current contact evidence count; never infer a send.
CREATE VIEW crm_sales_cadence_stop_facts AS
 SELECT e.tenant,e.id,
 EXISTS(SELECT 1 FROM crm_support_cases s WHERE s.tenant=e.tenant
  AND (s.party_id=e.party_id OR s.account_id=e.account_id) AND s.priority='urgent' AND s.status<>'resolved') AS critical_service,
 EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=e.tenant AND d.id=e.deal_id AND json_extract(d.state,'$.status')='won') AS converted,
 EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=e.tenant AND d.id=e.deal_id AND json_extract(d.state,'$.status')='lost') AS disqualified,
 (EXISTS(SELECT 1 FROM crm_web_chat_events v JOIN crm_web_chat_participant_links l ON l.tenant=v.tenant AND l.source_id=v.source_id AND l.participant_source_id=v.participant_source_id
  JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.version=l.contact_version AND cp.party_id=l.party_id
  WHERE v.tenant=e.tenant AND l.party_id=e.party_id AND v.kind='visitor' AND v.occurred_at>=e.started_at)
 OR EXISTS(SELECT 1 FROM crm_phone_records v JOIN crm_phone_participant_links l ON l.tenant=v.tenant AND l.source_id=v.source_id AND l.participant_source_id=v.participant_source_id
  JOIN crm_contact_point_records cp ON cp.tenant=l.tenant AND cp.id=l.contact_point_id AND cp.version=l.contact_version AND cp.party_id=l.party_id
  WHERE v.tenant=e.tenant AND l.party_id=e.party_id AND v.direction='inbound' AND v.occurred_at>=e.started_at)
 -- Telegram's original conversation owner verifies the peer identity. A
 -- current verified messaging endpoint is still required; no content read.
 OR EXISTS(SELECT 1 FROM crm_telegram_messages m JOIN crm_telegram_conversations c
  ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id
  JOIN crm_contact_point_records cp ON cp.tenant=c.tenant AND cp.id=c.contact_point_id AND cp.party_id=c.party_id
  WHERE m.tenant=e.tenant AND c.party_id=e.party_id AND m.direction='inbound' AND m.origin='telegram'
  AND m.occurred_at>=e.started_at
  AND json_extract(cp.state,'$.status')='active' AND json_extract(cp.state,'$.verification.state')='verified'
  AND json_extract(cp.state,'$.normalized_value')='telegram:'||c.peer_user_id)
 -- Email observations intentionally have no general Party link. Only an
 -- original human-reviewed reply draft with matching recipient, parent
 -- inbound observation and current exact verified contact proves identity.
 OR EXISTS(SELECT 1 FROM crm_email_drafts d JOIN crm_email_observations o
  ON o.tenant=d.tenant AND o.account_id=d.account_id AND o.message_key=d.parent_observation_id
  JOIN crm_contact_point_records cp ON cp.tenant=d.tenant AND cp.id=d.contact_point_id
   AND cp.party_id=d.party_id AND cp.version=d.contact_point_version
  WHERE d.tenant=e.tenant AND d.party_id=e.party_id AND d.contact_point_id=e.contact_point_id
  AND o.direction='inbound' AND o.occurred_at>=e.started_at
  AND json_extract(cp.state,'$.status')='active' AND json_extract(cp.state,'$.verification.state')='verified')) AS replied,
 (SELECT json_extract(d.state,'$.stage.stage_id') FROM crm_sales_deal_records d WHERE d.tenant=e.tenant AND d.id=e.deal_id) AS stage_id,
 (SELECT json_extract(d.state,'$.probability_basis_points') FROM crm_sales_deal_records d WHERE d.tenant=e.tenant AND d.id=e.deal_id
  AND json_type(d.state,'$.probability_basis_points')='integer' AND json_extract(d.state,'$.probability_basis_points') BETWEEN 0 AND 10000) AS deal_probability_basis_points
 FROM crm_sales_cadence_enrollments e;
-- SQL JSON paths for a different condition (or absent live fact) can be
-- NULL. The safety projection is a total, fail-closed boolean; the typed
-- Rust reader and the atomic purpose-contact fence must agree on 0 or 1.
CREATE VIEW crm_sales_cadence_safety AS
 SELECT f.*,g.gate AS campaign_gate, COALESCE((g.gate='active' AND f.critical_service=0 AND f.converted=0 AND f.disqualified=0 AND f.replied=0
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=e.tenant AND u.email=e.publisher_identity AND u.role='admin' AND u.active=1 AND u.version=e.publisher_version)
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=e.tenant AND u.email=e.assignee_identity AND u.active=1 AND u.version=e.assignee_version)
 AND (json_type(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].action.email_intent') IS NULL OR EXISTS(
  SELECT 1 FROM crm_message_template_available_versions t WHERE t.tenant=e.tenant AND t.channel='email'
   AND t.template_id=json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].action.email_intent.template_id')
   AND t.version=json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].action.email_intent.template_version')
 ))
 AND (e.status NOT IN ('claimed','unknown') OR
  json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition')='always'
  OR (json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition')='activity_completed'
   AND EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=e.tenant AND t.id=e.last_task_id AND json_extract(t.state,'$.status')='completed'))
  OR (json_type(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.stage_equals')='object'
   AND f.stage_id=json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.stage_equals.stage_id'))
  OR (json_type(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.score_at_least')='object'
   AND json_type(e.state,'$.assessment.score')='integer'
   AND json_extract(e.state,'$.assessment.score')>=json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.score_at_least.score'))
  OR (json_type(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.deal_probability_at_least')='object'
   AND f.deal_probability_basis_points IS NOT NULL
   AND f.deal_probability_basis_points>=json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].condition.deal_probability_at_least.basis_points'))
 )),0) AS allowed
 FROM crm_sales_cadence_stop_facts f JOIN crm_sales_cadence_enrollments e ON e.tenant=f.tenant AND e.id=f.id
 JOIN crm_sales_cadence_campaign_gate g ON g.tenant=e.tenant AND g.id=e.id;

CREATE TRIGGER crm_sales_cadence_enroll_guard BEFORE INSERT ON crm_sales_cadence_enrollments BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'active'
 OR (NEW.actor_identity<>NEW.publisher_identity AND NEW.actor_identity<>'service:crm-automation')
 OR NEW.last_task_id IS NOT NULL OR NEW.operation_key IS NOT NULL
 OR json_extract(NEW.state,'$.assessment') IS NOT NULL
 OR (NEW.segment_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_sales_marketing_segments s WHERE s.tenant=NEW.tenant AND s.segment_id=NEW.segment_id AND s.version=NEW.segment_version
  AND EXISTS(SELECT 1 FROM json_each(s.state,'$.members') m WHERE json_extract(m.value,'$.account_id')=NEW.account_id AND json_extract(m.value,'$.party_id')=NEW.party_id)))
 OR (NEW.campaign_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_sales_marketing_campaign_current c WHERE c.tenant=NEW.tenant AND c.campaign_id=NEW.campaign_id AND c.version=NEW.campaign_version
  AND json_extract(c.state,'$.definition.status')='active'
  AND (NEW.segment_id IS NULL OR (c.segment_id=NEW.segment_id AND c.segment_version=NEW.segment_version))
  AND EXISTS(SELECT 1 FROM json_each(c.state,'$.members') m WHERE json_extract(m.value,'$.source.account_id')=NEW.account_id
   AND json_extract(m.value,'$.source.party_id')=NEW.party_id AND (
    (json_extract(m.value,'$.cohort')='treatment' AND c.journey_id=NEW.cadence_id AND c.journey_version=NEW.cadence_version)
    OR (json_extract(m.value,'$.cohort')='control' AND c.control_journey_id=NEW.cadence_id AND c.control_journey_version=NEW.cadence_version)))))
 OR json_extract(NEW.state,'$.enrollment_id') IS NOT NEW.id
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.party_id') IS NOT NEW.party_id
 OR json_extract(NEW.state,'$.contact_point_id') IS NOT NEW.contact_point_id
 OR json_extract(NEW.state,'$.owner.actor') IS NOT NEW.assignee_identity
 OR NOT EXISTS(SELECT 1 FROM crm_sales_cadence_versions d WHERE d.tenant=NEW.tenant AND d.cadence_id=NEW.cadence_id AND d.version=NEW.cadence_version
  AND json(d.state)=json(json_extract(NEW.state,'$.definition')))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.publisher_identity AND u.role='admin' AND u.active=1 AND u.version=NEW.publisher_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignee_identity AND u.active=1 AND u.version=NEW.assignee_version AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id)
 THEN RAISE(ABORT,'SALES_CADENCE_ENROLL_FENCE') END;
END;
CREATE TRIGGER crm_sales_cadence_enrollment_guard BEFORE UPDATE ON crm_sales_cadence_enrollments WHEN NEW.version<>OLD.version BEGIN
 SELECT CASE WHEN NEW.tenant<>OLD.tenant OR NEW.id<>OLD.id OR NEW.cadence_id<>OLD.cadence_id OR NEW.cadence_version<>OLD.cadence_version
 OR NEW.account_id<>OLD.account_id OR NEW.party_id<>OLD.party_id OR NEW.contact_point_id<>OLD.contact_point_id
 OR NEW.campaign_id IS NOT OLD.campaign_id OR NEW.campaign_version IS NOT OLD.campaign_version
 OR NEW.segment_id IS NOT OLD.segment_id OR NEW.segment_version IS NOT OLD.segment_version
 OR NEW.followup_evidence IS NOT OLD.followup_evidence OR NEW.deal_id IS NOT OLD.deal_id OR NEW.publisher_identity<>OLD.publisher_identity OR NEW.publisher_version<>OLD.publisher_version
 OR NEW.timezone<>OLD.timezone OR NEW.started_at<>OLD.started_at OR NEW.version<>OLD.version+1
 OR OLD.status IN ('completed','stopped')
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.enrollment_id') IS NOT NEW.id
 OR json_extract(NEW.state,'$.definition') IS NOT json_extract(OLD.state,'$.definition')
 OR json_extract(NEW.state,'$.party_id') IS NOT NEW.party_id
 OR json_extract(NEW.state,'$.contact_point_id') IS NOT NEW.contact_point_id
 OR json_extract(NEW.state,'$.owner.actor') IS NOT NEW.assignee_identity
 OR (json_extract(NEW.state,'$.assessment') IS NOT json_extract(OLD.state,'$.assessment') AND NOT (
   NEW.actor_identity<>'service:crm-automation' AND OLD.status IN ('active','paused') AND NEW.status=OLD.status
   AND NEW.outcome_code='ASSESSMENT_RECORDED' AND NEW.assignee_identity=OLD.assignee_identity
   AND NEW.assignee_version=OLD.assignee_version
   AND json_type(NEW.state,'$.assessment.score')='integer' AND json_extract(NEW.state,'$.assessment.score') BETWEEN 0 AND 100
   AND json_type(NEW.state,'$.assessment.reason')='text' AND length(trim(json_extract(NEW.state,'$.assessment.reason'))) BETWEEN 1 AND 240))
 OR (NEW.actor_identity<>'service:crm-automation' AND ((OLD.status NOT IN ('active','paused') AND NOT (
   OLD.status IN ('claimed','unknown') AND NEW.status='stopped' AND NEW.outcome_code='CANCELLED'
   AND NEW.assignee_identity=OLD.assignee_identity AND NEW.assignee_version=OLD.assignee_version
   AND NOT EXISTS(SELECT 1 FROM crm_purpose_contact_effects e WHERE e.tenant=OLD.tenant AND e.intent_id=OLD.operation_key)))
   OR NEW.status NOT IN ('active','paused','stopped')
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity AND u.role='admin' AND u.active=1 AND u.email NOT LIKE 'service:%')
   OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignee_identity AND u.active=1 AND u.version=NEW.assignee_version AND u.email NOT LIKE 'service:%')
   OR json_extract(NEW.state,'$.step') IS NOT json_extract(OLD.state,'$.step')))
 OR (NEW.actor_identity='service:crm-automation' AND (NEW.assignee_identity<>OLD.assignee_identity OR NEW.assignee_version<>OLD.assignee_version
   OR (OLD.status='paused' AND NEW.status<>'stopped')
   OR (NEW.status='claimed' AND (OLD.status<>'active' OR NOT EXISTS(SELECT 1 FROM crm_sales_cadence_safety s WHERE s.tenant=NEW.tenant AND s.id=NEW.id AND s.allowed=1)))))
 OR (NEW.last_task_request_id IS NOT OLD.last_task_request_id AND NEW.last_task_id IS OLD.last_task_id)
 OR (NEW.last_task_id IS NOT OLD.last_task_id AND (OLD.status NOT IN ('claimed','unknown') OR NOT EXISTS(
  SELECT 1 FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id
   JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id
  WHERE i.tenant=OLD.tenant AND i.id=OLD.operation_key AND i.cadence_enrollment_id=OLD.id AND i.state='completed'
   AND e.task_id=NEW.last_task_id AND e.task_request_id=NEW.last_task_request_id)))
 OR (OLD.status IN ('claimed','unknown') AND NEW.status IN ('active','completed')
  AND NEW.last_task_id IS OLD.last_task_id)
 THEN RAISE(ABORT,'SALES_CADENCE_ENROLLMENT_TRANSITION_FENCE') END;
END;
-- Scheduler wake-up metadata is not a business revision and cannot alter
-- any governed participation, event, receipt, task or authority field.
CREATE TRIGGER crm_sales_cadence_poll_guard BEFORE UPDATE ON crm_sales_cadence_enrollments WHEN NEW.version=OLD.version BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id OR NEW.cadence_id IS NOT OLD.cadence_id
 OR NEW.cadence_version IS NOT OLD.cadence_version OR NEW.account_id IS NOT OLD.account_id OR NEW.party_id IS NOT OLD.party_id
 OR NEW.contact_point_id IS NOT OLD.contact_point_id OR NEW.followup_evidence IS NOT OLD.followup_evidence OR NEW.deal_id IS NOT OLD.deal_id OR NEW.publisher_identity IS NOT OLD.publisher_identity
 OR NEW.campaign_id IS NOT OLD.campaign_id OR NEW.campaign_version IS NOT OLD.campaign_version
 OR NEW.segment_id IS NOT OLD.segment_id OR NEW.segment_version IS NOT OLD.segment_version
 OR NEW.publisher_version IS NOT OLD.publisher_version OR NEW.assignee_identity IS NOT OLD.assignee_identity OR NEW.assignee_version IS NOT OLD.assignee_version
 OR NEW.timezone IS NOT OLD.timezone OR NEW.started_at IS NOT OLD.started_at OR NEW.state IS NOT OLD.state OR NEW.status IS NOT OLD.status
 OR NEW.operation_key IS NOT OLD.operation_key OR NEW.last_task_id IS NOT OLD.last_task_id OR NEW.last_task_request_id IS NOT OLD.last_task_request_id
 OR NEW.outcome_code IS NOT OLD.outcome_code OR NEW.actor_identity IS NOT OLD.actor_identity OR NEW.request_id IS NOT OLD.request_id
 OR NEW.idem_key IS NOT OLD.idem_key OR NEW.command_digest IS NOT OLD.command_digest
 OR NEW.next_check_at<OLD.next_check_at OR OLD.status IN ('completed','stopped')
 THEN RAISE(ABORT,'SALES_CADENCE_POLL_FENCE') END;
END;
CREATE TRIGGER crm_sales_cadence_enrollment_no_delete BEFORE DELETE ON crm_sales_cadence_enrollments
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_ENROLLMENT_RETAINED'); END;
CREATE TRIGGER crm_sales_cadence_event_no_update BEFORE UPDATE ON crm_sales_cadence_enrollment_events
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_cadence_event_no_delete BEFORE DELETE ON crm_sales_cadence_enrollment_events
BEGIN SELECT RAISE(ABORT,'SALES_CADENCE_EVENT_RETAINED'); END;
CREATE TRIGGER crm_sales_cadence_enrollment_insert_event AFTER INSERT ON crm_sales_cadence_enrollments BEGIN
 INSERT INTO crm_sales_cadence_enrollment_events VALUES(NEW.tenant,NEW.id,NEW.version,NEW.state,NEW.status,NEW.assignee_identity,NEW.assignee_version,NEW.last_task_id,NEW.last_task_request_id,NEW.outcome_code,NEW.actor_identity,NEW.request_id,NEW.idem_key,NEW.command_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.cadence.enroll',NEW.id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_sales_cadence_enrollment_update_event AFTER UPDATE ON crm_sales_cadence_enrollments WHEN NEW.version>OLD.version BEGIN
 INSERT INTO crm_sales_cadence_enrollment_events VALUES(NEW.tenant,NEW.id,NEW.version,NEW.state,NEW.status,NEW.assignee_identity,NEW.assignee_version,NEW.last_task_id,NEW.last_task_request_id,NEW.outcome_code,NEW.actor_identity,NEW.request_id,NEW.idem_key,NEW.command_digest);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.cadence.'||NEW.status,NEW.id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Immutable campaign editions with exact audience and journey references.
CREATE TABLE crm_sales_marketing_campaigns (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 campaign_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 parent_id TEXT,
 segment_id TEXT NOT NULL,
 segment_version INTEGER NOT NULL,
 journey_id TEXT,
 journey_version INTEGER,
 control_journey_id TEXT,
 control_journey_version INTEGER,
 state TEXT NOT NULL CHECK(json_valid(state)),
 budget_currency TEXT NOT NULL,
 budget_minor INTEGER NOT NULL CHECK(budget_minor>=0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,campaign_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,segment_id,segment_version) REFERENCES crm_sales_marketing_segments(tenant,segment_id,version),
 FOREIGN KEY(tenant,journey_id,journey_version) REFERENCES crm_sales_cadence_versions(tenant,cadence_id,version),
 FOREIGN KEY(tenant,control_journey_id,control_journey_version) REFERENCES crm_sales_cadence_versions(tenant,cadence_id,version),
 CHECK((journey_id IS NULL)=(journey_version IS NULL)),
 CHECK((control_journey_id IS NULL)=(control_journey_version IS NULL)),
 CHECK(control_journey_id IS NULL OR (journey_id IS NOT NULL AND journey_id<>control_journey_id
  AND json_extract(state,'$.definition.control_bps') BETWEEN 1 AND 9999))
);
CREATE INDEX crm_sales_campaign_parent ON crm_sales_marketing_campaigns(tenant,parent_id,campaign_id,version);
CREATE VIEW crm_sales_marketing_campaign_current AS
 SELECT v.* FROM crm_sales_marketing_campaigns v WHERE NOT EXISTS(
  SELECT 1 FROM crm_sales_marketing_campaigns n WHERE n.tenant=v.tenant AND n.campaign_id=v.campaign_id AND n.version>v.version);
CREATE TRIGGER crm_sales_campaign_publish_guard BEFORE INSERT ON crm_sales_marketing_campaigns BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_marketing_campaigns WHERE tenant=NEW.tenant AND campaign_id=NEW.campaign_id),1)
 OR json_extract(NEW.state,'$.definition.campaign_id') IS NOT NEW.campaign_id
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.definition.parent_id') IS NOT NEW.parent_id
 OR json_extract(NEW.state,'$.definition.segment.id') IS NOT NEW.segment_id
 OR json_extract(NEW.state,'$.definition.segment.version') IS NOT NEW.segment_version
 OR json_extract(NEW.state,'$.definition.journey.id') IS NOT NEW.journey_id
 OR json_extract(NEW.state,'$.definition.journey.version') IS NOT NEW.journey_version
 OR json_extract(NEW.state,'$.definition.control_journey.id') IS NOT NEW.control_journey_id
 OR json_extract(NEW.state,'$.definition.control_journey.version') IS NOT NEW.control_journey_version
 OR json_extract(NEW.state,'$.definition.budget.currency') IS NOT NEW.budget_currency
 OR json_extract(NEW.state,'$.definition.budget.minor_units') IS NOT NEW.budget_minor
 OR (NEW.parent_id IS NOT NULL AND (NEW.parent_id=NEW.campaign_id OR NOT EXISTS(
  SELECT 1 FROM crm_sales_marketing_campaign_current p WHERE p.tenant=NEW.tenant AND p.campaign_id=NEW.parent_id)))
 OR EXISTS(SELECT 1 FROM crm_sales_marketing_campaign_current p WHERE p.tenant=NEW.tenant AND p.campaign_id=NEW.campaign_id
  AND (p.parent_id IS NOT NEW.parent_id
   OR json_extract(p.state,'$.definition.control_bps') IS NOT json_extract(NEW.state,'$.definition.control_bps')
   OR json_extract(p.state,'$.definition.variant_name') IS NOT json_extract(NEW.state,'$.definition.variant_name')
   OR p.control_journey_id IS NOT NEW.control_journey_id OR p.control_journey_version IS NOT NEW.control_journey_version
   OR (p.control_journey_id IS NOT NULL AND (p.journey_id IS NOT NEW.journey_id OR p.journey_version IS NOT NEW.journey_version))
   OR json_extract(p.state,'$.definition.status')='completed'
   OR (json_extract(p.state,'$.definition.status')<>'draft' AND json_extract(NEW.state,'$.definition.status')='draft')))
 OR (json_type(NEW.state,'$.definition.ad_plan')='object' AND (
   json_extract(NEW.state,'$.definition.ad_plan.daily_limit_minor')<=0
   OR json_extract(NEW.state,'$.definition.ad_plan.daily_limit_minor')>NEW.budget_minor
   OR json_extract(NEW.state,'$.definition.ad_plan.starts_at')<=0
   OR json_extract(NEW.state,'$.definition.ad_plan.ends_at')<=json_extract(NEW.state,'$.definition.ad_plan.starts_at')
   OR json_array_length(NEW.state,'$.definition.ad_plan.creatives') NOT BETWEEN 1 AND 4
   OR json_extract(NEW.state,'$.definition.ad_plan.desired_status') NOT IN ('draft','active','paused')))
 OR EXISTS(SELECT 1 FROM crm_sales_marketing_campaign_current p WHERE p.tenant=NEW.tenant AND p.campaign_id=NEW.campaign_id
  AND json_type(p.state,'$.definition.ad_plan')='object' AND (
   json_type(NEW.state,'$.definition.ad_plan') IS NOT 'object'
   OR json_extract(p.state,'$.definition.ad_plan.account_ref') IS NOT json_extract(NEW.state,'$.definition.ad_plan.account_ref')
   OR p.budget_currency<>NEW.budget_currency
   OR json_array_length(p.state,'$.definition.ad_plan.creatives')<>json_array_length(NEW.state,'$.definition.ad_plan.creatives')
   OR EXISTS(SELECT 1 FROM json_each(p.state,'$.definition.ad_plan.creatives') old WHERE NOT EXISTS(
    SELECT 1 FROM json_each(NEW.state,'$.definition.ad_plan.creatives') fresh
    WHERE json_extract(fresh.value,'$.id')=json_extract(old.value,'$.id')
    AND json_extract(fresh.value,'$.version')=json_extract(old.value,'$.version')+
     (json_extract(fresh.value,'$.title') IS NOT json_extract(old.value,'$.title') OR json_extract(fresh.value,'$.body') IS NOT json_extract(old.value,'$.body'))))))
 OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.members') m WHERE
   (json_extract(m.value,'$.cohort')<>'treatment' AND json_extract(m.value,'$.creative') IS NOT NULL)
   OR (json_extract(m.value,'$.cohort')='treatment' AND json_type(NEW.state,'$.definition.ad_plan')='object'
    AND NOT EXISTS(SELECT 1 FROM json_each(NEW.state,'$.definition.ad_plan.creatives') c
    WHERE json_extract(c.value,'$.id')=json_extract(m.value,'$.creative.id')
    AND json_extract(c.value,'$.version')=json_extract(m.value,'$.creative.version'))))
 OR NOT EXISTS(SELECT 1 FROM crm_sales_marketing_segments s WHERE s.tenant=NEW.tenant AND s.segment_id=NEW.segment_id AND s.version=NEW.segment_version
  AND json_array_length(s.state,'$.members')=json_array_length(NEW.state,'$.members')
  AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.members') m WHERE NOT EXISTS(
   SELECT 1 FROM json_each(NEW.state,'$.members') n WHERE json(m.value)=json(json_extract(n.value,'$.source')))))
 OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.members') m WHERE
  (json_extract(m.value,'$.cohort')='suppressed')<>EXISTS(
   SELECT 1 FROM json_each(NEW.state,'$.definition.suppressed_party_ids') s WHERE s.value=json_extract(m.value,'$.source.party_id')))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_CAMPAIGN_PUBLISH_FENCE') END;
END;
CREATE TRIGGER crm_sales_campaign_no_update BEFORE UPDATE ON crm_sales_marketing_campaigns
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_EDITION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_campaign_no_delete BEFORE DELETE ON crm_sales_marketing_campaigns
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_EDITION_RETAINED'); END;
CREATE TRIGGER crm_sales_campaign_audit AFTER INSERT ON crm_sales_marketing_campaigns BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.marketing.campaign.publish',NEW.campaign_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Append-only cost evidence. A source record cannot be counted twice, even
-- under a new request key or under a different campaign in the same tenant.
CREATE TABLE crm_sales_campaign_costs (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 revision INTEGER NOT NULL CHECK(revision>0),
 correction_reason TEXT NOT NULL CHECK((revision=1 AND correction_reason='') OR (revision>1 AND length(trim(correction_reason)) BETWEEN 1 AND 240)),
 campaign_id TEXT NOT NULL,
 campaign_version INTEGER NOT NULL,
 source_system TEXT NOT NULL,
 source_record_id TEXT NOT NULL,
 currency TEXT NOT NULL,
 minor_units INTEGER NOT NULL CHECK(minor_units>=0),
 observed_at INTEGER NOT NULL CHECK(observed_at>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_system,source_record_id,revision),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,campaign_id,campaign_version) REFERENCES crm_sales_marketing_campaigns(tenant,campaign_id,version)
);
CREATE INDEX crm_sales_campaign_cost_list ON crm_sales_campaign_costs(tenant,campaign_id,source_system,source_record_id);
CREATE VIEW crm_sales_campaign_current_costs AS
 SELECT v.* FROM crm_sales_campaign_costs v WHERE NOT EXISTS(SELECT 1 FROM crm_sales_campaign_costs n
 WHERE n.tenant=v.tenant AND n.source_system=v.source_system AND n.source_record_id=v.source_record_id AND n.revision>v.revision);
CREATE TRIGGER crm_sales_campaign_cost_guard BEFORE INSERT ON crm_sales_campaign_costs BEGIN
 SELECT CASE WHEN NEW.revision<>COALESCE((SELECT MAX(c.revision)+1 FROM crm_sales_campaign_costs c WHERE c.tenant=NEW.tenant AND c.source_system=NEW.source_system AND c.source_record_id=NEW.source_record_id),1)
 OR (NEW.revision=1 AND NOT EXISTS(SELECT 1 FROM crm_sales_marketing_campaign_current c WHERE c.tenant=NEW.tenant AND c.campaign_id=NEW.campaign_id AND c.version=NEW.campaign_version))
 OR (NEW.revision>1 AND NOT EXISTS(SELECT 1 FROM crm_sales_campaign_current_costs c WHERE c.tenant=NEW.tenant AND c.source_system=NEW.source_system AND c.source_record_id=NEW.source_record_id AND c.revision=NEW.revision-1 AND c.campaign_id=NEW.campaign_id AND c.campaign_version=NEW.campaign_version AND c.currency=NEW.currency AND c.observed_at=NEW.observed_at))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_CAMPAIGN_COST_FENCE') END;
END;
CREATE TRIGGER crm_sales_campaign_cost_no_update BEFORE UPDATE ON crm_sales_campaign_costs
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_COST_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_campaign_cost_no_delete BEFORE DELETE ON crm_sales_campaign_costs
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_COST_RETAINED'); END;
CREATE TRIGGER crm_sales_campaign_cost_audit AFTER INSERT ON crm_sales_campaign_costs BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE WHEN NEW.revision=1 THEN 'sales.marketing.campaign.cost' ELSE 'sales.marketing.campaign.cost.correct' END,NEW.campaign_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- A campaign participates through the existing Cadence/Communications
-- execution seam. A holdout without a baseline journey, removal, or completed campaign cannot create
-- another internal Task; pause defers without declaring an effect.
CREATE VIEW crm_sales_cadence_campaign_gate AS
 SELECT e.tenant,e.id,CASE
  WHEN e.status IN ('stopped','completed') THEN 'blocked'
  WHEN e.campaign_id IS NULL THEN 'active'
  WHEN c.campaign_id IS NULL OR NOT EXISTS(
   SELECT 1 FROM json_each(c.state,'$.members') m
   WHERE json_extract(m.value,'$.source.account_id')=e.account_id
    AND json_extract(m.value,'$.source.party_id')=e.party_id
    AND ((json_extract(m.value,'$.cohort')='treatment' AND (c.control_journey_id IS NULL OR
          (c.journey_id=e.cadence_id AND c.journey_version=e.cadence_version)))
      OR (json_extract(m.value,'$.cohort')='control' AND c.control_journey_id=e.cadence_id
          AND c.control_journey_version=e.cadence_version))) THEN 'blocked'
  WHEN json_extract(c.state,'$.definition.status')='active' THEN 'active'
  WHEN json_extract(c.state,'$.definition.status')='paused' THEN 'paused'
  ELSE 'blocked'
 END AS gate
 FROM crm_sales_cadence_enrollments e
 LEFT JOIN crm_sales_marketing_campaign_current c ON c.tenant=e.tenant AND c.campaign_id=e.campaign_id;

-- Native operator-recorded acquisition and attendance facts. Source identity,
-- business event identity and the exact campaign edition are retained.
CREATE TABLE crm_sales_campaign_events (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 buying_group_id TEXT,
 buying_group_version INTEGER CHECK(buying_group_version>0),
 campaign_id TEXT NOT NULL,
 campaign_version INTEGER NOT NULL,
 event_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 account_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('registered','attended')),
 source_system TEXT NOT NULL,
 source_record_id TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>0),
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_system,source_record_id),
 UNIQUE(tenant,idem_key),
 UNIQUE(tenant,campaign_id,event_id,party_id,account_id,kind),
 CHECK((buying_group_id IS NULL)=(buying_group_version IS NULL)),
 FOREIGN KEY(tenant,campaign_id,campaign_version) REFERENCES crm_sales_marketing_campaigns(tenant,campaign_id,version),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id)
);
CREATE INDEX crm_sales_campaign_event_list ON crm_sales_campaign_events(tenant,campaign_id,occurred_at,source_system,source_record_id);
CREATE TRIGGER crm_sales_campaign_event_guard BEFORE INSERT ON crm_sales_campaign_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_marketing_campaign_current c WHERE c.tenant=NEW.tenant
 AND c.campaign_id=NEW.campaign_id AND c.version=NEW.campaign_version
 AND EXISTS(SELECT 1 FROM json_each(c.state,'$.members') m WHERE json_extract(m.value,'$.source.account_id')=NEW.account_id
 AND ((NEW.buying_group_id IS NULL AND json_extract(m.value,'$.source.party_id')=NEW.party_id)
 OR (NEW.buying_group_id IS NOT NULL AND EXISTS(
 SELECT 1 FROM crm_party_relationship_records r JOIN crm_account_records a ON a.tenant=r.tenant AND a.id=NEW.account_id
 WHERE r.tenant=NEW.tenant AND r.id=NEW.buying_group_id AND r.version=NEW.buying_group_version
 AND r.from_party=json_extract(m.value,'$.source.party_id') AND a.primary_party=r.from_party AND r.to_party=NEW.party_id
 AND json_extract(r.state,'$.relationship_type.code')='buying_group'
 AND json_extract(r.state,'$.relationship_type.directionality')='directional'
 AND json_extract(r.state,'$.relationship_type.from_role')='account'
 AND json_extract(r.state,'$.relationship_type.to_role')='buyer'
 AND json_extract(r.state,'$.status')='active'
 AND (json_extract(r.state,'$.valid_from_unix_nanos') IS NULL OR json_extract(r.state,'$.valid_from_unix_nanos')<=NEW.occurred_at)
 AND (json_extract(r.state,'$.valid_until_unix_nanos') IS NULL OR json_extract(r.state,'$.valid_until_unix_nanos')>NEW.occurred_at)
 AND (json_extract(r.state,'$.valid_from_unix_nanos') IS NULL OR json_extract(r.state,'$.valid_from_unix_nanos')<=CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)
 AND (json_extract(r.state,'$.valid_until_unix_nanos') IS NULL OR json_extract(r.state,'$.valid_until_unix_nanos')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000)
 AND NOT EXISTS(SELECT 1 FROM crm_privacy_relationship_minimizations p WHERE p.tenant=r.tenant AND p.relationship_id=r.id))))))
 OR (NEW.kind='attended' AND NOT EXISTS(SELECT 1 FROM crm_sales_campaign_events r WHERE r.tenant=NEW.tenant
 AND r.campaign_id=NEW.campaign_id AND r.event_id=NEW.event_id AND r.party_id=NEW.party_id AND r.account_id=NEW.account_id
 AND r.kind='registered' AND r.occurred_at<=NEW.occurred_at))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_CAMPAIGN_EVENT_FENCE') END;
END;
CREATE TRIGGER crm_sales_campaign_event_no_update BEFORE UPDATE ON crm_sales_campaign_events
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_campaign_event_no_delete BEFORE DELETE ON crm_sales_campaign_events
BEGIN SELECT RAISE(ABORT,'SALES_CAMPAIGN_EVENT_RETAINED'); END;
CREATE TRIGGER crm_sales_campaign_event_audit AFTER INSERT ON crm_sales_campaign_events BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.marketing.campaign.'||NEW.kind,NEW.campaign_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Read-only lineage, not causal credit. Original source facts only; neither
-- an intent nor a prepared task represents a delivered message.
CREATE VIEW crm_sales_campaign_lineage AS
 SELECT tenant,campaign_id,campaign_version,party_id,account_id,kind,occurred_at,
  'event:'||source_system||':'||source_record_id AS fact_id,source_system,source_record_id,
  request_id,NULL AS enrollment_id,NULL AS task_id,NULL AS deal_id,buying_group_id,buying_group_version,
  NULL AS won_close_version,NULL AS won_close_current,NULL AS won_close_fact
 FROM crm_sales_campaign_events
 UNION ALL
 SELECT e.tenant,e.campaign_id,e.campaign_version,e.party_id,e.account_id,'enrolled',e.started_at,
  'enrollment:'||e.id,'crm.sales.cadence',e.id,h.request_id,e.id,NULL,e.deal_id,NULL,NULL,NULL,NULL,NULL
 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_enrollment_events h
 ON h.tenant=e.tenant AND h.enrollment_id=e.id AND h.version=1 WHERE e.campaign_id IS NOT NULL
 UNION ALL
 SELECT e.tenant,e.campaign_id,e.campaign_version,e.party_id,e.account_id,'task_prepared',json_extract(r.state,'$.created_at_unix_nanos'),
  'task:'||f.task_id,'crm.activities.task',f.task_id,f.task_request_id,e.id,f.task_id,e.deal_id,NULL,NULL,NULL,NULL,NULL
 FROM crm_sales_cadence_enrollments e JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.cadence_enrollment_id=e.id
 JOIN crm_purpose_contact_effects f ON f.tenant=i.tenant AND f.intent_id=i.id
 JOIN crm_activity_task_receipts r ON r.tenant=f.tenant AND r.key=f.task_id AND r.original_request_id=f.task_request_id
 WHERE e.campaign_id IS NOT NULL
 UNION ALL
 SELECT e.tenant,e.campaign_id,e.campaign_version,e.party_id,e.account_id,'deal_won',d.occurred_at_unix_nanos,
  'deal:'||d.deal_id||':'||d.deal_version,'crm.sales.deal',d.deal_id||':'||d.deal_version,d.request_id,e.id,NULL,d.deal_id,NULL,NULL,
  d.deal_version,
  NOT EXISTS(SELECT 1 FROM crm_sales_deal_events later WHERE later.tenant=d.tenant
    AND later.deal_id=d.deal_id AND later.deal_version>d.deal_version
    AND later.action IN ('closed','reopened')),
  CASE WHEN json_extract(d.commercial_close_fact,'$.account_id')=e.account_id
    THEN d.commercial_close_fact END
 FROM crm_sales_deal_events d JOIN crm_sales_cadence_enrollments e ON e.tenant=d.tenant AND e.deal_id=d.deal_id
 WHERE e.campaign_id IS NOT NULL AND d.action='closed' AND d.status='won' AND d.occurred_at_unix_nanos>=e.started_at
 AND e.id=(SELECT x.id FROM crm_sales_cadence_enrollments x WHERE x.tenant=e.tenant AND x.campaign_id=e.campaign_id
 AND x.deal_id=d.deal_id AND x.started_at<=d.occurred_at_unix_nanos ORDER BY x.started_at DESC,x.id DESC LIMIT 1);

-- Optional non-monetary referral recognition. Accepted original source and
-- the program edition effective at the actual won event, never a payout.
CREATE VIEW crm_sales_referral_eligible AS
 SELECT d.tenant,d.id deal_id,d.version current_deal_version,e.deal_version won_deal_version,e.request_id won_request_id,
 r.registration_id,r.version registration_version,r.partner_account_id,p.version program_version,
 CAST(json_extract(p.state,'$.terms.referral_points') AS INTEGER) points
 FROM crm_sales_deal_records d
 JOIN crm_sales_deal_events e ON e.tenant=d.tenant AND e.deal_id=d.id AND e.deal_version=(SELECT MAX(x.deal_version) FROM crm_sales_deal_events x WHERE x.tenant=d.tenant AND x.deal_id=d.id AND x.action IN ('closed','reopened'))
 JOIN crm_sales_partner_registration_events r ON r.tenant=d.tenant AND r.deal_id=d.id AND r.action='accept'
 JOIN crm_sales_partner_program_events p ON p.tenant=r.tenant AND p.account_id=r.partner_account_id
 AND p.version=json_extract(r.state,'$.decision_program_version')
 WHERE json_extract(d.state,'$.status')='won' AND e.action='closed' AND e.status='won'
 AND json_extract(r.state,'$.input.contribution')='source'
 AND json_extract(r.state,'$.decision.at_unix_nanos')<=e.occurred_at_unix_nanos
 AND json_extract(p.state,'$.terms.active')=1 AND json_extract(p.state,'$.terms.source')=1
 AND json_extract(p.state,'$.terms.referral_points') BETWEEN 1 AND 1000000
 AND json_extract(p.state,'$.updated_at')<=e.occurred_at_unix_nanos
 AND json_extract(p.state,'$.terms.certified_until')>e.occurred_at_unix_nanos
 AND NOT EXISTS(SELECT 1 FROM crm_sales_partner_program_events n WHERE n.tenant=p.tenant AND n.account_id=p.account_id
 AND n.version>p.version AND json_extract(n.state,'$.updated_at')<=e.occurred_at_unix_nanos);
CREATE TABLE crm_sales_referral_credits (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 deal_id TEXT NOT NULL,
 won_deal_version INTEGER NOT NULL,
 won_request_id TEXT NOT NULL,
 registration_id TEXT NOT NULL,
 registration_version INTEGER NOT NULL,
 partner_account_id TEXT NOT NULL,
 program_version INTEGER NOT NULL,
 points INTEGER NOT NULL CHECK(points BETWEEN 1 AND 1000000),
 request_id TEXT NOT NULL,
 awarded_by TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 digest TEXT NOT NULL,
 PRIMARY KEY(tenant,deal_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,deal_id,won_deal_version) REFERENCES crm_sales_deal_events(tenant,deal_id,deal_version),
 FOREIGN KEY(tenant,registration_id,registration_version) REFERENCES crm_sales_partner_registration_events(tenant,registration_id,version),
 FOREIGN KEY(tenant,partner_account_id,program_version) REFERENCES crm_sales_partner_program_events(tenant,account_id,version)
);
CREATE TRIGGER crm_sales_referral_credit_guard BEFORE INSERT ON crm_sales_referral_credits BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_referral_eligible e WHERE e.tenant=NEW.tenant AND e.deal_id=NEW.deal_id
 AND e.won_deal_version=NEW.won_deal_version AND e.won_request_id=NEW.won_request_id
 AND e.registration_id=NEW.registration_id AND e.registration_version=NEW.registration_version
 AND e.partner_account_id=NEW.partner_account_id AND e.program_version=NEW.program_version AND e.points=NEW.points)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.awarded_by AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_REFERRAL_CREDIT_FENCE') END;
END;
CREATE TRIGGER crm_sales_referral_credit_no_update BEFORE UPDATE ON crm_sales_referral_credits
BEGIN SELECT RAISE(ABORT,'SALES_REFERRAL_CREDIT_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_referral_credit_no_delete BEFORE DELETE ON crm_sales_referral_credits
BEGIN SELECT RAISE(ABORT,'SALES_REFERRAL_CREDIT_RETAINED'); END;
CREATE TRIGGER crm_sales_referral_credit_audit AFTER INSERT ON crm_sales_referral_credits BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.referral.credit.award',NEW.deal_id,datetime('now'),NEW.request_id,NEW.awarded_by);
END;

-- Manually entered advertising observations are independent of desired
-- configuration and actual spend. Every observation retains its source.
CREATE TABLE crm_sales_ad_observations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 campaign_id TEXT NOT NULL,
 campaign_version INTEGER NOT NULL,
 account_ref TEXT NOT NULL,
 provider_campaign_ref TEXT NOT NULL,
 source_system TEXT NOT NULL,
 source_record_id TEXT NOT NULL,
 observed_at INTEGER NOT NULL CHECK(observed_at>0),
 effective_status TEXT NOT NULL CHECK(effective_status IN ('unknown','draft','active','paused','rejected')),
 daily_limit INTEGER CHECK(daily_limit>=0),
 total_limit INTEGER CHECK(total_limit>=0),
 currency TEXT NOT NULL,
 actor_identity TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 command_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,source_system,source_record_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,campaign_id,campaign_version) REFERENCES crm_sales_marketing_campaigns(tenant,campaign_id,version)
);
CREATE INDEX crm_sales_ad_observation_list ON crm_sales_ad_observations(tenant,campaign_id,campaign_version,observed_at DESC,source_system,source_record_id);
CREATE TRIGGER crm_sales_ad_observation_guard BEFORE INSERT ON crm_sales_ad_observations BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_marketing_campaigns c WHERE c.tenant=NEW.tenant AND c.campaign_id=NEW.campaign_id
 AND c.version=NEW.campaign_version AND json_extract(c.state,'$.definition.ad_plan.account_ref')=NEW.account_ref AND c.budget_currency=NEW.currency)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'SALES_AD_OBSERVATION_FENCE') END;
END;
CREATE TRIGGER crm_sales_ad_observation_no_update BEFORE UPDATE ON crm_sales_ad_observations
BEGIN SELECT RAISE(ABORT,'SALES_AD_OBSERVATION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_ad_observation_no_delete BEFORE DELETE ON crm_sales_ad_observations
BEGIN SELECT RAISE(ABORT,'SALES_AD_OBSERVATION_RETAINED'); END;
CREATE TRIGGER crm_sales_ad_observation_audit AFTER INSERT ON crm_sales_ad_observations BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.marketing.ad.observation.record',NEW.campaign_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE VIEW crm_sales_ad_observation_comparison AS
 SELECT o.*,CASE WHEN o.effective_status='unknown' THEN NULL ELSE o.effective_status=json_extract(c.state,'$.definition.ad_plan.desired_status') END status_matches,
 o.daily_limit=json_extract(c.state,'$.definition.ad_plan.daily_limit_minor') daily_limit_matches,
 o.total_limit=c.budget_minor total_limit_matches
 FROM crm_sales_ad_observations o JOIN crm_sales_marketing_campaigns c
 ON c.tenant=o.tenant AND c.campaign_id=o.campaign_id AND c.version=o.campaign_version;
