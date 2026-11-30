-- #527: additive versioned SLA storage. Existing Support cases, receipts,
-- events and audit are retained unchanged. No timer or scheduled handler.
CREATE TABLE crm_support_calendar_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 200),
 version INTEGER NOT NULL CHECK(version>0),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 timezone TEXT NOT NULL CHECK(length(trim(timezone)) BETWEEN 1 AND 200),
 calculation_version TEXT NOT NULL CHECK(length(calculation_version)>0),
 weekly TEXT NOT NULL CHECK(json_valid(weekly) AND json_type(weekly)='array' AND json_array_length(weekly)=7),
 exceptions TEXT NOT NULL CHECK(json_valid(exceptions) AND json_type(exceptions)='object'),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key))>0),
 idem_digest TEXT NOT NULL CHECK(length(trim(idem_digest))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,id,version)
);
CREATE TABLE crm_support_sla_policy_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 200),
 version INTEGER NOT NULL CHECK(version>0),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 queue_id TEXT NOT NULL,
 priority TEXT NOT NULL CHECK(priority IN ('low','normal','high','urgent')),
 calendar_id TEXT NOT NULL, calendar_version INTEGER NOT NULL,
 first_response_seconds INTEGER NOT NULL CHECK(first_response_seconds>0),
 resolution_seconds INTEGER NOT NULL CHECK(resolution_seconds>=first_response_seconds),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key))>0),
 idem_digest TEXT NOT NULL CHECK(length(trim(idem_digest))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,id,version),
 FOREIGN KEY(tenant,queue_id) REFERENCES crm_support_queues(tenant,id),
 FOREIGN KEY(tenant,calendar_id,calendar_version) REFERENCES crm_support_calendar_versions(tenant,id,version)
);
CREATE INDEX crm_support_sla_policy_scope ON crm_support_sla_policy_versions(tenant,queue_id,priority,version DESC);
CREATE TABLE crm_support_case_sla_events (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL CHECK(case_version>0),
 policy_id TEXT NOT NULL, policy_version INTEGER NOT NULL,
 calendar_id TEXT NOT NULL, calendar_version INTEGER NOT NULL,
 calculation_version TEXT NOT NULL CHECK(length(calculation_version)>0),
 kind TEXT NOT NULL CHECK(kind IN ('create','attach','assign','priority','start','resolve','reopen','pause','resume','escalate')),
 reason TEXT NOT NULL,
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
 first_response_due INTEGER NOT NULL, resolution_due INTEGER NOT NULL,
 first_response_remaining INTEGER NOT NULL, resolution_remaining INTEGER NOT NULL,
 first_response_state TEXT NOT NULL CHECK(first_response_state IN ('running','paused','completed','breached')),
 resolution_state TEXT NOT NULL CHECK(resolution_state IN ('running','paused','completed','breached')),
 -- A linked lifecycle event uses the existing case receipt; independent SLA
 -- commands produce a separate receipt with their own idempotency key.
 idem_key TEXT, idem_digest TEXT, request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 CHECK((idem_key IS NULL AND idem_digest IS NULL) OR
       (length(trim(idem_key))>0 AND length(trim(idem_digest))>0 AND idem_key IS NOT NULL AND idem_digest IS NOT NULL)),
 CHECK(kind NOT IN ('attach','pause','resume','escalate') OR
       (length(trim(reason))>0 AND idem_key IS NOT NULL)),
 PRIMARY KEY(tenant,case_id,version),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,policy_id,policy_version) REFERENCES crm_support_sla_policy_versions(tenant,id,version),
 FOREIGN KEY(tenant,calendar_id,calendar_version) REFERENCES crm_support_calendar_versions(tenant,id,version)
);
CREATE TABLE crm_support_sla_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL, digest TEXT NOT NULL,
 resource_kind TEXT NOT NULL CHECK(resource_kind IN ('calendar','policy','case_sla')),
 resource_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key),
 UNIQUE(tenant,resource_kind,resource_id,version)
);
CREATE VIEW crm_support_calendars_current AS
 SELECT c.* FROM crm_support_calendar_versions c
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_calendar_versions n WHERE n.tenant=c.tenant AND n.id=c.id AND n.version>c.version);
CREATE VIEW crm_support_sla_policies_current AS
 SELECT p.* FROM crm_support_sla_policy_versions p
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions n WHERE n.tenant=p.tenant AND n.id=p.id AND n.version>p.version);
CREATE VIEW crm_support_case_sla_current AS
 SELECT e.* FROM crm_support_case_sla_events e
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_case_sla_events n WHERE n.tenant=e.tenant AND n.case_id=e.case_id AND n.version>e.version);
CREATE TRIGGER crm_support_calendar_version_guard BEFORE INSERT ON crm_support_calendar_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_calendar_versions WHERE tenant=NEW.tenant AND id=NEW.id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 THEN RAISE(ABORT,'SUPPORT_CALENDAR_CONFLICT') END;
END;
CREATE TRIGGER crm_support_policy_version_guard BEFORE INSERT ON crm_support_sla_policy_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_sla_policy_versions WHERE tenant=NEW.tenant AND id=NEW.id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p WHERE p.tenant=NEW.tenant AND
    ((p.id=NEW.id AND (p.queue_id<>NEW.queue_id OR p.priority<>NEW.priority))
     OR (p.id<>NEW.id AND p.queue_id=NEW.queue_id AND p.priority=NEW.priority)))
 OR (NEW.active=1 AND NOT EXISTS (SELECT 1 FROM crm_support_calendars_current c WHERE c.tenant=NEW.tenant AND c.id=NEW.calendar_id AND c.version=NEW.calendar_version AND c.active=1))
 THEN RAISE(ABORT,'SUPPORT_SLA_POLICY_CONFLICT') END;
END;
CREATE TRIGGER crm_support_case_sla_event_guard BEFORE INSERT ON crm_support_case_sla_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_case_sla_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p JOIN crm_support_calendar_versions c
    ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
    WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
    AND p.calendar_id=NEW.calendar_id AND p.calendar_version=NEW.calendar_version AND c.calculation_version=NEW.calculation_version)
 OR EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND
    (e.case_version>NEW.case_version OR e.occurred_at>NEW.occurred_at))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
END;
CREATE TRIGGER crm_support_calendar_version_receipt AFTER INSERT ON crm_support_calendar_versions BEGIN
 INSERT INTO crm_support_sla_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'calendar',NEW.id,NEW.version,
 json_object('id',NEW.id,'version',NEW.version,'active',NEW.active,'timezone',NEW.timezone,'calculation_version',NEW.calculation_version,'weekly',json(NEW.weekly),'exceptions',json(NEW.exceptions)),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.calendar.save',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_policy_version_receipt AFTER INSERT ON crm_support_sla_policy_versions BEGIN
 INSERT INTO crm_support_sla_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'policy',NEW.id,NEW.version,
 json_object('id',NEW.id,'version',NEW.version,'active',NEW.active,'queue_id',NEW.queue_id,'priority',NEW.priority,'calendar_id',NEW.calendar_id,'calendar_version',NEW.calendar_version,'first_response_seconds',NEW.first_response_seconds,'resolution_seconds',NEW.resolution_seconds),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.sla.policy.save',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_case_sla_event_receipt AFTER INSERT ON crm_support_case_sla_events BEGIN
 INSERT INTO crm_support_sla_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 SELECT NEW.tenant,NEW.idem_key,NEW.idem_digest,'case_sla',NEW.case_id,NEW.version,NEW.snapshot,NEW.request_id WHERE NEW.idem_key IS NOT NULL;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.sla.'||NEW.kind,NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_calendar_versions_no_update BEFORE UPDATE ON crm_support_calendar_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_calendar_versions_no_delete BEFORE DELETE ON crm_support_calendar_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_sla_policy_versions_no_update BEFORE UPDATE ON crm_support_sla_policy_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_sla_policy_versions_no_delete BEFORE DELETE ON crm_support_sla_policy_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_case_sla_events_no_update BEFORE UPDATE ON crm_support_case_sla_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_case_sla_events_no_delete BEFORE DELETE ON crm_support_case_sla_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_sla_receipts_no_update BEFORE UPDATE ON crm_support_sla_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_sla_receipts_no_delete BEFORE DELETE ON crm_support_sla_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
