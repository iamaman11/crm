-- #548: governed Support skill routing. Additive only: existing cases,
-- queues, manual assignment, events, receipts, SLA and audit rows are retained.
CREATE TABLE crm_support_skill_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 skill_id TEXT NOT NULL CHECK(length(trim(skill_id)) BETWEEN 1 AND 128),
 version INTEGER NOT NULL CHECK(version>0),
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
 description TEXT NOT NULL DEFAULT '' CHECK(length(description)<=1000),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,skill_id,version)
);
CREATE VIEW crm_support_skills_current AS
 SELECT s.tenant,s.skill_id,s.version,s.name,s.description,s.active,s.actor,s.occurred_at
 FROM crm_support_skill_versions s
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_skill_versions n
   WHERE n.tenant=s.tenant AND n.skill_id=s.skill_id AND n.version>s.version);

-- A profile pins the exact skill revisions assigned to one human member.
-- Updating a skill never silently changes an employee's qualification.
CREATE TABLE crm_support_member_routing_profile_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 member_email TEXT NOT NULL REFERENCES crm_users(email),
 version INTEGER NOT NULL CHECK(version>0),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 skill_assignments_json TEXT NOT NULL CHECK(json_valid(skill_assignments_json)
   AND json_type(skill_assignments_json)='array'),
 max_open_cases INTEGER NOT NULL CHECK(max_open_cases BETWEEN 1 AND 1000),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,member_email,version)
);
CREATE VIEW crm_support_member_routing_profiles_current AS
 SELECT p.tenant,p.member_email,p.version,p.active,p.skill_assignments_json,
   p.max_open_cases,p.actor,p.occurred_at
 FROM crm_support_member_routing_profile_versions p
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_member_routing_profile_versions n
   WHERE n.tenant=p.tenant AND n.member_email=p.member_email AND n.version>p.version);

-- Policies pin exact active skill revisions. A skill revision change makes an
-- existing policy stale until an administrator deliberately saves a new version.
CREATE TABLE crm_support_routing_policy_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 queue_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 required_skills_json TEXT NOT NULL CHECK(json_valid(required_skills_json)
   AND json_type(required_skills_json)='array'),
 strategy TEXT NOT NULL CHECK(strategy='least_utilized_v1'),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,queue_id,version),
 FOREIGN KEY(tenant,queue_id) REFERENCES crm_support_queues(tenant,id)
);
CREATE VIEW crm_support_routing_policies_current AS
 SELECT p.tenant,p.queue_id,p.version,p.active,p.required_skills_json,
   p.strategy,p.actor,p.occurred_at
 FROM crm_support_routing_policy_versions p
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_routing_policy_versions n
   WHERE n.tenant=p.tenant AND n.queue_id=p.queue_id AND n.version>p.version);

-- Configuration writes use their own immutable receipts. Dispatch uses the
-- original Support case receipt so assignment/event/audit remain one owner.
CREATE TABLE crm_support_routing_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(trim(key)) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 resource_kind TEXT NOT NULL CHECK(resource_kind IN ('skill','member_profile','queue_policy')),
 resource_id TEXT NOT NULL CHECK(length(trim(resource_id))>0),
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
 PRIMARY KEY(tenant,key),
 UNIQUE(tenant,resource_kind,resource_id,version)
);

CREATE TABLE crm_support_routing_decisions (
 tenant TEXT NOT NULL,
 decision_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 case_version INTEGER NOT NULL CHECK(case_version>1),
 queue_id TEXT NOT NULL,
 team_id TEXT NOT NULL,
 policy_version INTEGER NOT NULL CHECK(policy_version>0),
 profile_version INTEGER NOT NULL CHECK(profile_version>0),
 selected_member_email TEXT NOT NULL,
 selected_open_case_count INTEGER NOT NULL CHECK(selected_open_case_count>=0),
 selected_capacity INTEGER NOT NULL CHECK(selected_capacity BETWEEN 1 AND 1000),
 case_priority TEXT NOT NULL CHECK(case_priority IN ('low','normal','high','urgent')),
 case_status TEXT NOT NULL CHECK(case_status IN ('open','in_progress')),
 required_skills_json TEXT NOT NULL CHECK(json_valid(required_skills_json)
   AND json_type(required_skills_json)='array'),
 candidates_json TEXT NOT NULL CHECK(json_valid(candidates_json)
   AND json_type(candidates_json)='array'),
 strategy TEXT NOT NULL CHECK(strategy='least_utilized_v1'),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 idem_key TEXT NOT NULL CHECK(length(trim(idem_key)) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 PRIMARY KEY(tenant,case_id,case_version),
 UNIQUE(tenant,decision_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id,case_version)
   REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,queue_id,policy_version)
   REFERENCES crm_support_routing_policy_versions(tenant,queue_id,version),
 FOREIGN KEY(tenant,team_id) REFERENCES crm_access_teams(tenant,id),
 FOREIGN KEY(tenant,selected_member_email,profile_version)
   REFERENCES crm_support_member_routing_profile_versions(tenant,member_email,version),
 FOREIGN KEY(selected_member_email) REFERENCES crm_users(email)
);
CREATE INDEX crm_support_routing_profile_member
 ON crm_support_member_routing_profile_versions(tenant,member_email,version DESC);
CREATE INDEX crm_support_routing_policy_queue
 ON crm_support_routing_policy_versions(tenant,queue_id,version DESC);
CREATE INDEX crm_support_routing_decision_case
 ON crm_support_routing_decisions(tenant,case_id,case_version DESC);
CREATE INDEX crm_support_routing_decision_queue
 ON crm_support_routing_decisions(tenant,queue_id,occurred_at DESC);
CREATE INDEX crm_support_case_assignee_open
 ON crm_support_cases(tenant,assignee,status);

CREATE TRIGGER crm_support_skill_version_guard
BEFORE INSERT ON crm_support_skill_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1
   FROM crm_support_skill_versions WHERE tenant=NEW.tenant AND skill_id=NEW.skill_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_depth_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 THEN RAISE(ABORT,'SUPPORT_ROUTING_SKILL_INVALID') END;
END;

CREATE TRIGGER crm_support_member_routing_profile_guard
BEFORE INSERT ON crm_support_member_routing_profile_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1
   FROM crm_support_member_routing_profile_versions
   WHERE tenant=NEW.tenant AND member_email=NEW.member_email),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NOT EXISTS (SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant
   AND m.email=NEW.member_email AND (NEW.active=0 OR (m.active=1 AND m.role='admin'))
   AND m.email NOT LIKE 'service:%')
 OR EXISTS (SELECT 1 FROM json_each(NEW.skill_assignments_json) a
   JOIN json_each(NEW.skill_assignments_json) b
     ON CAST(a.key AS INTEGER)<CAST(b.key AS INTEGER)
     AND json_extract(a.value,'$.skill_id')=json_extract(b.value,'$.skill_id'))
 OR EXISTS (SELECT 1 FROM json_each(NEW.skill_assignments_json) s
   WHERE json_type(s.value,'$.skill_id')<>'text'
     OR json_type(s.value,'$.skill_version')<>'integer'
     OR NOT EXISTS (SELECT 1 FROM crm_support_skills_current k
       WHERE k.tenant=NEW.tenant AND k.skill_id=json_extract(s.value,'$.skill_id')
         AND k.version=CAST(json_extract(s.value,'$.skill_version') AS INTEGER)
         AND (NEW.active=0 OR k.active=1)))
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_depth_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 THEN RAISE(ABORT,'SUPPORT_ROUTING_PROFILE_INVALID') END;
END;

CREATE TRIGGER crm_support_routing_policy_guard
BEFORE INSERT ON crm_support_routing_policy_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1
   FROM crm_support_routing_policy_versions WHERE tenant=NEW.tenant AND queue_id=NEW.queue_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR (NEW.active=1 AND NOT EXISTS (SELECT 1 FROM crm_support_queues q
   JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
   WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1
     AND json_extract(t.state,'$.active')=1))
 OR EXISTS (SELECT 1 FROM json_each(NEW.required_skills_json) a
   JOIN json_each(NEW.required_skills_json) b
     ON CAST(a.key AS INTEGER)<CAST(b.key AS INTEGER)
     AND json_extract(a.value,'$.skill_id')=json_extract(b.value,'$.skill_id'))
 OR EXISTS (SELECT 1 FROM json_each(NEW.required_skills_json) req
   WHERE json_type(req.value,'$.skill_id')<>'text'
     OR json_type(req.value,'$.skill_version')<>'integer'
     OR NOT EXISTS (SELECT 1 FROM crm_support_skills_current s
       WHERE s.tenant=NEW.tenant
         AND s.skill_id=json_extract(req.value,'$.skill_id')
         AND s.version=CAST(json_extract(req.value,'$.skill_version') AS INTEGER)
         AND (NEW.active=0 OR s.active=1)))
 OR EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_depth_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 THEN RAISE(ABORT,'SUPPORT_ROUTING_POLICY_INVALID') END;
END;

CREATE TRIGGER crm_support_routing_receipt_guard
BEFORE INSERT ON crm_support_routing_receipts BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_depth_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_decisions d WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.key)
 OR (NEW.resource_kind='skill' AND NOT EXISTS (SELECT 1 FROM crm_support_skill_versions s
   WHERE s.tenant=NEW.tenant AND s.skill_id=NEW.resource_id AND s.version=NEW.version))
 OR (NEW.resource_kind='member_profile' AND NOT EXISTS (SELECT 1 FROM crm_support_member_routing_profile_versions p
   WHERE p.tenant=NEW.tenant AND p.member_email=NEW.resource_id AND p.version=NEW.version))
 OR (NEW.resource_kind='queue_policy' AND NOT EXISTS (SELECT 1 FROM crm_support_routing_policy_versions p
   WHERE p.tenant=NEW.tenant AND p.queue_id=NEW.resource_id AND p.version=NEW.version))
 THEN RAISE(ABORT,'SUPPORT_ROUTING_RECEIPT_INVALID') END;
END;

CREATE TRIGGER crm_support_skill_version_receipt
AFTER INSERT ON crm_support_skill_versions BEGIN
 INSERT INTO crm_support_routing_receipts
   (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'skill',NEW.skill_id,NEW.version,
   json_object('skill_id',NEW.skill_id,'name',NEW.name,'description',NEW.description,
     'active',json(CASE WHEN NEW.active=1 THEN 'true' ELSE 'false' END),'version',NEW.version,'updated_at',NEW.occurred_at),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.routing.skill.save',NEW.skill_id,
   datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_support_member_routing_profile_receipt
AFTER INSERT ON crm_support_member_routing_profile_versions BEGIN
 INSERT INTO crm_support_routing_receipts
   (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'member_profile',NEW.member_email,NEW.version,
   json_object('member_email',NEW.member_email,'skills',json(NEW.skill_assignments_json),
     'max_open_cases',NEW.max_open_cases,'active',json(CASE WHEN NEW.active=1 THEN 'true' ELSE 'false' END),'version',NEW.version,
     'updated_at',NEW.occurred_at),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.routing.profile.save',NEW.member_email,
   datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_support_routing_policy_receipt
AFTER INSERT ON crm_support_routing_policy_versions BEGIN
 INSERT INTO crm_support_routing_receipts
   (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'queue_policy',NEW.queue_id,NEW.version,
   json_object('queue_id',NEW.queue_id,'active',json(CASE WHEN NEW.active=1 THEN 'true' ELSE 'false' END),
     'required_skills',json(NEW.required_skills_json),'strategy',NEW.strategy,
     'version',NEW.version,'updated_at',NEW.occurred_at),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.routing.policy.save',NEW.queue_id,
   datetime('now'),NEW.request_id,NEW.actor);
END;

-- Decision is committed only beside the exact Support case CAS and immutable
-- case event/receipt. The trigger rechecks the policy, team, member profile,
-- skill revisions and live workload inside the same D1 transaction.
CREATE TRIGGER crm_support_routing_decision_guard
BEFORE INSERT ON crm_support_routing_decisions BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_support_routing_receipts r
   WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
 OR NOT EXISTS (
   SELECT 1 FROM crm_support_cases c
   JOIN crm_support_case_events e ON e.tenant=c.tenant AND e.case_id=c.id AND e.version=c.version
   JOIN crm_support_receipts r ON r.tenant=c.tenant AND r.key=NEW.idem_key
   WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version
     AND c.queue_id=NEW.queue_id AND c.team_id=NEW.team_id
     AND c.assignee=NEW.selected_member_email AND c.priority=NEW.case_priority
     AND c.status=NEW.case_status AND c.event_kind='assign'
     AND c.actor=NEW.actor AND c.request_id=NEW.request_id
     AND c.idem_key=NEW.idem_key AND c.idem_digest=NEW.idem_digest
     AND e.kind='assign' AND e.actor=NEW.actor AND e.request_id=NEW.request_id
     AND r.resource_kind='case' AND r.resource_id=NEW.case_id
     AND r.version=NEW.case_version AND r.digest=NEW.idem_digest
     AND r.original_request_id=NEW.request_id
 ) OR NOT EXISTS (
   SELECT 1 FROM crm_support_routing_policy_versions p
   WHERE p.tenant=NEW.tenant AND p.queue_id=NEW.queue_id
     AND p.version=NEW.policy_version AND p.active=1
     AND p.version=(SELECT MAX(v.version) FROM crm_support_routing_policy_versions v
       WHERE v.tenant=p.tenant AND v.queue_id=p.queue_id)
     AND p.required_skills_json=NEW.required_skills_json
     AND p.strategy=NEW.strategy
 ) OR NOT EXISTS (
   SELECT 1 FROM crm_support_queues q
   JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
   JOIN crm_users u ON u.tenant_id=t.tenant AND u.email=NEW.selected_member_email
   WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1
     AND q.team_id=NEW.team_id AND t.id=NEW.team_id
     AND json_extract(t.state,'$.active')=1
     AND EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') m
       WHERE m.value=NEW.selected_member_email)
     AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
 ) OR NOT EXISTS (
   SELECT 1 FROM crm_support_member_routing_profiles_current p
   WHERE p.tenant=NEW.tenant AND p.member_email=NEW.selected_member_email
     AND p.version=NEW.profile_version AND p.active=1
     AND p.max_open_cases=NEW.selected_capacity
     AND NOT EXISTS (
       SELECT 1 FROM json_each(NEW.required_skills_json) req
       WHERE NOT EXISTS (SELECT 1 FROM json_each(p.skill_assignments_json) skill
         WHERE json_extract(skill.value,'$.skill_id')=json_extract(req.value,'$.skill_id')
           AND CAST(json_extract(skill.value,'$.skill_version') AS INTEGER)
             =CAST(json_extract(req.value,'$.skill_version') AS INTEGER))
     )
 ) OR EXISTS (
   SELECT 1 FROM json_each(NEW.required_skills_json) req
   WHERE NOT EXISTS (SELECT 1 FROM crm_support_skills_current s
     WHERE s.tenant=NEW.tenant
       AND s.skill_id=json_extract(req.value,'$.skill_id')
       AND s.version=CAST(json_extract(req.value,'$.skill_version') AS INTEGER)
       AND s.active=1)
 ) OR NEW.selected_open_case_count<>(
   SELECT COUNT(*) FROM crm_support_cases c
   WHERE c.tenant=NEW.tenant AND c.assignee=NEW.selected_member_email
     AND c.status IN ('open','in_progress') AND c.id<>NEW.case_id
 ) OR NEW.selected_open_case_count>=NEW.selected_capacity
 OR NOT EXISTS (
   SELECT 1 FROM json_each(NEW.candidates_json) candidate
   WHERE json_extract(candidate.value,'$.member_email')=NEW.selected_member_email
     AND json_extract(candidate.value,'$.eligible')=1
     AND CAST(json_extract(candidate.value,'$.profile_version') AS INTEGER)=NEW.profile_version
     AND CAST(json_extract(candidate.value,'$.open_case_count') AS INTEGER)=NEW.selected_open_case_count
     AND CAST(json_extract(candidate.value,'$.capacity') AS INTEGER)=NEW.selected_capacity
 )
 THEN RAISE(ABORT,'SUPPORT_ROUTING_DECISION_INVALID') END;
END;

CREATE TRIGGER crm_support_routing_decision_receipt
AFTER INSERT ON crm_support_routing_decisions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.routing.dispatch',NEW.case_id,
   datetime('now'),NEW.request_id,NEW.actor);
END;

-- Routing decisions and configuration are immutable evidence.
CREATE TRIGGER crm_support_skill_versions_no_update BEFORE UPDATE ON crm_support_skill_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_skill_versions_no_delete BEFORE DELETE ON crm_support_skill_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_member_routing_profile_versions_no_update
BEFORE UPDATE ON crm_support_member_routing_profile_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_member_routing_profile_versions_no_delete
BEFORE DELETE ON crm_support_member_routing_profile_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_policy_versions_no_update
BEFORE UPDATE ON crm_support_routing_policy_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_policy_versions_no_delete
BEFORE DELETE ON crm_support_routing_policy_versions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_receipts_no_update BEFORE UPDATE ON crm_support_routing_receipts
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_receipts_no_delete BEFORE DELETE ON crm_support_routing_receipts
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_decisions_no_update BEFORE UPDATE ON crm_support_routing_decisions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_routing_decisions_no_delete BEFORE DELETE ON crm_support_routing_decisions
BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;

-- All Support mutation namespaces share one tenant-scoped idempotency keyspace.
CREATE TRIGGER crm_support_existing_receipt_routing_key_guard
BEFORE INSERT ON crm_support_receipts
WHEN EXISTS (SELECT 1 FROM crm_support_routing_receipts r
  WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_decisions d
  WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.key)
BEGIN SELECT RAISE(ABORT,'SUPPORT_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_support_sla_existing_receipt_routing_key_guard
BEFORE INSERT ON crm_support_sla_receipts
WHEN EXISTS (SELECT 1 FROM crm_support_routing_receipts r
  WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_decisions d
  WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.key)
BEGIN SELECT RAISE(ABORT,'SUPPORT_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_support_depth_existing_receipt_routing_key_guard
BEFORE INSERT ON crm_support_depth_receipts
WHEN EXISTS (SELECT 1 FROM crm_support_routing_receipts r
  WHERE r.tenant=NEW.tenant AND r.key=NEW.key)
 OR EXISTS (SELECT 1 FROM crm_support_routing_decisions d
  WHERE d.tenant=NEW.tenant AND d.idem_key=NEW.key)
BEGIN SELECT RAISE(ABORT,'SUPPORT_IDEMPOTENCY_CONFLICT'); END;
