-- Sales owns Quote history. Catalog evidence is captured through typed
-- capabilities, not foreign keys or direct reads of Catalog-owned tables.
-- Every successful mutation appends one immutable event with its exact receipt.
CREATE TABLE crm_sales_quote_events (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  quote_id TEXT NOT NULL CHECK(length(trim(quote_id))>0),
  deal_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  revision INTEGER NOT NULL CHECK(revision>0 AND revision<=version),
  action TEXT NOT NULL CHECK(action IN (
    'create','clone','revise','submit','approve','reject','accept','expire'
  )),
  status TEXT NOT NULL CHECK(status IN (
    'draft','submitted','approved','rejected','accepted','expired'
  )),
  author TEXT NOT NULL CHECK(length(trim(author))>0),
  actor TEXT NOT NULL CHECK(length(trim(actor))>0),
  expires_at_unix_nanos INTEGER NOT NULL CHECK(expires_at_unix_nanos>0),
  occurred_at_unix_nanos INTEGER NOT NULL CHECK(occurred_at_unix_nanos>0),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot) AND json_type(snapshot)='object'),
  source_quote_id TEXT,
  source_revision INTEGER,
  rejection_reason TEXT,
  acceptance_evidence TEXT,
  idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
  idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
  request_id TEXT NOT NULL CHECK(length(trim(request_id))>0),
  PRIMARY KEY(tenant,quote_id,version),
  UNIQUE(tenant,idem_key),
  FOREIGN KEY(tenant,deal_id) REFERENCES crm_sales_deal_records(tenant,id),
  CHECK((source_quote_id IS NULL AND source_revision IS NULL AND action<>'clone')
     OR (source_quote_id IS NOT NULL AND source_revision>0 AND action='clone')),
  CHECK((action='reject' AND rejection_reason IS NOT NULL
     AND length(trim(rejection_reason))>0)
     OR (action<>'reject' AND rejection_reason IS NULL)),
  CHECK((action='accept' AND acceptance_evidence IS NOT NULL
     AND json_valid(acceptance_evidence))
     OR (action<>'accept' AND acceptance_evidence IS NULL))
);
CREATE INDEX idx_crm_sales_quote_deal
  ON crm_sales_quote_events(tenant,deal_id,quote_id,version DESC);
CREATE UNIQUE INDEX idx_crm_sales_quote_revision
  ON crm_sales_quote_events(tenant,quote_id,revision)
  WHERE action IN ('create','clone','revise');

-- No event (including accepted commercial facts and mutation receipts) can
-- be edited or deleted. Version uniqueness and this guard implement CAS
-- even when two requests race after reading the same head.
CREATE TRIGGER crm_sales_quote_event_immutable_update
BEFORE UPDATE ON crm_sales_quote_events BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_event_immutable_delete
BEFORE DELETE ON crm_sales_quote_events BEGIN
  SELECT RAISE(ABORT,'SALES_QUOTE_EVENT_IMMUTABLE');
END;
CREATE TRIGGER crm_sales_quote_event_guard
BEFORE INSERT ON crm_sales_quote_events BEGIN
  SELECT CASE WHEN NEW.version<>COALESCE((
    SELECT MAX(version)+1 FROM crm_sales_quote_events
    WHERE tenant=NEW.tenant AND quote_id=NEW.quote_id
  ),1) THEN RAISE(ABORT,'SALES_QUOTE_VERSION_CONFLICT') END;

  SELECT CASE WHEN NEW.version=1 AND (
    NEW.action NOT IN ('create','clone') OR NEW.revision<>1
    OR NEW.status<>'draft' OR NEW.author<>NEW.actor
  ) THEN RAISE(ABORT,'SALES_QUOTE_INITIAL_STATE_INVALID') END;

  SELECT CASE WHEN NEW.action='clone' AND NOT EXISTS (
    SELECT 1 FROM crm_sales_quote_events
    WHERE tenant=NEW.tenant AND quote_id=NEW.source_quote_id
      AND revision=NEW.source_revision AND action IN ('create','clone','revise')
      AND quote_id<>NEW.quote_id
  ) THEN RAISE(ABORT,'SALES_QUOTE_CLONE_SOURCE_NOT_FOUND') END;

  SELECT CASE WHEN NEW.version>1 AND NOT EXISTS (
    SELECT 1 FROM crm_sales_quote_events p
    WHERE p.tenant=NEW.tenant AND p.quote_id=NEW.quote_id
      AND p.version=NEW.version-1 AND p.deal_id=NEW.deal_id
      AND NEW.occurred_at_unix_nanos>=p.occurred_at_unix_nanos
      AND (
        (NEW.action='revise' AND NEW.revision=p.revision+1
          AND NEW.status='draft' AND NEW.author=NEW.actor)
        OR
        (NEW.revision=p.revision AND NEW.author=p.author
          AND NEW.snapshot=p.snapshot
          AND NEW.expires_at_unix_nanos=p.expires_at_unix_nanos
          AND (
            (NEW.action='submit' AND p.status='draft' AND NEW.status='submitted')
            OR (NEW.action='approve' AND p.status='submitted' AND NEW.status='approved')
            OR (NEW.action='reject' AND p.status='submitted' AND NEW.status='rejected')
            OR (NEW.action='accept' AND p.status='approved' AND NEW.status='accepted')
            OR (NEW.action='expire' AND p.status IN ('draft','submitted','approved')
                AND NEW.status='expired')
          )
        )
      )
  ) THEN RAISE(ABORT,'SALES_QUOTE_TRANSITION_CONFLICT') END;

  SELECT CASE WHEN NEW.action IN ('approve','reject') AND (
    NEW.actor=NEW.author OR NEW.actor LIKE 'service:%'
  ) THEN RAISE(ABORT,'SALES_QUOTE_REVIEWER_DENIED') END;

  SELECT CASE WHEN NEW.action<>'expire'
    AND NEW.occurred_at_unix_nanos>=NEW.expires_at_unix_nanos
    THEN RAISE(ABORT,'SALES_QUOTE_EXPIRED') END;
  SELECT CASE WHEN NEW.action='expire'
    AND NEW.occurred_at_unix_nanos<NEW.expires_at_unix_nanos
    THEN RAISE(ABORT,'SALES_QUOTE_NOT_EXPIRED') END;

  SELECT CASE WHEN NEW.action='accept' AND (
    COALESCE(json_type(NEW.acceptance_evidence,'$.source'),'')<>'text'
    OR COALESCE(length(trim(json_extract(NEW.acceptance_evidence,'$.source'))),0)=0
    OR COALESCE(json_type(NEW.acceptance_evidence,'$.evidence_ref'),'')<>'text'
    OR COALESCE(length(trim(json_extract(NEW.acceptance_evidence,'$.evidence_ref'))),0)=0
    OR COALESCE(json_extract(NEW.acceptance_evidence,'$.recorded_by'),'')<>NEW.actor
    OR COALESCE(json_type(NEW.acceptance_evidence,'$.occurred_at_unix_nanos'),'')<>'integer'
    OR COALESCE(json_extract(NEW.acceptance_evidence,'$.occurred_at_unix_nanos'),0)<=0
    OR json_extract(NEW.acceptance_evidence,'$.occurred_at_unix_nanos')>NEW.occurred_at_unix_nanos
  ) THEN RAISE(ABORT,'SALES_QUOTE_ACCEPTANCE_EVIDENCE_REQUIRED') END;
  SELECT CASE WHEN NEW.action='accept' AND
    json_extract(NEW.acceptance_evidence,'$.occurred_at_unix_nanos')<(
      SELECT p.occurred_at_unix_nanos FROM crm_sales_quote_events p
      WHERE p.tenant=NEW.tenant AND p.quote_id=NEW.quote_id AND p.version=NEW.version-1
    ) THEN RAISE(ABORT,'SALES_QUOTE_ACCEPTANCE_BEFORE_APPROVAL') END;
END;

CREATE TRIGGER crm_sales_quote_event_audit
AFTER INSERT ON crm_sales_quote_events BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.quote.'||NEW.action,
    NEW.quote_id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE VIEW crm_sales_quote_revisions AS
SELECT * FROM crm_sales_quote_events WHERE action IN ('create','clone','revise');
CREATE VIEW crm_sales_quote_heads AS
SELECT e.* FROM crm_sales_quote_events e
WHERE e.version=(SELECT MAX(p.version) FROM crm_sales_quote_events p
  WHERE p.tenant=e.tenant AND p.quote_id=e.quote_id);
