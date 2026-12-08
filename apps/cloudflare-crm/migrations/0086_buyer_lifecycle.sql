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
    OR (json_extract(NEW.state,'$.member_version')=0 AND EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant
       AND m.email=json_extract(NEW.state,'$.subject') AND m.active=1))
    OR (json_extract(NEW.state,'$.action')='accept_quote' AND json_extract(NEW.state,'$.member_version')<>0)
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
  AND ((json_extract(g.state,'$.member_version')=0 AND NOT EXISTS(
    SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject') AND m.active=1))
    OR (json_extract(g.state,'$.member_version')>0 AND EXISTS(
    SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject')
      AND m.active=1 AND m.version=json_extract(g.state,'$.member_version'))));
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

-- Documents retain the original issued bytes in crm_document_events. Policies
-- and deliveries are separate versioned authorization/evidence, never file copies.
CREATE TABLE crm_document_artifact_policy_events (
  tenant TEXT NOT NULL,
  document_id TEXT NOT NULL,
  document_version INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,document_id,version),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,document_id,document_version) REFERENCES crm_document_events(tenant,document_id,version)
);
CREATE VIEW crm_document_artifact_policy_heads AS SELECT e.* FROM crm_document_artifact_policy_events e
WHERE NOT EXISTS(SELECT 1 FROM crm_document_artifact_policy_events n WHERE n.tenant=e.tenant AND n.document_id=e.document_id AND n.version>e.version);
CREATE TRIGGER crm_document_artifact_policy_guard BEFORE INSERT ON crm_document_artifact_policy_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_document_artifact_policy_events p WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id),1)
    OR json_extract(NEW.state,'$.document_id') IS NOT NEW.document_id
    OR json_extract(NEW.state,'$.document_version') IS NOT NEW.document_version
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    OR NOT EXISTS(SELECT 1 FROM crm_document_events d WHERE d.tenant=NEW.tenant AND d.document_id=NEW.document_id AND d.version=NEW.document_version AND d.status='issued' AND json_type(d.state,'$.issued_html')='text')
    OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id AND (
       p.document_version<>NEW.document_version OR json_extract(p.state,'$.artifact_sha256') IS NOT json_extract(NEW.state,'$.artifact_sha256')
       OR (json_extract(p.state,'$.legal_hold')=1 AND json_extract(NEW.state,'$.legal_hold')=1
           AND COALESCE(json_extract(NEW.state,'$.retain_until_ms'),9223372036854775807)<COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807))))
    THEN RAISE(ABORT,'DOCUMENT_ARTIFACT_POLICY_CONFLICT') END;
END;
CREATE TRIGGER crm_document_artifact_policy_no_update BEFORE UPDATE ON crm_document_artifact_policy_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_ARTIFACT_POLICY_IMMUTABLE'); END;
CREATE TRIGGER crm_document_artifact_policy_no_delete BEFORE DELETE ON crm_document_artifact_policy_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_ARTIFACT_POLICY_IMMUTABLE'); END;
CREATE TRIGGER crm_document_artifact_policy_audit AFTER INSERT ON crm_document_artifact_policy_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'documents.artifact_policy.set',NEW.document_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TABLE crm_document_delivery_events (
  tenant TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  document_version INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  action TEXT NOT NULL CHECK(action IN ('request','revoke','observe','cancel','expire')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,delivery_id,version),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,document_id,document_version) REFERENCES crm_document_events(tenant,document_id,version)
);
CREATE UNIQUE INDEX crm_document_signature_source_event ON crm_document_delivery_events(tenant,json_extract(state,'$.observation.origin'),json_extract(state,'$.observation.event_reference')) WHERE action='observe';
CREATE INDEX crm_document_delivery_scope ON crm_document_delivery_events(delivery_id,json_extract(state,'$.recipient'),tenant,version);
CREATE INDEX crm_document_delivery_list ON crm_document_delivery_events(tenant,document_id,delivery_id,version);
CREATE VIEW crm_document_delivery_heads AS SELECT e.* FROM crm_document_delivery_events e
WHERE NOT EXISTS(SELECT 1 FROM crm_document_delivery_events n WHERE n.tenant=e.tenant AND n.delivery_id=e.delivery_id AND n.version>e.version);
CREATE TRIGGER crm_document_delivery_guard BEFORE INSERT ON crm_document_delivery_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_document_delivery_events e WHERE e.tenant=NEW.tenant AND e.delivery_id=NEW.delivery_id),1)
    OR json_extract(NEW.state,'$.id') IS NOT NEW.delivery_id
    OR json_extract(NEW.state,'$.document_id') IS NOT NEW.document_id
    OR json_extract(NEW.state,'$.document_version') IS NOT NEW.document_version
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
    OR (NEW.version=1 AND (NEW.action<>'request' OR NOT EXISTS(SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.document_id=NEW.document_id AND d.version=NEW.document_version AND d.status='issued')
      OR json_extract(NEW.state,'$.signature_state') NOT IN ('not_requested','requested')
      OR json_extract(NEW.state,'$.revoked')<>0
      OR json_type(NEW.state,'$.observation') IS NOT 'null'
      OR json_extract(NEW.state,'$.expires_at_ms')<=unixepoch('now')*1000
      OR EXISTS(SELECT 1 FROM crm_document_artifact_policy_heads p WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id
        AND (json_extract(p.state,'$.quarantined')=1 OR COALESCE(json_extract(p.state,'$.retain_until_ms'),9223372036854775807)<=unixepoch('now')*1000))))
    OR (NEW.version>1 AND NOT EXISTS(SELECT 1 FROM crm_document_delivery_heads p WHERE p.tenant=NEW.tenant AND p.delivery_id=NEW.delivery_id AND p.version=NEW.version-1
      AND p.document_id=NEW.document_id AND p.document_version=NEW.document_version
      AND json_remove(p.state,'$.version','$.revoked','$.signature_state','$.observation')=json_remove(NEW.state,'$.version','$.revoked','$.signature_state','$.observation')
      AND ((NEW.action='revoke' AND json_extract(p.state,'$.revoked')=0 AND json_extract(NEW.state,'$.revoked')=1
         AND json_extract(p.state,'$.signature_state') IS json_extract(NEW.state,'$.signature_state') AND json_extract(p.state,'$.observation') IS json_extract(NEW.state,'$.observation'))
      OR (NEW.action IN ('observe','cancel','expire') AND json_extract(p.state,'$.signature_state') IN ('requested','pending','unknown') AND json_extract(p.state,'$.revoked') IS json_extract(NEW.state,'$.revoked')
         AND ((NEW.action='observe' AND json_extract(NEW.state,'$.observation.signer') IS json_extract(NEW.state,'$.recipient')
           AND json_extract(NEW.state,'$.observation.artifact_sha256') IS json_extract(NEW.state,'$.artifact_sha256')
           AND json_extract(NEW.state,'$.observation.state') IS json_extract(NEW.state,'$.signature_state')
           AND json_extract(NEW.state,'$.observation.sequence')>COALESCE(json_extract(p.state,'$.observation.sequence'),0)
           AND (json_type(p.state,'$.observation')='null' OR (json_extract(p.state,'$.observation.origin') IS json_extract(NEW.state,'$.observation.origin') AND json_extract(p.state,'$.observation.envelope_reference') IS json_extract(NEW.state,'$.observation.envelope_reference'))))
           OR (NEW.action='cancel' AND json_extract(NEW.state,'$.signature_state')='cancelled' AND json_extract(p.state,'$.observation') IS json_extract(NEW.state,'$.observation'))
           OR (NEW.action='expire' AND json_extract(NEW.state,'$.signature_state')='expired' AND json_extract(p.state,'$.observation') IS json_extract(NEW.state,'$.observation') AND json_extract(NEW.state,'$.expires_at_ms')<=unixepoch('now')*1000))))))
    THEN RAISE(ABORT,'DOCUMENT_DELIVERY_CONFLICT') END;
END;
CREATE TRIGGER crm_document_delivery_no_update BEFORE UPDATE ON crm_document_delivery_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_DELIVERY_IMMUTABLE'); END;
CREATE TRIGGER crm_document_delivery_no_delete BEFORE DELETE ON crm_document_delivery_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_DELIVERY_IMMUTABLE'); END;
CREATE TRIGGER crm_document_delivery_audit AFTER INSERT ON crm_document_delivery_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'documents.delivery.'||NEW.action,NEW.delivery_id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Extend the existing Sales partner grant contract for an externally authenticated
-- partner. No membership, tenant, or second auth system is created. The grant remains
-- exact to the deal/account/contribution/subject/version and is checked at use.
DROP TRIGGER crm_sales_partner_grant_guard;
CREATE TRIGGER crm_sales_partner_grant_guard BEFORE INSERT ON crm_sales_partner_grant_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_partner_grant_events WHERE tenant=NEW.tenant AND grant_id=NEW.grant_id),1)
    OR json_extract(NEW.state,'$.tenant') IS NOT NEW.tenant
    OR json_extract(NEW.state,'$.grant_id') IS NOT NEW.grant_id
    OR json_extract(NEW.state,'$.scope.deal_id') IS NOT NEW.deal_id
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    THEN RAISE(ABORT,'SALES_PARTNER_GRANT_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.version=1 AND (
    NEW.action<>'issue'
    OR json_extract(NEW.state,'$.issued_by') IS NOT NEW.actor
    OR json_type(NEW.state,'$.issued_at') IS NOT 'integer'
    OR json_type(NEW.state,'$.scope.expires_at') IS NOT 'integer'
    OR json_extract(NEW.state,'$.scope.expires_at')<=json_extract(NEW.state,'$.issued_at')
    OR json_extract(NEW.state,'$.revoked_at') IS NOT NULL
    OR json_extract(NEW.state,'$.revoked_by') IS NOT NULL
    OR COALESCE(json_extract(NEW.state,'$.scope.contribution'),'') NOT IN ('source','influence')
    OR json_type(NEW.state,'$.scope.member_version') IS NOT 'integer'
    OR instr(COALESCE(json_extract(NEW.state,'$.scope.subject'),''),'@')<=1
    OR json_extract(NEW.state,'$.scope.subject')<>lower(json_extract(NEW.state,'$.scope.subject'))
    OR json_extract(NEW.state,'$.scope.subject') LIKE '% %'
    OR NOT EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=NEW.tenant AND d.id=NEW.deal_id
       AND d.version=json_extract(NEW.state,'$.scope.deal_version') AND json_extract(d.state,'$.status')='open')
    OR NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=json_extract(NEW.state,'$.scope.partner_account_id')
       AND a.version=json_extract(NEW.state,'$.scope.partner_account_version') AND json_extract(a.state,'$.status')='active')
    OR (COALESCE(json_extract(NEW.state,'$.scope.external_recipient'),0)=1 AND (
       json_extract(NEW.state,'$.scope.member_version')<>0
       OR EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant AND m.email=json_extract(NEW.state,'$.scope.subject') AND m.active=1)))
    OR (COALESCE(json_extract(NEW.state,'$.scope.external_recipient'),0)=0 AND NOT EXISTS(
       SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant AND m.email=json_extract(NEW.state,'$.scope.subject')
         AND m.active=1 AND m.email NOT LIKE 'service:%' AND m.version=json_extract(NEW.state,'$.scope.member_version')))
  ) THEN RAISE(ABORT,'SALES_PARTNER_GRANT_AUTHORITY_CHANGED') END;
  SELECT CASE WHEN NEW.version=2 AND (NEW.action<>'revoke'
    OR json_extract(NEW.state,'$.revoked_by') IS NOT NEW.actor
    OR json_type(NEW.state,'$.revoked_at') IS NOT 'integer'
    OR NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events p WHERE p.tenant=NEW.tenant AND p.grant_id=NEW.grant_id AND p.version=1
      AND json_extract(NEW.state,'$.revoked_at')>=json_extract(p.state,'$.issued_at')
      AND json_remove(p.state,'$.version','$.revoked_at','$.revoked_by')=json_remove(NEW.state,'$.version','$.revoked_at','$.revoked_by')))
    THEN RAISE(ABORT,'SALES_PARTNER_GRANT_TRANSITION_INVALID') END;
END;

DROP TRIGGER crm_sales_partner_grant_use_guard;
CREATE TRIGGER crm_sales_partner_grant_use_guard BEFORE INSERT ON crm_sales_partner_registration_events
WHEN NEW.action='register' AND json_type(NEW.state,'$.input.grant') IS NOT NULL BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events g
    WHERE g.tenant=NEW.tenant AND g.deal_id=NEW.deal_id
      AND g.grant_id=json_extract(NEW.state,'$.input.grant.grant_id')
      AND g.version=json_extract(NEW.state,'$.input.grant.version')
      AND g.action='issue' AND g.version=(SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=g.tenant AND grant_id=g.grant_id)
      AND json_extract(g.state,'$.scope.deal_version')=json_extract(NEW.state,'$.deal_version')
      AND json_extract(g.state,'$.scope.partner_account_id')=NEW.partner_account_id
      AND json_extract(g.state,'$.scope.partner_account_version')=json_extract(NEW.state,'$.partner_account_version')
      AND json_extract(g.state,'$.scope.contribution')=json_extract(NEW.state,'$.input.contribution')
      AND json_extract(g.state,'$.scope.subject')=NEW.actor
      AND json_extract(g.state,'$.scope.expires_at')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
      AND (
        (COALESCE(json_extract(g.state,'$.scope.external_recipient'),0)=1
          AND json_extract(g.state,'$.scope.member_version')=0
          AND NOT EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=NEW.actor AND m.active=1))
        OR
        (COALESCE(json_extract(g.state,'$.scope.external_recipient'),0)=0
          AND EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=NEW.actor AND m.active=1
            AND json_extract(g.state,'$.scope.member_version')=m.version))
      )
  ) THEN RAISE(ABORT,'SALES_PARTNER_GRANT_DENIED') END;
END;
