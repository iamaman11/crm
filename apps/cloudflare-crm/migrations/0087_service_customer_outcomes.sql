-- W9B: customer-visible messages are a separate immutable Support projection.
-- Never copy internal case notes or infer external transport delivery.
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
CREATE TRIGGER crm_support_portal_grant_guard
 BEFORE INSERT ON crm_support_portal_grant_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 OR NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_portal_grant_events WHERE tenant=NEW.tenant AND grant_id=NEW.grant_id),0)+1
 OR (NEW.action='revoke' AND NOT EXISTS(SELECT 1 FROM crm_support_portal_grant_events g WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.grant_id AND g.version=1 AND g.case_id=NEW.case_id AND g.contact_point_id=NEW.contact_point_id AND g.party_id=NEW.party_id AND g.subject=NEW.subject AND g.contact_version=NEW.contact_version AND g.expires_at=NEW.expires_at))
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
 actor TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,case_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id),
 FOREIGN KEY(tenant,template_id,template_version) REFERENCES crm_support_reply_template_versions(tenant,template_id,version),
 CHECK((template_id IS NULL AND template_version IS NULL AND template_steps IS NULL) OR
       (customer_grant_id IS NULL AND template_id IS NOT NULL AND template_version IS NOT NULL AND template_steps IS NOT NULL AND json_valid(template_steps)))
);
CREATE TRIGGER crm_support_public_reply_insert_guard
BEFORE INSERT ON crm_support_public_replies BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_public_replies WHERE tenant=NEW.tenant AND case_id=NEW.case_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR (NEW.template_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM crm_support_reply_template_heads t
     WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.version=NEW.template_version AND t.active=1 AND t.steps=NEW.template_steps))
 OR NOT (
   (NEW.customer_grant_id IS NULL AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin'))
   OR (NEW.customer_grant_id IS NOT NULL AND EXISTS(SELECT 1 FROM crm_support_portal_grant_authority g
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
