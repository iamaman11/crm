-- #516: tenant-owned article identity and independent locale revision streams.
CREATE TABLE crm_knowledge_articles (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 PRIMARY KEY(tenant,id)
);
CREATE TABLE crm_knowledge_revisions (
 tenant TEXT NOT NULL,
 article_id TEXT NOT NULL,
 revision_id TEXT NOT NULL,
 locale TEXT NOT NULL,
 revision_number INTEGER NOT NULL CHECK(revision_number>0),
 version INTEGER NOT NULL CHECK(version>0),
 status TEXT NOT NULL CHECK(status IN ('draft','in_review','published','retired')),
 state TEXT NOT NULL CHECK(json_valid(state)),
 actor TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('create','edit','submit','reject','publish','retire','supersede')),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,revision_id),
 UNIQUE(tenant,article_id,locale,revision_number),
 FOREIGN KEY(tenant,article_id) REFERENCES crm_knowledge_articles(tenant,id),
 CHECK(json_extract(state,'$.article_id') IS article_id AND
       json_extract(state,'$.revision_id') IS revision_id AND
       json_extract(state,'$.locale') IS locale AND
       json_extract(state,'$.revision_number') IS revision_number AND
       json_extract(state,'$.version') IS version AND
       json_extract(state,'$.status') IS status)
);
CREATE UNIQUE INDEX crm_knowledge_one_current
 ON crm_knowledge_revisions(tenant,article_id,locale) WHERE status='published';
CREATE INDEX crm_knowledge_locale_history
 ON crm_knowledge_revisions(tenant,article_id,locale,revision_number);
CREATE TABLE crm_knowledge_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_knowledge_insert_guard BEFORE INSERT ON crm_knowledge_revisions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'KNOWLEDGE_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.action<>'create' OR NEW.status<>'draft' OR NEW.version<>1
  OR json_extract(NEW.state,'$.author_identity') IS NOT NEW.actor
  OR NEW.revision_number<>1+COALESCE((SELECT MAX(revision_number)
   FROM crm_knowledge_revisions WHERE tenant=NEW.tenant AND article_id=NEW.article_id
   AND locale=NEW.locale),0)
  THEN RAISE(ABORT,'KNOWLEDGE_CREATE_CONFLICT') END;
 INSERT INTO crm_knowledge_articles(tenant,id) VALUES(NEW.tenant,NEW.article_id)
 ON CONFLICT(tenant,id) DO NOTHING;
END;
CREATE TRIGGER crm_knowledge_update_guard BEFORE UPDATE ON crm_knowledge_revisions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users
  WHERE tenant_id=NEW.tenant AND email=NEW.actor AND role='admin' AND active=1)
  THEN RAISE(ABORT,'KNOWLEDGE_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.article_id IS NOT OLD.article_id
  OR NEW.locale IS NOT OLD.locale OR NEW.revision_id IS NOT OLD.revision_id
  OR NEW.revision_number IS NOT OLD.revision_number OR NEW.version<>OLD.version+1
  OR json_extract(NEW.state,'$.author_identity') IS NOT json_extract(OLD.state,'$.author_identity')
  OR json_extract(NEW.state,'$.created_at') IS NOT json_extract(OLD.state,'$.created_at')
  THEN RAISE(ABORT,'KNOWLEDGE_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT (
  (OLD.status='draft' AND NEW.status='draft' AND NEW.action='edit'
   AND NEW.actor=json_extract(OLD.state,'$.author_identity')) OR
  (OLD.status='draft' AND NEW.status='in_review' AND NEW.action='submit'
   AND NEW.actor=json_extract(OLD.state,'$.author_identity')) OR
  (OLD.status='in_review' AND NEW.status='draft' AND NEW.action='reject'
   AND NEW.actor<>json_extract(OLD.state,'$.author_identity')
   AND NEW.actor=json_extract(NEW.state,'$.reviewer_identity')
   AND length(trim(json_extract(NEW.state,'$.review_reason')))>0) OR
  (OLD.status='in_review' AND NEW.status='published' AND NEW.action='publish'
   AND NEW.actor<>json_extract(OLD.state,'$.author_identity')
   AND NEW.actor=json_extract(NEW.state,'$.reviewer_identity')) OR
  (OLD.status='published' AND NEW.status='retired' AND NEW.action IN ('retire','supersede'))
 ) THEN RAISE(ABORT,'KNOWLEDGE_TRANSITION_DENIED') END;
 SELECT CASE WHEN NEW.action<>'edit'
  AND json_extract(NEW.state,'$.content') IS NOT json_extract(OLD.state,'$.content')
  THEN RAISE(ABORT,'KNOWLEDGE_CONTENT_IMMUTABLE') END;
 SELECT CASE WHEN OLD.status='published' AND
  json_remove(NEW.state,'$.status','$.version','$.retired_at')
   IS NOT json_remove(OLD.state,'$.status','$.version','$.retired_at')
  THEN RAISE(ABORT,'KNOWLEDGE_PUBLICATION_IMMUTABLE') END;
 SELECT CASE WHEN NEW.action='publish' AND EXISTS(SELECT 1 FROM crm_knowledge_revisions
  WHERE tenant=NEW.tenant AND article_id=NEW.article_id AND locale=NEW.locale
   AND status IN ('published','retired') AND revision_number>=NEW.revision_number)
  THEN RAISE(ABORT,'KNOWLEDGE_PUBLICATION_STALE') END;
 -- The single publish statement retires the old current before the unique
 -- partial index is checked; any subsequent failure rolls back both changes.
 UPDATE crm_knowledge_revisions SET status='retired',version=version+1,
  state=json_set(state,'$.status','retired','$.version',version+1,
    '$.retired_at',json_extract(NEW.state,'$.published_at')),
  action='supersede',actor=NEW.actor,request_id=NEW.request_id
 WHERE NEW.action='publish' AND tenant=NEW.tenant AND article_id=NEW.article_id
   AND locale=NEW.locale AND status='published';
END;
CREATE TRIGGER crm_knowledge_insert_receipt AFTER INSERT ON crm_knowledge_revisions BEGIN
 INSERT INTO crm_knowledge_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'knowledge.article.create',
  NEW.revision_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_knowledge_update_receipt AFTER UPDATE ON crm_knowledge_revisions BEGIN
 INSERT INTO crm_knowledge_receipts(tenant,key,digest,state,original_request_id)
 SELECT NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id
 WHERE NEW.action<>'supersede';
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'knowledge.article.'||NEW.action,
  NEW.revision_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_knowledge_no_revision_delete BEFORE DELETE ON crm_knowledge_revisions
 BEGIN SELECT RAISE(ABORT,'KNOWLEDGE_REVISION_IMMUTABLE'); END;
CREATE TRIGGER crm_knowledge_no_receipt_update BEFORE UPDATE ON crm_knowledge_receipts
 BEGIN SELECT RAISE(ABORT,'KNOWLEDGE_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_knowledge_no_receipt_delete BEFORE DELETE ON crm_knowledge_receipts
 BEGIN SELECT RAISE(ABORT,'KNOWLEDGE_RECEIPT_IMMUTABLE'); END;
