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

-- Orders-owned internal intentions, distinct from settlement facts.
CREATE TABLE crm_order_return_intent_events (
  tenant TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version IN (1,2)),
  action TEXT NOT NULL CHECK(action IN ('request','cancel')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,intent_id,version),
  UNIQUE(tenant,idempotency_key),
  FOREIGN KEY(tenant,order_id) REFERENCES crm_order_records(tenant,order_id)
);
CREATE INDEX crm_order_return_intent_list ON crm_order_return_intent_events(tenant,order_id,intent_id,version);
-- Live projections over the existing immutable Orders evidence. No second
-- ledger or duplicated balance; only the newest non-void fact contributes.
CREATE VIEW crm_order_refund_evidence_heads AS
SELECT e.tenant,e.order_id,e.source,e.source_reference,
  json_extract(e.event,'$.fact.return_intent_id') AS intent_id,
  json_extract(e.event,'$.fact.amount_minor') AS amount_minor
FROM crm_order_settlement_events e
WHERE e.action<>'void' AND json_extract(e.event,'$.fact.direction')='refund'
  AND json_type(e.event,'$.fact.return_intent_id')='text'
  AND NOT EXISTS(SELECT 1 FROM crm_order_settlement_events n
    WHERE n.tenant=e.tenant AND n.order_id=e.order_id AND n.source=e.source
      AND n.source_reference=e.source_reference AND n.version>e.version);
CREATE VIEW crm_order_return_intent_heads AS
SELECT i.tenant,i.intent_id,i.order_id,i.version,i.action,i.state,
  COALESCE((SELECT SUM(e.amount_minor) FROM crm_order_refund_evidence_heads e
    WHERE e.tenant=i.tenant AND e.order_id=i.order_id AND e.intent_id=i.intent_id),0) AS reconciled_minor
FROM crm_order_return_intent_events i
WHERE NOT EXISTS(SELECT 1 FROM crm_order_return_intent_events n
  WHERE n.tenant=i.tenant AND n.intent_id=i.intent_id AND n.version>i.version);
CREATE VIEW crm_order_return_capacity AS
SELECT o.tenant,o.order_id,o.version,
  MAX(0,CAST(json_extract(o.quote_snapshot,'$.quote.calculation.net_minor') AS INTEGER)-COALESCE(
    (SELECT json_extract(s.state,'$.refunded_minor') FROM crm_order_settlement_events s
     WHERE s.tenant=o.tenant AND s.order_id=o.order_id ORDER BY s.version DESC LIMIT 1),0))
    -COALESCE((SELECT SUM(json_extract(i.state,'$.request.amount_minor')-i.reconciled_minor)
      FROM crm_order_return_intent_heads i WHERE i.tenant=o.tenant AND i.order_id=o.order_id
      AND i.action='request' AND json_extract(i.state,'$.request.kind')='refund'),0) AS refund_available_minor,
  CAST(json_extract(o.quote_snapshot,'$.quote.calculation.net_minor') AS INTEGER)
    -COALESCE((SELECT SUM(json_extract(i.state,'$.request.amount_minor'))
      FROM crm_order_return_intent_heads i WHERE i.tenant=o.tenant AND i.order_id=o.order_id
      AND i.action='request' AND json_extract(i.state,'$.request.kind')='return'),0) AS return_available_minor
FROM crm_order_records o;
CREATE TRIGGER crm_order_refund_evidence_link_guard BEFORE INSERT ON crm_order_settlement_events BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_order_settlement_events p
    WHERE p.tenant=NEW.tenant AND p.order_id=NEW.order_id AND p.source=NEW.source
      AND p.source_reference=NEW.source_reference
      AND json_type(p.event,'$.fact.return_intent_id')='text'
      AND json_extract(p.event,'$.fact.return_intent_id') IS NOT json_extract(NEW.event,'$.fact.return_intent_id'))
    THEN RAISE(ABORT,'ORDERS_RETURN_EVIDENCE_LINK_IMMUTABLE') END;
  SELECT CASE WHEN json_type(NEW.event,'$.fact.return_intent_id') IS NOT NULL AND (
    json_type(NEW.event,'$.fact.return_intent_id') IS NOT 'text'
    OR json_extract(NEW.event,'$.fact.direction') IS NOT 'refund'
    OR (NEW.action<>'void' AND NOT EXISTS(SELECT 1 FROM crm_order_return_intent_heads i
      WHERE i.tenant=NEW.tenant AND i.order_id=NEW.order_id
        AND i.intent_id=json_extract(NEW.event,'$.fact.return_intent_id') AND i.action='request'
        AND json_extract(i.state,'$.request.kind')='refund'
        AND json_extract(i.state,'$.request.currency_code')=json_extract(NEW.event,'$.fact.currency_code')
        AND json_type(NEW.event,'$.fact.amount_minor')='integer'
        AND json_extract(NEW.event,'$.fact.amount_minor')>0
        AND json_extract(NEW.event,'$.fact.amount_minor')<=json_extract(i.state,'$.request.amount_minor')
          -(i.reconciled_minor-COALESCE((SELECT p.amount_minor FROM crm_order_refund_evidence_heads p
            WHERE p.tenant=NEW.tenant AND p.order_id=NEW.order_id AND p.source=NEW.source
            AND p.source_reference=NEW.source_reference AND p.intent_id=i.intent_id),0)))))
    THEN RAISE(ABORT,'ORDERS_RETURN_EVIDENCE_LINK_CONFLICT') END;
END;
CREATE TRIGGER crm_order_return_intent_guard BEFORE INSERT ON crm_order_return_intent_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_order_return_intent_events WHERE tenant=NEW.tenant AND intent_id=NEW.intent_id),1)
    OR json_extract(NEW.state,'$.intent_id') IS NOT NEW.intent_id
    OR json_extract(NEW.state,'$.order_id') IS NOT NEW.order_id
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    THEN RAISE(ABORT,'ORDERS_RETURN_INTENT_VERSION_CONFLICT') END;
  SELECT CASE WHEN NEW.version=1 AND (
    NEW.action<>'request'
    OR json_extract(NEW.state,'$.requested_by') IS NOT NEW.actor
    OR json_extract(NEW.state,'$.cancelled_at') IS NOT NULL
    OR json_extract(NEW.state,'$.cancelled_by') IS NOT NULL
    OR json_extract(NEW.state,'$.cancellation_reason') IS NOT NULL
    OR COALESCE(json_extract(NEW.state,'$.request.kind'),'') NOT IN ('return','refund')
    OR json_type(NEW.state,'$.request.amount_minor') IS NOT 'integer'
    OR json_extract(NEW.state,'$.request.amount_minor')<=0
    OR NOT EXISTS(SELECT 1 FROM crm_order_records o WHERE o.tenant=NEW.tenant AND o.order_id=NEW.order_id
      AND o.version=json_extract(NEW.state,'$.order_version')
      AND (json_extract(NEW.state,'$.request.kind')='refund' OR o.status='fulfilled')
      AND json_extract(o.quote_snapshot,'$.quote.calculation.currency_code')=json_extract(NEW.state,'$.request.currency_code')
      AND EXISTS(SELECT 1 FROM crm_order_return_capacity c WHERE c.tenant=o.tenant AND c.order_id=o.order_id
        AND json_extract(NEW.state,'$.request.amount_minor')<=CASE WHEN json_extract(NEW.state,'$.request.kind')='refund'
          THEN c.refund_available_minor ELSE c.return_available_minor END))
  ) THEN RAISE(ABORT,'ORDERS_RETURN_INTENT_INVALID') END;
  SELECT CASE WHEN NEW.version=2 AND (
    NEW.action<>'cancel'
    OR json_extract(NEW.state,'$.cancelled_by') IS NOT NEW.actor
    OR json_type(NEW.state,'$.cancelled_at') IS NOT 'integer'
    OR EXISTS(SELECT 1 FROM crm_order_return_intent_heads i WHERE i.tenant=NEW.tenant
      AND i.intent_id=NEW.intent_id AND i.reconciled_minor>0)
    OR COALESCE(length(trim(json_extract(NEW.state,'$.cancellation_reason'))),0)=0
    OR NOT EXISTS(SELECT 1 FROM crm_order_return_intent_events p WHERE p.tenant=NEW.tenant AND p.intent_id=NEW.intent_id AND p.order_id=NEW.order_id AND p.version=1
      AND json_extract(NEW.state,'$.cancelled_at')>=json_extract(p.state,'$.requested_at')
      AND json_remove(p.state,'$.version','$.cancelled_by','$.cancelled_at','$.cancellation_reason')=
          json_remove(NEW.state,'$.version','$.cancelled_by','$.cancelled_at','$.cancellation_reason'))
  ) THEN RAISE(ABORT,'ORDERS_RETURN_INTENT_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_order_return_intent_immutable_update BEFORE UPDATE ON crm_order_return_intent_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_RETURN_INTENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_return_intent_immutable_delete BEFORE DELETE ON crm_order_return_intent_events BEGIN
  SELECT RAISE(ABORT,'ORDERS_RETURN_INTENT_IMMUTABLE');
END;
CREATE TRIGGER crm_order_return_intent_audit AFTER INSERT ON crm_order_return_intent_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'orders.return_intent.'||NEW.action,NEW.intent_id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Sales-owned claims and explicit decisions. Account and Deal remain unchanged.
CREATE TABLE crm_sales_partner_registration_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  registration_id TEXT NOT NULL,
  deal_id TEXT NOT NULL,
  partner_account_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version IN (1,2)),
  action TEXT NOT NULL CHECK(action IN ('register','accept','reject')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,registration_id,version),
  UNIQUE(tenant,idempotency_key),
  FOREIGN KEY(tenant,deal_id) REFERENCES crm_sales_deal_records(tenant,id),
  FOREIGN KEY(tenant,partner_account_id) REFERENCES crm_account_records(tenant,id)
);
CREATE INDEX crm_sales_partner_registration_list ON crm_sales_partner_registration_events(tenant,deal_id,registration_id,version);
CREATE UNIQUE INDEX crm_sales_partner_one_source ON crm_sales_partner_registration_events(tenant,deal_id)
  WHERE action='accept' AND json_extract(state,'$.input.contribution')='source';
CREATE UNIQUE INDEX crm_sales_partner_unique_claim ON crm_sales_partner_registration_events(tenant,deal_id,partner_account_id,json_extract(state,'$.input.contribution'))
  WHERE action='register';
CREATE TRIGGER crm_sales_partner_registration_guard BEFORE INSERT ON crm_sales_partner_registration_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_partner_registration_events WHERE tenant=NEW.tenant AND registration_id=NEW.registration_id),1)
    OR json_extract(NEW.state,'$.registration_id') IS NOT NEW.registration_id
    OR json_extract(NEW.state,'$.deal_id') IS NOT NEW.deal_id
    OR json_extract(NEW.state,'$.input.partner_account_id') IS NOT NEW.partner_account_id
    OR json_extract(NEW.state,'$.version') IS NOT NEW.version
    OR COALESCE(json_extract(NEW.state,'$.input.contribution'),'') NOT IN ('source','influence')
    OR COALESCE(length(trim(json_extract(NEW.state,'$.input.source_reference'))),0)=0
    THEN RAISE(ABORT,'SALES_PARTNER_REGISTRATION_INVALID') END;
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=NEW.tenant AND d.id=NEW.deal_id
    AND d.version=CASE WHEN NEW.version=1 THEN json_extract(NEW.state,'$.deal_version') ELSE json_extract(NEW.state,'$.decision.deal_version') END
    AND json_extract(d.state,'$.status')='open')
    OR NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.partner_account_id
    AND a.version=CASE WHEN NEW.version=1 THEN json_extract(NEW.state,'$.partner_account_version') ELSE json_extract(NEW.state,'$.decision.partner_account_version') END
    AND json_extract(a.state,'$.status')='active')
    THEN RAISE(ABORT,'SALES_PARTNER_AUTHORITY_CHANGED') END;
  SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'register'
    OR json_extract(NEW.state,'$.registered_by') IS NOT NEW.actor
    OR json_extract(NEW.state,'$.decision') IS NOT NULL
    OR json_type(NEW.state,'$.registered_at') IS NOT 'integer'
    OR json_extract(NEW.state,'$.registered_at')<=0)
    THEN RAISE(ABORT,'SALES_PARTNER_INITIAL_INVALID') END;
  SELECT CASE WHEN NEW.version=2 AND (NEW.action NOT IN ('accept','reject')
    OR json_extract(NEW.state,'$.decision.outcome') IS NOT NEW.action
    OR json_extract(NEW.state,'$.decision.actor') IS NOT NEW.actor
    OR COALESCE(length(trim(json_extract(NEW.state,'$.decision.reason'))),0)=0
    OR NOT EXISTS(SELECT 1 FROM crm_sales_partner_registration_events p WHERE p.tenant=NEW.tenant AND p.registration_id=NEW.registration_id AND p.version=1
      AND json_extract(NEW.state,'$.decision.at_unix_nanos')>=json_extract(p.state,'$.registered_at')
      AND json_remove(p.state,'$.version','$.decision','$.decision_program_version')=json_remove(NEW.state,'$.version','$.decision','$.decision_program_version')))
    THEN RAISE(ABORT,'SALES_PARTNER_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_sales_partner_registration_immutable_update BEFORE UPDATE ON crm_sales_partner_registration_events BEGIN
  SELECT RAISE(ABORT,'SALES_PARTNER_REGISTRATION_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_partner_registration_immutable_delete BEFORE DELETE ON crm_sales_partner_registration_events BEGIN
  SELECT RAISE(ABORT,'SALES_PARTNER_REGISTRATION_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_partner_registration_audit AFTER INSERT ON crm_sales_partner_registration_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.partner_registration.'||NEW.action,NEW.registration_id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Sales-owned scoped grants. Every granted registration revalidates the
-- current grant head, signed principal enrollment, deal and partner versions
-- in the same SQLite transaction as the original registration event.
CREATE TABLE crm_sales_partner_grant_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  grant_id TEXT NOT NULL,
  deal_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version IN (1,2)),
  action TEXT NOT NULL CHECK(action IN ('issue','revoke')),
  state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  PRIMARY KEY(tenant,grant_id,version),
  UNIQUE(tenant,idempotency_key),
  FOREIGN KEY(tenant,deal_id) REFERENCES crm_sales_deal_records(tenant,id)
);
CREATE INDEX crm_sales_partner_grant_list ON crm_sales_partner_grant_events(tenant,deal_id,grant_id,version);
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
    OR NOT EXISTS(SELECT 1 FROM crm_sales_deal_records d WHERE d.tenant=NEW.tenant AND d.id=NEW.deal_id
       AND d.version=json_extract(NEW.state,'$.scope.deal_version') AND json_extract(d.state,'$.status')='open')
    OR NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=json_extract(NEW.state,'$.scope.partner_account_id')
       AND a.version=json_extract(NEW.state,'$.scope.partner_account_version') AND json_extract(a.state,'$.status')='active')
    OR NOT EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=NEW.tenant AND m.email=json_extract(NEW.state,'$.scope.subject')
       AND m.active=1 AND m.email NOT LIKE 'service:%' AND m.version=json_extract(NEW.state,'$.scope.member_version'))
  ) THEN RAISE(ABORT,'SALES_PARTNER_GRANT_AUTHORITY_CHANGED') END;
  SELECT CASE WHEN NEW.version=2 AND (NEW.action<>'revoke'
    OR json_extract(NEW.state,'$.revoked_by') IS NOT NEW.actor
    OR json_type(NEW.state,'$.revoked_at') IS NOT 'integer'
    OR NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events p WHERE p.tenant=NEW.tenant AND p.grant_id=NEW.grant_id AND p.version=1
      AND json_extract(NEW.state,'$.revoked_at')>=json_extract(p.state,'$.issued_at')
      AND json_remove(p.state,'$.version','$.revoked_at','$.revoked_by')=json_remove(NEW.state,'$.version','$.revoked_at','$.revoked_by')))
    THEN RAISE(ABORT,'SALES_PARTNER_GRANT_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_sales_partner_grant_immutable_update BEFORE UPDATE ON crm_sales_partner_grant_events BEGIN
  SELECT RAISE(ABORT,'SALES_PARTNER_GRANT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_partner_grant_immutable_delete BEFORE DELETE ON crm_sales_partner_grant_events BEGIN
  SELECT RAISE(ABORT,'SALES_PARTNER_GRANT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_partner_grant_audit AFTER INSERT ON crm_sales_partner_grant_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.partner_grant.'||NEW.action,NEW.grant_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_partner_grant_use_guard BEFORE INSERT ON crm_sales_partner_registration_events
WHEN NEW.action='register' AND json_type(NEW.state,'$.input.grant') IS NOT NULL BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events g
    JOIN crm_users m ON m.tenant_id=g.tenant AND m.email=NEW.actor AND m.active=1
    WHERE g.tenant=NEW.tenant AND g.deal_id=NEW.deal_id
      AND g.grant_id=json_extract(NEW.state,'$.input.grant.grant_id')
      AND g.version=json_extract(NEW.state,'$.input.grant.version')
      AND g.action='issue' AND g.version=(SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=g.tenant AND grant_id=g.grant_id)
      AND json_extract(g.state,'$.scope.deal_version')=json_extract(NEW.state,'$.deal_version')
      AND json_extract(g.state,'$.scope.partner_account_id')=NEW.partner_account_id
      AND json_extract(g.state,'$.scope.partner_account_version')=json_extract(NEW.state,'$.partner_account_version')
      AND json_extract(g.state,'$.scope.contribution')=json_extract(NEW.state,'$.input.contribution')
      AND json_extract(g.state,'$.scope.subject')=NEW.actor
      AND json_extract(g.state,'$.scope.member_version')=m.version
      AND json_extract(g.state,'$.scope.expires_at')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
  ) THEN RAISE(ABORT,'SALES_PARTNER_GRANT_DENIED') END;
END;


-- Preserve the original single Sales event writer and its immutable history.
-- A move reason is not a close reason; do not rewrite older events.
ALTER TABLE crm_sales_pipeline_records ADD COLUMN last_migration TEXT NOT NULL DEFAULT '[]'
  CHECK(json_valid(last_migration) AND json_type(last_migration)='array');
ALTER TABLE crm_sales_deal_events ADD COLUMN close_classification TEXT
  CHECK(close_classification IS NULL OR close_classification='cancelled');
ALTER TABLE crm_sales_deal_events ADD COLUMN previous_pipeline_id TEXT;
ALTER TABLE crm_sales_deal_events ADD COLUMN previous_catalog_version INTEGER;
ALTER TABLE crm_sales_deal_events ADD COLUMN completed_exit_checklist TEXT
  CHECK(completed_exit_checklist IS NULL OR json_valid(completed_exit_checklist));
ALTER TABLE crm_sales_deal_records ADD COLUMN last_stage_checklist TEXT
  CHECK(last_stage_checklist IS NULL OR json_valid(last_stage_checklist));
CREATE TRIGGER crm_sales_stage_checklist_rank_guard
BEFORE UPDATE ON crm_sales_deal_records
WHEN NEW.version=OLD.version AND NEW.last_stage_checklist IS NOT OLD.last_stage_checklist
BEGIN
  SELECT RAISE(ABORT,'SALES_STAGE_CHECKLIST_VERSION_REQUIRED');
END;
DROP TRIGGER crm_sales_deal_changed_event;
CREATE TRIGGER crm_sales_deal_changed_event
AFTER UPDATE ON crm_sales_deal_records WHEN NEW.version>OLD.version BEGIN
 INSERT INTO crm_sales_deal_events(
   tenant,deal_id,deal_version,action,pipeline_id,previous_stage_id,
   stage_id,previous_stage_ordinal,stage_ordinal,previous_status,status,
   reason_code,actor,request_id,occurred_at_unix_nanos,catalog_version,commercial_close_fact,opportunity_team_after,
   previous_pipeline_id,previous_catalog_version,completed_exit_checklist,close_classification
 ) VALUES(
   NEW.tenant,NEW.id,NEW.version,
   CASE
     WHEN json_extract(OLD.state,'$.status')='open'
      AND json_extract(NEW.state,'$.status') IN ('won','lost') THEN 'closed'
     WHEN json_extract(OLD.state,'$.status') IN ('won','lost')
      AND json_extract(NEW.state,'$.status')='open' THEN 'reopened'
     WHEN NEW.last_action='sales_deals.advance' THEN 'moved'
     ELSE 'updated'
   END,
   json_extract(NEW.state,'$.stage.pipeline_id'),
   json_extract(OLD.state,'$.stage.stage_id'),
   json_extract(NEW.state,'$.stage.stage_id'),
   json_extract(OLD.state,'$.stage.ordinal'),
   json_extract(NEW.state,'$.stage.ordinal'),
   json_extract(OLD.state,'$.status'),
   json_extract(NEW.state,'$.status'),
   CASE
     WHEN json_extract(OLD.state,'$.status')='open'
      AND json_extract(NEW.state,'$.status') IN ('won','lost')
      THEN json_extract(NEW.state,'$.close_outcome.reason_code')
     WHEN json_extract(OLD.state,'$.status') IN ('won','lost')
      AND json_extract(NEW.state,'$.status')='open'
      THEN NEW.last_reason_code
     WHEN NEW.last_action='sales_deals.advance' THEN NEW.last_reason_code
     ELSE NULL END,
   NEW.actor,NEW.request_id,
   json_extract(NEW.state,'$.updated_at_unix_nanos'),
   (SELECT version FROM crm_sales_pipeline_records p
      WHERE p.tenant=NEW.tenant AND p.id=json_extract(NEW.state,'$.stage.pipeline_id')),
   CASE
     WHEN json_extract(OLD.state,'$.status')='open'
      AND json_extract(NEW.state,'$.status') IN ('won','lost')
      THEN json_extract(NEW.state,'$.close_outcome.commercial_fact')
     WHEN json_extract(OLD.state,'$.status') IN ('won','lost')
      AND json_extract(NEW.state,'$.status')='open'
      THEN json_extract(OLD.state,'$.close_outcome.commercial_fact')
     ELSE NULL END,
   CASE WHEN COALESCE(json_extract(OLD.state,'$.opportunity_team'),'[]')<>COALESCE(json_extract(NEW.state,'$.opportunity_team'),'[]')
     THEN COALESCE(json_extract(NEW.state,'$.opportunity_team'),'[]') ELSE NULL END,
   json_extract(OLD.state,'$.stage.pipeline_id'),
   (SELECT version - CASE WHEN p.request_id=NEW.request_id AND EXISTS (
       SELECT 1 FROM json_each(p.last_migration) m
       WHERE json_extract(m.value,'$.deal_id')=NEW.id
         AND json_extract(m.value,'$.expected_version')=OLD.version
         AND json_extract(m.value,'$.receipt_key')=NEW.idem_key
     ) THEN 1 ELSE 0 END FROM crm_sales_pipeline_records p
      WHERE p.tenant=OLD.tenant AND p.id=json_extract(OLD.state,'$.stage.pipeline_id')),
   CASE WHEN NEW.last_action='sales_deals.advance' THEN NEW.last_stage_checklist ELSE NULL END,
   CASE
     WHEN json_extract(OLD.state,'$.status')='open' AND json_extract(NEW.state,'$.status')='lost'
       THEN json_extract(NEW.state,'$.close_outcome.classification')
     WHEN json_extract(OLD.state,'$.status')='lost' AND json_extract(NEW.state,'$.status')='open'
       THEN json_extract(OLD.state,'$.close_outcome.classification')
     ELSE NULL END
 );
END;

-- A version alone does not prove that the expected transition committed.
-- If a competing Deal update won the same next version, abort the whole
-- linked D1 batch, including any newly staged follow-up task.
DROP TRIGGER crm_sales_link_source_version;
CREATE TRIGGER crm_sales_link_source_version
BEFORE INSERT ON crm_sales_link_delivery_records BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_sales_deal_records d
    JOIN crm_sales_deal_events e
      ON e.tenant=d.tenant AND e.deal_id=d.id AND e.deal_version=d.version
    JOIN crm_sales_deal_receipts r
      ON r.tenant=d.tenant AND r.key=d.idem_key AND r.digest=d.idem_digest
    WHERE r.original_request_id=NEW.request_id AND d.tenant=NEW.tenant AND d.id=NEW.deal_id AND d.version=NEW.deal_version
      AND d.request_id=NEW.request_id AND d.actor=NEW.actor
      AND e.request_id=NEW.request_id AND e.actor=NEW.actor
      AND e.action IN ('moved','closed')
  ) THEN RAISE(ABORT,'SALES_LINK_SOURCE_COMMIT_MISMATCH') END;
END;


-- Explicit structural remapping belongs to the original catalog transaction.
-- The Rust owner prepares exact per-Deal projections; SQL checks their full
-- coverage and old versions, then applies them before the ordinary rank rebase.
DROP TRIGGER crm_sales_pipeline_references_guard;
CREATE TRIGGER crm_sales_pipeline_references_guard
BEFORE UPDATE ON crm_sales_pipeline_records BEGIN
 SELECT CASE WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.last_migration) m
  WHERE NOT EXISTS (
    SELECT 1 FROM crm_sales_deal_records d
    JOIN json_each(NEW.state,'$.stages') s
    WHERE d.tenant=NEW.tenant AND d.id=json_extract(m.value,'$.deal_id')
      AND d.version=json_extract(m.value,'$.expected_version')
      AND json_extract(d.state,'$.status')='open'
      AND json_extract(d.state,'$.stage.pipeline_id')=NEW.id
      AND json_extract(d.state,'$.stage.stage_id')=json_extract(m.value,'$.source_stage_id')
      AND json_extract(NEW.state,'$.archived')=0
      AND json_extract(s.value,'$.stage_id')=json_extract(m.value,'$.target_stage_id')
      AND json_extract(s.value,'$.ordinal')=json_extract(m.value,'$.target_ordinal')
      AND json_extract(s.value,'$.archived')=0
      AND NOT EXISTS (SELECT 1 FROM json_each(NEW.state,'$.stages') source
        WHERE json_extract(source.value,'$.stage_id')=json_extract(m.value,'$.source_stage_id')
        AND json_extract(source.value,'$.archived')=0)
  )
 ) OR (SELECT COUNT(*) FROM json_each(NEW.last_migration)) <>
      (SELECT COUNT(DISTINCT json_extract(value,'$.deal_id')) FROM json_each(NEW.last_migration))
 THEN RAISE(ABORT,'SALES_PIPELINE_MIGRATION_STALE') END;
 SELECT CASE WHEN EXISTS (
  SELECT 1 FROM crm_sales_deal_records d
  WHERE d.tenant=NEW.tenant AND json_extract(d.state,'$.stage.pipeline_id')=NEW.id
    AND ((json_extract(NEW.state,'$.archived')=1 AND json_extract(d.state,'$.status')='open')
      OR NOT EXISTS (
        SELECT 1 FROM json_each(NEW.state,'$.stages') s
        WHERE json_extract(s.value,'$.stage_id')=json_extract(d.state,'$.stage.stage_id')
          AND (json_extract(d.state,'$.status')!='open' OR json_extract(s.value,'$.archived')=0)
      ))
    AND NOT (json_extract(d.state,'$.status')='open' AND EXISTS (
      SELECT 1 FROM json_each(NEW.last_migration) m
      WHERE json_extract(m.value,'$.deal_id')=d.id
        AND json_extract(m.value,'$.expected_version')=d.version
    ))
 ) THEN RAISE(ABORT,'SALES_PIPELINE_REFERENCED_STAGE_CHANGED') END;
END;

DROP TRIGGER crm_sales_pipeline_rebase_deal_ranks;
CREATE TRIGGER crm_sales_pipeline_rebase_deal_ranks
AFTER UPDATE OF state ON crm_sales_pipeline_records BEGIN
 UPDATE crm_sales_deal_records
 SET state=json_set(crm_sales_deal_records.state,
     '$.stage.stage_id',json_extract(m.value,'$.target_stage_id'),
     '$.stage.ordinal',json_extract(m.value,'$.target_ordinal'),
     '$.probability_basis_points',json_extract(m.value,'$.probability_basis_points'),
     '$.updated_at_unix_nanos',json_extract(m.value,'$.occurred_at_unix_nanos'),
     '$.version',crm_sales_deal_records.version+1),
     version=crm_sales_deal_records.version+1,
     idem_key=json_extract(m.value,'$.receipt_key'),
     idem_digest=json_extract(m.value,'$.receipt_digest'),
     request_id=NEW.request_id,actor=NEW.actor,last_action='sales_deals.advance',
     last_reason_code=json_extract(m.value,'$.reason_code'),last_stage_checklist=NULL
 FROM json_each(NEW.last_migration) m
 WHERE crm_sales_deal_records.tenant=NEW.tenant AND crm_sales_deal_records.id=json_extract(m.value,'$.deal_id')
   AND crm_sales_deal_records.version=json_extract(m.value,'$.expected_version');
 SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(NEW.last_migration)) <>
   (SELECT COUNT(*) FROM json_each(NEW.last_migration) m
     JOIN crm_sales_deal_receipts r ON r.tenant=NEW.tenant
       AND r.key=json_extract(m.value,'$.receipt_key')
       AND r.digest=json_extract(m.value,'$.receipt_digest')
       AND r.original_request_id=NEW.request_id)
 THEN RAISE(ABORT,'SALES_PIPELINE_MIGRATION_COMMIT_MISMATCH') END;
 UPDATE crm_sales_deal_records
 SET state=json_set(state,'$.stage.ordinal',(
   SELECT json_extract(s.value,'$.ordinal')
   FROM json_each(NEW.state,'$.stages') s
   WHERE json_extract(s.value,'$.stage_id')=json_extract(crm_sales_deal_records.state,'$.stage.stage_id')
   LIMIT 1))
 WHERE tenant=NEW.tenant AND json_extract(state,'$.stage.pipeline_id')=NEW.id
   AND json_extract(state,'$.stage.ordinal') IS NOT (
     SELECT json_extract(s.value,'$.ordinal')
     FROM json_each(NEW.state,'$.stages') s
     WHERE json_extract(s.value,'$.stage_id')=json_extract(crm_sales_deal_records.state,'$.stage.stage_id')
     LIMIT 1);
END;


-- Original Sales-owned certification membership, one current revision per
-- partner organization. No external certification or financial assertion.
CREATE TABLE crm_sales_partner_program_events (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 account_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 actor TEXT NOT NULL CHECK(length(trim(actor))>0),
 request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
 idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
 digest TEXT NOT NULL CHECK(length(digest)=64),
 PRIMARY KEY(tenant,account_id,version),
 UNIQUE(tenant,idempotency_key),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id)
);
CREATE TRIGGER crm_sales_partner_program_guard BEFORE INSERT ON crm_sales_partner_program_events BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version)+1 FROM crm_sales_partner_program_events WHERE tenant=NEW.tenant AND account_id=NEW.account_id),1)
 OR json_extract(NEW.state,'$.account_id') IS NOT NEW.account_id
 OR json_extract(NEW.state,'$.version') IS NOT NEW.version
 OR json_extract(NEW.state,'$.actor') IS NOT NEW.actor
 OR NOT EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND a.version=json_extract(NEW.state,'$.account_version') AND (json_extract(NEW.state,'$.terms.active')=0 OR json_extract(a.state,'$.status')='active'))
 THEN RAISE(ABORT,'SALES_PARTNER_PROGRAM_VERSION_CONFLICT') END;
END;
CREATE TRIGGER crm_sales_partner_program_immutable_update BEFORE UPDATE ON crm_sales_partner_program_events BEGIN SELECT RAISE(ABORT,'SALES_PARTNER_PROGRAM_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_partner_program_immutable_delete BEFORE DELETE ON crm_sales_partner_program_events BEGIN SELECT RAISE(ABORT,'SALES_PARTNER_PROGRAM_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_partner_program_audit AFTER INSERT ON crm_sales_partner_program_events BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.partner_program.set',NEW.account_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_partner_registration_program_guard BEFORE INSERT ON crm_sales_partner_registration_events
WHEN NEW.action IN ('register','accept') BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_sales_partner_program_events p
 WHERE p.tenant=NEW.tenant AND p.account_id=NEW.partner_account_id
 AND p.version=(SELECT MAX(version) FROM crm_sales_partner_program_events WHERE tenant=p.tenant AND account_id=p.account_id)
 AND p.version=CASE WHEN NEW.action='register' THEN json_extract(NEW.state,'$.program_version') ELSE json_extract(NEW.state,'$.decision_program_version') END
 AND json_extract(p.state,'$.terms.active')=1
 AND json_extract(p.state,'$.terms.certified_until')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
 AND json_extract(p.state,'$.terms.'||json_extract(NEW.state,'$.input.contribution'))=1
 AND (NEW.action<>'register' OR json_type(NEW.state,'$.input.grant') IS NULL OR EXISTS(
   SELECT 1 FROM crm_sales_partner_grant_events g WHERE g.tenant=NEW.tenant
   AND g.grant_id=json_extract(NEW.state,'$.input.grant.grant_id')
   AND g.version=json_extract(NEW.state,'$.input.grant.version')
   AND json_extract(g.state,'$.program_version')=p.version
 ))
 ) THEN RAISE(ABORT,'SALES_PARTNER_PROGRAM_INELIGIBLE') END;
END;
CREATE TRIGGER crm_sales_partner_grant_program_guard BEFORE INSERT ON crm_sales_partner_grant_events
WHEN NEW.action='issue' BEGIN
 SELECT CASE WHEN NOT EXISTS(
 SELECT 1 FROM crm_sales_partner_program_events p
 WHERE p.tenant=NEW.tenant AND p.account_id=json_extract(NEW.state,'$.scope.partner_account_id')
 AND p.version=(SELECT MAX(version) FROM crm_sales_partner_program_events WHERE tenant=p.tenant AND account_id=p.account_id)
 AND p.version=json_extract(NEW.state,'$.program_version')
 AND json_extract(p.state,'$.terms.active')=1
 AND json_extract(p.state,'$.terms.certified_until')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
 AND json_extract(p.state,'$.terms.certified_until')>=json_extract(NEW.state,'$.scope.expires_at')
 AND json_extract(p.state,'$.terms.'||json_extract(NEW.state,'$.scope.contribution'))=1
 ) THEN RAISE(ABORT,'SALES_PARTNER_PROGRAM_INELIGIBLE') END;
END;

-- A recorded contract renewal is an original amend event, never a new contract
-- or external financial event. Fence the exact previous immutable revision.
CREATE TRIGGER crm_contract_explicit_renewal_guard
BEFORE INSERT ON crm_contract_events
WHEN json_extract(NEW.snapshot,'$.revisions[#-1].version')=NEW.version
 AND json_type(NEW.snapshot,'$.revisions[#-1].renewed_from_revision') IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.action<>'amend' OR NOT EXISTS(
    SELECT 1 FROM crm_contract_events p
    WHERE p.tenant=NEW.tenant AND p.contract_id=NEW.contract_id AND p.version=NEW.version-1
      AND json_type(p.snapshot,'$.execution')='object'
      AND json_type(p.snapshot,'$.termination')='null'
      AND json_array_length(NEW.snapshot,'$.revisions')=json_array_length(p.snapshot,'$.revisions')+1
      AND json_extract(json_remove(NEW.snapshot,'$.revisions[#-1]'),'$.revisions')
        =json_extract(p.snapshot,'$.revisions')
      AND json_extract(NEW.snapshot,'$.revisions[#-1].renewed_from_revision')
        =json_extract(p.snapshot,'$.revisions[#-1].version')
      AND NEW.occurred_at<json_extract(p.snapshot,'$.revisions[#-1].terms.expires_at')
      AND json_extract(NEW.snapshot,'$.revisions[#-1].terms.effective_from')
        =json_extract(p.snapshot,'$.revisions[#-1].terms.expires_at')
      AND json_extract(NEW.snapshot,'$.revisions[#-1].terms.expires_at')
        >json_extract(NEW.snapshot,'$.revisions[#-1].terms.effective_from')
      AND length(trim(json_extract(NEW.snapshot,'$.revisions[#-1].terms.renewal_reference')))>0
  ) THEN RAISE(ABORT,'CONTRACTS_RENEWAL_REVISION_OR_INTERVAL_CONFLICT') END;
END;

-- Termination is independent of the latest scheduled terms revision. Retain
-- every recorded revision, and validate the terms applicable on that date.
CREATE TRIGGER crm_contract_termination_interval_guard BEFORE INSERT ON crm_contract_events
WHEN NEW.action='terminate'
BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_contract_events p
    WHERE p.tenant=NEW.tenant AND p.contract_id=NEW.contract_id AND p.version=NEW.version-1
      AND json_type(p.snapshot,'$.execution')='object'
      AND json_type(p.snapshot,'$.termination')='null'
      AND json_extract(NEW.snapshot,'$.revisions')=json_extract(p.snapshot,'$.revisions')
      AND json_extract(NEW.snapshot,'$.termination.effective_at')>=NEW.occurred_at
      AND json_extract(NEW.snapshot,'$.termination.effective_at')<
        (SELECT json_extract(r.value,'$.terms.expires_at') FROM json_each(p.snapshot,'$.revisions') r
          WHERE json_extract(r.value,'$.terms.effective_from')<=json_extract(NEW.snapshot,'$.termination.effective_at')
          ORDER BY CAST(r.key AS INTEGER) DESC LIMIT 1)
  ) THEN RAISE(ABORT,'CONTRACTS_TERMINATION_INTERVAL_CONFLICT') END;
END;

-- Cancellation is explicit typed close evidence; do not infer it from reason text.
CREATE TRIGGER crm_sales_close_classification_guard
BEFORE UPDATE ON crm_sales_deal_records
WHEN json_type(NEW.state,'$.close_outcome.classification') IS NOT NULL
 AND (json_extract(NEW.state,'$.status') IS NOT 'lost'
      OR json_extract(NEW.state,'$.close_outcome.classification') IS NOT 'cancelled')
BEGIN
  SELECT RAISE(ABORT,'SALES_CLOSE_CLASSIFICATION_INVALID');
END;

-- Keyset export of immutable, explicitly selected published Price Book versions.
CREATE INDEX idx_crm_catalog_price_export
  ON crm_catalog_price_entries(tenant,price_book_id,price_book_version_id,id);
