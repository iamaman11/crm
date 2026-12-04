-- Preserve existing documents and receipts; allow explicit refresh of a draft only.
DROP TRIGGER crm_document_event_guard;
CREATE TRIGGER crm_document_event_guard BEFORE INSERT ON crm_document_events
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
   THEN RAISE(ABORT,'DOCUMENT_ADMIN_REQUIRED') END;
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(e.version) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.document_id),0)+1
   THEN RAISE(ABORT,'DOCUMENT_VERSION_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_document_templates t WHERE t.tenant=NEW.tenant AND t.template_id=NEW.template_id AND t.revision=NEW.template_revision AND t.kind=NEW.kind AND json(t.state)=json(json_extract(NEW.state,'$.template')))
   THEN RAISE(ABORT,'DOCUMENT_TEMPLATE_MISMATCH') END;
 SELECT CASE WHEN NEW.version=1 AND (NEW.action<>'create' OR NEW.status<>'draft')
   THEN RAISE(ABORT,'DOCUMENT_CREATE_INVALID') END;
 SELECT CASE WHEN NEW.version=1 AND NEW.replaces_id IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM crm_document_heads e WHERE e.tenant=NEW.tenant AND e.document_id=NEW.replaces_id AND e.kind=NEW.kind AND e.account_id=NEW.account_id AND e.source_id=NEW.source_id AND e.status='void')
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_INVALID') END;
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
    OR (NEW.action='issue' AND p.status='draft' AND NEW.status='issued' AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note'))
    OR (NEW.action='void' AND p.status='issued' AND NEW.status='void' AND p.sequence=NEW.sequence AND p.number=NEW.number
      AND json_extract(p.state,'$.note')=json_extract(NEW.state,'$.note')
      AND json_extract(p.state,'$.issued_at_ms')=json_extract(NEW.state,'$.issued_at_ms')
      AND json_extract(p.state,'$.issued_html')=json_extract(NEW.state,'$.issued_html'))
   ))
   THEN RAISE(ABORT,'DOCUMENT_TRANSITION_INVALID') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_document_current_sources x WHERE x.tenant=NEW.tenant
   AND x.source_kind=CASE NEW.kind WHEN 'proposal' THEN 'quote' WHEN 'contract' THEN 'contract' ELSE 'order' END
   AND x.source_id=NEW.source_id AND x.source_version=NEW.source_version AND x.account_id=NEW.account_id)
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_CHANGED') END;
 SELECT CASE WHEN NEW.action IN ('create','edit','issue') AND NOT EXISTS(
   SELECT 1 FROM crm_account_records a WHERE a.tenant=NEW.tenant AND a.id=NEW.account_id AND json_extract(a.state,'$.status')='active' AND json_extract(a.state,'$.name') IS json_extract(NEW.state,'$.facts.buyer.name'))
   THEN RAISE(ABORT,'DOCUMENT_ACCOUNT_INACTIVE') END;
 SELECT CASE WHEN NEW.action='issue' AND EXISTS(
   SELECT 1 FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='issued' AND (NEW.kind='payment_request' OR d.source_version=NEW.source_version))
   THEN RAISE(ABORT,'DOCUMENT_SOURCE_ALREADY_ISSUED') END;
 -- Reissuing the same source scope after a void must be a linked correction.
 SELECT CASE WHEN NEW.action='issue' AND COALESCE((
   SELECT d.document_id FROM crm_document_heads d WHERE d.tenant=NEW.tenant AND d.kind=NEW.kind AND d.source_id=NEW.source_id
   AND d.status='void' AND (NEW.kind='payment_request' OR d.source_version=NEW.source_version)
   ORDER BY d.sequence DESC LIMIT 1),NEW.replaces_id) IS NOT NEW.replaces_id
   THEN RAISE(ABORT,'DOCUMENT_REPLACEMENT_REQUIRED') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.number IS NOT
   (CASE NEW.kind WHEN 'proposal' THEN 'QP' WHEN 'order' THEN 'OR' WHEN 'contract' THEN 'CT' ELSE 'INV' END)||'-'||printf('%08d',NEW.sequence)
   THEN RAISE(ABORT,'DOCUMENT_NUMBER_INVALID') END;
 SELECT CASE WHEN NEW.action='issue' AND NEW.sequence<>COALESCE((SELECT MAX(e.sequence) FROM crm_document_events e WHERE e.tenant=NEW.tenant AND e.action='issue'),0)+1
   THEN RAISE(ABORT,'DOCUMENT_SEQUENCE_CONFLICT') END;
 SELECT CASE WHEN NEW.status='draft' AND (json_extract(NEW.state,'$.issued_html') IS NOT NULL OR json_extract(NEW.state,'$.issued_at_ms') IS NOT NULL OR json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_DRAFT_CONTENT_INVALID') END;
 SELECT CASE WHEN NEW.status IN ('issued','void') AND (COALESCE(length(json_extract(NEW.state,'$.issued_html')),0)=0 OR COALESCE(json_extract(NEW.state,'$.issued_at_ms'),0)<=0)
   THEN RAISE(ABORT,'DOCUMENT_ISSUED_CONTENT_REQUIRED') END;
 SELECT CASE WHEN (NEW.status='void' AND COALESCE(length(trim(json_extract(NEW.state,'$.void_reason'))),0)=0) OR (NEW.status<>'void' AND json_extract(NEW.state,'$.void_reason') IS NOT NULL)
   THEN RAISE(ABORT,'DOCUMENT_VOID_REASON_INVALID') END;
END;
