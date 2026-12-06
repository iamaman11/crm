-- Index original ContactPoint state for identity observation reads.
-- No master copy or cross-owner mutation; existing contact rows are preserved.
CREATE INDEX crm_identity_active_email_lookup
 ON crm_contact_point_records(tenant,json_extract(state,'$.normalized_value'),party_id,id)
 WHERE json_extract(state,'$.kind')='email' AND json_extract(state,'$.status')='active';
