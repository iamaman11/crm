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
