-- W9B: customer-visible messages are a separate immutable Support projection.
-- Never copy internal case notes or infer external transport delivery.
CREATE TABLE crm_support_public_replies (
 tenant TEXT NOT NULL,
 case_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 case_version INTEGER NOT NULL CHECK(case_version>0),
 body TEXT NOT NULL CHECK(length(trim(body)) BETWEEN 1 AND 16000),
 actor TEXT NOT NULL,
 occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 PRIMARY KEY(tenant,case_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id)
);
CREATE TRIGGER crm_support_public_reply_insert_guard
BEFORE INSERT ON crm_support_public_replies BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_support_public_replies WHERE tenant=NEW.tenant AND case_id=NEW.case_id),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_support_cases WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.case_version)
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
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
