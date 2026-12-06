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
