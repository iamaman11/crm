-- W9B: customer-visible messages are a separate immutable Support projection.
-- Never copy internal case notes or infer external transport delivery.
ALTER TABLE crm_support_cases ADD COLUMN portal_intake_grant_id TEXT;
CREATE INDEX crm_support_portal_intake_cases ON crm_support_cases(tenant,portal_intake_grant_id,id) WHERE portal_intake_grant_id IS NOT NULL;
CREATE TRIGGER crm_support_portal_intake_immutable BEFORE UPDATE ON crm_support_cases WHEN NEW.portal_intake_grant_id IS NOT OLD.portal_intake_grant_id BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TABLE crm_support_portal_grant_events (
 tenant TEXT NOT NULL,
 grant_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 contact_point_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 subject TEXT NOT NULL,
 contact_version INTEGER NOT NULL CHECK(contact_version>0),
 version INTEGER NOT NULL CHECK(version IN (1,2)),
 expires_at INTEGER NOT NULL CHECK(expires_at>0),
 allow_intake INTEGER NOT NULL DEFAULT 0 CHECK(allow_intake IN (0,1)),
 action TEXT NOT NULL CHECK((action='issue' AND version=1) OR (action='revoke' AND version=2)),
 actor TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,grant_id,version),
 UNIQUE(grant_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id),
 FOREIGN KEY(tenant,contact_point_id) REFERENCES crm_contact_point_records(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id)
);
CREATE INDEX crm_support_portal_case ON crm_support_portal_grant_events(tenant,case_id,grant_id,version);
CREATE VIEW crm_support_portal_grant_heads AS
 SELECT g.* FROM crm_support_portal_grant_events g
 WHERE g.version=(SELECT MAX(v.version) FROM crm_support_portal_grant_events v WHERE v.tenant=g.tenant AND v.grant_id=g.grant_id);
-- Structural authority is checked against the exact contact and case, not
-- inferred from a supplied account, matching name, or CRM membership.
CREATE VIEW crm_support_portal_grant_authority AS
 SELECT g.*,json_extract(p.state,'$.valid_from_unix_nanos') AS valid_from,
 json_extract(p.state,'$.valid_until_unix_nanos') AS valid_until
 FROM crm_support_portal_grant_heads g
 JOIN crm_contact_point_records p ON p.tenant=g.tenant AND p.id=g.contact_point_id AND p.party_id=g.party_id AND p.version=g.contact_version
 JOIN crm_support_cases c ON c.tenant=g.tenant AND c.id=g.case_id
 WHERE g.action='issue'
 AND json_extract(p.state,'$.kind')='email' AND json_extract(p.state,'$.status')='active'
 AND json_extract(p.state,'$.normalized_value')=g.subject
 AND (c.party_id IS NULL OR c.party_id=g.party_id)
 AND (c.account_id IS NULL OR EXISTS(
   SELECT 1 FROM crm_account_records a WHERE a.tenant=c.tenant AND a.id=c.account_id
   AND json_extract(a.state,'$.status')='active'
   AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=g.party_id)))
 AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=g.tenant AND m.status='active' AND (m.source_party=g.party_id OR m.survivor_party=g.party_id));
-- The additional case scope is always derived from an original active grant
-- and only covers cases actually created under that grant.
CREATE VIEW crm_support_portal_case_authority AS
 SELECT tenant,grant_id,case_id,party_id,subject,version,expires_at,valid_from,valid_until,allow_intake
 FROM crm_support_portal_grant_authority
 UNION ALL
 SELECT g.tenant,g.grant_id,c.id,g.party_id,g.subject,g.version,g.expires_at,g.valid_from,g.valid_until,g.allow_intake
 FROM crm_support_portal_grant_authority g
 JOIN crm_support_cases c ON c.tenant=g.tenant AND c.portal_intake_grant_id=g.grant_id AND c.party_id=g.party_id
 JOIN crm_support_cases root ON root.tenant=g.tenant AND root.id=g.case_id AND c.account_id IS root.account_id
 WHERE g.allow_intake=1;
CREATE TRIGGER crm_support_portal_grant_guard
 BEFORE INSERT ON crm_support_portal_grant_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_portal_grant_events WHERE tenant=NEW.tenant AND grant_id=NEW.grant_id),0)+1
 OR (NEW.action='revoke' AND NOT EXISTS(SELECT 1 FROM crm_support_portal_grant_events g WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.grant_id AND g.version=1 AND g.case_id=NEW.case_id AND g.contact_point_id=NEW.contact_point_id AND g.party_id=NEW.party_id AND g.subject=NEW.subject AND g.contact_version=NEW.contact_version AND g.expires_at=NEW.expires_at AND g.allow_intake=NEW.allow_intake))
 THEN RAISE(ABORT,'SUPPORT_PORTAL_GRANT_CONFLICT') END;
END;
CREATE TRIGGER crm_support_portal_grant_audit AFTER INSERT ON crm_support_portal_grant_events BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.portal.'||NEW.action,NEW.grant_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_portal_grant_immutable_update BEFORE UPDATE ON crm_support_portal_grant_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_portal_grant_immutable_delete BEFORE DELETE ON crm_support_portal_grant_events BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TABLE crm_support_reply_template_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 template_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200),
 body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 16000),
 steps TEXT NOT NULL CHECK(json_valid(steps) AND json_type(steps)='array' AND json_array_length(steps)<=20),
 active INTEGER NOT NULL CHECK(active IN (0,1)),
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 actor TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,template_id,version),
 UNIQUE(tenant,idem_key)
);
CREATE VIEW crm_support_reply_template_heads AS
 SELECT t.* FROM crm_support_reply_template_versions t
 WHERE t.version=(SELECT MAX(v.version) FROM crm_support_reply_template_versions v WHERE v.tenant=t.tenant AND v.template_id=t.template_id);
CREATE TRIGGER crm_support_reply_template_guard BEFORE INSERT ON crm_support_reply_template_versions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_reply_template_versions WHERE tenant=NEW.tenant AND template_id=NEW.template_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR EXISTS(SELECT 1 FROM json_each(NEW.steps) WHERE type<>'text' OR length(trim(value)) NOT BETWEEN 1 AND 500)
 OR (SELECT COUNT(DISTINCT value) FROM json_each(NEW.steps))<>json_array_length(NEW.steps)
 THEN RAISE(ABORT,'SUPPORT_TEMPLATE_CONFLICT') END;
END;
CREATE TRIGGER crm_support_reply_template_audit AFTER INSERT ON crm_support_reply_template_versions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.template.save',NEW.template_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_reply_template_immutable_update BEFORE UPDATE ON crm_support_reply_template_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_reply_template_immutable_delete BEFORE DELETE ON crm_support_reply_template_versions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TABLE crm_support_public_replies (
 tenant TEXT NOT NULL,
 case_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL CHECK(case_version>0),
 body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 16000),
 customer_grant_id TEXT,
 template_id TEXT,
 template_version INTEGER,
 template_steps TEXT,
 macro_action TEXT CHECK(macro_action IN ('start','resolve')),
 macro_reason TEXT,
 public_sla_version INTEGER,
 public_sla_clock TEXT,
 actor TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,case_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id),
 FOREIGN KEY(tenant,template_id,template_version) REFERENCES crm_support_reply_template_versions(tenant,template_id,version),
 FOREIGN KEY(tenant,case_id,public_sla_version) REFERENCES crm_support_case_sla_events(tenant,case_id,version),
 CHECK(public_sla_clock IS NULL OR (public_sla_version IS NOT NULL AND json_valid(public_sla_clock)
   AND json_type(public_sla_clock,'$.completed_at')='integer' AND json_extract(public_sla_clock,'$.completed_at')=occurred_at
   AND json_type(public_sla_clock,'$.consumed_seconds')='integer' AND json_extract(public_sla_clock,'$.consumed_seconds')>=0)),
 CHECK((macro_action IS NULL AND macro_reason IS NULL) OR
       (macro_action IS NOT NULL AND template_id IS NOT NULL AND customer_grant_id IS NULL
       AND macro_reason IS NOT NULL AND ((macro_action='start' AND macro_reason='') OR
            (macro_action='resolve' AND length(trim(macro_reason)) BETWEEN 1 AND 4000)))),
 CHECK((template_id IS NULL AND template_version IS NULL AND template_steps IS NULL) OR
       (customer_grant_id IS NULL AND template_id IS NOT NULL AND template_version IS NOT NULL AND template_steps IS NOT NULL AND json_valid(template_steps)))
);
CREATE TRIGGER crm_support_public_reply_insert_guard
BEFORE INSERT ON crm_support_public_replies BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_public_replies WHERE tenant=NEW.tenant AND case_id=NEW.case_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR (NEW.customer_grant_id IS NULL AND NOT EXISTS(SELECT 1 FROM crm_support_public_replies p
      WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id AND p.customer_grant_id IS NULL)
      AND NEW.public_sla_version IS NOT (SELECT version FROM crm_support_case_sla_current
      WHERE tenant=NEW.tenant AND case_id=NEW.case_id))
 OR ((NEW.customer_grant_id IS NOT NULL OR EXISTS(SELECT 1 FROM crm_support_public_replies p
      WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id AND p.customer_grant_id IS NULL))
      AND (NEW.public_sla_version IS NOT NULL OR NEW.public_sla_clock IS NOT NULL))
 OR (NEW.macro_action IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c
      WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version
      AND ((NEW.macro_action='start' AND c.status='open') OR
           (NEW.macro_action='resolve' AND c.status IN ('open','in_progress')))))
 OR (NEW.template_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_reply_template_heads t
     WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.version=NEW.template_version AND t.active=1 AND t.steps=NEW.template_steps))
 OR NOT (
   (NEW.customer_grant_id IS NULL AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin'))
   OR (NEW.customer_grant_id IS NOT NULL AND EXISTS(SELECT 1 FROM crm_support_portal_case_authority g
       WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.customer_grant_id AND g.case_id=NEW.case_id AND g.subject=NEW.actor
       AND g.expires_at>NEW.occurred_at)
       AND EXISTS(SELECT 1 FROM crm_users WHERE email=NEW.actor AND active=1)))
 THEN RAISE(ABORT,'SUPPORT_PUBLIC_REPLY_CONFLICT') END;
END;
CREATE TRIGGER crm_support_public_reply_audit
AFTER INSERT ON crm_support_public_replies BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.case.public_reply',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_public_reply_immutable_update
BEFORE UPDATE ON crm_support_public_replies BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_public_reply_immutable_delete
BEFORE DELETE ON crm_support_public_replies BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;

-- Keep every frozen Case and SLA guard; add only the narrow signed-intake authorization alternative.
DROP TRIGGER crm_support_case_insert_guard;
CREATE TRIGGER crm_support_case_insert_guard BEFORE INSERT ON crm_support_cases BEGIN
 SELECT CASE WHEN NEW.version<>1 OR NEW.status<>'open' OR NEW.event_kind<>'create' OR NEW.reason<>'' OR NEW.note_text<>'' OR NEW.created_at<>NEW.updated_at OR NOT ((NEW.portal_intake_grant_id IS NULL AND NOT NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')) OR (NEW.portal_intake_grant_id IS NOT NULL AND EXISTS (SELECT 1 FROM crm_support_portal_grant_authority g JOIN crm_support_cases root ON root.tenant=g.tenant AND root.id=g.case_id
 WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.portal_intake_grant_id AND g.subject=NEW.actor AND g.allow_intake=1
 AND g.expires_at>NEW.created_at AND (g.valid_from IS NULL OR g.valid_from<=NEW.created_at*1000000000)
 AND (g.valid_until IS NULL OR g.valid_until>NEW.created_at*1000000000)
 AND NEW.party_id=g.party_id AND NEW.account_id IS root.account_id AND NEW.queue_id=root.queue_id
 AND NEW.priority='normal' AND NEW.assignee IS NULL AND NEW.commercial_scope IS NULL
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1)))) OR NOT (NEW.account_id IS NULL OR EXISTS (SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND (NEW.party_id IS NULL OR EXISTS (SELECT 1 FROM json_each(a.state,'$.party_associations') p WHERE json_extract(p.value,'$.party_id')=NEW.party_id)))) OR NOT EXISTS (SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id WHERE q.tenant=NEW.tenant AND q.id=NEW.queue_id AND q.active=1 AND q.team_id=NEW.team_id AND json_extract(t.state,'$.active')=1 AND (NEW.assignee IS NULL OR EXISTS (SELECT 1 FROM json_each(t.state,'$.member_emails') r JOIN crm_users u ON u.email=r.value AND u.tenant_id=t.tenant WHERE u.email=NEW.assignee AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))) THEN RAISE(ABORT,'SUPPORT_CASE_CREATE_INVALID') END;
END;
DROP TRIGGER crm_support_case_sla_event_guard;
CREATE TRIGGER crm_support_case_sla_event_guard BEFORE INSERT ON crm_support_case_sla_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_support_case_sla_events WHERE tenant=NEW.tenant AND case_id=NEW.case_id),1)
 OR NOT EXISTS (SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version)
 OR (NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_cases c JOIN crm_support_portal_case_authority g ON g.tenant=c.tenant AND g.case_id=c.id AND g.grant_id=c.portal_intake_grant_id
 WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=1 AND c.event_kind='create' AND NEW.kind='create'
 AND c.actor=NEW.actor AND c.request_id=NEW.request_id AND g.subject=NEW.actor AND g.allow_intake=1
 AND g.expires_at>NEW.occurred_at AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1)))
 OR NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p JOIN crm_support_calendar_versions c
    ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
    WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
    AND p.calendar_id=NEW.calendar_id AND p.calendar_version=NEW.calendar_version AND c.calculation_version=NEW.calculation_version)
 OR EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND
    (e.case_version>NEW.case_version OR e.occurred_at>NEW.occurred_at))
 OR (EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policy_versions p
      JOIN crm_support_calendar_versions c ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version
        AND p.contractual_only=1 AND p.active=1 AND c.active=1
        AND p.priority=sc.priority
        AND p.id=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.policy_id')
        AND p.version=json_extract(sc.commercial_scope,'$.sla.'||sc.priority||'.version')))
 OR (NOT EXISTS (SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant
       AND sc.id=NEW.case_id AND json_type(sc.commercial_scope,'$.sla')='object')
    AND (NEW.kind IN ('create','attach') OR NOT EXISTS (SELECT 1 FROM crm_support_case_sla_current e WHERE e.tenant=NEW.tenant AND e.case_id=NEW.case_id AND e.policy_id=NEW.policy_id AND e.policy_version=NEW.policy_version))
    AND NOT EXISTS (SELECT 1 FROM crm_support_sla_policies_current p JOIN crm_support_calendars_current c
      ON c.tenant=p.tenant AND c.id=p.calendar_id AND c.version=p.calendar_version
      JOIN crm_support_cases sc ON sc.tenant=p.tenant AND sc.id=NEW.case_id
      WHERE p.tenant=NEW.tenant AND p.id=NEW.policy_id AND p.version=NEW.policy_version AND p.active=1 AND c.active=1
      AND p.queue_id=sc.queue_id AND p.priority=sc.priority AND p.contractual_only=0))
 OR (NEW.kind IN ('create','assign','priority','start','resolve','reopen','escalate') AND NOT EXISTS (
    SELECT 1 FROM crm_support_cases sc WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
      AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
      AND (sc.event_kind=NEW.kind OR (NEW.kind='escalate' AND sc.event_kind IN ('assign','priority')))
      AND (NEW.kind<>'escalate' OR (sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest))))
 OR (NEW.kind IN ('attach','pause','resume') AND EXISTS (
    SELECT 1 FROM crm_support_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key)
    AND NOT (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason)))
 OR (NEW.kind='attach' AND EXISTS (SELECT 1 FROM crm_support_case_sla_events p
    WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id)
    AND NOT EXISTS (SELECT 1 FROM crm_support_cases sc
      JOIN crm_support_case_events e ON e.tenant=sc.tenant AND e.case_id=sc.id AND e.version=sc.version
      WHERE sc.tenant=NEW.tenant AND sc.id=NEW.case_id AND sc.version=NEW.case_version
        AND sc.actor=NEW.actor AND sc.request_id=NEW.request_id
        AND sc.idem_key=NEW.idem_key AND sc.idem_digest=NEW.idem_digest
        AND e.kind='commercial_correction' AND e.reason=NEW.reason))
 THEN RAISE(ABORT,'SUPPORT_CASE_SLA_CONFLICT') END;
 -- A new event must retain the first recorded breached deadline. A legacy
 -- current snapshot with negative remaining has an implicit breach at its due
 -- date; do not rewrite old rows or infer an earlier lost breach.
 SELECT CASE WHEN
   (NEW.first_response_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT 'integer')
   OR (NEW.resolution_remaining<0 AND json_type(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT 'integer')
   OR EXISTS(SELECT 1 FROM crm_support_case_sla_current p
      WHERE p.tenant=NEW.tenant AND p.case_id=NEW.case_id
        AND (
          (COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
            CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.first_response.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.first_response.first_breached_deadline'),
               CASE WHEN p.first_response_remaining<0 THEN p.first_response_due END))
          OR
          (COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
            CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END) IS NOT NULL
           AND json_extract(NEW.snapshot,'$.snapshot.resolution.first_breached_deadline') IS NOT
             COALESCE(json_extract(p.snapshot,'$.snapshot.resolution.first_breached_deadline'),
               CASE WHEN p.resolution_remaining<0 THEN p.resolution_due END))
        ))
 THEN RAISE(ABORT,'SUPPORT_SLA_BREACH_HISTORY_CONFLICT') END;
END;

-- Direct signed customer feedback and explicit Knowledge outcomes are
-- immutable facts, not staff attestations or external delivery evidence.
CREATE TABLE crm_support_portal_feedback (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, grant_id TEXT NOT NULL,
 survey_id TEXT NOT NULL, survey_version INTEGER NOT NULL, case_version INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('csat','nps','ces')),
 outcome TEXT NOT NULL CHECK(outcome IN ('answer','no_response')),
 score INTEGER, comment TEXT NOT NULL CHECK(length(comment)<=4000),
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120), idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,case_id,survey_id,actor), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 FOREIGN KEY(tenant,survey_id,survey_version) REFERENCES crm_support_survey_versions(tenant,survey_id,version),
 CHECK((outcome='no_response' AND score IS NULL) OR
       (outcome='answer' AND score IS NOT NULL AND typeof(score)='integer' AND
        ((kind='csat' AND score BETWEEN 1 AND 5) OR (kind='nps' AND score BETWEEN 0 AND 10) OR (kind='ces' AND score BETWEEN 1 AND 7))))
);
CREATE TABLE crm_support_portal_knowledge_outcomes (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, grant_id TEXT NOT NULL,
 article_id TEXT NOT NULL, revision_id TEXT NOT NULL, locale TEXT NOT NULL, revision_version INTEGER NOT NULL,
 article_title TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('solved_without_new_case','new_case_opened')),
 opened_case_id TEXT, actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120), idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,case_id,revision_id,actor), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id),
 FOREIGN KEY(tenant,opened_case_id) REFERENCES crm_support_cases(tenant,id),
 CHECK((outcome='solved_without_new_case' AND opened_case_id IS NULL) OR
       (outcome='new_case_opened' AND opened_case_id IS NOT NULL AND opened_case_id<>case_id))
);
CREATE UNIQUE INDEX crm_support_portal_knowledge_opened_once ON crm_support_portal_knowledge_outcomes(tenant,opened_case_id) WHERE opened_case_id IS NOT NULL;
CREATE TRIGGER crm_support_portal_feedback_guard BEFORE INSERT ON crm_support_portal_feedback BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_support_portal_case_authority g
 WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.grant_id AND g.case_id=NEW.case_id AND g.subject=NEW.actor
 AND g.expires_at>NEW.occurred_at AND (g.valid_from IS NULL OR g.valid_from<=NEW.occurred_at*1000000000)
 AND (g.valid_until IS NULL OR g.valid_until>NEW.occurred_at*1000000000)
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1))
 OR NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version AND c.status='resolved')
 OR NOT EXISTS(SELECT 1 FROM crm_support_survey_current s WHERE s.tenant=NEW.tenant AND s.survey_id=NEW.survey_id AND s.version=NEW.survey_version AND s.kind=NEW.kind AND s.active=1)
 THEN RAISE(ABORT,'SUPPORT_PORTAL_OUTCOME_CONFLICT') END;
END;
CREATE TRIGGER crm_support_portal_feedback_audit AFTER INSERT ON crm_support_portal_feedback BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.portal.feedback',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_portal_feedback_immutable_update BEFORE UPDATE ON crm_support_portal_feedback BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_portal_feedback_immutable_delete BEFORE DELETE ON crm_support_portal_feedback BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_portal_knowledge_outcomes_guard BEFORE INSERT ON crm_support_portal_knowledge_outcomes BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_support_portal_case_authority g
 WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.grant_id AND g.case_id=NEW.case_id AND g.subject=NEW.actor
 AND g.expires_at>NEW.occurred_at AND (g.valid_from IS NULL OR g.valid_from<=NEW.occurred_at*1000000000)
 AND (g.valid_until IS NULL OR g.valid_until>NEW.occurred_at*1000000000)
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.active=1))
 OR NOT EXISTS(SELECT 1 FROM crm_knowledge_revisions k WHERE k.tenant=NEW.tenant AND k.article_id=NEW.article_id AND k.revision_id=NEW.revision_id AND k.locale=NEW.locale AND k.version=NEW.revision_version AND k.status='published' AND json_extract(k.state,'$.content.title')=NEW.article_title AND (json_extract(k.state,'$.content.expires_at') IS NULL OR json_extract(k.state,'$.content.expires_at')>NEW.occurred_at*1000))
 OR (NEW.opened_case_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_cases c JOIN crm_support_case_events e ON e.tenant=c.tenant AND e.case_id=c.id AND e.version=1 WHERE c.tenant=NEW.tenant AND c.id=NEW.opened_case_id AND c.portal_intake_grant_id=NEW.grant_id AND e.actor=NEW.actor))
 THEN RAISE(ABORT,'SUPPORT_PORTAL_OUTCOME_CONFLICT') END;
END;
CREATE TRIGGER crm_support_portal_knowledge_outcomes_audit AFTER INSERT ON crm_support_portal_knowledge_outcomes BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.portal.knowledge_outcome',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_portal_knowledge_outcomes_immutable_update BEFORE UPDATE ON crm_support_portal_knowledge_outcomes BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_portal_knowledge_outcomes_immutable_delete BEFORE DELETE ON crm_support_portal_knowledge_outcomes BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;

-- Staff exception decisions are append-only, anchored to the exact case
-- commercial snapshot. They are NOT entitlement grants or financial effects.
CREATE TABLE crm_support_service_exceptions (
 tenant TEXT NOT NULL, case_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL CHECK(case_version>0),
 kind TEXT NOT NULL CHECK(kind IN ('continue_service','review_entitlement','review_warranty')),
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 4000),
 contract_id TEXT, contract_version INTEGER,
 actor TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120), idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(request_id)>0),
 PRIMARY KEY(tenant,case_id,version), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id,case_version) REFERENCES crm_support_case_events(tenant,case_id,version),
 CHECK((contract_id IS NULL AND contract_version IS NULL) OR (contract_id IS NOT NULL AND contract_version>0))
);
CREATE TRIGGER crm_support_service_exception_guard BEFORE INSERT ON crm_support_service_exceptions BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_service_exceptions WHERE tenant=NEW.tenant AND case_id=NEW.case_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 OR NOT EXISTS(SELECT 1 FROM crm_support_cases c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.case_version AND json_extract(c.commercial_scope,'$.contract_id') IS NEW.contract_id AND json_extract(c.commercial_scope,'$.contract_version') IS NEW.contract_version)
 THEN RAISE(ABORT,'SUPPORT_SERVICE_EXCEPTION_CONFLICT') END;
END;
CREATE TRIGGER crm_support_service_exception_audit AFTER INSERT ON crm_support_service_exceptions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.case.service_exception',NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_support_service_exception_immutable_update BEFORE UPDATE ON crm_support_service_exceptions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
CREATE TRIGGER crm_support_service_exception_immutable_delete BEFORE DELETE ON crm_support_service_exceptions BEGIN SELECT RAISE(ABORT,'SUPPORT_IMMUTABLE'); END;
