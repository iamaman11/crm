-- Original Sales Quote owner; immutable scoped grant events and their receipts.
CREATE TABLE crm_sales_quote_grant_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  grant_id TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  action TEXT NOT NULL CHECK(action IN ('issue','revoke')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  occurred_at_unix_nanos INTEGER NOT NULL CHECK(occurred_at_unix_nanos>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,grant_id,version),
  UNIQUE(tenant,idempotency_key)
);
CREATE INDEX crm_sales_quote_grant_list ON crm_sales_quote_grant_events(tenant,quote_id,grant_id,version);
CREATE TRIGGER crm_sales_quote_grant_guard
BEFORE INSERT ON crm_sales_quote_grant_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_quote_grant_events WHERE tenant=NEW.tenant AND grant_id=NEW.grant_id),1)
    OR json_extract(NEW.state,'$.tenant') IS NOT NEW.tenant
    OR json_extract(NEW.state,'$.grant_id') IS NOT NEW.grant_id
    OR json_extract(NEW.state,'$.quote_id') IS NOT NEW.quote_id
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    THEN RAISE(ABORT,'SALES_QUOTE_GRANT_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.version=1 AND (
    NEW.action<>'issue'
    OR json_extract(NEW.state,'$.issued_by') IS NOT NEW.actor
    OR json_extract(NEW.state,'$.issued_at_unix_nanos') IS NOT NEW.occurred_at_unix_nanos
    OR json_extract(NEW.state,'$.revoked_at_unix_nanos') IS NOT NULL
    OR json_extract(NEW.state,'$.revoked_by') IS NOT NULL
    OR json_extract(NEW.state,'$.action') NOT IN ('view_quote','accept_quote')
    OR json_extract(NEW.state,'$.expires_at_unix_nanos')<=NEW.occurred_at_unix_nanos
    OR NOT EXISTS(SELECT 1 FROM crm_sales_quote_events q WHERE q.tenant=NEW.tenant AND q.quote_id=NEW.quote_id
       AND q.version=json_extract(NEW.state,'$.quote_version') AND q.revision=json_extract(NEW.state,'$.quote_revision')
       AND q.status='approved' AND q.expires_at_unix_nanos>=json_extract(NEW.state,'$.expires_at_unix_nanos')
       AND q.version=(SELECT MAX(version) FROM crm_sales_quote_events WHERE tenant=q.tenant AND quote_id=q.quote_id))
    OR NOT EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant
       AND m.email=json_extract(NEW.state,'$.subject') AND m.active=1 AND m.email NOT LIKE 'service:%'
       AND m.version=json_extract(NEW.state,'$.member_version'))
  ) THEN RAISE(ABORT,'SALES_QUOTE_GRANT_AUTHORITY_CHANGED') END;
  SELECT CASE WHEN NEW.version>1 AND (
    NEW.action<>'revoke'
    OR json_extract(NEW.state,'$.revoked_by') IS NOT NEW.actor
    OR json_extract(NEW.state,'$.revoked_at_unix_nanos') IS NOT NEW.occurred_at_unix_nanos
    OR NOT EXISTS(SELECT 1 FROM crm_sales_quote_grant_events p WHERE p.tenant=NEW.tenant AND p.grant_id=NEW.grant_id
      AND p.version=NEW.version-1 AND p.action='issue' AND p.quote_id=NEW.quote_id
      AND p.occurred_at_unix_nanos<=NEW.occurred_at_unix_nanos
      AND json_remove(p.state,'$.version','$.revoked_at_unix_nanos','$.revoked_by')=
          json_remove(NEW.state,'$.version','$.revoked_at_unix_nanos','$.revoked_by'))
  ) THEN RAISE(ABORT,'SALES_QUOTE_GRANT_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_sales_quote_grant_immutable_update
BEFORE UPDATE ON crm_sales_quote_grant_events BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_GRANT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_grant_immutable_delete
BEFORE DELETE ON crm_sales_quote_grant_events BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_GRANT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_grant_audit
AFTER INSERT ON crm_sales_quote_grant_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.quote_grant.'||NEW.action,NEW.grant_id,
    datetime('now'),NEW.request_id,NEW.actor);
END;
