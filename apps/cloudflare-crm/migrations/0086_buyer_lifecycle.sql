-- Preserve all existing grant history; allow explicitly issued non-member recipient grants.
DROP TRIGGER crm_sales_quote_grant_guard;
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
    OR json_type(NEW.state,'$.member_version') IS NOT 'integer'
    OR json_extract(NEW.state,'$.member_version')<0
    OR (json_extract(NEW.state,'$.member_version')>0 AND NOT EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant
       AND m.email=json_extract(NEW.state,'$.subject') AND m.active=1 AND m.email NOT LIKE 'service:%'
       AND m.version=json_extract(NEW.state,'$.member_version')))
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
CREATE INDEX crm_sales_quote_grant_recipient_lookup ON crm_sales_quote_grant_events(grant_id,json_extract(state,'$.subject'),tenant,version);
-- Read and commit share the current grant and signed subject authority.
CREATE VIEW crm_sales_buyer_authority AS
SELECT g.tenant,g.grant_id,g.quote_id,g.version,g.state,
  json_extract(g.state,'$.subject') subject,
  json_extract(g.state,'$.action') action,
  json_extract(g.state,'$.quote_version') quote_version,
  json_extract(g.state,'$.quote_revision') quote_revision,
  json_extract(g.state,'$.expires_at_unix_nanos') expires_at
FROM crm_sales_quote_grant_events g
WHERE g.action='issue' AND g.version=(SELECT MAX(n.version) FROM crm_sales_quote_grant_events n WHERE n.tenant=g.tenant AND n.grant_id=g.grant_id)
  AND (json_extract(g.state,'$.member_version')=0 OR EXISTS(
    SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject')
      AND m.active=1 AND m.version=json_extract(g.state,'$.member_version')));
-- A buyer decline is distinct from a staff review rejection. Accepted quotes
-- still use the original immutable quote event and the original Orders owner.
CREATE TABLE crm_sales_buyer_declines (
  tenant TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  quote_version INTEGER NOT NULL CHECK(quote_version>0),
  grant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  occurred_at_unix_nanos INTEGER NOT NULL CHECK(occurred_at_unix_nanos>0),
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,quote_id,revision),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,quote_id,quote_version) REFERENCES crm_sales_quote_events(tenant,quote_id,version)
);
CREATE TRIGGER crm_sales_buyer_decline_guard BEFORE INSERT ON crm_sales_buyer_declines BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_sales_buyer_authority g JOIN crm_sales_quote_heads q ON q.tenant=g.tenant AND q.quote_id=g.quote_id
    WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.grant_id AND g.quote_id=NEW.quote_id
      AND g.quote_version=NEW.quote_version AND g.quote_revision=NEW.revision
      AND g.subject=NEW.actor AND g.action='accept_quote'
      AND NEW.actor<>json_extract(g.state,'$.issued_by') AND NEW.actor<>q.author
      AND g.expires_at>MAX(NEW.occurred_at_unix_nanos,CAST(strftime('%s','now') AS INTEGER)*1000000000)
      AND q.expires_at_unix_nanos>MAX(NEW.occurred_at_unix_nanos,CAST(strftime('%s','now') AS INTEGER)*1000000000)
      AND q.status='approved' AND q.version=g.quote_version AND q.revision=g.quote_revision)
    OR EXISTS(SELECT 1 FROM crm_sales_quote_events e WHERE e.tenant=NEW.tenant AND e.idem_key=NEW.idem_key)
    THEN RAISE(ABORT,'SALES_BUYER_DECISION_CONFLICT') END;
END;
CREATE TRIGGER crm_sales_buyer_decline_immutable_update BEFORE UPDATE ON crm_sales_buyer_declines BEGIN
  SELECT RAISE(ABORT,'SALES_BUYER_DECISION_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_buyer_decline_immutable_delete BEFORE DELETE ON crm_sales_buyer_declines BEGIN
  SELECT RAISE(ABORT,'SALES_BUYER_DECISION_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_buyer_decline_audit AFTER INSERT ON crm_sales_buyer_declines BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.quote.buyer_decline',NEW.quote_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_buyer_accept_guard BEFORE INSERT ON crm_sales_quote_events
WHEN NEW.action='accept' BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_sales_buyer_declines d WHERE d.tenant=NEW.tenant
    AND ((d.quote_id=NEW.quote_id AND d.revision=NEW.revision) OR d.idem_key=NEW.idem_key))
    THEN RAISE(ABORT,'SALES_BUYER_DECISION_CONFLICT') END;
  SELECT CASE WHEN json_extract(NEW.acceptance_evidence,'$.source')='scoped_buyer' AND NOT EXISTS(
    SELECT 1 FROM crm_sales_buyer_authority g WHERE g.tenant=NEW.tenant
      AND g.grant_id=json_extract(NEW.acceptance_evidence,'$.evidence_ref')
      AND g.quote_id=NEW.quote_id AND g.quote_revision=NEW.revision AND g.quote_version=NEW.version-1
      AND g.action='accept_quote' AND g.subject=NEW.actor AND NEW.actor<>NEW.author
      AND NEW.actor<>json_extract(g.state,'$.issued_by')
      AND g.expires_at>MAX(NEW.occurred_at_unix_nanos,CAST(strftime('%s','now') AS INTEGER)*1000000000))
    THEN RAISE(ABORT,'SALES_BUYER_GRANT_DENIED') END;
END;
