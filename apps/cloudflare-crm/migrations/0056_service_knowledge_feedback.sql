-- #535: additive, tenant-scoped Support history. Knowledge revisions are
-- opaque references obtained through the existing SearchArticles capability.
CREATE TABLE crm_support_depth_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(trim(key))>0),
 digest TEXT NOT NULL CHECK(length(trim(digest))>0),
 resource_kind TEXT NOT NULL,
 resource_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TABLE crm_support_case_relationship_events (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, related_case_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('parent','duplicate','major_incident')),
 version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL, related_case_version INTEGER NOT NULL,
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 4000),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,related_case_id,kind,version),
 CHECK(case_id<>related_case_id),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,related_case_id,related_case_version) REFERENCES crm_support_case_events(tenant,case_id,version)
);
CREATE VIEW crm_support_case_relationship_current AS
 SELECT e.* FROM crm_support_case_relationship_events e
 WHERE NOT EXISTS (SELECT 1 FROM crm_support_case_relationship_events n
 WHERE n.tenant=e.tenant AND n.case_id=e.case_id AND n.related_case_id=e.related_case_id
 AND n.kind=e.kind AND n.version>e.version);
CREATE TRIGGER crm_support_relationship_guard BEFORE INSERT ON crm_support_case_relationship_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT version+1 FROM crm_support_case_relationship_current
 WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND related_case_id=NEW.related_case_id AND kind=NEW.kind),1)
 OR NEW.active=COALESCE((SELECT active FROM crm_support_case_relationship_current
 WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND related_case_id=NEW.related_case_id AND kind=NEW.kind),0)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.related_case_id AND version=NEW.related_case_version)
 OR (NEW.active=1 AND EXISTS (SELECT 1 FROM crm_support_case_relationship_current
 WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND kind=NEW.kind AND active=1))
 THEN RAISE(ABORT,'SUPPORT_RELATIONSHIP_CONFLICT') END;
 SELECT CASE WHEN NEW.active=1 AND EXISTS (
 WITH RECURSIVE reachable(id) AS (
 SELECT NEW.related_case_id UNION
 SELECT r.related_case_id FROM crm_support_case_relationship_current r JOIN reachable p ON p.id=r.case_id
 WHERE r.tenant=NEW.tenant AND r.active=1)
 SELECT 1 FROM reachable WHERE id=NEW.case_id)
 THEN RAISE(ABORT,'SUPPORT_RELATIONSHIP_CYCLE') END;
END;
CREATE TABLE crm_support_swarm_events (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('join','leave','escalate')),
 participant_identity TEXT NOT NULL, team_id TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('lead','expert','observer')),
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 4000),
 next_action TEXT NOT NULL CHECK(length(next_action)<=4000),
 task_id TEXT,
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,version),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,team_id) REFERENCES crm_access_teams(tenant,id),
 FOREIGN KEY(participant_identity) REFERENCES crm_users(email),
 FOREIGN KEY(tenant,task_id) REFERENCES crm_activity_task_records(tenant,id),
 CHECK(kind<>'escalate' OR length(trim(next_action))>0)
);
CREATE VIEW crm_support_swarm_current AS
 SELECT e.* FROM crm_support_swarm_events e WHERE e.kind IN ('join','leave')
 AND NOT EXISTS (SELECT 1 FROM crm_support_swarm_events n WHERE n.tenant=e.tenant AND n.case_id=e.case_id
 AND n.participant_identity=e.participant_identity AND n.kind IN ('join','leave') AND n.version>e.version);
CREATE TRIGGER crm_support_swarm_guard BEFORE INSERT ON crm_support_swarm_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_swarm_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.participant_identity AND email NOT LIKE 'service:%' AND (active=1 OR NEW.kind='leave'))
 OR (NEW.task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM crm_activity_task_records t JOIN crm_support_cases c ON c.tenant=t.tenant AND c.account_id=t.account_id WHERE t.tenant=NEW.tenant AND t.id=NEW.task_id AND c.id=NEW.case_id))
 OR (NEW.kind='join' AND NOT EXISTS (SELECT 1 FROM crm_access_teams t,json_each(t.state,'$.member_emails') m
 WHERE t.tenant=NEW.tenant AND t.id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND m.value=NEW.participant_identity))
 OR (NEW.kind='join' AND EXISTS (SELECT 1 FROM crm_support_swarm_current WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND participant_identity=NEW.participant_identity AND kind='join'))
 OR (NEW.kind<>'join' AND NOT EXISTS (SELECT 1 FROM crm_support_swarm_current WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND participant_identity=NEW.participant_identity AND team_id=NEW.team_id AND role=NEW.role AND kind='join'))
 THEN RAISE(ABORT,'SUPPORT_SWARM_CONFLICT') END;
END;
CREATE TABLE crm_support_suggestion_events (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, suggestion_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), case_version INTEGER NOT NULL,
 article_id TEXT NOT NULL CHECK(length(trim(article_id))>0),
 revision_id TEXT NOT NULL CHECK(length(trim(revision_id))>0),
 locale TEXT NOT NULL CHECK(length(trim(locale))>0),
 title TEXT NOT NULL CHECK(length(trim(title))>0),
 outcome TEXT NOT NULL CHECK(outcome IN ('suggested','opened','helpful','solved','case_needed')),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,suggestion_id,version),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version)
);
CREATE VIEW crm_support_suggestion_current AS
 SELECT e.* FROM crm_support_suggestion_events e WHERE NOT EXISTS (
 SELECT 1 FROM crm_support_suggestion_events n WHERE n.tenant=e.tenant AND n.case_id=e.case_id
 AND n.suggestion_id=e.suggestion_id AND n.version>e.version);
CREATE TRIGGER crm_support_suggestion_guard BEFORE INSERT ON crm_support_suggestion_events BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR (NEW.version=1 AND (NEW.outcome<>'suggested' OR EXISTS (
 SELECT 1 FROM crm_support_suggestion_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND (suggestion_id=NEW.suggestion_id OR (article_id=NEW.article_id AND revision_id=NEW.revision_id AND locale=NEW.locale)))))
 OR (NEW.version>1 AND NOT EXISTS (SELECT 1 FROM crm_support_suggestion_current
 WHERE tenant=NEW.tenant AND case_id=NEW.case_id AND suggestion_id=NEW.suggestion_id AND version=NEW.version-1
 AND article_id=NEW.article_id AND revision_id=NEW.revision_id AND locale=NEW.locale AND title=NEW.title
 AND outcome NOT IN ('solved','case_needed') AND outcome<>NEW.outcome AND NEW.outcome<>'suggested'
 AND (NEW.outcome<>'opened' OR outcome='suggested')
 AND (NEW.outcome<>'helpful' OR outcome IN ('suggested','opened'))))
 THEN RAISE(ABORT,'SUPPORT_SUGGESTION_CONFLICT') END;
END;
CREATE VIEW crm_support_deflection AS
 SELECT tenant,COUNT(*) AS suggested,
 SUM(CASE WHEN outcome='solved' THEN 1 ELSE 0 END) AS solved,
 SUM(CASE WHEN outcome='case_needed' THEN 1 ELSE 0 END) AS case_needed
 FROM crm_support_suggestion_current GROUP BY tenant;
CREATE TABLE crm_support_survey_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id), survey_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 kind TEXT NOT NULL CHECK(kind IN ('csat','nps','ces')),
 question TEXT NOT NULL CHECK(length(trim(question)) BETWEEN 1 AND 4000),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,survey_id,version)
);
CREATE VIEW crm_support_survey_current AS
 SELECT e.* FROM crm_support_survey_versions e WHERE NOT EXISTS (
 SELECT 1 FROM crm_support_survey_versions n WHERE n.tenant=e.tenant AND n.survey_id=e.survey_id AND n.version>e.version);
CREATE TRIGGER crm_support_survey_guard BEFORE INSERT ON crm_support_survey_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT version+1 FROM crm_support_survey_current WHERE tenant=NEW.tenant AND survey_id=NEW.survey_id),1)
 OR EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=NEW.tenant AND survey_id=NEW.survey_id AND kind<>NEW.kind)
 THEN RAISE(ABORT,'SUPPORT_SURVEY_CONFLICT') END;
END;
CREATE TABLE crm_support_feedback_responses (
 tenant TEXT NOT NULL, survey_id TEXT NOT NULL, survey_version INTEGER NOT NULL,
 case_id TEXT NOT NULL, case_version INTEGER NOT NULL,
 respondent_key TEXT NOT NULL CHECK(respondent_key=trim(respondent_key) AND length(respondent_key) BETWEEN 1 AND 200),
 score INTEGER NOT NULL, comment TEXT NOT NULL CHECK(length(comment)<=4000),
 consent_evidence TEXT NOT NULL CHECK(length(trim(consent_evidence)) BETWEEN 1 AND 4000),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,survey_id,case_id,respondent_key),
 FOREIGN KEY(tenant,survey_id,survey_version) REFERENCES crm_support_survey_versions(tenant,survey_id,version),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version)
);
CREATE TRIGGER crm_support_feedback_guard BEFORE INSERT ON crm_support_feedback_responses BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR NOT EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=NEW.tenant AND survey_id=NEW.survey_id AND version=NEW.survey_version AND active=1
 AND ((kind='csat' AND NEW.score BETWEEN 1 AND 5) OR (kind='nps' AND NEW.score BETWEEN 0 AND 10) OR (kind='ces' AND NEW.score BETWEEN 1 AND 7)))
 THEN RAISE(ABORT,'SUPPORT_FEEDBACK_CONFLICT') END;
END;
CREATE TRIGGER crm_support_case_relationship_events_auth BEFORE INSERT ON crm_support_case_relationship_events BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0 THEN RAISE(ABORT,'SUPPORT_DEPTH_WRITE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_case_relationship_events_receipt AFTER INSERT ON crm_support_case_relationship_events BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'relationship',NEW.case_id,NEW.version,json_object('case_id',NEW.case_id,'related_case_id',NEW.related_case_id,'kind',NEW.kind,'version',NEW.version,'active',NEW.active,'reason',NEW.reason,'case_version',NEW.case_version,'related_case_version',NEW.related_case_version,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.relationship',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_swarm_events_auth BEFORE INSERT ON crm_support_swarm_events BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0 THEN RAISE(ABORT,'SUPPORT_DEPTH_WRITE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_swarm_events_receipt AFTER INSERT ON crm_support_swarm_events BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'swarm',NEW.case_id,NEW.version,json_object('case_id',NEW.case_id,'version',NEW.version,'kind',NEW.kind,'participant_identity',NEW.participant_identity,'team_id',NEW.team_id,'role',NEW.role,'reason',NEW.reason,'next_action',NEW.next_action,'task_id',NEW.task_id,'case_version',NEW.case_version,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.swarm',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_suggestion_events_auth BEFORE INSERT ON crm_support_suggestion_events BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0 THEN RAISE(ABORT,'SUPPORT_DEPTH_WRITE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_suggestion_events_receipt AFTER INSERT ON crm_support_suggestion_events BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'suggestion',NEW.case_id,NEW.version,json_object('case_id',NEW.case_id,'suggestion_id',NEW.suggestion_id,'version',NEW.version,'article_id',NEW.article_id,'revision_id',NEW.revision_id,'locale',NEW.locale,'title',NEW.title,'outcome',NEW.outcome,'case_version',NEW.case_version,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.suggestion',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_survey_versions_auth BEFORE INSERT ON crm_support_survey_versions BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0 THEN RAISE(ABORT,'SUPPORT_DEPTH_WRITE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_survey_versions_receipt AFTER INSERT ON crm_support_survey_versions BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'survey',NEW.survey_id,NEW.version,json_object('survey_id',NEW.survey_id,'version',NEW.version,'kind',NEW.kind,'question',NEW.question,'active',NEW.active,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.survey',NEW.survey_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_feedback_responses_auth BEFORE INSERT ON crm_support_feedback_responses BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 OR length(trim(NEW.request_id))=0 THEN RAISE(ABORT,'SUPPORT_DEPTH_WRITE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_feedback_responses_receipt AFTER INSERT ON crm_support_feedback_responses BEGIN
 INSERT INTO crm_support_depth_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'feedback',NEW.case_id,1,json_object('survey_id',NEW.survey_id,'survey_version',NEW.survey_version,'case_id',NEW.case_id,'case_version',NEW.case_version,'respondent_key',NEW.respondent_key,'score',NEW.score,'comment',NEW.comment,'consent_evidence',NEW.consent_evidence,'actor',NEW.actor,'occurred_at',NEW.occurred_at,'request_id',NEW.request_id),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.depth.feedback',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_case_relationship_events_no_update BEFORE UPDATE ON crm_support_case_relationship_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_case_relationship_events_no_delete BEFORE DELETE ON crm_support_case_relationship_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_swarm_events_no_update BEFORE UPDATE ON crm_support_swarm_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_swarm_events_no_delete BEFORE DELETE ON crm_support_swarm_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_suggestion_events_no_update BEFORE UPDATE ON crm_support_suggestion_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_suggestion_events_no_delete BEFORE DELETE ON crm_support_suggestion_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_survey_versions_no_update BEFORE UPDATE ON crm_support_survey_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_survey_versions_no_delete BEFORE DELETE ON crm_support_survey_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_feedback_responses_no_update BEFORE UPDATE ON crm_support_feedback_responses BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_feedback_responses_no_delete BEFORE DELETE ON crm_support_feedback_responses BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_depth_receipts_no_update BEFORE UPDATE ON crm_support_depth_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_depth_receipts_no_delete BEFORE DELETE ON crm_support_depth_receipts BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_receipts_depth_key_guard BEFORE INSERT ON crm_support_receipts
 WHEN EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=NEW.tenant AND key=NEW.key)
 BEGIN SELECT RAISE(ABORT,'SUPPORT_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_support_sla_receipts_depth_key_guard BEFORE INSERT ON crm_support_sla_receipts
 WHEN EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=NEW.tenant AND key=NEW.key)
 BEGIN SELECT RAISE(ABORT,'SUPPORT_IDEMPOTENCY_CONFLICT'); END;
