-- Index original ContactPoint state for identity observation reads.
-- No master copy or cross-owner mutation; existing contact rows are preserved.
CREATE INDEX crm_identity_active_email_lookup
 ON crm_contact_point_records(tenant,json_extract(state,'$.normalized_value'),party_id,id)
 WHERE json_extract(state,'$.kind')='email' AND json_extract(state,'$.status')='active';

-- #561: bounded dry-run lookup of previously prepared targets within the same job.
-- No additional owner state; this index is derived from the immutable row codec.
CREATE INDEX crm_customer_data_import_rows_prepared_target
 ON crm_customer_data_import_rows(tenant,job_id,json_extract(state,'$.prepared_party.party_id'))
 WHERE status='valid';

-- The existing 0023 trigger guards roots and exact Party versions. Also guard
-- the original owner's 64-hop invariant inside the same insert transaction:
-- another merge can otherwise lengthen an incoming path after preflight.
CREATE TRIGGER crm_identity_merge_depth_guard BEFORE INSERT ON crm_identity_merge_records
WHEN NEW.status='active' BEGIN
 SELECT CASE WHEN EXISTS (
  WITH RECURSIVE incoming(party_id,depth) AS (
   SELECT NEW.source_party,0
   UNION ALL SELECT edge.source_party,incoming.depth+1
   FROM crm_identity_merge_records edge JOIN incoming
    ON edge.survivor_party=incoming.party_id
   WHERE edge.tenant=NEW.tenant AND edge.status='active' AND incoming.depth<64
  )
  SELECT 1 FROM incoming WHERE depth=64
 ) THEN RAISE(ABORT,'IDENTITY_RESOLUTION_MERGE_GRAPH_DEPTH_EXCEEDED') END;
END;

-- Subject-filtered reads of committed original data-operation records.
-- A whole source/export artifact may contain multiple subjects.
CREATE INDEX crm_customer_data_import_rows_subject
 ON crm_customer_data_import_rows(tenant,json_extract(state,'$.target_party_id'),job_id,row_position)
 WHERE status='succeeded';
CREATE INDEX crm_customer_data_export_selection_subject
 ON crm_customer_data_export_selection(tenant,party_id,job_id);

-- #561: original identity-owner reference snapshot at the merge commit.
-- Keys are original owner IDs (or exact compound keys), not copies of values.
-- The source-identity observed version is its recorded Party version; an
-- export selection is immutable version 1. No historic backfill is possible.
CREATE TABLE crm_identity_merge_reference_snapshots (
 tenant TEXT NOT NULL,
 operation_id TEXT NOT NULL,
 scope_version INTEGER NOT NULL CHECK(scope_version=1),
 PRIMARY KEY(tenant,operation_id),
 FOREIGN KEY(tenant,operation_id) REFERENCES crm_identity_merge_records(tenant,id)
);
CREATE TABLE crm_identity_merge_original_references (
 tenant TEXT NOT NULL,
 operation_id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 resource_kind TEXT NOT NULL,
 record_key TEXT NOT NULL,
 observed_version INTEGER NOT NULL CHECK(observed_version>0),
 PRIMARY KEY(tenant,operation_id,party_id,resource_kind,record_key),
 FOREIGN KEY(tenant,operation_id) REFERENCES crm_identity_merge_records(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id)
);
-- One transaction with the owner merge INSERT, receipt and audit. No SQL
-- writes to the referenced owners, no reparent or destructive merge.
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
 INSERT INTO crm_identity_merge_reference_snapshots(tenant,operation_id,scope_version)
 VALUES(NEW.tenant,NEW.id,1);
END;
CREATE TRIGGER crm_identity_reference_insert_guard
BEFORE INSERT ON crm_identity_merge_original_references
WHEN EXISTS(SELECT 1 FROM crm_identity_merge_reference_snapshots
 WHERE tenant=NEW.tenant AND operation_id=NEW.operation_id)
BEGIN SELECT RAISE(ABORT,'IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_reference_no_update BEFORE UPDATE ON crm_identity_merge_original_references
BEGIN SELECT RAISE(ABORT,'IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_reference_no_delete BEFORE DELETE ON crm_identity_merge_original_references
BEGIN SELECT RAISE(ABORT,'IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_snapshot_no_update BEFORE UPDATE ON crm_identity_merge_reference_snapshots
BEGIN SELECT RAISE(ABORT,'IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_snapshot_no_delete BEFORE DELETE ON crm_identity_merge_reference_snapshots
BEGIN SELECT RAISE(ABORT,'IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE'); END;

-- Filter the newly enumerated references by the original subject before
-- counting/capturing. The indexes contain no copied authoritative payload.
CREATE INDEX crm_identity_import_prepared_party_lookup
 ON crm_customer_data_import_rows(tenant,json_extract(state,'$.prepared_party.party_id'));
CREATE INDEX crm_identity_privacy_submitted_party_lookup
 ON crm_privacy_case_records(tenant,json_extract(state,'$.subject_binding.submitted_party_id'));
CREATE INDEX crm_identity_privacy_canonical_party_lookup
 ON crm_privacy_case_records(tenant,json_extract(state,'$.subject_binding.canonical_party_id'));
