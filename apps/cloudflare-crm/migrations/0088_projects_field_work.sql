-- #568 W9C. New, tenant-bound append-only project and field-work streams.
-- All receipts and audit entries are produced in the same SQLite statement.
-- No writes to existing Task, Support, Account, Contract or inventory owners.
CREATE TABLE crm_projects_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 resource_kind TEXT NOT NULL CHECK(resource_kind IN ('project','template','grant','resource_profile','appointment','work_order')),
 resource_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 original_request_id TEXT NOT NULL CHECK(length(original_request_id)>0),
 PRIMARY KEY(tenant,key),
 UNIQUE(tenant,resource_kind,resource_id,version)
);
CREATE TRIGGER crm_projects_receipt_immutable_update BEFORE UPDATE ON crm_projects_receipts
 BEGIN SELECT RAISE(ABORT,'PROJECTS_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_receipt_immutable_delete BEFORE DELETE ON crm_projects_receipts
 BEGIN SELECT RAISE(ABORT,'PROJECTS_RECEIPT_IMMUTABLE'); END;

CREATE TABLE crm_projects_project_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('create','edit','transition','add_workstream','save_milestone','set_checklist','link_task','complete_milestone','record_risk_issue_decision','resolve_record','record_observation','apply_template')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_project_current AS SELECT v.* FROM crm_projects_project_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_project_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_project_versions_immutable_update BEFORE UPDATE ON crm_projects_project_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_project_versions_immutable_delete BEFORE DELETE ON crm_projects_project_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_project_versions_guard BEFORE INSERT ON crm_projects_project_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_project_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;

 -- Original Account and original Activity Task rows are authoritative.
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a
  WHERE a.tenant=NEW.tenant AND a.id=json_extract(NEW.state,'$.account_id'))
  OR (NEW.version=1 AND NEW.action<>'create')
  OR (NEW.version>1 AND NEW.action='create')
  OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM crm_projects_project_current p WHERE p.tenant=NEW.tenant AND p.id=NEW.id
   AND json_extract(p.state,'$.account_id')=json_extract(NEW.state,'$.account_id')
   AND json_extract(p.state,'$.kind')=json_extract(NEW.state,'$.kind')
   AND json_extract(p.state,'$.status') NOT IN ('completed','cancelled')))
  OR (json_extract(NEW.state,'$.kind')='internal_operations'
      AND json_extract(NEW.state,'$.details.customer_visible')=1)
 THEN RAISE(IGNORE) END;
 -- Check each owner when newly assigned or changed. Existing inactive staff
 -- references remain historical evidence, not an instruction to rewrite them.
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM (
    SELECT 'project' AS owner_scope, NEW.id AS scope_id, json_extract(NEW.state,'$.details.owner') AS owner
    UNION ALL SELECT 'milestone',json_extract(value,'$.id'),json_extract(value,'$.owner') FROM json_each(NEW.state,'$.milestones')
    UNION ALL SELECT 'record',json_extract(value,'$.id'),json_extract(value,'$.owner') FROM json_each(NEW.state,'$.records')
  ) o WHERE NOT (
    (json_extract(o.owner,'$.kind')='member' AND EXISTS(SELECT 1 FROM crm_users u
      WHERE u.tenant_id=NEW.tenant AND u.email=json_extract(o.owner,'$.id')
      AND u.active=1 AND u.email NOT LIKE 'service:%'))
    OR (json_extract(o.owner,'$.kind')='team' AND EXISTS(SELECT 1 FROM crm_access_teams t
      WHERE t.tenant=NEW.tenant AND t.id=json_extract(o.owner,'$.id') AND json_extract(t.state,'$.active')=1))
    OR EXISTS(SELECT 1 FROM crm_projects_project_current old
       WHERE old.tenant=NEW.tenant AND old.id=NEW.id AND (
       (o.owner_scope='project' AND json_extract(old.state,'$.details.owner')=o.owner)
       OR (o.owner_scope='milestone' AND EXISTS(SELECT 1 FROM json_each(old.state,'$.milestones') m
         WHERE json_extract(m.value,'$.id')=o.scope_id AND json_extract(m.value,'$.owner')=o.owner))
       OR (o.owner_scope='record' AND EXISTS(SELECT 1 FROM json_each(old.state,'$.records') r
         WHERE json_extract(r.value,'$.id')=o.scope_id AND json_extract(r.value,'$.owner')=o.owner))))
  )
 ) THEN RAISE(IGNORE) END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.tasks') link
  WHERE NOT EXISTS(SELECT 1 FROM crm_activity_task_records t WHERE t.tenant=NEW.tenant
     AND t.id=json_extract(link.value,'$.task_id')
     AND t.account_id=json_extract(NEW.state,'$.account_id')
     AND t.version>=json_extract(link.value,'$.linked_version')
     AND (t.version=json_extract(link.value,'$.linked_version') OR EXISTS(
       SELECT 1 FROM crm_projects_project_current old,json_each(old.state,'$.tasks') existing
       WHERE old.tenant=NEW.tenant AND old.id=NEW.id AND existing.value=link.value)))
  OR NOT EXISTS(SELECT 1 FROM crm_activity_task_receipts r WHERE r.tenant=NEW.tenant
     AND r.original_request_id=json_extract(link.value,'$.original_request_id')
     AND json_extract(r.state,'$.task_id')=json_extract(link.value,'$.task_id')
     AND json_extract(r.state,'$.version')=json_extract(link.value,'$.linked_version'))
 ) THEN RAISE(IGNORE) END;
 -- Completion must use the live original Task state at the atomic commit.
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.milestones') m
  JOIN json_each(NEW.state,'$.tasks') link ON json_extract(m.value,'$.id')=json_extract(link.value,'$.milestone_id')
  JOIN crm_activity_task_records t ON t.tenant=NEW.tenant AND t.id=json_extract(link.value,'$.task_id')
  WHERE json_extract(m.value,'$.completed_at') IS NOT NULL AND json_extract(t.state,'$.status')<>'completed')
 THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_project_versions_receipt AFTER INSERT ON crm_projects_project_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'project',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.project.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TABLE crm_projects_template_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('publish')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_template_current AS SELECT v.* FROM crm_projects_template_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_template_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_template_versions_immutable_update BEFORE UPDATE ON crm_projects_template_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_template_versions_immutable_delete BEFORE DELETE ON crm_projects_template_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_template_versions_guard BEFORE INSERT ON crm_projects_template_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_template_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_template_versions_receipt AFTER INSERT ON crm_projects_template_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'template',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.template.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TABLE crm_projects_grant_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('issue','revoke')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_grant_current AS SELECT v.* FROM crm_projects_grant_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_grant_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_grant_versions_immutable_update BEFORE UPDATE ON crm_projects_grant_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_grant_versions_immutable_delete BEFORE DELETE ON crm_projects_grant_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_grant_versions_guard BEFORE INSERT ON crm_projects_grant_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_grant_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;

 SELECT CASE WHEN (NEW.version=1 AND NEW.action<>'issue')
  OR (NEW.version>1 AND NEW.action<>'revoke')
  OR EXISTS(SELECT 1 FROM crm_projects_grant_current g WHERE g.id=NEW.id AND g.tenant<>NEW.tenant)
  OR NOT EXISTS(SELECT 1 FROM crm_projects_project_current p WHERE p.tenant=NEW.tenant
   AND p.id=json_extract(NEW.state,'$.project_id')
   AND (NEW.action='revoke' OR (json_extract(p.state,'$.kind')<>'internal_operations'
     AND json_extract(p.state,'$.details.customer_visible')=1
     AND json_extract(p.state,'$.status')<>'cancelled')))
  OR (NEW.action='issue' AND (json_extract(NEW.state,'$.expires_at')<=NEW.occurred_at
    OR json_extract(NEW.state,'$.revoked_at') IS NOT NULL))
  OR (NEW.action='revoke' AND NOT EXISTS(SELECT 1 FROM crm_projects_grant_current g WHERE g.tenant=NEW.tenant AND g.id=NEW.id
    AND json_extract(g.state,'$.revoked_at') IS NULL
    AND json_remove(g.state,'$.version','$.revoked_at')=json_remove(NEW.state,'$.version','$.revoked_at')
    AND json_extract(NEW.state,'$.revoked_at')=NEW.occurred_at))
 THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_grant_versions_receipt AFTER INSERT ON crm_projects_grant_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'grant',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.grant.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TABLE crm_projects_resource_profile_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 254),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('save')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.member') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_resource_profile_current AS SELECT v.* FROM crm_projects_resource_profile_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_resource_profile_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_resource_profile_versions_immutable_update BEFORE UPDATE ON crm_projects_resource_profile_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_resource_profile_versions_immutable_delete BEFORE DELETE ON crm_projects_resource_profile_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_resource_profile_versions_guard BEFORE INSERT ON crm_projects_resource_profile_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_resource_profile_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;

 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u
  WHERE u.tenant_id=NEW.tenant AND u.email=NEW.id AND u.active=1 AND u.email NOT LIKE 'service:%')
 THEN RAISE(IGNORE) END;
 -- Do not make a confirmed future assignment invalid via a profile edit.
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_projects_appointment_current a
  WHERE a.tenant=NEW.tenant AND json_extract(a.state,'$.reservation.member')=NEW.id
   AND json_extract(a.state,'$.status')='reserved'
   AND json_extract(a.state,'$.reservation.window.end')>NEW.occurred_at
   AND (json_extract(NEW.state,'$.active')<>1 OR NOT EXISTS(SELECT 1 FROM json_each(NEW.state,'$.availability') w
     WHERE json_extract(w.value,'$.start')<=json_extract(a.state,'$.reservation.window.start')
       AND json_extract(w.value,'$.end')>=json_extract(a.state,'$.reservation.window.end'))
     OR (json_extract(a.state,'$.reservation.territory')<>'' AND NOT EXISTS(SELECT 1 FROM json_each(NEW.state,'$.territories') t
       WHERE t.value=json_extract(a.state,'$.reservation.territory')))))
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.availability') w WHERE
  COALESCE((SELECT SUM(MAX(0, MIN(json_extract(a.state,'$.reservation.window.end'),json_extract(w.value,'$.end'))
     - MAX(json_extract(a.state,'$.reservation.window.start'),json_extract(w.value,'$.start'))))
    FROM crm_projects_appointment_current a WHERE a.tenant=NEW.tenant
    AND json_extract(a.state,'$.reservation.member')=NEW.id
    AND json_extract(a.state,'$.status')='reserved'),0)
  > json_extract(NEW.state,'$.capacity_minutes')*60)
 THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_resource_profile_versions_receipt AFTER INSERT ON crm_projects_resource_profile_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'resource_profile',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.resource_profile.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TABLE crm_projects_appointment_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('reserve','move','cancel','finish')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_appointment_current AS SELECT v.* FROM crm_projects_appointment_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_appointment_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_appointment_versions_immutable_update BEFORE UPDATE ON crm_projects_appointment_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_appointment_versions_immutable_delete BEFORE DELETE ON crm_projects_appointment_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_appointment_versions_guard BEFORE INSERT ON crm_projects_appointment_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_appointment_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin'))
 THEN RAISE(IGNORE) END;

 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant
     AND a.id=json_extract(NEW.state,'$.account_id'))
  OR (NEW.version=1 AND (NEW.action<>'reserve' OR json_extract(NEW.state,'$.status')<>'reserved'))
  OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM crm_projects_appointment_current old WHERE old.tenant=NEW.tenant AND old.id=NEW.id
    AND json_extract(old.state,'$.status')='reserved'
    AND json_extract(old.state,'$.account_id')=json_extract(NEW.state,'$.account_id')
    AND json_extract(old.state,'$.work_order_id') IS json_extract(NEW.state,'$.work_order_id')
    AND ((NEW.action='move' AND json_extract(NEW.state,'$.status')='reserved')
      OR (NEW.action='cancel' AND json_extract(NEW.state,'$.status')='cancelled')
      OR (NEW.action='finish' AND json_extract(NEW.state,'$.status')='finished'))))
 THEN RAISE(IGNORE) END;
 -- The appointment is the sole assignment; no duplicated dispatch row.
 SELECT CASE WHEN json_extract(NEW.state,'$.work_order_id') IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM crm_projects_work_order_current w WHERE w.tenant=NEW.tenant AND w.id=json_extract(NEW.state,'$.work_order_id')
  AND json_extract(w.state,'$.source.account_id')=json_extract(NEW.state,'$.account_id')
  AND json_extract(w.state,'$.territory')=json_extract(NEW.state,'$.reservation.territory')
  AND ((NEW.action='finish' AND json_extract(w.state,'$.status')='completed')
    OR (NEW.action IN ('reserve','move','cancel') AND json_extract(w.state,'$.status')='ready'))
  AND NOT EXISTS(SELECT 1 FROM json_each(w.state,'$.required_skills') skill
      WHERE NOT EXISTS(SELECT 1 FROM json_each(NEW.state,'$.reservation.skills') have
       WHERE json_extract(have.value,'$.id')=json_extract(skill.value,'$.id')
       AND json_extract(have.value,'$.version')=json_extract(skill.value,'$.version')))
 ) THEN RAISE(IGNORE) END;
 SELECT CASE WHEN json_extract(NEW.state,'$.status')='reserved' AND (
   NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
      AND u.email=json_extract(NEW.state,'$.reservation.member') AND u.active=1 AND u.email NOT LIKE 'service:%')
   OR NOT EXISTS(SELECT 1 FROM crm_projects_resource_profile_current p WHERE p.tenant=NEW.tenant
      AND p.id=json_extract(NEW.state,'$.reservation.member')
      AND p.version=json_extract(NEW.state,'$.reservation.profile_version')
      AND json_extract(p.state,'$.active')=1
      AND (json_extract(NEW.state,'$.reservation.territory')='' OR EXISTS(SELECT 1 FROM json_each(p.state,'$.territories') t
         WHERE t.value=json_extract(NEW.state,'$.reservation.territory')))
      AND EXISTS(SELECT 1 FROM json_each(p.state,'$.availability') window
       WHERE json_extract(window.value,'$.start')<=json_extract(NEW.state,'$.reservation.window.start')
         AND json_extract(window.value,'$.end')>=json_extract(NEW.state,'$.reservation.window.end')
         AND COALESCE((SELECT SUM(MAX(0,MIN(json_extract(a.state,'$.reservation.window.end'),json_extract(window.value,'$.end'))
           -MAX(json_extract(a.state,'$.reservation.window.start'),json_extract(window.value,'$.start'))))
           FROM crm_projects_appointment_current a WHERE a.tenant=NEW.tenant AND a.id<>NEW.id
           AND json_extract(a.state,'$.status')='reserved'
           AND json_extract(a.state,'$.reservation.member')=p.id),0)
           +json_extract(NEW.state,'$.reservation.window.end')-json_extract(NEW.state,'$.reservation.window.start')
         <=json_extract(p.state,'$.capacity_minutes')*60))
   OR EXISTS(SELECT 1 FROM json_each(NEW.state,'$.reservation.skills') need
      WHERE NOT EXISTS(SELECT 1 FROM crm_support_member_routing_profiles_current profile,
        json_each(profile.skill_assignments_json) skill
        JOIN crm_support_skills_current current_skill
          ON current_skill.tenant=profile.tenant
          AND current_skill.skill_id=json_extract(skill.value,'$.skill_id')
          AND current_skill.version=json_extract(skill.value,'$.skill_version')
          AND current_skill.active=1
        WHERE profile.tenant=NEW.tenant AND profile.active=1
          AND profile.member_email=json_extract(NEW.state,'$.reservation.member')
          AND current_skill.skill_id=json_extract(need.value,'$.id')
          AND current_skill.version=json_extract(need.value,'$.version')))
   OR EXISTS(SELECT 1 FROM crm_projects_appointment_current a WHERE a.tenant=NEW.tenant AND a.id<>NEW.id
      AND json_extract(a.state,'$.status')='reserved'
      AND ((json_extract(a.state,'$.reservation.member')=json_extract(NEW.state,'$.reservation.member')
        AND json_extract(a.state,'$.reservation.window.start')<json_extract(NEW.state,'$.reservation.window.end')
        AND json_extract(a.state,'$.reservation.window.end')>json_extract(NEW.state,'$.reservation.window.start'))
        OR (json_extract(NEW.state,'$.work_order_id') IS NOT NULL
           AND json_extract(a.state,'$.work_order_id')=json_extract(NEW.state,'$.work_order_id'))))
 ) THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_appointment_versions_receipt AFTER INSERT ON crm_projects_appointment_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'appointment',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.appointment.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TABLE crm_projects_work_order_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('create','start','check','request_part','complete','cancel','reject_part')),
 actor TEXT NOT NULL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
CREATE VIEW crm_projects_work_order_current AS SELECT v.* FROM crm_projects_work_order_versions v
 WHERE NOT EXISTS (SELECT 1 FROM crm_projects_work_order_versions n
   WHERE n.tenant=v.tenant AND n.id=v.id AND n.version>v.version);
CREATE TRIGGER crm_projects_work_order_versions_immutable_update BEFORE UPDATE ON crm_projects_work_order_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_work_order_versions_immutable_delete BEFORE DELETE ON crm_projects_work_order_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_work_order_versions_guard BEFORE INSERT ON crm_projects_work_order_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_work_order_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND (u.role='admin' OR (u.role='viewer' AND u.email NOT LIKE 'service:%' AND NEW.action IN ('start','check','request_part','complete'))))
 THEN RAISE(IGNORE) END;

 SELECT CASE WHEN (NEW.version=1 AND NEW.action<>'create') OR (NEW.version>1 AND NEW.action='create')
  OR (NEW.version=1 AND NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant
   AND a.id=json_extract(NEW.state,'$.source.account_id') AND a.version=json_extract(NEW.state,'$.source.account_version')))
  OR (NEW.version=1 AND json_extract(NEW.state,'$.source.case') IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=json_extract(NEW.state,'$.source.case.id')
    AND c.account_id=json_extract(NEW.state,'$.source.account_id') AND c.version=json_extract(NEW.state,'$.source.case.version')))
  OR (NEW.version=1 AND json_extract(NEW.state,'$.source.order') IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_order_records o WHERE o.tenant=NEW.tenant AND o.order_id=json_extract(NEW.state,'$.source.order.id')
    AND o.account_id=json_extract(NEW.state,'$.source.account_id') AND o.version=json_extract(NEW.state,'$.source.order.version')))
  OR (NEW.version=1 AND json_extract(NEW.state,'$.source.service_instance') IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_service_instances_current i WHERE i.tenant=NEW.tenant AND i.instance_id=json_extract(NEW.state,'$.source.service_instance.id')
    AND i.account_id=json_extract(NEW.state,'$.source.account_id') AND i.version=json_extract(NEW.state,'$.source.service_instance.version')))
  OR (NEW.version=1 AND json_extract(NEW.state,'$.source.product_revision_id') IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_catalog_item_versions p WHERE p.tenant=NEW.tenant AND p.version_id=json_extract(NEW.state,'$.source.product_revision_id')
    AND p.published_at_unix_nanos IS NOT NULL))
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NEW.version=1 AND EXISTS(SELECT 1 FROM json_each(NEW.state,'$.required_skills') need
   WHERE NOT EXISTS(SELECT 1 FROM crm_support_skills_current s WHERE s.tenant=NEW.tenant AND s.active=1
      AND s.skill_id=json_extract(need.value,'$.id') AND s.version=json_extract(need.value,'$.version')))
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NEW.version>1 AND NOT EXISTS(SELECT 1 FROM crm_projects_work_order_current w WHERE w.tenant=NEW.tenant AND w.id=NEW.id
   AND json_extract(w.state,'$.source')=json_extract(NEW.state,'$.source')
   AND ((NEW.action='start' AND json_extract(w.state,'$.status')='ready' AND json_extract(NEW.state,'$.status')='in_progress')
     OR (NEW.action IN ('check','request_part') AND json_extract(w.state,'$.status')='in_progress' AND json_extract(NEW.state,'$.status')='in_progress')
     OR (NEW.action='complete' AND json_extract(w.state,'$.status')='in_progress' AND json_extract(NEW.state,'$.status')='completed')
     OR (NEW.action='cancel' AND json_extract(w.state,'$.status')='ready' AND json_extract(NEW.state,'$.status')='cancelled')
     OR (NEW.action='reject_part' AND json_extract(w.state,'$.status')=json_extract(NEW.state,'$.status'))))
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NEW.action IN ('start','check','request_part','complete') AND NOT EXISTS(
  SELECT 1 FROM crm_projects_appointment_current a WHERE a.tenant=NEW.tenant
   AND json_extract(a.state,'$.status')='reserved' AND json_extract(a.state,'$.work_order_id')=NEW.id
   AND json_extract(a.state,'$.reservation.member')=NEW.actor
   AND a.id=json_extract(NEW.state,'$.started_appointment_id')
   AND a.version=json_extract(NEW.state,'$.started_appointment_version')
   AND (NEW.action<>'complete' OR (a.version=json_extract(NEW.state,'$.result.appointment_version')
     AND json_extract(NEW.state,'$.result.completed_by')=NEW.actor)))
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN NEW.action='cancel' AND EXISTS(SELECT 1 FROM crm_projects_appointment_current a WHERE a.tenant=NEW.tenant
   AND json_extract(a.state,'$.status')='reserved' AND json_extract(a.state,'$.work_order_id')=NEW.id)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.state,'$.parts') part WHERE NOT EXISTS(
   SELECT 1 FROM crm_catalog_item_versions p WHERE p.tenant=NEW.tenant
    AND p.version_id=json_extract(part.value,'$.catalog_revision_id') AND p.unit=json_extract(part.value,'$.unit')
    AND p.kind='product' AND p.published_at_unix_nanos IS NOT NULL)
   OR json_extract(part.value,'$.outcome')='confirmed')
 THEN RAISE(IGNORE) END;
END;
CREATE TRIGGER crm_projects_work_order_versions_receipt AFTER INSERT ON crm_projects_work_order_versions BEGIN
 INSERT INTO crm_projects_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'work_order',NEW.id,NEW.version,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'projects.work_order.'||NEW.action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE INDEX crm_projects_project_account ON crm_projects_project_versions(tenant,json_extract(state,'$.account_id'),id,version);
CREATE INDEX crm_projects_appointment_member ON crm_projects_appointment_versions(tenant,json_extract(state,'$.reservation.member'),id,version);
CREATE INDEX crm_projects_appointment_order ON crm_projects_appointment_versions(tenant,json_extract(state,'$.work_order_id'),id,version);
CREATE INDEX crm_projects_order_account ON crm_projects_work_order_versions(tenant,json_extract(state,'$.source.account_id'),id,version);
CREATE INDEX crm_projects_grant_subject ON crm_projects_grant_versions(id,json_extract(state,'$.subject'),version);
