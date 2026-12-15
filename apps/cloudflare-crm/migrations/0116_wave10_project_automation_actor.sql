-- C207/P434: retain the original actor for audit. Only the scheduled template
-- principal lacks a member row. The 0095 live admission and receipt guards
-- still require its exact lease, intent, project, version and template.
-- Rebuild inside the D1 migration transaction without renaming referenced
-- objects. Restore history before installing append triggers to avoid replay.
CREATE TABLE crm_projects_history_0116 AS
 SELECT rowid AS original_rowid,tenant,id,version,state,action,actor,occurred_at,idem_key,idem_digest,request_id
 FROM crm_projects_project_versions;
DROP TABLE crm_projects_project_versions;
CREATE TABLE crm_projects_project_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL CHECK(length(trim(id)) BETWEEN 1 AND 120),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9000000000000000),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object' AND length(state)<=250000),
 action TEXT NOT NULL CHECK(action IN ('create','edit','transition','add_workstream','save_milestone','set_checklist','link_task','complete_milestone','record_risk_issue_decision','resolve_record','record_observation','apply_template')),
 actor TEXT NOT NULL CHECK(actor<>'service:crm-automation' OR action='apply_template'),
 member_email TEXT GENERATED ALWAYS AS (NULLIF(actor,'service:crm-automation')) VIRTUAL REFERENCES crm_users(email),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,id,version),
 CHECK(json_extract(state,'$.id') IS id AND json_extract(state,'$.version') IS version)
);
INSERT INTO crm_projects_project_versions(rowid,tenant,id,version,state,action,actor,occurred_at,idem_key,idem_digest,request_id)
 SELECT original_rowid,tenant,id,version,state,action,actor,occurred_at,idem_key,idem_digest,request_id
 FROM crm_projects_history_0116;
DROP TABLE crm_projects_history_0116;
CREATE INDEX crm_projects_project_account ON crm_projects_project_versions(tenant,json_extract(state,'$.account_id'),id,version);
CREATE TRIGGER crm_projects_project_versions_immutable_update BEFORE UPDATE ON crm_projects_project_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_project_versions_immutable_delete BEFORE DELETE ON crm_projects_project_versions
 BEGIN SELECT RAISE(ABORT,'PROJECTS_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_projects_project_versions_guard BEFORE INSERT ON crm_projects_project_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_projects_project_versions
   WHERE tenant=NEW.tenant AND id=NEW.id),1)
   OR EXISTS(SELECT 1 FROM crm_projects_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(IGNORE) END;
 SELECT CASE WHEN
 (NEW.actor='service:crm-automation' OR (length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-' AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*'))
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission i
 JOIN crm_projects_project_current p ON p.tenant=i.tenant AND p.id=NEW.id
 JOIN crm_projects_template_versions t ON t.tenant=i.tenant
 AND t.id=json_extract(i.intent_json,'$.apply_project_template.target.template_id')
 AND t.version=json_extract(i.intent_json,'$.apply_project_template.target.template_version')
 WHERE ((((i.tenant=NEW.tenant
 AND (i.effect_key=NEW.idem_key
 AND i.action_kind='apply_project_template'))
 AND (i.source_schedule_millis>0
 AND (i.actor=NEW.actor
 AND NEW.actor='service:crm-automation')))
 AND ((i.request_id=NEW.request_id
 AND (NEW.action='apply_template'
 AND NEW.id=json_extract(i.intent_json,'$.resource_id')))
 AND (p.version=json_extract(i.intent_json,'$.expected_resource_version')
 AND (NEW.version=p.version+1
 AND json_extract(p.state,'$.account_id')=json_extract(i.intent_json,'$.account_id')))))
 AND (((COALESCE(json_array_length(t.state,'$.case_fields'),0)=0
 AND (json_remove(NEW.state,'$.version','$.updated_at','$.applications','$.workstreams','$.milestones')=
     json_remove(p.state,'$.version','$.updated_at','$.applications','$.workstreams','$.milestones')
 AND json_extract(NEW.state,'$.updated_at')=NEW.occurred_at))
 AND (json_array_length(NEW.state,'$.applications')=1+json_array_length(p.state,'$.applications')
 AND (json_array_length(NEW.state,'$.workstreams')=json_array_length(p.state,'$.workstreams')+json_array_length(t.state,'$.workstreams')
 AND json_array_length(NEW.state,'$.milestones')=json_array_length(p.state,'$.milestones')+json_array_length(t.state,'$.milestones'))))
 AND ((NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.applications') a
 WHERE a.value IS NOT json_extract(NEW.state,'$.applications['||a.key||']')
 OR (json_extract(a.value,'$.template_id')=t.id AND json_extract(a.value,'$.period_key')=json_extract(i.intent_json,'$.apply_project_template.period_key')))
 AND (NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.workstreams') a WHERE a.value IS NOT json_extract(NEW.state,'$.workstreams['||a.key||']'))
 AND NOT EXISTS(SELECT 1 FROM json_each(p.state,'$.milestones') a WHERE a.value IS NOT json_extract(NEW.state,'$.milestones['||a.key||']'))))
 AND (EXISTS(SELECT 1 FROM json_each(NEW.state,'$.applications') a WHERE a.key=json_array_length(p.state,'$.applications')
 AND json_extract(a.value,'$.template_id')=t.id AND json_extract(a.value,'$.template_version')=t.version
 AND json_extract(a.value,'$.period_key')=json_extract(i.intent_json,'$.apply_project_template.period_key')
 AND json_extract(a.value,'$.application_id')=json_extract(i.intent_json,'$.apply_project_template.application_id'))
 AND (NOT EXISTS(SELECT 1 FROM json_each(t.state,'$.workstreams') a
 JOIN json_each(NEW.state,'$.workstreams') b ON b.key=a.key+json_array_length(p.state,'$.workstreams')
 WHERE json_extract(b.value,'$.id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.id'))
 OR json_extract(b.value,'$.title') IS NOT json_extract(a.value,'$.title'))
 AND NOT EXISTS(SELECT 1 FROM json_each(t.state,'$.milestones') a
 JOIN json_each(NEW.state,'$.milestones') b ON b.key=a.key+json_array_length(p.state,'$.milestones')
 WHERE json_extract(b.value,'$.id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.id'))
 OR json_extract(b.value,'$.workstream_id') IS NOT (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||json_extract(a.value,'$.workstream_id'))
 OR json_extract(b.value,'$.title') IS NOT json_extract(a.value,'$.title')
 OR json_extract(b.value,'$.owner') IS NOT json_extract(p.state,'$.details.owner')
 OR json_extract(b.value,'$.deadline') IS NOT NULL OR json_extract(b.value,'$.completed_at') IS NOT NULL
 OR json_extract(b.value,'$.customer_visible') IS NOT 0
 OR json_extract(b.value,'$.checklist') IS NOT json_extract(a.value,'$.checklist')
 OR json_array_length(b.value,'$.dependencies') IS NOT json_array_length(a.value,'$.dependencies')
 OR EXISTS(SELECT 1 FROM json_each(a.value,'$.dependencies') d
 WHERE json_extract(b.value,'$.dependencies['||d.key||']') IS NOT
 (json_extract(i.intent_json,'$.apply_project_template.application_id')||'.'||d.value)))))))))
 THEN RAISE(ABORT,'PROJECTS_AUTOMATION_EFFECT_FENCE') END;
 SELECT CASE WHEN NEW.actor<>'service:crm-automation' AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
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
