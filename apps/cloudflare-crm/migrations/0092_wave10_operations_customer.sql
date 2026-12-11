-- W10C #573: typed shared-phone observation in the original identity owner.
-- No data rewrite, no new candidate aggregate; preserve all existing guards.
CREATE INDEX crm_identity_active_phone_lookup
 ON crm_contact_point_records(tenant,json_extract(state,'$.normalized_value'),party_id,id)
 WHERE json_extract(state,'$.kind')='phone' AND json_extract(state,'$.status')='active';

DROP TRIGGER crm_identity_candidate_create_guard;
CREATE TRIGGER crm_identity_candidate_create_guard BEFORE INSERT ON crm_identity_candidate_cases BEGIN
 SELECT CASE WHEN NEW.version!=1 OR NEW.status!='open' OR NEW.last_action!='register'
   OR json_extract(NEW.state,'$.case_id') IS NOT NEW.id
   OR json_extract(NEW.state,'$.left_party_id') IS NOT NEW.left_party
   OR json_extract(NEW.state,'$.right_party_id') IS NOT NEW.right_party
   OR json_extract(NEW.state,'$.version') IS NOT NEW.version
   OR json_extract(NEW.state,'$.status') IS NOT NEW.status
   OR json_array_length(NEW.state,'$.evidence_history')!=1
   OR COALESCE(json_array_length(NEW.state,'$.superseded_decisions'),0)!=0
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_CREATE_INVALID') END;
 SELECT CASE WHEN
   NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.left_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].left_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.right_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].right_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records a JOIN crm_contact_point_records b ON b.tenant=a.tenant
     WHERE a.tenant=NEW.tenant AND a.id=NEW.left_contact AND b.id=NEW.right_contact
       AND a.party_id=NEW.left_party AND b.party_id=NEW.right_party
       AND a.version=NEW.left_contact_version AND b.version=NEW.right_contact_version
       AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;

DROP TRIGGER crm_identity_candidate_update_sources;
CREATE TRIGGER crm_identity_candidate_update_sources BEFORE UPDATE ON crm_identity_candidate_cases
WHEN NEW.last_action IN ('refresh','confirm','reopen') BEGIN
 SELECT CASE WHEN
   NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.left_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].left_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.right_party
     AND p.version=json_extract(NEW.state,'$.evidence_history[#-1].right_party_version'))
   OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records a JOIN crm_contact_point_records b ON b.tenant=a.tenant
     WHERE a.tenant=NEW.tenant AND a.id=NEW.left_contact AND b.id=NEW.right_contact
       AND a.party_id=NEW.left_party AND b.party_id=NEW.right_party
       AND a.version=NEW.left_contact_version AND b.version=NEW.right_contact_version
       AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;

DROP TRIGGER crm_identity_merge_review_guard;
CREATE TRIGGER crm_identity_merge_review_guard BEFORE INSERT ON crm_identity_merge_records
WHEN json_extract(NEW.state,'$.decision_ref') GLOB 'candidate-review-v1/*'
 OR EXISTS(SELECT 1 FROM crm_identity_candidate_cases c WHERE c.tenant=NEW.tenant
   AND c.left_party=min(NEW.source_party,NEW.survivor_party)
   AND c.right_party=max(NEW.source_party,NEW.survivor_party))
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_identity_candidate_cases c
   JOIN crm_contact_point_records a ON a.tenant=c.tenant AND a.id=c.left_contact
   JOIN crm_contact_point_records b ON b.tenant=c.tenant AND b.id=c.right_contact
   WHERE c.tenant=NEW.tenant AND c.status='confirmed_duplicate'
    AND c.left_party=min(NEW.source_party,NEW.survivor_party)
    AND c.right_party=max(NEW.source_party,NEW.survivor_party)
    AND json_extract(NEW.state,'$.decision_ref')='candidate-review-v1/'||c.id||'/'||c.version
    AND json_extract(c.state,'$.evidence_history[#-1].left_party_version')=
      CASE WHEN c.left_party=NEW.source_party THEN json_extract(NEW.state,'$.source_party_version')
        ELSE json_extract(NEW.state,'$.survivor_party_version') END
    AND json_extract(c.state,'$.evidence_history[#-1].right_party_version')=
      CASE WHEN c.right_party=NEW.source_party THEN json_extract(NEW.state,'$.source_party_version')
        ELSE json_extract(NEW.state,'$.survivor_party_version') END
    AND a.party_id=c.left_party AND b.party_id=c.right_party
    AND a.version=c.left_contact_version AND b.version=c.right_contact_version
    AND json_extract(a.state,'$.kind') IN ('email','phone') AND json_extract(b.state,'$.kind')=json_extract(a.state,'$.kind')
    AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
    AND json_extract(a.state,'$.verification.state')='verified'
    AND json_extract(b.state,'$.verification.state')='verified'
    AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
    AND COALESCE(json_extract(a.state,'$.valid_from_unix_nanos'),0)<=
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(b.state,'$.valid_from_unix_nanos'),0)<=
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(a.state,'$.valid_until_unix_nanos'),9223372036854775807)>
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
    AND COALESCE(json_extract(b.state,'$.valid_until_unix_nanos'),9223372036854775807)>
      CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000
 ) THEN RAISE(ABORT,'IDENTITY_MERGE_REVIEW_STALE_OR_REQUIRED') END;
END;


-- Read-only scope of original Account memberships and owner records.
-- Multiple memberships are evidence of an association, not a Party reassignment.
CREATE VIEW crm_identity_account_membership AS
 SELECT tenant,id AS account_id,version AS account_version,primary_party AS party_id
 FROM crm_account_records
 UNION
 SELECT a.tenant,a.id,a.version,json_extract(j.value,'$.party_id')
 FROM crm_account_records a JOIN json_each(a.state,'$.party_associations') j
 WHERE json_extract(j.value,'$.party_id') IS NOT NULL;

CREATE VIEW crm_identity_account_link_resources AS
 SELECT tenant,id AS resource_id,account_id,version AS resource_version,'account_case' AS resource_kind
 FROM crm_support_cases WHERE party_id IS NULL AND account_id IS NOT NULL
 UNION ALL
 SELECT tenant,id,account_id,version,'account_deal' FROM crm_sales_deal_records
 UNION ALL
 SELECT tenant,document_id,account_id,version,'account_document' FROM crm_document_heads
 UNION ALL
 SELECT tenant,order_id,account_id,version,'account_order' FROM crm_order_records
 UNION ALL
 SELECT e.tenant,e.contract_id,e.account_id,e.version,'account_contract'
 FROM crm_contract_events e
 WHERE NOT EXISTS(SELECT 1 FROM crm_contract_events n WHERE n.tenant=e.tenant
   AND n.contract_id=e.contract_id AND n.version>e.version);

CREATE VIEW crm_identity_account_link_scope AS
 SELECT a.tenant,a.party_id,a.account_id,a.account_version,r.resource_kind,r.resource_id,r.resource_version
 FROM crm_identity_account_membership a JOIN crm_identity_account_link_resources r
 ON r.tenant=a.tenant AND r.account_id=a.account_id;

-- Mark the extended scope only on newly captured snapshots. Existing
-- snapshots retain the old meaning; no historical references are fabricated.
ALTER TABLE crm_identity_merge_reference_snapshots ADD COLUMN account_scope_version INTEGER NOT NULL DEFAULT 0
 CHECK(account_scope_version IN (0,1));

DROP TRIGGER crm_identity_reference_capture;
CREATE TRIGGER crm_identity_reference_capture AFTER INSERT ON crm_identity_merge_records
WHEN NEW.status='active' BEGIN
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'account',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_account_records a ON a.tenant=NEW.tenant AND (a.primary_party=p.party_id OR EXISTS (SELECT 1 FROM json_each(a.state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=p.party_id));
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'contact_point',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_contact_point_records a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'relationship',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_party_relationship_records a ON a.tenant=NEW.tenant AND (a.from_party=p.party_id OR a.to_party=p.party_id);
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'consent',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_consent_records a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'source_identity',json_array(a.source_id,a.external_id_sha256),a.party_version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_party_source_identities a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'source_field_observation',json_array(a.operation_key,a.field_path),1
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_party_source_field_observations a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'lead',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_sales_lead_records a ON a.tenant=NEW.tenant AND a.original_party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'lead_history',json_array(a.id,a.version),a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_sales_lead_events a ON a.tenant=NEW.tenant AND a.original_party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'support_case',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_support_cases a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'quality_evaluation',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_data_quality_evaluation_jobs a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'quality_finding',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_data_quality_findings a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'export_selection',json_array(a.job_id,a.manifest_position),1
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_customer_data_export_selection a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'import_row',json_array(a.job_id,a.row_position),a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_customer_data_import_rows a ON a.tenant=NEW.tenant AND json_extract(a.state,'$.prepared_party.party_id')=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'privacy_case',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_privacy_case_records a ON a.tenant=NEW.tenant AND (json_extract(a.state,'$.subject_binding.submitted_party_id')=p.party_id OR json_extract(a.state,'$.subject_binding.canonical_party_id')=p.party_id);
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'telegram_conversation',a.conversation_id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_telegram_conversations a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'candidate_case',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_identity_candidate_cases a ON a.tenant=NEW.tenant AND (a.left_party=p.party_id OR a.right_party=p.party_id);
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'legal_hold',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_privacy_legal_holds a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'communication_restriction',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_privacy_communication_restrictions a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'sync_outbound_ack',
   a.source_id||':'||a.external_id_sha256||':'||a.party_version,a.party_version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_customer_data_sync_outbound a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,p.party_id,'enrichment_request',a.id,a.version
 FROM (SELECT NEW.source_party AS party_id UNION ALL SELECT NEW.survivor_party) p
 JOIN crm_enrichment_requests a ON a.tenant=NEW.tenant AND a.party_id=p.party_id;
 INSERT INTO crm_identity_merge_original_references
   (tenant,operation_id,party_id,resource_kind,record_key,observed_version)
 SELECT NEW.tenant,NEW.id,l.party_id,l.resource_kind,
   json_array(l.resource_id,l.account_id,l.account_version),l.resource_version
 FROM crm_identity_account_link_scope l
 WHERE l.tenant=NEW.tenant AND l.party_id IN (NEW.source_party,NEW.survivor_party);
 INSERT INTO crm_identity_merge_reference_snapshots(tenant,operation_id,scope_version,account_scope_version)
 VALUES(NEW.tenant,NEW.id,1,1);
END;

-- Keep the committed review in the original merge row. NULL means legacy,
-- not fabricated empty evidence. The 512 KiB byte bound protects D1's row
-- size; there is no 100-record business limit. Reads use keyset pages.
ALTER TABLE crm_identity_merge_records ADD COLUMN unmerge_link_review TEXT
 CHECK(unmerge_link_review IS NULL OR (json_valid(unmerge_link_review) AND json_type(unmerge_link_review)='array'
   AND length(CAST(unmerge_link_review AS BLOB))<=524288));

CREATE VIEW crm_identity_unmerge_link_review AS
 SELECT m.tenant,m.id AS operation_id,'support_case' AS resource_kind,c.id AS resource_id,c.party_id,
        COALESCE(c.account_id,'') AS account_id,c.version AS resource_version,
        COALESCE(a.version,0) AS account_version
 FROM crm_identity_merge_records m
 JOIN crm_support_cases c ON c.tenant=m.tenant AND c.party_id IN (m.source_party,m.survivor_party)
 LEFT JOIN crm_account_records a ON a.tenant=c.tenant AND a.id=c.account_id
 WHERE m.status='active' AND NOT EXISTS (
   SELECT 1 FROM crm_identity_merge_original_references r
   WHERE r.tenant=m.tenant AND r.operation_id=m.id
     AND r.resource_kind='support_case' AND r.party_id=c.party_id
     AND r.record_key=c.id AND r.observed_version=c.version
 )
 UNION ALL
 SELECT m.tenant,m.id,l.resource_kind,l.resource_id,l.party_id,l.account_id,l.resource_version,l.account_version
 FROM crm_identity_merge_records m JOIN crm_identity_account_link_scope l
 ON l.tenant=m.tenant AND l.party_id IN (m.source_party,m.survivor_party)
 WHERE m.status='active' AND NOT EXISTS (
   SELECT 1 FROM crm_identity_merge_original_references r
   WHERE r.tenant=m.tenant AND r.operation_id=m.id AND r.resource_kind=l.resource_kind
     AND r.party_id=l.party_id AND r.record_key=json_array(l.resource_id,l.account_id,l.account_version)
     AND r.observed_version=l.resource_version
 );

-- The original canonical-edge UPDATE is the sole business mutation.
-- The exact set is checked atomically against current original owner versions.
CREATE TRIGGER crm_identity_unmerge_link_review_guard
 BEFORE UPDATE ON crm_identity_merge_records WHEN NEW.status='unmerged'
 BEGIN
 SELECT CASE WHEN NEW.unmerge_link_review IS NULL
  OR json_array_length(NEW.unmerge_link_review) != (
     SELECT COUNT(*) FROM crm_identity_unmerge_link_review v
     WHERE v.tenant=OLD.tenant AND v.operation_id=OLD.id)
  OR EXISTS (
     SELECT 1 FROM crm_identity_unmerge_link_review v
     WHERE v.tenant=OLD.tenant AND v.operation_id=OLD.id AND NOT EXISTS (
       SELECT 1 FROM json_each(NEW.unmerge_link_review) j
       WHERE json_extract(j.value,'$.resource_kind')=v.resource_kind
         AND json_extract(j.value,'$.resource_id')=v.resource_id
         AND json_extract(j.value,'$.party_id')=v.party_id
         AND json_extract(j.value,'$.account_id')=v.account_id
         AND json_extract(j.value,'$.resource_version')=v.resource_version
         AND json_extract(j.value,'$.account_version')=v.account_version
     ))
 THEN RAISE(ABORT,'IDENTITY_UNMERGE_LINK_REVIEW_CHANGED') END;
 END;
CREATE TRIGGER crm_identity_unmerge_link_review_create_guard
 BEFORE INSERT ON crm_identity_merge_records WHEN NEW.unmerge_link_review IS NOT NULL
 BEGIN SELECT RAISE(ABORT,'IDENTITY_UNMERGE_LINK_REVIEW_INVALID'); END;

-- W10C C43/C46/C349: a minimized Party version cannot reappear through
-- a previously emitted ordinary export. Preserve its immutable evidence,
-- but withdraw access to the whole stale shared artifact. Fresh exports
-- select current original Party versions. No parallel authorization owner.
CREATE INDEX crm_privacy_party_minimization_export_fence
 ON crm_privacy_case_completions(tenant,json_extract(party_state,'$.party_id'),
   json_extract(party_state,'$.source_version')) WHERE party_state IS NOT NULL;
CREATE TABLE crm_privacy_export_row_dispositions (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 manifest_position INTEGER NOT NULL,
 chunk_index INTEGER NOT NULL CHECK(chunk_index>=0),
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id,manifest_position),
 UNIQUE(tenant,job_id,chunk_index),
 FOREIGN KEY(tenant,job_id,manifest_position) REFERENCES crm_customer_data_export_selection(tenant,job_id,manifest_position),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE VIEW crm_customer_data_stale_privacy_export_jobs AS
 SELECT DISTINCT s.tenant,s.job_id FROM crm_customer_data_export_selection s
 JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
 JOIN crm_privacy_case_completions f ON f.tenant=s.tenant AND f.party_state IS NOT NULL
   AND json_extract(f.party_state,'$.party_id')=s.party_id
   AND s.party_resource_version<=json_extract(f.party_state,'$.source_version')
 WHERE json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
 UNION SELECT tenant,job_id FROM crm_privacy_export_row_dispositions;

CREATE TRIGGER crm_customer_data_export_privacy_stale_selection_guard
 BEFORE INSERT ON crm_customer_data_export_selection
 WHEN EXISTS(
  SELECT 1 FROM crm_customer_data_export_jobs j
  JOIN crm_privacy_case_completions f ON f.tenant=j.tenant AND f.party_state IS NOT NULL
  WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id
   AND json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
   AND json_extract(f.party_state,'$.party_id')=NEW.party_id
   AND NEW.party_resource_version<=json_extract(f.party_state,'$.source_version'))
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_PRIVACY_STALE'); END;
CREATE TRIGGER crm_customer_data_export_privacy_stale_commit_guard
 BEFORE UPDATE ON crm_customer_data_export_jobs
 WHEN NEW.status!='cancelled' AND EXISTS(
   SELECT 1 FROM crm_customer_data_stale_privacy_export_jobs v
   WHERE v.tenant=NEW.tenant AND v.job_id=NEW.id)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_PRIVACY_STALE'); END;

-- An immutable shared raw CSV may contain another subject's data and cannot
-- be rewritten or claimed erased. Block reprocessing the same known bytes
-- (including another artifact ID with the same digest and size), while
-- preserving the original job, receipts, and privacy discovery evidence.
CREATE INDEX crm_customer_data_source_content_fence
 ON crm_customer_data_source_artifacts(tenant,expected_sha256,expected_size_bytes);
CREATE TABLE crm_privacy_source_dispositions (
 tenant TEXT NOT NULL,
 original_sha256 TEXT NOT NULL CHECK(length(original_sha256)=64),
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 262144),
 revision INTEGER NOT NULL CHECK(revision>0),
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,original_sha256,size_bytes,revision),
 UNIQUE(tenant,case_id,original_sha256,size_bytes),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE TABLE crm_privacy_source_row_dispositions (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 row_position INTEGER NOT NULL CHECK(row_position BETWEEN 1 AND 100000),
 row_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 PRIMARY KEY(tenant,job_id,row_position),
 UNIQUE(tenant,row_id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_import_jobs(tenant,id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE VIEW crm_customer_data_privacy_stale_source_artifacts AS
 SELECT DISTINCT a.tenant,a.id AS artifact_id
 FROM crm_privacy_import_row_minimizations p
 JOIN crm_customer_data_import_jobs j ON j.tenant=p.tenant AND j.id=p.job_id
 JOIN crm_customer_data_source_artifacts original ON original.tenant=j.tenant AND original.id=j.artifact_id
 JOIN crm_customer_data_source_artifacts a ON a.tenant=original.tenant
   AND a.expected_sha256=original.expected_sha256
   AND a.expected_size_bytes=original.expected_size_bytes
 UNION SELECT a.tenant,a.id FROM crm_customer_data_source_artifacts a
 JOIN crm_privacy_source_dispositions d ON d.tenant=a.tenant AND d.original_sha256=a.expected_sha256
  AND d.size_bytes=a.expected_size_bytes;
CREATE TRIGGER crm_customer_data_import_privacy_stale_create_guard
 BEFORE INSERT ON crm_customer_data_import_jobs WHEN EXISTS(
   SELECT 1 FROM crm_customer_data_privacy_stale_source_artifacts v
   WHERE v.tenant=NEW.tenant AND v.artifact_id=NEW.artifact_id)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_PRIVACY_STALE'); END;
CREATE TRIGGER crm_customer_data_import_privacy_stale_update_guard
 BEFORE UPDATE ON crm_customer_data_import_jobs
 WHEN NEW.status!='cancelled' AND EXISTS(
   SELECT 1 FROM crm_customer_data_privacy_stale_source_artifacts v
   WHERE v.tenant=NEW.tenant AND v.artifact_id=NEW.artifact_id)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_PRIVACY_STALE'); END;

-- Prevent newly storing known stale bytes, not just creating a new import job.
-- Existing pre-approval receipts remain replayable; no new content is accepted.
CREATE TRIGGER crm_customer_data_source_privacy_stale_declaration_guard
 BEFORE INSERT ON crm_customer_data_source_artifacts WHEN EXISTS(
   SELECT 1 FROM crm_customer_data_privacy_stale_source_artifacts v
   JOIN crm_customer_data_source_artifacts a ON a.tenant=v.tenant AND a.id=v.artifact_id
   WHERE a.tenant=NEW.tenant AND a.expected_sha256=NEW.expected_sha256
     AND a.expected_size_bytes=NEW.expected_size_bytes)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_PRIVACY_STALE'); END;
CREATE TRIGGER crm_customer_data_source_privacy_stale_append_guard
 BEFORE INSERT ON crm_customer_data_source_chunks WHEN EXISTS(
   SELECT 1 FROM crm_customer_data_privacy_stale_source_artifacts v
   WHERE v.tenant=NEW.tenant AND v.artifact_id=NEW.artifact_id)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_PRIVACY_STALE'); END;
CREATE TRIGGER crm_customer_data_source_privacy_stale_finalize_guard
 BEFORE UPDATE OF finalized ON crm_customer_data_source_artifacts
 WHEN NEW.finalized=1 AND OLD.finalized=0 AND EXISTS(
   SELECT 1 FROM crm_customer_data_privacy_stale_source_artifacts v
   WHERE v.tenant=NEW.tenant AND v.artifact_id=NEW.id)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_PRIVACY_STALE'); END;


-- Payload disposal is separate from historical export execution evidence.
-- Only the original Privacy completion transaction authorizes deletion.
ALTER TABLE crm_privacy_case_completions ADD COLUMN export_rows_state TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(export_rows_state) AND json_type(export_rows_state)='array');
-- RetentionDecisionItemStateV1 encodes u64 versions as canonical decimal text.
-- Compare the exact encoded value, never a permissive numeric CAST.
CREATE TRIGGER crm_privacy_export_row_disposition_completion_guard
 BEFORE INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.export_rows_state)>0 BEGIN
 SELECT CASE WHEN json_extract(NEW.prior_state,'$.kind')!='erasure'
 OR EXISTS(SELECT 1 FROM crm_privacy_case_records other
  WHERE other.tenant=NEW.tenant AND other.id<>NEW.case_id
   AND json_extract(other.state,'$.subject_binding.canonical_party_id')=json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id')
   AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_CASE_INVALID') END;
 -- Validate the two payload shapes separately: keep D1's expression tree
 -- bounded even while SQLite reparses this trigger during unrelated DDL.
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x WHERE json_extract(x.value,'$.chunk_index')>0 AND NOT EXISTS(
   SELECT 1 FROM crm_customer_data_export_selection s
   JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
   JOIN crm_customer_data_export_stages e ON e.tenant=s.tenant AND e.job_id=s.job_id AND e.manifest_position=s.manifest_position
   JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position
   JOIN crm_customer_data_export_chunks k ON k.tenant=o.tenant AND k.job_id=o.job_id AND k.chunk_index=json_extract(o.state,'$.artifact_chunk_index')
   WHERE s.tenant=NEW.tenant AND s.job_id=json_extract(x.value,'$.job_id')
    AND s.manifest_position=json_extract(x.value,'$.manifest_position')
    AND s.party_id=json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id')
    AND j.status='completed'
    AND ((json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
      AND json_extract(x.value,'$.artifact_id') IS NULL)
     OR (json_extract(j.state,'$.specification.scope.privacy_subject.party_id')=s.party_id
      AND json_extract(j.state,'$.artifact.file_id')=json_extract(x.value,'$.artifact_id')
      AND json_extract(j.state,'$.artifact.content_sha256')=json_extract(x.value,'$.artifact_sha256')
      AND json_extract(j.state,'$.artifact.size_bytes')=json_extract(x.value,'$.artifact_size')
      AND k.chunk_index=1
      AND (SELECT COUNT(*) FROM crm_customer_data_export_selection z WHERE z.tenant=s.tenant AND z.job_id=s.job_id)=1
      AND (SELECT COUNT(*) FROM crm_customer_data_export_chunks z WHERE z.tenant=s.tenant AND z.job_id=s.job_id)=2
      AND EXISTS(SELECT 1 FROM crm_customer_data_export_chunks z WHERE z.tenant=s.tenant AND z.job_id=s.job_id
       AND z.chunk_index=0 AND z.chunk_sha256=json_extract(x.value,'$.header_sha256')
       AND z.size_bytes=json_extract(x.value,'$.header_size')
       AND z.size_bytes+k.size_bytes=json_extract(x.value,'$.artifact_size'))))
    AND json_extract(e.state,'$.stage_id')=json_extract(x.value,'$.stage_id')
    AND json_extract(e.state,'$.stage_kind')='emitted'
    AND e.row_sha256=k.chunk_sha256 AND k.chunk_sha256=json_extract(x.value,'$.chunk_sha256')
    AND k.chunk_index=json_extract(x.value,'$.chunk_index') AND k.chunk_index>0
    AND k.size_bytes=json_extract(x.value,'$.size_bytes')
    AND k.chunk_sha256=json_extract(o.state,'$.chunk_sha256')
    AND k.size_bytes=json_extract(o.state,'$.chunk_size_bytes')
    AND lower(hex(CAST(json_extract(e.state,'$.row_utf8') AS BLOB)))=k.chunk_hex
  )
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x WHERE json_extract(x.value,'$.chunk_index')=0 AND NOT EXISTS(
   SELECT 1 FROM crm_customer_data_export_selection s
   JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
   JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position
   JOIN crm_customer_data_export_chunks k ON k.tenant=s.tenant AND k.job_id=s.job_id AND k.chunk_index=0
   WHERE s.tenant=NEW.tenant AND s.job_id=json_extract(x.value,'$.job_id')
    AND s.manifest_position=json_extract(x.value,'$.manifest_position')
    AND s.party_id=json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id')
    AND j.status='completed' AND json_extract(x.value,'$.chunk_index')=0
    AND json_extract(x.value,'$.stage_id') IS NULL AND json_extract(x.value,'$.chunk_id') IS NULL
    AND json_extract(j.state,'$.specification.scope.privacy_subject.party_id')=s.party_id
    AND json_extract(j.state,'$.artifact.file_id')=json_extract(x.value,'$.artifact_id')
    AND json_extract(j.state,'$.artifact.content_sha256')=json_extract(x.value,'$.artifact_sha256')
    AND json_extract(j.state,'$.artifact.size_bytes')=json_extract(x.value,'$.artifact_size')
    AND json_extract(o.state,'$.outcome_kind') IN ('excluded_not_visible','excluded_version_changed','excluded_unavailable')
    AND json_extract(o.state,'$.outcome_id')=json_extract(x.value,'$.outcome_id')
    AND json_extract(o.state,'$.artifact_chunk_index') IS NULL
    AND k.chunk_sha256=json_extract(x.value,'$.header_sha256')
    AND k.chunk_sha256=json_extract(x.value,'$.artifact_sha256')
    AND k.size_bytes=json_extract(x.value,'$.header_size')
    AND k.size_bytes=json_extract(x.value,'$.artifact_size')
    AND (SELECT COUNT(*) FROM crm_customer_data_export_selection z WHERE z.tenant=s.tenant AND z.job_id=s.job_id)=1
    AND (SELECT COUNT(*) FROM crm_customer_data_export_chunks z WHERE z.tenant=s.tenant AND z.job_id=s.job_id)=1
    AND NOT EXISTS(SELECT 1 FROM crm_customer_data_export_stages z WHERE z.tenant=s.tenant AND z.job_id=s.job_id)
  )
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x WHERE (json_type(x.value,'$.chunk_index') IS NOT 'integer' OR json_extract(x.value,'$.chunk_index')<0)
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x WHERE json_array_length(x.value,'$.effects') IS NOT CASE WHEN json_extract(x.value,'$.chunk_index')=0 THEN 1 WHEN json_extract(x.value,'$.artifact_id') IS NULL THEN 2 ELSE 3 END
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x JOIN json_each(x.value,'$.effects') effect WHERE NOT EXISTS(
   SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
    ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
   JOIN json_each(v.retention_state,'$.items') i
   WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id
    AND a.id=json_extract(NEW.prior_state,'$.action_plan_id')
    AND json_extract(i.value,'$.owner_module_id')='crm.customer-data-operations'
    AND json_extract(i.value,'$.resource_version')='1'
    AND json_extract(i.value,'$.legal_hold') IS NULL
    AND ((json_extract(i.value,'$.resource_type')='crm.customer-data-operations.export-execution-stage'
      AND json_extract(i.value,'$.resource_id')=json_extract(x.value,'$.stage_id')
      AND json_extract(i.value,'$.final_action')='anonymize')
      OR (json_extract(i.value,'$.resource_type')='crm.customer-data-operations.export-row-chunk'
      AND json_extract(i.value,'$.resource_id')=json_extract(x.value,'$.chunk_id')
      AND json_extract(i.value,'$.final_action')='delete')
      OR (json_extract(i.value,'$.resource_type')='crm.customer-data-operations.subject-export-artifact'
      AND json_extract(i.value,'$.resource_id')=json_extract(x.value,'$.artifact_id')
      AND json_extract(i.value,'$.final_action')='delete'))
    AND (((json_extract(i.value,'$.sequence')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.item_sequence') AND (json_extract(i.value,'$.item_digest')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.item_digest') AND json_extract(i.value,'$.resource_id')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.resource_id'))) AND (json_extract(i.value,'$.resource_type')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.resource_type') AND (json_extract(i.value,'$.final_action')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.action_code') AND json_extract(json_extract(effect.value,'$.attempt_state'),'$.tenant_id')=NEW.tenant))) AND ((json_extract(json_extract(effect.value,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id AND (json_extract(json_extract(effect.value,'$.attempt_state'),'$.action_plan_id')=a.id AND json_extract(json_extract(effect.value,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))) AND ((json_extract(json_extract(effect.value,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest') AND json_extract(json_extract(effect.value,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.attempt_id')) AND (json_extract(json_extract(effect.value,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(effect.value,'$.attempt_state'),'$.attempt_digest') AND json_extract(json_extract(effect.value,'$.outcome_state'),'$.status')='succeeded'))))
    AND NOT EXISTS(SELECT 1 FROM json_each(NEW.report_state,'$.unresolved') u
      WHERE json_extract(u.value,'$.sequence')=json_extract(i.value,'$.sequence'))
  )
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.export_rows_state) x WHERE (SELECT COUNT(DISTINCT json_extract(json_extract(effect.value,'$.attempt_state'),'$.action_code'))
      FROM json_each(x.value,'$.effects') effect)<>CASE WHEN json_extract(x.value,'$.chunk_index')=0 THEN 1 ELSE 2 END
  OR (SELECT COUNT(DISTINCT json_extract(json_extract(effect.value,'$.attempt_state'),'$.resource_type'))
      FROM json_each(x.value,'$.effects') effect)<>json_array_length(x.value,'$.effects')
 ) THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
 END;
CREATE TRIGGER crm_privacy_export_row_disposition_insert_guard
 BEFORE INSERT ON crm_privacy_export_row_dispositions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f
  JOIN json_each(f.export_rows_state) x WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id
   AND x.value=NEW.state AND json_extract(x.value,'$.job_id')=NEW.job_id
   AND json_extract(x.value,'$.manifest_position')=NEW.manifest_position
   AND json_extract(x.value,'$.chunk_index')=NEW.chunk_index)
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_COMPLETION_REQUIRED') END;
 END;
CREATE TRIGGER crm_privacy_export_row_disposition_no_update BEFORE UPDATE ON crm_privacy_export_row_dispositions
 BEGIN SELECT RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_export_row_disposition_no_delete BEFORE DELETE ON crm_privacy_export_row_dispositions
 BEGIN SELECT RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_IMMUTABLE'); END;
-- Retain the old immutability rule except for exactly the authorized payload.
DROP TRIGGER crm_customer_data_export_stage_no_delete;
CREATE TRIGGER crm_customer_data_export_stage_no_delete BEFORE DELETE ON crm_customer_data_export_stages
 WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=OLD.tenant
  AND d.job_id=OLD.job_id AND d.manifest_position=OLD.manifest_position
  AND json_extract(d.state,'$.stage_id')=json_extract(OLD.state,'$.stage_id')
  AND json_extract(d.state,'$.chunk_sha256')=OLD.row_sha256)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_STAGE_IMMUTABLE'); END;
DROP TRIGGER crm_customer_data_export_chunk_no_delete;
CREATE TRIGGER crm_customer_data_export_chunk_no_delete BEFORE DELETE ON crm_customer_data_export_chunks
 WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=OLD.tenant
  AND d.job_id=OLD.job_id AND ((d.chunk_index=OLD.chunk_index
   AND json_extract(d.state,'$.chunk_sha256')=OLD.chunk_sha256
   AND json_extract(d.state,'$.size_bytes')=OLD.size_bytes)
   OR (OLD.chunk_index=0 AND json_extract(d.state,'$.artifact_id') IS NOT NULL
    AND json_extract(d.state,'$.header_sha256')=OLD.chunk_sha256
    AND json_extract(d.state,'$.header_size')=OLD.size_bytes)))
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_CHUNK_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_stage_no_restore BEFORE INSERT ON crm_customer_data_export_stages
 WHEN EXISTS(SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=NEW.tenant
  AND d.job_id=NEW.job_id AND d.manifest_position=NEW.manifest_position)
 BEGIN SELECT RAISE(ABORT,'EXPORT_ROW_PRIVACY_DISPOSED'); END;
CREATE TRIGGER crm_customer_data_export_chunk_no_restore BEFORE INSERT ON crm_customer_data_export_chunks
 WHEN EXISTS(SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=NEW.tenant
  AND d.job_id=NEW.job_id AND (d.chunk_index=NEW.chunk_index OR
    (NEW.chunk_index=0 AND json_extract(d.state,'$.artifact_id') IS NOT NULL)))
 BEGIN SELECT RAISE(ABORT,'EXPORT_ROW_PRIVACY_DISPOSED'); END;
CREATE TRIGGER crm_privacy_export_row_disposition_apply
 AFTER INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.export_rows_state)>0 BEGIN
 INSERT INTO crm_privacy_export_row_dispositions(tenant,job_id,manifest_position,chunk_index,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.job_id'),json_extract(x.value,'$.manifest_position'),
  json_extract(x.value,'$.chunk_index'),NEW.case_id,x.value FROM json_each(NEW.export_rows_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.export_rows_state)
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_EVIDENCE_UNCONFIRMED') END;
 DELETE FROM crm_customer_data_export_stages WHERE tenant=NEW.tenant AND EXISTS(
  SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=NEW.tenant AND d.case_id=NEW.case_id
   AND d.job_id=crm_customer_data_export_stages.job_id AND d.manifest_position=crm_customer_data_export_stages.manifest_position
   AND d.chunk_index>0);
 SELECT CASE WHEN changes()<>(SELECT COUNT(*) FROM json_each(NEW.export_rows_state) x WHERE json_extract(x.value,'$.chunk_index')>0)
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_STAGE_UNCONFIRMED') END;
 DELETE FROM crm_customer_data_export_chunks WHERE tenant=NEW.tenant AND EXISTS(
  SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=NEW.tenant AND d.case_id=NEW.case_id
   AND d.job_id=crm_customer_data_export_chunks.job_id AND d.chunk_index=crm_customer_data_export_chunks.chunk_index
   AND d.chunk_index>0);
 SELECT CASE WHEN changes()<>(SELECT COUNT(*) FROM json_each(NEW.export_rows_state) x WHERE json_extract(x.value,'$.chunk_index')>0)
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_CHUNK_UNCONFIRMED') END;
 DELETE FROM crm_customer_data_export_chunks WHERE tenant=NEW.tenant AND chunk_index=0 AND EXISTS(
  SELECT 1 FROM crm_privacy_export_row_dispositions d WHERE d.tenant=NEW.tenant AND d.case_id=NEW.case_id
   AND d.job_id=crm_customer_data_export_chunks.job_id AND json_extract(d.state,'$.artifact_id') IS NOT NULL);
 SELECT CASE WHEN changes()<>(SELECT COUNT(*) FROM json_each(NEW.export_rows_state) x
  WHERE json_extract(x.value,'$.artifact_id') IS NOT NULL)
 THEN RAISE(ABORT,'EXPORT_ROW_PRIVACY_ARTIFACT_UNCONFIRMED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,
  CASE WHEN json_extract(x.value,'$.chunk_index')=0 THEN 'customer_data.export.header.privacy.dispose' ELSE 'customer_data.export.row.privacy.dispose' END,
  CASE WHEN json_extract(x.value,'$.chunk_index')=0 THEN json_extract(x.value,'$.artifact_id') ELSE json_extract(x.value,'$.chunk_id') END,
  datetime('now'),NEW.request_id,NEW.actor FROM json_each(NEW.export_rows_state) x;
 END;


-- Exact source content revision; evidence contains only blank replacements,
-- hashes and approved owner coordinates, never a copy of remaining CSV bytes.
ALTER TABLE crm_privacy_case_completions ADD COLUMN source_rows_state TEXT NOT NULL DEFAULT '[]'
 CHECK(json_valid(source_rows_state) AND json_type(source_rows_state)='array');
CREATE TRIGGER crm_privacy_source_completion_guard
 BEFORE INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.source_rows_state)>0 BEGIN
 SELECT CASE WHEN json_extract(NEW.prior_state,'$.kind')!='erasure'
 OR EXISTS(SELECT 1 FROM crm_privacy_case_records other
  WHERE other.tenant=NEW.tenant AND other.id<>NEW.case_id
   AND json_extract(other.state,'$.subject_binding.canonical_party_id')=json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id')
   AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 THEN RAISE(ABORT,'SOURCE_PRIVACY_CASE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.source_rows_state) x WHERE
   json_array_length(x.value,'$.positions')<1
   OR json_array_length(x.value,'$.aliases')<1
   OR json_array_length(x.value,'$.jobs')<1
   OR json_extract(x.value,'$.revision') IS NOT 1+COALESCE((SELECT MAX(d.revision)
    FROM crm_privacy_source_dispositions d WHERE d.tenant=NEW.tenant
     AND d.original_sha256=json_extract(x.value,'$.original_sha256') AND d.size_bytes=json_extract(x.value,'$.size_bytes')),0)
   OR json_extract(x.value,'$.before_sha256') IS NOT COALESCE((SELECT json_extract(d.state,'$.result_sha256')
    FROM crm_privacy_source_dispositions d WHERE d.tenant=NEW.tenant
     AND d.original_sha256=json_extract(x.value,'$.original_sha256') AND d.size_bytes=json_extract(x.value,'$.size_bytes')
    ORDER BY d.revision DESC LIMIT 1),json_extract(x.value,'$.original_sha256'))
   OR length(json_extract(x.value,'$.result_sha256')) IS NOT 64
   OR json_extract(x.value,'$.result_sha256')=json_extract(x.value,'$.before_sha256')
   OR length(json_extract(x.value,'$.delimiter_hex')) IS NOT 2
   OR json_extract(x.value,'$.delimiter_hex') GLOB '*[^0-9a-f]*'
   OR json_array_length(x.value,'$.aliases')<>(SELECT COUNT(*) FROM crm_customer_data_source_artifacts a
    WHERE a.tenant=NEW.tenant AND a.expected_sha256=json_extract(x.value,'$.original_sha256')
     AND a.expected_size_bytes=json_extract(x.value,'$.size_bytes'))
   OR json_array_length(x.value,'$.jobs')<>(SELECT COUNT(*) FROM crm_customer_data_import_jobs j
    JOIN crm_customer_data_source_artifacts a ON a.tenant=j.tenant AND a.id=j.artifact_id
    WHERE j.tenant=NEW.tenant AND a.expected_sha256=json_extract(x.value,'$.original_sha256')
     AND a.expected_size_bytes=json_extract(x.value,'$.size_bytes'))
   OR json_array_length(x.value,'$.aliases')<>(SELECT COUNT(DISTINCT json_extract(a.value,'$.artifact_id')) FROM json_each(x.value,'$.aliases') a)
   OR json_array_length(x.value,'$.jobs')<>(SELECT COUNT(DISTINCT json_extract(j.value,'$.job_id')) FROM json_each(x.value,'$.jobs') j)
   OR json_array_length(x.value,'$.positions')<>(SELECT COUNT(DISTINCT p.value) FROM json_each(x.value,'$.positions') p)
 ) THEN RAISE(ABORT,'SOURCE_PRIVACY_CONTENT_CHANGED') END;
 END;

CREATE TRIGGER crm_privacy_source_jobs_guard
 BEFORE INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.source_rows_state)>0 BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.source_rows_state) x JOIN json_each(x.value,'$.jobs') j
  WHERE NOT EXISTS(
   SELECT 1 FROM crm_customer_data_import_jobs live JOIN crm_customer_data_source_artifacts a
    ON a.tenant=live.tenant AND a.id=live.artifact_id
   WHERE live.tenant=NEW.tenant AND live.id=json_extract(j.value,'$.job_id')
    AND live.source_id=json_extract(j.value,'$.source_id') AND live.version=json_extract(j.value,'$.version')
    AND live.status IN ('completed','cancelled')
    AND a.expected_sha256=json_extract(x.value,'$.original_sha256') AND a.expected_size_bytes=json_extract(x.value,'$.size_bytes'))
  OR json_array_length(j.value,'$.rows')<>json_array_length(x.value,'$.positions')
  OR json_array_length(j.value,'$.rows')<>(SELECT COUNT(DISTINCT json_extract(e.value,'$.position')) FROM json_each(j.value,'$.rows') e)

 ) THEN RAISE(ABORT,'SOURCE_PRIVACY_JOB_EVIDENCE_INVALID') END;
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.source_rows_state) x JOIN json_each(x.value,'$.jobs') j JOIN json_each(j.value,'$.rows') e WHERE
   NOT EXISTS(SELECT 1 FROM json_each(x.value,'$.positions') p WHERE p.value=json_extract(e.value,'$.position'))
   OR EXISTS(SELECT 1 FROM crm_privacy_source_row_dispositions m WHERE m.tenant=NEW.tenant
    AND m.job_id=json_extract(j.value,'$.job_id') AND m.row_position=json_extract(e.value,'$.position'))
   OR NOT EXISTS(SELECT 1 FROM crm_party_source_identities b WHERE b.tenant=NEW.tenant
    AND b.source_id=json_extract(j.value,'$.source_id') AND b.external_id_sha256=json_extract(e.value,'$.external_id_sha256')
    AND b.party_id=json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id'))
   OR NOT EXISTS(
    SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
     ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
    JOIN json_each(v.retention_state,'$.items') i
    WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id AND a.id=json_extract(NEW.prior_state,'$.action_plan_id')
     AND json_extract(i.value,'$.owner_module_id')='crm.customer-data-operations'
     AND json_extract(i.value,'$.resource_type')='crm.customer-data-operations.import-source-row'
     AND json_extract(i.value,'$.resource_id')=json_extract(e.value,'$.row_id')
     AND json_extract(i.value,'$.resource_version')='1' AND json_extract(i.value,'$.final_action')='anonymize'
     AND json_extract(i.value,'$.legal_hold') IS NULL
     AND (((json_extract(i.value,'$.sequence')=json_extract(json_extract(e.value,'$.attempt_state'),'$.item_sequence') AND (json_extract(i.value,'$.item_digest')=json_extract(json_extract(e.value,'$.attempt_state'),'$.item_digest') AND json_extract(i.value,'$.resource_id')=json_extract(json_extract(e.value,'$.attempt_state'),'$.resource_id'))) AND (json_extract(i.value,'$.resource_type')=json_extract(json_extract(e.value,'$.attempt_state'),'$.resource_type') AND (json_extract(json_extract(e.value,'$.attempt_state'),'$.action_code')='anonymize' AND json_extract(json_extract(e.value,'$.attempt_state'),'$.tenant_id')=NEW.tenant))) AND ((json_extract(json_extract(e.value,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id AND (json_extract(json_extract(e.value,'$.attempt_state'),'$.action_plan_id')=a.id AND json_extract(json_extract(e.value,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))) AND ((json_extract(json_extract(e.value,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest') AND json_extract(json_extract(e.value,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(e.value,'$.attempt_state'),'$.attempt_id')) AND (json_extract(json_extract(e.value,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(e.value,'$.attempt_state'),'$.attempt_digest') AND json_extract(json_extract(e.value,'$.outcome_state'),'$.status')='succeeded'))))
     AND NOT EXISTS(SELECT 1 FROM json_each(NEW.report_state,'$.unresolved') u
      WHERE json_extract(u.value,'$.sequence')=json_extract(i.value,'$.sequence'))
   )
 ) THEN RAISE(ABORT,'SOURCE_PRIVACY_JOB_EVIDENCE_INVALID') END;
 END;

CREATE TRIGGER crm_privacy_source_alias_guard
 BEFORE INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.source_rows_state)>0 BEGIN
 SELECT CASE WHEN EXISTS(
  SELECT 1 FROM json_each(NEW.source_rows_state) x JOIN json_each(x.value,'$.aliases') a
  WHERE NOT EXISTS(SELECT 1 FROM crm_customer_data_source_artifacts live WHERE live.tenant=NEW.tenant
   AND live.id=json_extract(a.value,'$.artifact_id') AND live.expected_sha256=json_extract(x.value,'$.original_sha256')
   AND live.expected_size_bytes=json_extract(x.value,'$.size_bytes') AND live.received_size_bytes=live.expected_size_bytes
   AND live.finalized=json_extract(a.value,'$.finalized') AND live.next_chunk_index=json_extract(a.value,'$.next_chunk_index')
   AND live.next_chunk_index-1=(SELECT COUNT(*) FROM crm_customer_data_source_chunks c WHERE c.tenant=live.tenant AND c.artifact_id=live.id))
   OR json_array_length(a.value,'$.chunks')<1
   OR json_array_length(a.value,'$.chunks')<>(SELECT COUNT(DISTINCT json_extract(c.value,'$.index')) FROM json_each(a.value,'$.chunks') c)
   OR EXISTS(SELECT 1 FROM json_each(a.value,'$.chunks') c WHERE
    NOT EXISTS(SELECT 1 FROM crm_customer_data_source_chunks live WHERE live.tenant=NEW.tenant
     AND live.artifact_id=json_extract(a.value,'$.artifact_id') AND live.chunk_index=json_extract(c.value,'$.index')
     AND live.chunk_sha256=json_extract(c.value,'$.before_sha256') AND live.size_bytes=json_extract(c.value,'$.size'))
    OR length(json_extract(c.value,'$.result_sha256')) IS NOT 64
    OR json_extract(c.value,'$.result_sha256')=json_extract(c.value,'$.before_sha256')
    OR json_array_length(c.value,'$.patches')<1
    OR EXISTS(SELECT 1 FROM json_each(c.value,'$.patches') p WHERE
     json_type(p.value,'$.start') IS NOT 'integer' OR json_type(p.value,'$.end') IS NOT 'integer'
     OR json_extract(p.value,'$.start')<CASE WHEN CAST(p.key AS INTEGER)=0 THEN 0
      ELSE json_extract(c.value,'$.patches['||(CAST(p.key AS INTEGER)-1)||'].end') END
     OR json_extract(p.value,'$.end')<=json_extract(p.value,'$.start')
     OR json_extract(p.value,'$.end')>json_extract(c.value,'$.size')
     OR length(json_extract(p.value,'$.hex')) IS NOT 2*(json_extract(p.value,'$.end')-json_extract(p.value,'$.start'))
     OR replace(replace(json_extract(p.value,'$.hex'),'20',''),json_extract(x.value,'$.delimiter_hex'),'')!=''
    ))
 ) THEN RAISE(ABORT,'SOURCE_PRIVACY_ALIAS_EVIDENCE_INVALID') END;
 END;

CREATE TRIGGER crm_privacy_source_disposition_insert_guard BEFORE INSERT ON crm_privacy_source_dispositions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f JOIN json_each(f.source_rows_state) x
  WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id AND x.value=NEW.state
   AND json_extract(x.value,'$.original_sha256')=NEW.original_sha256
   AND json_extract(x.value,'$.size_bytes')=NEW.size_bytes AND json_extract(x.value,'$.revision')=NEW.revision)
 THEN RAISE(ABORT,'SOURCE_PRIVACY_COMPLETION_REQUIRED') END;
 END;
CREATE TRIGGER crm_privacy_source_disposition_no_update BEFORE UPDATE ON crm_privacy_source_dispositions
 BEGIN SELECT RAISE(ABORT,'SOURCE_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_source_disposition_no_delete BEFORE DELETE ON crm_privacy_source_dispositions
 BEGIN SELECT RAISE(ABORT,'SOURCE_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_source_row_disposition_insert_guard BEFORE INSERT ON crm_privacy_source_row_dispositions BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f
  JOIN json_each(f.source_rows_state) x JOIN json_each(x.value,'$.jobs') j JOIN json_each(j.value,'$.rows') e
  WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id
   AND json_extract(j.value,'$.job_id')=NEW.job_id AND json_extract(e.value,'$.position')=NEW.row_position
   AND json_extract(e.value,'$.row_id')=NEW.row_id
   AND json_extract(f.prior_state,'$.subject_binding.canonical_party_id')=NEW.party_id)
 THEN RAISE(ABORT,'SOURCE_PRIVACY_COMPLETION_REQUIRED') END;
 END;
CREATE TRIGGER crm_privacy_source_row_disposition_no_update BEFORE UPDATE ON crm_privacy_source_row_dispositions
 BEGIN SELECT RAISE(ABORT,'SOURCE_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_source_row_disposition_no_delete BEFORE DELETE ON crm_privacy_source_row_dispositions
 BEGIN SELECT RAISE(ABORT,'SOURCE_PRIVACY_EVIDENCE_IMMUTABLE'); END;

-- Reconstruct only from current original-owner bytes plus approved safe patches.
-- The old hash must match exactly, so the same authority cannot be replayed.
CREATE VIEW crm_privacy_source_chunk_patch_current AS
 SELECT live.tenant,live.artifact_id,live.chunk_index,d.case_id,
  json_extract(c.value,'$.result_sha256') AS result_sha256,
  (SELECT group_concat(piece,'') FROM (
    SELECT substr(live.chunk_hex,2*previous_end+1,2*(start-previous_end))||replacement AS piece
    FROM (
     SELECT json_extract(p.value,'$.start') AS start,
      json_extract(p.value,'$.hex') AS replacement,
      lag(json_extract(p.value,'$.end'),1,0) OVER(ORDER BY CAST(p.key AS INTEGER)) AS previous_end,
      CAST(p.key AS INTEGER) AS ordinal
     FROM json_each(c.value,'$.patches') p
    ) ORDER BY ordinal
   ))||substr(live.chunk_hex,2*json_extract(c.value,'$.patches[#-1].end')+1) AS result_hex
 FROM crm_privacy_source_dispositions d JOIN json_each(d.state,'$.aliases') a
 JOIN json_each(a.value,'$.chunks') c JOIN crm_customer_data_source_chunks live
  ON live.tenant=d.tenant AND live.artifact_id=json_extract(a.value,'$.artifact_id')
  AND live.chunk_index=json_extract(c.value,'$.index')
 WHERE live.chunk_sha256=json_extract(c.value,'$.before_sha256')
  AND live.size_bytes=json_extract(c.value,'$.size')
  AND d.revision=(SELECT MAX(n.revision) FROM crm_privacy_source_dispositions n
   WHERE n.tenant=d.tenant AND n.original_sha256=d.original_sha256 AND n.size_bytes=d.size_bytes);
DROP TRIGGER crm_customer_data_source_chunk_no_update;
CREATE TRIGGER crm_customer_data_source_chunk_no_update BEFORE UPDATE ON crm_customer_data_source_chunks
 WHEN NEW.tenant IS NOT OLD.tenant OR NEW.artifact_id IS NOT OLD.artifact_id
  OR NEW.chunk_index IS NOT OLD.chunk_index OR NEW.size_bytes IS NOT OLD.size_bytes
  OR NOT EXISTS(SELECT 1 FROM crm_privacy_source_chunk_patch_current p
   WHERE p.tenant=OLD.tenant AND p.artifact_id=OLD.artifact_id AND p.chunk_index=OLD.chunk_index
    AND p.result_sha256=NEW.chunk_sha256 AND p.result_hex=NEW.chunk_hex)
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE'); END;

CREATE TRIGGER crm_privacy_source_disposition_apply
 AFTER INSERT ON crm_privacy_case_completions WHEN json_array_length(NEW.source_rows_state)>0 BEGIN
 INSERT INTO crm_privacy_source_dispositions(tenant,original_sha256,size_bytes,revision,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.original_sha256'),json_extract(x.value,'$.size_bytes'),
  json_extract(x.value,'$.revision'),NEW.case_id,x.value FROM json_each(NEW.source_rows_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.source_rows_state)
 THEN RAISE(ABORT,'SOURCE_PRIVACY_EVIDENCE_UNCONFIRMED') END;
 INSERT INTO crm_privacy_source_row_dispositions(tenant,job_id,row_position,row_id,party_id,case_id)
 SELECT NEW.tenant,json_extract(j.value,'$.job_id'),json_extract(e.value,'$.position'),json_extract(e.value,'$.row_id'),
  json_extract(NEW.prior_state,'$.subject_binding.canonical_party_id'),NEW.case_id
 FROM json_each(NEW.source_rows_state) x JOIN json_each(x.value,'$.jobs') j JOIN json_each(j.value,'$.rows') e;
 SELECT CASE WHEN changes()<>(SELECT COUNT(*) FROM json_each(NEW.source_rows_state) x
  JOIN json_each(x.value,'$.jobs') j JOIN json_each(j.value,'$.rows') e)
 THEN RAISE(ABORT,'SOURCE_PRIVACY_ROWS_UNCONFIRMED') END;
 UPDATE crm_customer_data_source_chunks SET
  chunk_hex=(SELECT p.result_hex FROM crm_privacy_source_chunk_patch_current p
   WHERE p.tenant=crm_customer_data_source_chunks.tenant AND p.artifact_id=crm_customer_data_source_chunks.artifact_id
    AND p.chunk_index=crm_customer_data_source_chunks.chunk_index AND p.case_id=NEW.case_id),
  chunk_sha256=(SELECT p.result_sha256 FROM crm_privacy_source_chunk_patch_current p
   WHERE p.tenant=crm_customer_data_source_chunks.tenant AND p.artifact_id=crm_customer_data_source_chunks.artifact_id
    AND p.chunk_index=crm_customer_data_source_chunks.chunk_index AND p.case_id=NEW.case_id)
 WHERE tenant=NEW.tenant AND EXISTS(SELECT 1 FROM crm_privacy_source_chunk_patch_current p
  WHERE p.tenant=crm_customer_data_source_chunks.tenant AND p.artifact_id=crm_customer_data_source_chunks.artifact_id
   AND p.chunk_index=crm_customer_data_source_chunks.chunk_index AND p.case_id=NEW.case_id);
 SELECT CASE WHEN changes()<>(SELECT COUNT(*) FROM json_each(NEW.source_rows_state) x
  JOIN json_each(x.value,'$.aliases') a JOIN json_each(a.value,'$.chunks') c)
 THEN RAISE(ABORT,'SOURCE_PRIVACY_CHUNKS_UNCONFIRMED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.source_row.privacy.minimize',
  json_extract(e.value,'$.row_id'),datetime('now'),NEW.request_id,NEW.actor
 FROM json_each(NEW.source_rows_state) x JOIN json_each(x.value,'$.jobs') j JOIN json_each(j.value,'$.rows') e;
 END;

-- C273: an ordinary immutable Note keeps its original owner. Recheck the
-- active human actor/recipient and exact root scope in the same INSERT.
CREATE TRIGGER crm_activity_note_collaboration_guard
 BEFORE INSERT ON crm_activity_interactions
 WHEN json_extract(NEW.state,'$.collaboration') IS NOT NULL BEGIN
 SELECT CASE WHEN json_extract(NEW.state,'$.kind') IS NOT 'note'
  OR json_extract(NEW.state,'$.author') IS NOT NEW.actor
  OR json_extract(NEW.state,'$.telegram_source') IS NOT NULL
  OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=NEW.actor AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
  OR (COALESCE(json_extract(NEW.state,'$.collaboration.reply_to_id'),'')=''
   AND COALESCE(json_extract(NEW.state,'$.collaboration.mentioned_member'),'')='')
  OR (COALESCE(json_extract(NEW.state,'$.collaboration.mentioned_member'),'')<>''
   AND NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.active=1
    AND u.email=json_extract(NEW.state,'$.collaboration.mentioned_member') AND u.email NOT LIKE 'service:%'))
  OR (COALESCE(json_extract(NEW.state,'$.collaboration.reply_to_id'),'')<>''
   AND NOT EXISTS(SELECT 1 FROM crm_activity_interactions p WHERE p.tenant=NEW.tenant
    AND p.id=json_extract(NEW.state,'$.collaboration.reply_to_id') AND p.id<>NEW.id
    AND p.account_id=NEW.account_id AND p.deal_id IS NEW.deal_id
    AND json_extract(p.state,'$.kind')='note'
    AND COALESCE(json_extract(p.state,'$.collaboration.reply_to_id'),'')=''))
 THEN RAISE(ABORT,'ACTIVITIES_NOTE_COLLABORATION_GUARD') END;
END;

-- F03-01: indexed read of the last committed open Task receipt. No new state.
CREATE INDEX idx_crm_task_receipt_open_history
 ON crm_activity_task_receipts(tenant,json_extract(state,'$.task_id'),
  CAST(json_extract(state,'$.version') AS INTEGER) DESC)
 WHERE json_extract(state,'$.status')='open';
