-- Extend the append-only document event state machine. Historical rows and
-- receipts are copied verbatim; insert/audit triggers are not replayed.
DROP TRIGGER crm_document_event_guard;
DROP TRIGGER crm_document_event_receipt;
DROP TRIGGER crm_document_event_no_update;
DROP TRIGGER crm_document_event_no_delete;
DROP TRIGGER crm_document_receipt_guard;
DROP VIEW crm_document_heads;
DROP TRIGGER crm_document_template_guard;
DROP TRIGGER crm_document_template_receipt;
DROP TRIGGER crm_document_template_no_update;
DROP TRIGGER crm_document_template_no_delete;
CREATE TABLE crm_document_templates_next (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 template_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 kind TEXT NOT NULL CHECK(kind IN ('proposal','order','contract','payment_request','fulfillment_act','contract_addendum')),
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 created_at_ms INTEGER NOT NULL CHECK(created_at_ms>0),
 PRIMARY KEY(tenant,template_id,revision),
 UNIQUE(tenant,idem_key),
 CHECK(json_extract(state,'$.id') IS template_id AND json_extract(state,'$.revision') IS revision AND json_extract(state,'$.kind') IS kind)
);
INSERT INTO crm_document_templates_next SELECT * FROM crm_document_templates;
CREATE TABLE crm_document_events_next (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 document_id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 kind TEXT NOT NULL CHECK(kind IN ('proposal','order','contract','payment_request','fulfillment_act','contract_addendum')),
 status TEXT NOT NULL CHECK(status IN ('draft','issued','void','cancelled')),
 account_id TEXT NOT NULL,
 source_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 template_id TEXT NOT NULL,
 template_revision INTEGER NOT NULL CHECK(template_revision>0),
 action TEXT NOT NULL CHECK(action IN ('create','edit','issue','void','cancel')),
 sequence INTEGER,
 number TEXT,
 replaces_id TEXT,
 state TEXT NOT NULL CHECK(json_valid(state) AND json_type(state)='object'),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 created_at_ms INTEGER NOT NULL CHECK(created_at_ms>0),
 PRIMARY KEY(tenant,document_id,version),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,template_id,template_revision) REFERENCES crm_document_templates_next(tenant,template_id,revision),
 CHECK((status IN ('draft','cancelled') AND sequence IS NULL AND number IS NULL) OR (status IN ('issued','void') AND sequence IS NOT NULL AND sequence>0 AND number IS NOT NULL)),
 CHECK(json_extract(state,'$.id') IS document_id AND json_extract(state,'$.version') IS version AND json_extract(state,'$.status') IS status),
 CHECK(json_extract(state,'$.facts.source.id') IS source_id AND json_extract(state,'$.facts.source.version') IS source_version AND json_extract(state,'$.facts.source.account_id') IS account_id),
 CHECK(json_extract(state,'$.template.id') IS template_id AND json_extract(state,'$.template.revision') IS template_revision AND json_extract(state,'$.template.kind') IS kind),
 CHECK(json_extract(state,'$.facts.source.kind') IS CASE kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' WHEN 'contract_addendum' THEN 'contract' ELSE 'order' END),
 CHECK(json_extract(state,'$.sequence') IS sequence AND json_extract(state,'$.number') IS number AND json_extract(state,'$.replaces_id') IS replaces_id)
);
INSERT INTO crm_document_events_next SELECT * FROM crm_document_events;
DROP TABLE crm_document_events;
DROP TABLE crm_document_templates;
ALTER TABLE crm_document_templates_next RENAME TO crm_document_templates;
ALTER TABLE crm_document_events_next RENAME TO crm_document_events;
CREATE UNIQUE INDEX crm_document_issue_sequence ON crm_document_events(tenant,sequence) WHERE action='issue';
CREATE UNIQUE INDEX crm_document_issue_number ON crm_document_events(tenant,number) WHERE action='issue';
CREATE INDEX crm_document_replacement ON crm_document_events(tenant,replaces_id,document_id,version) WHERE replaces_id IS NOT NULL;
CREATE INDEX crm_document_register ON crm_document_events(tenant,account_id,kind,document_id,version);
CREATE INDEX crm_document_source ON crm_document_events(tenant,source_id,source_version,document_id);
CREATE VIEW crm_document_heads AS
 SELECT e.* FROM crm_document_events e
 WHERE NOT EXISTS(SELECT 1 FROM crm_document_events n WHERE n.tenant=e.tenant AND n.document_id=e.document_id AND n.version>e.version);

CREATE TRIGGER crm_document_template_guard BEFORE INSERT ON crm_document_templates
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
   THEN RAISE(ABORT,'DOCUMENT_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.revision<>COALESCE((SELECT MAX(t.revision) FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id),0)+1
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_VERSION_CONFLICT') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.kind<>NEW.kind)
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_KIND_CONFLICT') END;
 SELECT CASE WHEN NEW.revision=1 AND COALESCE(json_extract(NEW.state,'$.archived'),0)<>0
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_ARCHIVE_NEW') END;
END;

CREATE TRIGGER crm_document_event_guard BEFORE INSERT ON crm_document_events
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
   THEN RAISE(ABORT,'DOCUMENT_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(e.version) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.document_id),0)+1
   THEN RAISE(ABORT,'DOCUMENT_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.revision=NEW.template_revision AND t.kind=NEW.kind AND json(t.state)=json(json_extract(NEW.state,'$.template')))
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_MISMATCH') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND (
   COALESCE(json_extract(NEW.state,'$.template.archived'),0)<>0 OR COALESCE((
     SELECT json_extract(t.state,'$.archived') FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id ORDER BY t.revision DESC LIMIT 1
   ),0)<>0)
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_ARCHIVED') END;
 SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'create' OR NEW.status<>'draft')
   THEN RAISE(ABORT,'DOCUMENT_CREATE_INVALID') END;
 SELECT CASE WHEN NEW.version=1 AND NEW.replaces_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_document_heads e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.replaces_id AND e.kind=NEW.kind AND e.account_id=NEW.account_id AND e.source_id=NEW.source_id AND e.status='void')
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_INVALID') END;
 SELECT CASE WHEN NEW.action='create' AND NEW.replaces_id IS NOT NULL AND EXISTS(
   SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.replaces_id=NEW.replaces_id AND d.status<>'cancelled')
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_EXISTS') END;
 SELECT CASE WHEN NEW.version>1 AND NOT EXISTS(
   SELECT 1 FROM crm_document_events p WHERE p.tenant=NEW.tenant AND p.document_id=NEW.document_id AND p.version=NEW.version-1
   AND p.kind=NEW.kind AND p.account_id=NEW.account_id AND p.source_id=NEW.source_id AND p.replaces_id IS NEW.replaces_id
   AND (
     (NEW.action='edit' AND NEW.source_version>=p.source_version)
     OR (NEW.action<>'edit' AND p.source_version=NEW.source_version
       AND p.template_id=NEW.template_id AND p.template_revision=NEW.template_revision
       AND json_extract(p.state,'$.facts')=json_extract(NEW.state,'$.facts')
       AND json_extract(p.state,'$.template')=json_extract(NEW.state,'$.template'))
   )
   AND (
    (NEW.action='edit' AND p.status='draft' AND NEW.status='draft')
    OR (NEW.action='cancel' AND p.status='draft' AND NEW.status='cancelled' AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note'))
    OR (NEW.action='issue' AND p.status='draft' AND NEW.status='issued' AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note'))
    OR (NEW.action='void' AND p.status='issued' AND NEW.status='void' AND p.sequence=NEW.sequence AND p.number=NEW.number
      AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note')
      AND json_extract(p.state,'$.issued_at_ms')=json_extract(NEW.state,'$.issued_at_ms')
      AND json_extract(p.state,'$.issued_html')=json_extract(NEW.state,'$.issued_html'))
   ))
   THEN RAISE(ABORT,'DOCUMENT_TRANSITION_INVALID') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_document_current_sources x WHERE x.tenant=NEW.tenant
   AND x.source_kind=CASE NEW.kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' WHEN 'contract_addendum' THEN 'contract' ELSE 'order' END
   AND x.source_id=NEW.source_id AND x.source_version=NEW.source_version AND x.account_id=NEW.account_id)
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_CHANGED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NEW.kind='fulfillment_act' AND NOT EXISTS(
   SELECT 1 FROM crm_order_records o WHERE o.tenant=NEW.tenant AND o.order_id=NEW.source_id AND o.version=NEW.source_version AND o.status='fulfilled'
   AND EXISTS(SELECT 1 FROM json_each(o.snapshot,'$.operations') op WHERE json_extract(op.value,'$.kind')='fulfillment'
     AND json_extract(op.value,'$.status')='acknowledged' AND json_extract(op.value,'$.outcome')='accepted'
     AND json_extract(op.value,'$.outcome_at_unix_nanos')>0
     AND length(json_extract(op.value,'$.outcome_source'))>0 AND length(json_extract(op.value,'$.outcome_reference'))>0))
   THEN RAISE(ABORT,'DOCUMENT_FULFILLMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NEW.kind='contract_addendum' AND NOT EXISTS(
   SELECT 1 FROM crm_contract_events c WHERE c.tenant=NEW.tenant AND c.contract_id=NEW.source_id AND c.version=NEW.source_version
   AND json_type(c.snapshot,'$.execution')='object' AND json_array_length(c.snapshot,'$.revisions')>=2
   AND json_extract(c.snapshot,'$.revisions[#-1].version')=c.version)
   THEN RAISE(ABORT,'DOCUMENT_AMENDMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND json_extract(a.state,'$.name') IS json_extract(NEW.state,'$.facts.buyer.name'))
   THEN RAISE(ABORT,'DOCUMENT_ACCOUNT_INACTIVE') END;
 SELECT CASE WHEN NEW.action='issue' AND EXISTS(
   SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='issued' AND (NEW.kind IN ('payment_request','fulfillment_act') OR d.source_version=NEW.source_version))
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_ALREADY_ISSUED') END;
 -- Reissuing the same source scope after a void must be a linked correction.
 SELECT CASE WHEN NEW.action='issue' AND COALESCE((
   SELECT d.document_id FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='void' AND (NEW.kind IN ('payment_request','fulfillment_act') OR d.source_version=NEW.source_version)
   ORDER BY d.sequence DESC LIMIT 1),NEW.replaces_id) IS NOT NEW.replaces_id
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.number IS NOT
   (CASE NEW.kind WHEN 'proposal' THEN 'QP' WHEN 'order' THEN 'OR' WHEN 'contract' THEN 'CT' WHEN 'fulfillment_act' THEN 'ACT' WHEN 'contract_addendum' THEN 'ADD' ELSE 'INV' END)||'-'||printf('%08d',NEW.sequence)
   THEN RAISE(ABORT,'DOCUMENT_NUMBER_INVALID') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.sequence<>COALESCE((SELECT MAX(e.sequence) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.action='issue'),0)+1
   THEN RAISE(ABORT,'DOCUMENT_SEQUENCE_CONFLICT') END;
 SELECT CASE WHEN NEW.status IN ('draft','cancelled') AND (json_extract(NEW.state,'$.issued_html') IS NOT NULL OR json_extract(NEW.state,'$.issued_at_ms') IS NOT NULL OR json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_DRAFT_CONTENT_INVALID') END;
 SELECT CASE WHEN NEW.status IN ('issued','void') AND (COALESCE(length(json_extract(NEW.state,'$.issued_html')),0)=0 OR COALESCE(json_extract(NEW.state,'$.issued_at_ms'),0)<=0)
   THEN RAISE(ABORT,'DOCUMENT_ISSUED_CONTENT_REQUIRED') END;
 SELECT CASE WHEN (NEW.status='void' AND COALESCE(length(trim(json_extract(NEW.state,'$.void_reason'))),0)=0) OR (NEW.status<>'void' AND json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_VOID_REASON_INVALID') END;
 SELECT CASE WHEN (NEW.status='cancelled' AND COALESCE(length(trim(json_extract(NEW.state,'$.cancel_reason'))),0)=0) OR (NEW.status<>'cancelled' AND json_extract(NEW.state,'$.cancel_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_CANCEL_REASON_INVALID') END;
END;

CREATE TRIGGER crm_document_receipt_guard BEFORE INSERT ON crm_document_receipts
BEGIN
 SELECT CASE WHEN NOT (
  (NEW.resource_type='template' AND EXISTS(
    SELECT 1 FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.resource_id AND t.revision=NEW.resource_version
    AND t.idem_key=NEW.key AND t.idem_digest=NEW.digest AND t.state=NEW.state AND t.request_id=NEW.original_request_id))
  OR (NEW.resource_type='document' AND EXISTS(
    SELECT 1 FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.resource_id AND e.version=NEW.resource_version
    AND e.idem_key=NEW.key AND e.idem_digest=NEW.digest AND e.state=NEW.state AND e.request_id=NEW.original_request_id)))
  THEN RAISE(ABORT,'DOCUMENT_RECEIPT_WITHOUT_EVENT') END;
END;
CREATE TRIGGER crm_document_template_receipt AFTER INSERT ON crm_document_templates
BEGIN
 INSERT INTO crm_document_receipts(tenant,key,digest,state,resource_type,resource_id,resource_version,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,'template',NEW.template_id,NEW.revision,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'documents.template.publish',NEW.template_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_document_event_receipt AFTER INSERT ON crm_document_events
BEGIN
 INSERT INTO crm_document_receipts(tenant,key,digest,state,resource_type,resource_id,resource_version,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,'document',NEW.document_id,NEW.version,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'documents.document.'||NEW.action,NEW.document_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_document_event_no_update BEFORE UPDATE ON crm_document_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVENT_IMMUTABLE'); END;
CREATE TRIGGER crm_document_event_no_delete BEFORE DELETE ON crm_document_events BEGIN SELECT RAISE(ABORT,'DOCUMENT_EVENT_IMMUTABLE'); END;

CREATE TRIGGER crm_document_template_no_update BEFORE UPDATE ON crm_document_templates BEGIN SELECT RAISE(ABORT,'DOCUMENT_TEMPLATE_IMMUTABLE'); END;
CREATE TRIGGER crm_document_template_no_delete BEFORE DELETE ON crm_document_templates BEGIN SELECT RAISE(ABORT,'DOCUMENT_TEMPLATE_IMMUTABLE'); END;
