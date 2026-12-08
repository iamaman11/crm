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
CREATE INDEX crm_customer_data_import_prepared_subject
 ON crm_customer_data_import_rows(tenant,json_extract(state,'$.prepared_party.party_id'),job_id,row_position)
 WHERE status IN ('valid','failed_retryable');
CREATE INDEX crm_customer_data_import_invalid_source
 ON crm_customer_data_import_rows(tenant,source_external_id_sha256,job_id,row_position)
 WHERE status='invalid';
CREATE INDEX crm_customer_data_export_selection_subject
 ON crm_customer_data_export_selection(tenant,party_id,job_id);

-- #561: original Parties owner, exact field observation evidence for each
-- committed named-source import row. Store a digest, not a second Party value.
-- Older source bindings are not backfilled with fabricated historical evidence.
CREATE TABLE crm_party_source_field_observations (
 tenant TEXT NOT NULL,
 operation_key TEXT NOT NULL,
 source_id TEXT NOT NULL,
 external_id_sha256 TEXT NOT NULL,
 party_id TEXT NOT NULL,
 party_version INTEGER NOT NULL CHECK(party_version>0),
 field_path TEXT NOT NULL CHECK(field_path IN ('display_name','kind')),
 value_sha256 TEXT NOT NULL CHECK(length(value_sha256)=64 AND value_sha256 NOT GLOB '*[^0-9a-f]*'),
 observation_kind TEXT NOT NULL CHECK(observation_kind IN ('created_from_source','matched_source_value')),
 PRIMARY KEY(tenant,operation_key,party_id,field_path),
 FOREIGN KEY(tenant,operation_key) REFERENCES crm_party_import_receipts(tenant,key),
 FOREIGN KEY(tenant,source_id,external_id_sha256) REFERENCES crm_party_source_identities(tenant,source_id,external_id_sha256),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id)
);
CREATE INDEX crm_party_source_field_observations_party
 ON crm_party_source_field_observations(tenant,party_id,source_id,party_version);
CREATE TRIGGER crm_party_source_field_observation_guard
BEFORE INSERT ON crm_party_source_field_observations BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_party_import_receipts r
   JOIN crm_party_source_identities b ON b.tenant=r.tenant AND b.source_id=r.source_id
   JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
   WHERE r.tenant=NEW.tenant AND r.key=NEW.operation_key AND r.source_id=NEW.source_id
     AND b.external_id_sha256=NEW.external_id_sha256 AND b.party_id=NEW.party_id
     AND b.party_version=NEW.party_version AND p.version=NEW.party_version
     AND (NEW.observation_kind='matched_source_value'
       OR (NEW.party_version=1 AND p.request_id=r.request_id AND b.request_id=r.request_id))
     AND (SELECT COUNT(*) FROM crm_party_source_field_observations o
       WHERE o.tenant=r.tenant AND o.operation_key=r.key AND o.field_path=NEW.field_path)<r.row_count
 ) THEN RAISE(ABORT,'PARTY_SOURCE_FIELD_EVIDENCE_CONFLICT') END;
END;
CREATE TRIGGER crm_party_source_field_observation_no_update
BEFORE UPDATE ON crm_party_source_field_observations
BEGIN SELECT RAISE(ABORT,'PARTY_SOURCE_FIELD_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_party_source_field_observation_no_delete
BEFORE DELETE ON crm_party_source_field_observations
BEGIN SELECT RAISE(ABORT,'PARTY_SOURCE_FIELD_EVIDENCE_IMMUTABLE'); END;

-- Original Identity Resolution duplicate candidate aggregate, distinct from
-- canonical merge lineage. No Party or ContactPoint mutations.
CREATE TABLE crm_identity_candidate_cases (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 left_party TEXT NOT NULL,
 right_party TEXT NOT NULL,
 left_contact TEXT NOT NULL,
 right_contact TEXT NOT NULL,
 left_contact_version INTEGER NOT NULL CHECK(left_contact_version>0),
 right_contact_version INTEGER NOT NULL CHECK(right_contact_version>0),
 state TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 status TEXT NOT NULL CHECK(status IN ('open','dismissed','confirmed_duplicate')),
 last_action TEXT NOT NULL CHECK(last_action IN ('register','refresh','confirm','dismiss','reopen')),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,left_party,right_party),
 FOREIGN KEY(tenant,left_party) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,right_party) REFERENCES crm_party_records(tenant,id),
 CHECK(left_party<right_party)
);
CREATE INDEX crm_identity_candidate_right_party ON crm_identity_candidate_cases(tenant,right_party,id);
CREATE TABLE crm_identity_candidate_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_identity_candidate_receipt_no_update BEFORE UPDATE ON crm_identity_candidate_receipts
BEGIN SELECT RAISE(ABORT,'IDENTITY_CANDIDATE_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_candidate_receipt_no_delete BEFORE DELETE ON crm_identity_candidate_receipts
BEGIN SELECT RAISE(ABORT,'IDENTITY_CANDIDATE_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_identity_candidate_no_delete BEFORE DELETE ON crm_identity_candidate_cases
BEGIN SELECT RAISE(ABORT,'IDENTITY_CANDIDATE_HISTORY_IMMUTABLE'); END;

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
       AND json_extract(a.state,'$.kind')='email' AND json_extract(b.state,'$.kind')='email'
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;
CREATE TRIGGER crm_identity_candidate_update_guard BEFORE UPDATE ON crm_identity_candidate_cases BEGIN
 SELECT CASE WHEN NEW.tenant!=OLD.tenant
  OR NEW.id!=OLD.id
  OR NEW.left_party!=OLD.left_party
  OR NEW.right_party!=OLD.right_party
  OR NEW.version!=OLD.version+1
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_TRANSITION_INVALID') END;
 SELECT CASE WHEN NOT ((OLD.status='open' AND NEW.last_action='refresh' AND NEW.status='open')
        OR (OLD.status='open' AND NEW.last_action='confirm' AND NEW.status='confirmed_duplicate')
        OR (OLD.status='open' AND NEW.last_action='dismiss' AND NEW.status='dismissed')
        OR (OLD.status!='open' AND NEW.last_action='reopen' AND NEW.status='open'))
  OR json_extract(NEW.state,'$.created_at_unix_nanos') IS NOT json_extract(OLD.state,'$.created_at_unix_nanos')
  OR json_extract(NEW.state,'$.updated_at_unix_nanos')<=json_extract(OLD.state,'$.updated_at_unix_nanos')
  OR (NEW.last_action!='reopen' AND
       COALESCE(json_extract(NEW.state,'$.superseded_decisions'),'[]')!=
       COALESCE(json_extract(OLD.state,'$.superseded_decisions'),'[]'))
  OR (NEW.last_action='reopen' AND (
       COALESCE(json_array_length(NEW.state,'$.superseded_decisions'),0)!=
          COALESCE(json_array_length(OLD.state,'$.superseded_decisions'),0)+1
       OR json_remove(json_extract(NEW.state,'$.superseded_decisions'),'$[#-1]')!=
          COALESCE(json_extract(OLD.state,'$.superseded_decisions'),'[]')
       OR json_extract(NEW.state,'$.superseded_decisions[#-1].version') IS NOT OLD.version
       OR json_extract(NEW.state,'$.superseded_decisions[#-1].status') IS NOT OLD.status
       OR json_extract(NEW.state,'$.superseded_decisions[#-1].reason') IS NOT json_extract(OLD.state,'$.decision_reason')
       OR json_extract(NEW.state,'$.superseded_decisions[#-1].evidence_count') IS NOT json_array_length(OLD.state,'$.evidence_history')
       OR json_extract(NEW.state,'$.superseded_decisions[#-1].decided_at_unix_nanos') IS NOT json_extract(OLD.state,'$.updated_at_unix_nanos')
       OR json_extract(NEW.state,'$.decision_reason') IS NOT NULL
       OR json_extract(NEW.state,'$.evidence_history[#-1].generated_at_unix_nanos')<=json_extract(OLD.state,'$.updated_at_unix_nanos')
       OR (NEW.left_contact=OLD.left_contact AND NEW.right_contact=OLD.right_contact
          AND NEW.left_contact_version=OLD.left_contact_version AND NEW.right_contact_version=OLD.right_contact_version
          AND json_extract(NEW.state,'$.evidence_history[#-1].left_party_version')=json_extract(OLD.state,'$.evidence_history[#-1].left_party_version')
          AND json_extract(NEW.state,'$.evidence_history[#-1].right_party_version')=json_extract(OLD.state,'$.evidence_history[#-1].right_party_version'))))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_TRANSITION_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.state,'$.case_id') IS NOT NEW.id
  OR json_extract(NEW.state,'$.left_party_id') IS NOT NEW.left_party
  OR json_extract(NEW.state,'$.right_party_id') IS NOT NEW.right_party
  OR json_extract(NEW.state,'$.version') IS NOT NEW.version
  OR json_extract(NEW.state,'$.status') IS NOT NEW.status
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_TRANSITION_INVALID') END;
 SELECT CASE WHEN (NEW.last_action IN ('refresh','reopen') AND (json_array_length(NEW.state,'$.evidence_history')!=json_array_length(OLD.state,'$.evidence_history')+1
       OR json_remove(json_extract(NEW.state,'$.evidence_history'),'$[#-1]')!=json_extract(OLD.state,'$.evidence_history')))
  OR (NEW.last_action NOT IN ('refresh','reopen') AND (NEW.left_contact!=OLD.left_contact OR NEW.right_contact!=OLD.right_contact
       OR NEW.left_contact_version!=OLD.left_contact_version OR NEW.right_contact_version!=OLD.right_contact_version
       OR json_extract(NEW.state,'$.evidence_history')!=json_extract(OLD.state,'$.evidence_history')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_TRANSITION_INVALID') END;
END;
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
       AND json_extract(a.state,'$.kind')='email' AND json_extract(b.state,'$.kind')='email'
       AND json_extract(a.state,'$.status')='active' AND json_extract(b.state,'$.status')='active'
       AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
       AND (NEW.last_action!='confirm' OR
         (json_extract(a.state,'$.verification.state')='verified' AND json_extract(b.state,'$.verification.state')='verified')))
 THEN RAISE(ABORT,'IDENTITY_CANDIDATE_SOURCE_CHANGED') END;
END;
CREATE TRIGGER crm_identity_candidate_created AFTER INSERT ON crm_identity_candidate_cases BEGIN
 INSERT INTO crm_identity_candidate_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'identity_resolution.candidate.'||NEW.last_action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_identity_candidate_updated AFTER UPDATE ON crm_identity_candidate_cases BEGIN
 INSERT INTO crm_identity_candidate_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'identity_resolution.candidate.'||NEW.last_action,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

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


-- Subject-filtered keyset scans for Party source provenance references.
CREATE INDEX crm_party_source_identity_privacy
 ON crm_party_source_identities(tenant,party_id,source_id,external_id_sha256);
CREATE INDEX crm_party_source_observation_privacy
 ON crm_party_source_field_observations(tenant,party_id,operation_key,field_path);


-- Reviewed pairs cannot bypass their review using the legacy manual route.
-- The original lineage state and receipt preserve the exact review reference.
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
    AND json_extract(a.state,'$.kind')='email' AND json_extract(b.state,'$.kind')='email'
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
CREATE TRIGGER crm_identity_merge_review_immutable BEFORE UPDATE ON crm_identity_merge_records
WHEN json_extract(NEW.state,'$.decision_ref') IS NOT json_extract(OLD.state,'$.decision_ref')
BEGIN SELECT RAISE(ABORT,'IDENTITY_MERGE_DECISION_IMMUTABLE'); END;

-- Merge selection is immutable, including when a later unmerge is recorded.
-- Existing historical records without complete selection are not rewritten.
CREATE TRIGGER crm_identity_merge_selection_immutable BEFORE UPDATE ON crm_identity_merge_records
WHEN json_extract(NEW.state,'$.survivorship') IS NOT json_extract(OLD.state,'$.survivorship')
 OR json_extract(NEW.state,'$.source_party_version') IS NOT json_extract(OLD.state,'$.source_party_version')
 OR json_extract(NEW.state,'$.survivor_party_version') IS NOT json_extract(OLD.state,'$.survivor_party_version')
 OR json_extract(NEW.state,'$.decided_by') IS NOT json_extract(OLD.state,'$.decided_by')
 OR json_extract(NEW.state,'$.reason') IS NOT json_extract(OLD.state,'$.reason')
 OR json_extract(NEW.state,'$.created_at_unix_nanos') IS NOT json_extract(OLD.state,'$.created_at_unix_nanos')
BEGIN SELECT RAISE(ABORT,'IDENTITY_MERGE_SELECTION_IMMUTABLE'); END;

-- Rule v1 accepts unique current source authorship, not mere observation.
-- The chosen Party version and digest are already pinned by the original
-- lineage codec and Party CAS. Author observations are immutable; the source
-- owner only permits authored observations for the original creation version.
CREATE TRIGGER crm_identity_merge_name_authorship_guard BEFORE INSERT ON crm_identity_merge_records
WHEN json_extract(NEW.state,'$.survivorship[0].evidence_ref')='prefer_source_authorship_v1'
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_party_records a JOIN crm_party_records b ON b.tenant=a.tenant
   JOIN crm_party_source_field_observations o ON o.tenant=b.tenant AND o.party_id=b.id
   WHERE a.tenant=NEW.tenant AND a.id=NEW.source_party AND b.id=NEW.survivor_party
    AND a.version=json_extract(NEW.state,'$.source_party_version')
    AND b.version=json_extract(NEW.state,'$.survivor_party_version')
    AND json_extract(a.state,'$.kind')=json_extract(b.state,'$.kind')
    AND json_extract(a.state,'$.display_name')!=json_extract(b.state,'$.display_name')
    AND json_extract(NEW.state,'$.survivorship[0].field_path')='display_name'
    AND json_extract(NEW.state,'$.survivorship[0].provenance_party_id')=b.id
    AND json_extract(NEW.state,'$.survivorship[0].provenance_party_version')=b.version
    AND o.party_version=b.version AND o.field_path='display_name'
    AND o.observation_kind='created_from_source'
    AND o.value_sha256=json_extract(NEW.state,'$.survivorship[0].source_value_sha256')
    AND NOT EXISTS(SELECT 1 FROM crm_party_source_field_observations other
      WHERE other.tenant=a.tenant AND other.party_id=a.id AND other.party_version=a.version
        AND other.field_path='display_name' AND other.observation_kind='created_from_source')
 ) THEN RAISE(ABORT,'IDENTITY_NAME_RULE_NOT_SATISFIED') END;
END;

-- #561: original EnrichmentRequest aggregate, unassessed local drafts only.
CREATE TABLE crm_enrichment_requests (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 state TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0),
 status TEXT NOT NULL CHECK(status IN ('created','queued','dispatched','suggestions_materialized','failed_retryable','failed_terminal','cancelled','expired')),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 authorization_contact_id TEXT,
 authorization_contact_version INTEGER,
 CHECK((authorization_contact_id IS NULL AND authorization_contact_version IS NULL)
    OR (authorization_contact_id IS NOT NULL AND authorization_contact_version>0)),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,authorization_contact_id) REFERENCES crm_contact_point_records(tenant,id)
);
CREATE INDEX crm_enrichment_request_party ON crm_enrichment_requests(tenant,party_id,id);
CREATE TABLE crm_enrichment_request_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL,
 version INTEGER NOT NULL,
 original_request_id TEXT NOT NULL,
 provider_receipt_id TEXT,
 provider_generation INTEGER,
 provider_response_state TEXT,
 suggestion_states TEXT,
 provider_actor TEXT,
 CHECK((provider_receipt_id IS NULL AND provider_generation IS NULL AND provider_response_state IS NULL AND suggestion_states IS NULL AND provider_actor IS NULL)
    OR (provider_receipt_id IS NOT NULL AND provider_generation IS NOT NULL AND provider_generation BETWEEN 0 AND 100
      AND provider_response_state IS NOT NULL AND json_valid(provider_response_state)
      AND suggestion_states IS NOT NULL AND json_valid(suggestion_states) AND json_type(suggestion_states)='array'
      AND provider_actor IS NOT NULL AND length(provider_actor)>0)),
 PRIMARY KEY(tenant,key)
);
CREATE INDEX crm_enrichment_request_receipt_subject
 ON crm_enrichment_request_receipts(tenant,json_extract(state,'$.target.resource_id'),key);
CREATE UNIQUE INDEX crm_enrichment_response_identity ON crm_enrichment_request_receipts(tenant,provider_receipt_id)
 WHERE provider_receipt_id IS NOT NULL;
CREATE UNIQUE INDEX crm_enrichment_response_generation ON crm_enrichment_request_receipts(tenant,json_extract(state,'$.request_id'),provider_generation)
 WHERE provider_receipt_id IS NOT NULL;
CREATE TRIGGER crm_enrichment_request_create_guard BEFORE INSERT ON crm_enrichment_requests BEGIN
 SELECT CASE WHEN NEW.version!=1
  OR NEW.status NOT IN ('created','queued')
  OR json_extract(NEW.state,'$.request_id') IS NOT NEW.id
  OR json_extract(NEW.state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.state,'$.target.resource_id') IS NOT NEW.party_id
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.state,'$.status') IS NOT NEW.status
  OR (NEW.status='created' AND (
   json_extract(NEW.state,'$.policy_evidence.legal_basis_code') IS NOT 'not_assessed'
   OR json_extract(NEW.state,'$.policy_evidence.consent_evidence_reference') IS NOT NULL
   OR NEW.authorization_contact_id IS NOT NULL))
  OR (NEW.status='queued' AND (
   json_extract(NEW.state,'$.policy_evidence.legal_basis_code') IS NOT 'consent.affirmative'
   OR COALESCE(json_extract(NEW.state,'$.policy_evidence.consent_evidence_reference'),'') NOT LIKE 'own-enrichment:%'
   OR NEW.authorization_contact_id IS NULL OR NOT EXISTS(
    SELECT 1 FROM crm_contact_point_records c JOIN crm_party_records p ON p.tenant=c.tenant AND p.id=c.party_id
    WHERE c.tenant=NEW.tenant AND c.id=NEW.authorization_contact_id AND c.party_id=NEW.party_id
      AND c.version=NEW.authorization_contact_version
      AND json_extract(p.state,'$.kind')='person'
      AND json_extract(c.state,'$.kind')='email' AND json_extract(c.state,'$.status')='active'
      AND json_extract(c.state,'$.normalized_value')=NEW.actor
      AND json_extract(c.state,'$.verification.state')='verified'
      AND json_extract(c.state,'$.verification.evidence_ref') LIKE 'access-email:%')))
  OR json_extract(NEW.state,'$.response_receipt_id') IS NOT NULL
  OR json_extract(NEW.state,'$.last_safe_failure_code') IS NOT NULL
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.state,'$.retry_generation') IS NOT 0
  OR json_extract(NEW.state,'$.target.target_field') IS NOT 'party_display_name'
  OR json_extract(NEW.state,'$.requested_fields') IS NOT '["party_display_name"]'
  OR json_extract(NEW.state,'$.created_at_unix_ms') IS NOT json_extract(NEW.state,'$.updated_at_unix_ms')
  OR json_extract(NEW.state,'$.requested_by') IS NOT NEW.actor
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.state,'$.idempotency_key') IS NOT NEW.idem_key
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id
    AND p.version=json_extract(NEW.state,'$.target.resource_version'))
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
    AND (m.source_party=NEW.party_id OR m.survivor_party=NEW.party_id))
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_enrichment_profiles p JOIN crm_enrichment_mappings m ON m.tenant=p.tenant
    WHERE (
     p.tenant=NEW.tenant
     AND p.id=json_extract(NEW.state,'$.provider_profile_version_id')
     AND m.id=json_extract(NEW.state,'$.mapping_version_id')
     AND json_extract(m.state,'$.provider_profile_version_id')=p.id
     AND json_extract(m.state,'$.target_field')=json_extract(NEW.state,'$.target.target_field')
   )
   AND (
     json_extract(p.state,'$.effective_at_unix_ms')<=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
     AND (json_extract(p.state,'$.expires_at_unix_ms') IS NULL OR
      json_extract(p.state,'$.expires_at_unix_ms')>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))
     AND EXISTS(SELECT 1 FROM json_each(p.state,'$.supported_target_fields') WHERE value=json_extract(NEW.state,'$.target.target_field'))
     AND EXISTS(SELECT 1 FROM json_each(p.state,'$.purpose_codes') WHERE value=json_extract(NEW.state,'$.policy_evidence.purpose_code'))
   )
  )
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_INVALID') END;
END;
-- Original owner supplies a fully validated state. SQL protects the exact CAS,
-- lineage and atomic transition; it is not a provider authentication boundary.
CREATE TRIGGER crm_enrichment_request_finish_guard BEFORE UPDATE ON crm_enrichment_requests BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant
  OR NEW.id IS NOT OLD.id
  OR NEW.party_id IS NOT OLD.party_id
  OR NEW.version!=OLD.version+1
  OR NEW.authorization_contact_id IS NOT OLD.authorization_contact_id
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_TRANSITION_INVALID') END;
 SELECT CASE WHEN NEW.authorization_contact_version IS NOT OLD.authorization_contact_version
  OR json_extract(NEW.state,'$.status') IS NOT NEW.status
  OR json_extract(NEW.state,'$.updated_at_unix_ms')<json_extract(OLD.state,'$.updated_at_unix_ms')
  OR json_remove(NEW.state,'$.status','$.updated_at_unix_ms','$.retry_generation','$.response_receipt_id','$.last_safe_failure_code')
     !=json_remove(OLD.state,'$.status','$.updated_at_unix_ms','$.retry_generation','$.response_receipt_id','$.last_safe_failure_code')
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_TRANSITION_INVALID') END;
 SELECT CASE WHEN NOT COALESCE((
   (OLD.status IN ('created','queued') AND NEW.status IN ('cancelled','expired')
    AND json_remove(NEW.state,'$.status','$.updated_at_unix_ms')=json_remove(OLD.state,'$.status','$.updated_at_unix_ms')
    AND (NEW.status!='expired' OR (json_extract(NEW.state,'$.updated_at_unix_ms')>=json_extract(OLD.state,'$.expires_at_unix_ms')
      AND json_extract(OLD.state,'$.expires_at_unix_ms')<=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))))
   OR
   (OLD.status IN ('queued','failed_retryable') AND NEW.status='dispatched'
    AND json_extract(NEW.state,'$.retry_generation')=json_extract(OLD.state,'$.retry_generation')+CASE OLD.status WHEN 'failed_retryable' THEN 1 ELSE 0 END
    AND json_extract(NEW.state,'$.retry_generation')<=100
    AND json_extract(NEW.state,'$.response_receipt_id') IS NULL
    AND json_extract(NEW.state,'$.last_safe_failure_code') IS NULL
    AND json_extract(NEW.state,'$.updated_at_unix_ms')<json_extract(OLD.state,'$.deadline_at_unix_ms')
    AND json_extract(NEW.state,'$.updated_at_unix_ms')<json_extract(OLD.state,'$.expires_at_unix_ms')
    AND json_extract(OLD.state,'$.policy_evidence.legal_basis_code')='consent.affirmative'
    AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=OLD.tenant
      AND u.active=1 AND u.role='admin' AND instr(u.email,'@')>0 AND u.email NOT LIKE 'service:%')
    AND EXISTS(SELECT 1 FROM crm_contact_point_records c JOIN crm_party_records p ON p.tenant=c.tenant AND p.id=c.party_id
      WHERE c.tenant=OLD.tenant AND c.id=OLD.authorization_contact_id AND c.party_id=OLD.party_id
      AND c.version=OLD.authorization_contact_version
      AND p.version=json_extract(OLD.state,'$.target.resource_version')
      AND json_extract(p.state,'$.kind')='person'
      AND json_extract(c.state,'$.kind')='email' AND json_extract(c.state,'$.status')='active'
      AND json_extract(c.state,'$.normalized_value')=json_extract(OLD.state,'$.requested_by')
      AND json_extract(c.state,'$.verification.state')='verified'
      AND json_extract(c.state,'$.verification.evidence_ref') LIKE 'access-email:%'
      AND (json_extract(c.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_from_unix_nanos') AS INTEGER)<=CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER))
      AND (json_extract(c.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_until_unix_nanos') AS INTEGER)>CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER)))
    AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=OLD.tenant AND m.status='active'
      AND (m.source_party=OLD.party_id OR m.survivor_party=OLD.party_id))
    AND EXISTS(SELECT 1 FROM crm_enrichment_profiles p JOIN crm_enrichment_mappings m ON m.tenant=p.tenant
      WHERE p.tenant=OLD.tenant AND p.id=json_extract(OLD.state,'$.provider_profile_version_id')
      AND m.id=json_extract(OLD.state,'$.mapping_version_id')
      AND json_extract(m.state,'$.provider_profile_version_id')=p.id
      AND json_extract(m.state,'$.target_field')=json_extract(OLD.state,'$.target.target_field')
      AND json_extract(p.state,'$.effective_at_unix_ms')<=json_extract(NEW.state,'$.updated_at_unix_ms')
      AND (json_extract(p.state,'$.expires_at_unix_ms') IS NULL OR json_extract(p.state,'$.expires_at_unix_ms')>json_extract(NEW.state,'$.updated_at_unix_ms'))
      AND EXISTS(SELECT 1 FROM json_each(p.state,'$.purpose_codes') WHERE value=json_extract(OLD.state,'$.policy_evidence.purpose_code'))))
   OR
   (OLD.status='dispatched' AND NEW.status IN ('suggestions_materialized','failed_retryable','failed_terminal')
    AND EXISTS(SELECT 1 FROM crm_enrichment_request_receipts r WHERE r.tenant=NEW.tenant AND r.key=NEW.idem_key
      AND r.provider_receipt_id IS NOT NULL AND r.version=NEW.version AND r.state=NEW.state
      AND r.digest=NEW.idem_digest AND r.original_request_id=NEW.request_id AND r.provider_actor=NEW.actor))
  ),0)
 THEN RAISE(ABORT,'ENRICHMENT_REQUEST_DRAFT_TRANSITION_INVALID') END;
END;

-- The existing immutable request mutation receipt is the atomic commit record
-- for a provider response. It contains the original owner codec states, never
-- raw payloads or browser assertions. No second request snapshot is written.
CREATE TRIGGER crm_enrichment_provider_response_guard BEFORE INSERT ON crm_enrichment_request_receipts
 WHEN NEW.provider_receipt_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_enrichment_requests q
  JOIN crm_enrichment_profiles p ON p.tenant=q.tenant AND p.id=json_extract(q.state,'$.provider_profile_version_id')
  JOIN crm_enrichment_mappings m ON m.tenant=q.tenant AND m.id=json_extract(q.state,'$.mapping_version_id')
  WHERE (
     q.tenant=NEW.tenant
     AND q.id=json_extract(NEW.state,'$.request_id')
     AND q.status='dispatched'
     AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.provider_actor AND u.tenant_id=q.tenant
     AND u.active=1 AND u.role='admin' AND instr(u.email,'@')>0 AND u.email NOT LIKE 'service:%')
     AND NEW.version=q.version+1
   )
   AND (
     NEW.provider_generation=json_extract(q.state,'$.retry_generation')
     AND json_extract(NEW.state,'$.retry_generation')=NEW.provider_generation
     AND json_remove(NEW.state,'$.status','$.updated_at_unix_ms','$.response_receipt_id','$.last_safe_failure_code')
       =json_remove(q.state,'$.status','$.updated_at_unix_ms','$.response_receipt_id','$.last_safe_failure_code')
     AND json_extract(NEW.provider_response_state,'$.receipt_id')=NEW.provider_receipt_id
     AND json_extract(NEW.provider_response_state,'$.request_id')=q.id
   )
   AND (
     json_extract(NEW.provider_response_state,'$.provider_profile_version_id')=p.id
     AND json_extract(NEW.provider_response_state,'$.mapping_version_id')=m.id
     AND json_extract(m.state,'$.provider_profile_version_id')=p.id
     AND json_extract(m.state,'$.target_field')=json_extract(q.state,'$.target.target_field')
     AND json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms')>=json_extract(q.state,'$.updated_at_unix_ms')
   )
   AND (
     json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms')<=json_extract(NEW.state,'$.updated_at_unix_ms')
     AND json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms')<json_extract(q.state,'$.deadline_at_unix_ms')
     AND json_extract(NEW.state,'$.updated_at_unix_ms')<json_extract(q.state,'$.expires_at_unix_ms')
     AND json_extract(p.state,'$.effective_at_unix_ms')<=json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms')
     AND (json_extract(p.state,'$.expires_at_unix_ms') IS NULL OR json_extract(p.state,'$.expires_at_unix_ms')>json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms'))
   )
   AND (
     (json_extract(p.state,'$.raw_payload_policy')!='digest_only' OR json_extract(NEW.provider_response_state,'$.protected_evidence_reference') IS NULL)
     AND json_array_length(NEW.suggestion_states)<=json_extract(m.state,'$.maximum_suggestions_per_response')
     AND (SELECT COUNT(DISTINCT json_extract(value,'$.suggestion_id')) FROM json_each(NEW.suggestion_states))=json_array_length(NEW.suggestion_states)
     AND NOT EXISTS(SELECT 1 FROM json_each(NEW.suggestion_states) s WHERE s.type!='text' OR NOT COALESCE((
     json_extract(s.value,'$.request_id')=q.id
     AND length(json_extract(s.value,'$.proposed_value'))>0
     AND json_extract(s.value,'$.response_receipt_id')=NEW.provider_receipt_id
     AND json_extract(s.value,'$.provider_profile_version_id')=p.id
     AND json_extract(s.value,'$.mapping_version_id')=m.id
     AND json_extract(s.value,'$.target')=json_extract(q.state,'$.target')
     AND json_extract(s.value,'$.retrieved_at_unix_ms')=json_extract(NEW.provider_response_state,'$.retrieved_at_unix_ms')
     AND json_extract(s.value,'$.purpose_code')=json_extract(q.state,'$.policy_evidence.purpose_code')
     AND json_extract(s.value,'$.legal_basis_code')=json_extract(q.state,'$.policy_evidence.legal_basis_code')
     AND json_extract(s.value,'$.consent_evidence_reference') IS json_extract(q.state,'$.policy_evidence.consent_evidence_reference')
     AND json_extract(s.value,'$.license_id')=json_extract(p.state,'$.license_id')
     AND json_extract(s.value,'$.permitted_use_class')=json_extract(p.state,'$.permitted_use_class')
     AND json_extract(s.value,'$.residency_region')=json_extract(p.state,'$.residency_region')
     AND json_extract(s.value,'$.retention_days')=json_extract(p.state,'$.retention_days')
     AND (json_extract(m.state,'$.confidence_required')=0 OR json_extract(s.value,'$.confidence_basis_points') IS NOT NULL)
     AND (json_extract(NEW.provider_response_state,'$.protected_evidence_reference') IS NULL OR EXISTS(
       SELECT 1 FROM json_each(s.value,'$.evidence_references') e WHERE e.value=json_extract(NEW.provider_response_state,'$.protected_evidence_reference')))
   ),0))
     AND (
    (json_extract(NEW.provider_response_state,'$.response_class') IN ('success','no_match')
      AND EXISTS(SELECT 1 FROM crm_contact_point_records c
        WHERE c.tenant=q.tenant AND c.id=q.authorization_contact_id AND c.party_id=q.party_id
        AND c.version=q.authorization_contact_version
        AND json_extract(c.state,'$.kind')='email' AND json_extract(c.state,'$.status')='active'
        AND json_extract(c.state,'$.normalized_value')=json_extract(q.state,'$.requested_by')
        AND json_extract(c.state,'$.verification.state')='verified'
        AND json_extract(c.state,'$.verification.evidence_ref') LIKE 'access-email:%'
        AND (json_extract(c.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_from_unix_nanos') AS INTEGER)<=CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER))
        AND (json_extract(c.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_until_unix_nanos') AS INTEGER)>CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER)))
      AND json_extract(NEW.state,'$.status')='suggestions_materialized'
      AND json_extract(NEW.state,'$.response_receipt_id')=NEW.provider_receipt_id
      AND json_extract(NEW.state,'$.last_safe_failure_code') IS NULL
      AND ((json_extract(NEW.provider_response_state,'$.response_class')='success' AND json_array_length(NEW.suggestion_states)>0)
        OR (json_extract(NEW.provider_response_state,'$.response_class')='no_match' AND json_array_length(NEW.suggestion_states)=0)))
    OR
    (json_extract(NEW.provider_response_state,'$.response_class') IN ('retryable_failure','terminal_failure')
      AND json_extract(NEW.state,'$.status')=CASE json_extract(NEW.provider_response_state,'$.response_class') WHEN 'retryable_failure' THEN 'failed_retryable' ELSE 'failed_terminal' END
      AND json_extract(NEW.state,'$.response_receipt_id') IS NULL
      AND length(json_extract(NEW.state,'$.last_safe_failure_code'))>0
      AND json_array_length(NEW.suggestion_states)=0)
   )
   )
  )
 THEN RAISE(ABORT,'ENRICHMENT_RESPONSE_COMMIT_INVALID') END;
END;
CREATE TRIGGER crm_enrichment_provider_response_committed AFTER INSERT ON crm_enrichment_request_receipts
 WHEN NEW.provider_receipt_id IS NOT NULL BEGIN
 UPDATE crm_enrichment_requests SET state=NEW.state,version=NEW.version,status=json_extract(NEW.state,'$.status'),
   idem_key=NEW.key,idem_digest=NEW.digest,request_id=NEW.original_request_id,actor=NEW.provider_actor
 WHERE tenant=NEW.tenant AND id=json_extract(NEW.state,'$.request_id') AND status='dispatched' AND version=NEW.version-1;
 SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT,'ENRICHMENT_RESPONSE_CAS_CONFLICT') END;
END;
CREATE TRIGGER crm_enrichment_request_no_delete BEFORE DELETE ON crm_enrichment_requests
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REQUEST_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_request_receipt_no_update BEFORE UPDATE ON crm_enrichment_request_receipts
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REQUEST_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_request_receipt_no_delete BEFORE DELETE ON crm_enrichment_request_receipts
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REQUEST_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_request_created AFTER INSERT ON crm_enrichment_requests BEGIN
 INSERT INTO crm_enrichment_request_receipts(tenant,key,digest,state,version,original_request_id) VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.version,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE NEW.status WHEN 'queued' THEN 'customer_enrichment.request.own_authorized_create' ELSE 'customer_enrichment.request.draft_create' END,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_enrichment_request_finished AFTER UPDATE ON crm_enrichment_requests BEGIN
 INSERT INTO crm_enrichment_request_receipts(tenant,key,digest,state,version,original_request_id)
 SELECT NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.version,NEW.request_id
 WHERE NEW.status NOT IN ('suggestions_materialized','failed_retryable','failed_terminal');
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE NEW.status
   WHEN 'expired' THEN 'customer_enrichment.request.draft_expire'
   WHEN 'cancelled' THEN 'customer_enrichment.request.draft_cancel'
   WHEN 'dispatched' THEN 'customer_enrichment.request.dispatch'
   ELSE 'customer_enrichment.response.commit' END,NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Immutable review decisions, with a per-suggestion optimistic sequence.
-- The review row is its own receipt. It never writes the Party master.
CREATE TABLE crm_enrichment_review_decisions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 request_id TEXT NOT NULL,
 response_receipt_id TEXT NOT NULL,
 suggestion_id TEXT NOT NULL,
 request_version INTEGER NOT NULL CHECK(request_version>0),
 version INTEGER NOT NULL CHECK(version>0),
 decision_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 trace TEXT NOT NULL,
 actor TEXT NOT NULL,
 policy_decision_id TEXT NOT NULL CHECK(length(policy_decision_id)>0),
 PRIMARY KEY(tenant,suggestion_id,version),
 UNIQUE(tenant,decision_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,request_id) REFERENCES crm_enrichment_requests(tenant,id)
);
CREATE INDEX crm_enrichment_review_request ON crm_enrichment_review_decisions(tenant,request_id,suggestion_id,version);
CREATE TRIGGER crm_enrichment_review_guard BEFORE INSERT ON crm_enrichment_review_decisions BEGIN
 SELECT CASE WHEN NEW.version!=COALESCE((SELECT MAX(d.version) FROM crm_enrichment_review_decisions d
   WHERE d.tenant=NEW.tenant AND d.suggestion_id=NEW.suggestion_id),0)+1
  OR json_extract(NEW.state,'$.decision_id') IS NOT NEW.decision_id
  OR json_extract(NEW.state,'$.suggestion_id') IS NOT NEW.suggestion_id
  OR json_extract(NEW.state,'$.reviewed_by') IS NOT NEW.actor
  OR json_extract(NEW.state,'$.policy_version') IS NOT '1.0.0'
 THEN RAISE(ABORT,'ENRICHMENT_REVIEW_BINDING_INVALID') END;
 SELECT CASE WHEN NOT COALESCE(json_extract(NEW.state,'$.kind') IN ('accepted','rejected'),0)
 THEN RAISE(ABORT,'ENRICHMENT_REVIEW_BINDING_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.state,'$.safe_reason_code') IS NOT CASE json_extract(NEW.state,'$.kind')
    WHEN 'accepted' THEN 'review.accepted' ELSE 'review.rejected' END
  OR json_extract(NEW.state,'$.approval_evidence_reference') IS NOT NULL
 THEN RAISE(ABORT,'ENRICHMENT_REVIEW_BINDING_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant
    AND u.active=1 AND u.role='admin' AND instr(u.email,'@')>0 AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'ENRICHMENT_REVIEW_BINDING_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
   SELECT 1 FROM crm_enrichment_requests q
   JOIN crm_enrichment_request_receipts r ON r.tenant=q.tenant AND r.provider_receipt_id=NEW.response_receipt_id
   JOIN json_each(r.suggestion_states) s
   WHERE (
     q.tenant=NEW.tenant
     AND q.id=NEW.request_id
     AND q.version=NEW.request_version
     AND q.status='suggestions_materialized'
     AND json_extract(q.state,'$.response_receipt_id')=NEW.response_receipt_id
   )
   AND (
     r.version=q.version
     AND json_extract(r.state,'$.request_id')=q.id
     AND json_extract(s.value,'$.suggestion_id')=NEW.suggestion_id
     AND length(json_extract(s.value,'$.proposed_value'))>0
     AND json_extract(NEW.state,'$.target_resource_version')=json_extract(s.value,'$.target.resource_version')
     AND json_extract(NEW.state,'$.proposed_value_digest')=json_extract(s.value,'$.proposed_value_digest')
   )
   AND (
     json_extract(NEW.state,'$.decided_at_unix_ms')>=json_extract(q.state,'$.updated_at_unix_ms')
     AND json_extract(NEW.state,'$.decided_at_unix_ms')<json_extract(s.value,'$.expires_at_unix_ms')
     AND json_extract(NEW.state,'$.expires_at_unix_ms')=CASE json_extract(NEW.state,'$.kind')
      WHEN 'accepted' THEN json_extract(s.value,'$.fresh_until_unix_ms') ELSE json_extract(s.value,'$.expires_at_unix_ms') END
     AND (json_extract(NEW.state,'$.kind')='rejected' OR (
     json_extract(NEW.state,'$.decided_at_unix_ms')>=json_extract(s.value,'$.effective_at_unix_ms')
     AND json_extract(NEW.state,'$.decided_at_unix_ms')<json_extract(s.value,'$.fresh_until_unix_ms')
     AND json_extract(NEW.state,'$.decided_at_unix_ms')<json_extract(q.state,'$.expires_at_unix_ms')
     AND json_extract(q.state,'$.policy_evidence.legal_basis_code')='consent.affirmative'
     AND EXISTS(SELECT 1 FROM crm_contact_point_records c JOIN crm_party_records p ON p.tenant=c.tenant AND p.id=c.party_id
       WHERE c.tenant=q.tenant AND c.id=q.authorization_contact_id AND c.party_id=q.party_id
       AND c.version=q.authorization_contact_version AND p.version=json_extract(q.state,'$.target.resource_version')
       AND json_extract(p.state,'$.kind')='person'
       AND json_extract(c.state,'$.kind')='email' AND json_extract(c.state,'$.status')='active'
       AND json_extract(c.state,'$.normalized_value')=json_extract(q.state,'$.requested_by')
       AND json_extract(c.state,'$.verification.state')='verified'
       AND json_extract(c.state,'$.verification.evidence_ref') LIKE 'access-email:%'
       AND (json_extract(c.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_from_unix_nanos') AS INTEGER)<=CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER))
       AND (json_extract(c.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_until_unix_nanos') AS INTEGER)>CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER)))
     AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=q.tenant AND m.status='active'
       AND (m.source_party=q.party_id OR m.survivor_party=q.party_id))
     AND EXISTS(SELECT 1 FROM crm_enrichment_profiles p WHERE p.tenant=q.tenant AND p.id=json_extract(q.state,'$.provider_profile_version_id')
       AND json_extract(p.state,'$.effective_at_unix_ms')<=json_extract(NEW.state,'$.decided_at_unix_ms')
       AND (json_extract(p.state,'$.expires_at_unix_ms') IS NULL OR json_extract(p.state,'$.expires_at_unix_ms')>json_extract(NEW.state,'$.decided_at_unix_ms'))
       AND EXISTS(SELECT 1 FROM json_each(p.state,'$.purpose_codes') WHERE value=json_extract(q.state,'$.policy_evidence.purpose_code')))
    ))
   )
  )
 THEN RAISE(ABORT,'ENRICHMENT_REVIEW_BINDING_INVALID') END;
END;
CREATE TRIGGER crm_enrichment_review_audit AFTER INSERT ON crm_enrichment_review_decisions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,CASE json_extract(NEW.state,'$.kind')
   WHEN 'accepted' THEN 'customer_enrichment.review.accept' ELSE 'customer_enrichment.review.reject' END,
   NEW.suggestion_id,datetime('now'),NEW.trace,NEW.actor);
END;
CREATE TRIGGER crm_enrichment_review_no_update BEFORE UPDATE ON crm_enrichment_review_decisions
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REVIEW_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_review_no_delete BEFORE DELETE ON crm_enrichment_review_decisions
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REVIEW_IMMUTABLE'); END;

-- Application receipt is immutable provenance for the exact original Party
-- update. It can only be committed in the same D1 batch as that owner receipt.
CREATE TABLE crm_enrichment_applications (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 request_id TEXT NOT NULL,
 suggestion_id TEXT NOT NULL,
 decision_id TEXT NOT NULL,
 request_version INTEGER NOT NULL,
 review_version INTEGER NOT NULL,
 attempt_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 target_key TEXT NOT NULL,
 policy_decision_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 trace TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,attempt_id),
 UNIQUE(tenant,suggestion_id),
 UNIQUE(tenant,target_key),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,request_id) REFERENCES crm_enrichment_requests(tenant,id),
 FOREIGN KEY(tenant,decision_id) REFERENCES crm_enrichment_review_decisions(tenant,decision_id)
);
CREATE INDEX crm_enrichment_application_request ON crm_enrichment_applications(tenant,request_id,suggestion_id);
CREATE TRIGGER crm_enrichment_application_guard BEFORE INSERT ON crm_enrichment_applications BEGIN
 SELECT CASE WHEN NEW.attempt_id IS NOT json_extract(NEW.state,'$.attempt_id')
  OR NEW.tenant IS NOT json_extract(NEW.state,'$.tenant_id')
  OR NEW.suggestion_id IS NOT json_extract(NEW.state,'$.suggestion_id')
  OR NEW.decision_id IS NOT json_extract(NEW.state,'$.review_decision_id')
  OR NEW.target_key IS NOT json_extract(NEW.state,'$.target_idempotency_key')
 THEN RAISE(ABORT,'ENRICHMENT_APPLICATION_BINDING_INVALID') END;
 SELECT CASE WHEN NEW.target_key NOT LIKE 'customer-enrichment-apply-%'
  OR json_extract(NEW.state,'$.application_generation') IS NOT 0
  OR json_extract(NEW.state,'$.recorded_outcome.outcome.kind') IS NOT 'succeeded'
  OR json_extract(NEW.state,'$.recorded_outcome.outcome.business_transaction_id') IS NOT NEW.trace
  OR length(NEW.policy_decision_id)=0
 THEN RAISE(ABORT,'ENRICHMENT_APPLICATION_BINDING_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant
    AND u.active=1 AND u.role='admin' AND instr(u.email,'@')>0 AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'ENRICHMENT_APPLICATION_BINDING_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
   SELECT 1 FROM crm_enrichment_requests q
   JOIN crm_enrichment_review_decisions d ON d.tenant=q.tenant AND d.request_id=q.id AND d.decision_id=NEW.decision_id
   JOIN crm_enrichment_request_receipts r ON r.tenant=q.tenant AND r.provider_receipt_id=d.response_receipt_id
   JOIN json_each(r.suggestion_states) s
   JOIN crm_party_records p ON p.tenant=q.tenant AND p.id=q.party_id
   JOIN crm_party_receipts pr ON pr.tenant=p.tenant AND pr.key=NEW.target_key
   JOIN crm_contact_point_records c ON c.tenant=q.tenant AND c.id=q.authorization_contact_id AND c.party_id=q.party_id
   JOIN crm_enrichment_profiles profile ON profile.tenant=q.tenant AND profile.id=json_extract(q.state,'$.provider_profile_version_id')
   WHERE (
     q.tenant=NEW.tenant
     AND q.id=NEW.request_id
     AND q.version=NEW.request_version
     AND q.status='suggestions_materialized'
     AND d.version=NEW.review_version
   )
   AND (
     d.request_version=q.version
     AND d.suggestion_id=NEW.suggestion_id
     AND json_extract(d.state,'$.kind')='accepted'
     AND NOT EXISTS(SELECT 1 FROM crm_enrichment_review_decisions later WHERE later.tenant=d.tenant AND later.suggestion_id=d.suggestion_id AND later.version>d.version)
     AND json_extract(q.state,'$.response_receipt_id')=d.response_receipt_id
   )
   AND (
     json_extract(s.value,'$.suggestion_id')=NEW.suggestion_id
     AND length(json_extract(s.value,'$.proposed_value'))>0
     AND json_extract(NEW.state,'$.target')=json_extract(s.value,'$.target')
     AND json_extract(NEW.state,'$.proposed_value_digest')=json_extract(s.value,'$.proposed_value_digest')
     AND json_extract(s.value,'$.target.resource_version')=json_extract(d.state,'$.target_resource_version')
     AND json_extract(s.value,'$.proposed_value_digest')=json_extract(d.state,'$.proposed_value_digest')
   )
   AND (
     json_extract(NEW.state,'$.planned_at_unix_ms')>=json_extract(d.state,'$.decided_at_unix_ms')
     AND CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)<json_extract(d.state,'$.expires_at_unix_ms')
     AND CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)<json_extract(s.value,'$.fresh_until_unix_ms')
     AND CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)<json_extract(q.state,'$.expires_at_unix_ms')
     AND json_extract(q.state,'$.policy_evidence.legal_basis_code')='consent.affirmative'
   )
   AND (
     c.version=q.authorization_contact_version
     AND json_extract(c.state,'$.kind')='email'
     AND json_extract(c.state,'$.status')='active'
     AND json_extract(c.state,'$.normalized_value')=json_extract(q.state,'$.requested_by')
     AND json_extract(c.state,'$.verification.state')='verified'
   )
   AND (
     json_extract(c.state,'$.verification.evidence_ref') LIKE 'access-email:%'
     AND (json_extract(c.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_from_unix_nanos') AS INTEGER)<=CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER))
     AND (json_extract(c.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(c.state,'$.valid_until_unix_nanos') AS INTEGER)>CAST((julianday('now')-2440587.5)*86400000000000 AS INTEGER))
     AND json_extract(profile.state,'$.effective_at_unix_ms')<=CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
     AND (json_extract(profile.state,'$.expires_at_unix_ms') IS NULL OR json_extract(profile.state,'$.expires_at_unix_ms')>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER))
   )
   AND (
     EXISTS(SELECT 1 FROM json_each(profile.state,'$.purpose_codes') WHERE value=json_extract(q.state,'$.policy_evidence.purpose_code'))
     AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=q.tenant AND m.status='active' AND (m.source_party=q.party_id OR m.survivor_party=q.party_id))
     AND p.version=json_extract(s.value,'$.target.resource_version')+1
     AND p.version=json_extract(NEW.state,'$.recorded_outcome.outcome.resulting_target_version')
     AND p.idem_key=NEW.target_key
   )
   AND (
     p.request_id=NEW.trace
     AND p.actor=NEW.actor
     AND json_extract(p.state,'$.kind')='person'
     AND json_extract(p.state,'$.display_name')=json_extract(s.value,'$.proposed_value')
     AND pr.original_request_id=NEW.trace
   )
   AND (
     pr.state=p.state
     AND pr.digest=p.idem_digest
   )
  )
 THEN RAISE(ABORT,'ENRICHMENT_APPLICATION_BINDING_INVALID') END;
END;
CREATE TRIGGER crm_enrichment_application_audit AFTER INSERT ON crm_enrichment_applications BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_enrichment.application.applied',NEW.suggestion_id,datetime('now'),NEW.trace,NEW.actor);
END;
CREATE TRIGGER crm_enrichment_application_no_update BEFORE UPDATE ON crm_enrichment_applications
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_APPLICATION_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_application_no_delete BEFORE DELETE ON crm_enrichment_applications
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_APPLICATION_IMMUTABLE'); END;
CREATE TRIGGER crm_enrichment_review_after_application_guard BEFORE INSERT ON crm_enrichment_review_decisions
 WHEN EXISTS(SELECT 1 FROM crm_enrichment_applications a WHERE a.tenant=NEW.tenant AND a.suggestion_id=NEW.suggestion_id)
BEGIN SELECT RAISE(ABORT,'ENRICHMENT_SUGGESTION_ALREADY_APPLIED'); END;

-- Legal holds, immutable original owner state and receipts.
CREATE TABLE crm_privacy_legal_holds (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 state TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version IN (1,2)),
 status TEXT NOT NULL CHECK(status IN ('active','released')),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id)
);
CREATE INDEX crm_privacy_hold_subject ON crm_privacy_legal_holds(tenant,party_id,id);
CREATE INDEX crm_privacy_hold_active ON crm_privacy_legal_holds(tenant,party_id) WHERE status='active';
CREATE TABLE crm_privacy_hold_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_privacy_hold_create_guard BEFORE INSERT ON crm_privacy_legal_holds BEGIN
 SELECT CASE WHEN NEW.version!=1 OR NEW.status!='active'
  OR json_extract(NEW.state,'$.hold_id') IS NOT NEW.id
  OR json_extract(NEW.state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.state,'$.canonical_party_id') IS NOT NEW.party_id
  OR json_extract(NEW.state,'$.version') IS NOT '1'
  OR json_extract(NEW.state,'$.status') IS NOT 'active'
  OR NOT COALESCE((
    (json_extract(NEW.state,'$.scope.kind')='all_customer_data' AND json_extract(NEW.state,'$.scope.value') IS NULL)
    OR (json_extract(NEW.state,'$.scope.kind')='data_class' AND json_extract(NEW.state,'$.scope.value') IN
      ('public','internal','confidential','restricted','personal','sensitive_personal','biometric','financial','credential'))
    OR (json_extract(NEW.state,'$.scope.kind')='owner' AND json_extract(NEW.state,'$.scope.value') IN
      ('crm.parties','crm.customer-accounts','crm.contact-points','crm.party-relationships','crm.consents',
       'crm.identity-resolution','crm.customer-data-operations','crm.data-quality','crm.customer-enrichment','crm.communications'))
  ),0)
  OR json_extract(NEW.state,'$.policy_version') IS NOT '1.0.0'
  OR json_extract(NEW.state,'$.placed_by') IS NOT NEW.actor
  OR json_extract(NEW.state,'$.authority_reference') IS NULL
  OR json_extract(NEW.state,'$.reason_code') IS NULL
  OR json_extract(NEW.state,'$.reason_code') NOT IN ('LEGAL_OBLIGATION','DISPUTE_PRESERVATION','REGULATORY_REQUEST')
  OR CAST(json_extract(NEW.state,'$.effective_from_unix_nanos') AS INTEGER)<=0
  OR json_extract(NEW.state,'$.effective_until_unix_nanos') IS NOT NULL
  OR json_extract(NEW.state,'$.released_by') IS NOT NULL
  OR json_extract(NEW.state,'$.released_at_unix_nanos') IS NOT NULL
  OR EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
    AND (m.source_party=NEW.party_id OR m.survivor_party=NEW.party_id))
 THEN RAISE(ABORT,'PRIVACY_HOLD_INVALID') END;
END;
CREATE TRIGGER crm_privacy_hold_release_guard BEFORE UPDATE ON crm_privacy_legal_holds BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id OR NEW.party_id IS NOT OLD.party_id
  OR OLD.status!='active' OR NEW.status!='released' OR NEW.version!=OLD.version+1
  OR json_extract(NEW.state,'$.version') IS NOT '2'
  OR json_extract(NEW.state,'$.status') IS NOT 'released'
  OR json_extract(NEW.state,'$.released_by') IS NOT NEW.actor
  OR json_extract(NEW.state,'$.released_at_unix_nanos') IS NULL
  OR CAST(json_extract(NEW.state,'$.released_at_unix_nanos') AS INTEGER)<CAST(json_extract(OLD.state,'$.effective_from_unix_nanos') AS INTEGER)
  OR json_remove(NEW.state,'$.version','$.status','$.released_by','$.released_at_unix_nanos')!=json_remove(OLD.state,'$.version','$.status','$.released_by','$.released_at_unix_nanos')
 THEN RAISE(ABORT,'PRIVACY_HOLD_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_privacy_hold_no_delete BEFORE DELETE ON crm_privacy_legal_holds
BEGIN SELECT RAISE(ABORT,'PRIVACY_HOLD_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_hold_receipt_no_update BEFORE UPDATE ON crm_privacy_hold_receipts
BEGIN SELECT RAISE(ABORT,'PRIVACY_HOLD_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_hold_receipt_no_delete BEFORE DELETE ON crm_privacy_hold_receipts
BEGIN SELECT RAISE(ABORT,'PRIVACY_HOLD_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_hold_placed AFTER INSERT ON crm_privacy_legal_holds BEGIN
 INSERT INTO crm_privacy_hold_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_privacy.legal_hold.place',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_privacy_hold_released AFTER UPDATE ON crm_privacy_legal_holds BEGIN
 INSERT INTO crm_privacy_hold_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_privacy.legal_hold.release',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
-- A subject-wide hold cannot silently change its canonical binding.
-- Block the unavailable hold-transfer path, preserving original references.
CREATE TRIGGER crm_identity_merge_hold_guard BEFORE INSERT ON crm_identity_merge_records
WHEN EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=NEW.tenant AND h.status='active'
 AND (h.party_id=NEW.source_party OR h.party_id=NEW.survivor_party))
BEGIN SELECT RAISE(ABORT,'IDENTITY_MERGE_LEGAL_HOLD_ACTIVE'); END;

-- Original Privacy restriction aggregate, communication scope only.
CREATE TABLE crm_privacy_communication_restrictions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 party_id TEXT NOT NULL,
 state TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version IN (1,2)),
 status TEXT NOT NULL CHECK(status IN ('active','released')),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 privacy_case_id TEXT,
 privacy_case_version INTEGER,
 approved_plan_id TEXT,
 CHECK(approved_plan_id IS NULL OR privacy_case_id IS NOT NULL),
 CHECK((privacy_case_id IS NULL AND privacy_case_version IS NULL)
    OR (privacy_case_id IS NOT NULL AND privacy_case_version IS NOT NULL AND privacy_case_version>0)),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,privacy_case_id) REFERENCES crm_privacy_case_records(tenant,id)
);
CREATE INDEX crm_privacy_restriction_subject ON crm_privacy_communication_restrictions(tenant,party_id,id);
CREATE INDEX crm_privacy_restriction_active ON crm_privacy_communication_restrictions(tenant,party_id) WHERE status='active';
CREATE INDEX crm_privacy_restriction_case ON crm_privacy_communication_restrictions(tenant,privacy_case_id,id) WHERE privacy_case_id IS NOT NULL;
CREATE UNIQUE INDEX crm_privacy_restriction_case_active ON crm_privacy_communication_restrictions(tenant,privacy_case_id) WHERE privacy_case_id IS NOT NULL AND status='active';
CREATE TABLE crm_privacy_restriction_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_privacy_restriction_create_guard BEFORE INSERT ON crm_privacy_communication_restrictions BEGIN
 SELECT CASE WHEN NEW.version!=1 OR NEW.status!='active'
  OR json_extract(NEW.state,'$.restriction_id') IS NOT NEW.id
  OR json_extract(NEW.state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.state,'$.canonical_party_id') IS NOT NEW.party_id
  OR json_extract(NEW.state,'$.version') IS NOT '1'
  OR json_extract(NEW.state,'$.status') IS NOT 'active'
  OR (json_extract(NEW.state,'$.scope') IS NOT 'communication'
   AND (json_extract(NEW.state,'$.scope') IS NOT 'processing_and_communication' OR NEW.approved_plan_id IS NULL))
  OR json_extract(NEW.state,'$.policy_version') IS NOT '1.0.0'
  OR json_extract(NEW.state,'$.placed_by') IS NOT NEW.actor
  OR CAST(json_extract(NEW.state,'$.placed_at_unix_nanos') AS INTEGER)<=0
  OR json_extract(NEW.state,'$.effective_from_unix_nanos') IS NOT json_extract(NEW.state,'$.placed_at_unix_nanos')
  OR json_extract(NEW.state,'$.expires_at_unix_nanos') IS NOT NULL
  OR json_extract(NEW.state,'$.released_by') IS NOT NULL
  OR json_extract(NEW.state,'$.released_at_unix_nanos') IS NOT NULL
  OR (NEW.privacy_case_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM crm_privacy_case_records c WHERE c.tenant=NEW.tenant AND c.id=NEW.privacy_case_id
      AND c.version=NEW.privacy_case_version
      AND ((NEW.approved_plan_id IS NULL AND json_extract(c.state,'$.status.code')='subject_verified')
       OR (NEW.approved_plan_id IS NOT NULL AND json_extract(c.state,'$.status.code')='planned'
           AND json_extract(c.state,'$.action_plan_id')=NEW.approved_plan_id))
      AND json_extract(c.state,'$.kind')='restrict_processing'
      AND json_extract(c.state,'$.subject_binding.canonical_party_id')=NEW.party_id
      AND json_extract(c.state,'$.subject_binding.submitted_party_id')=NEW.party_id
      AND json_extract(c.state,'$.subject_binding.identity_resolution_generation')='1'))
  OR EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
    AND (m.source_party=NEW.party_id OR m.survivor_party=NEW.party_id))
 THEN RAISE(ABORT,'PRIVACY_RESTRICTION_INVALID') END;
END;
CREATE TRIGGER crm_privacy_restriction_release_guard BEFORE UPDATE ON crm_privacy_communication_restrictions BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id OR NEW.party_id IS NOT OLD.party_id
  OR NEW.privacy_case_id IS NOT OLD.privacy_case_id OR NEW.privacy_case_version IS NOT OLD.privacy_case_version
  OR NEW.approved_plan_id IS NOT OLD.approved_plan_id
  OR OLD.status!='active' OR NEW.status!='released' OR NEW.version!=OLD.version+1
  OR json_extract(NEW.state,'$.version') IS NOT '2'
  OR json_extract(NEW.state,'$.status') IS NOT 'released'
  OR json_extract(NEW.state,'$.released_by') IS NOT NEW.actor
  OR json_extract(NEW.state,'$.released_at_unix_nanos') IS NULL
  OR CAST(json_extract(NEW.state,'$.released_at_unix_nanos') AS INTEGER)<CAST(json_extract(OLD.state,'$.effective_from_unix_nanos') AS INTEGER)
  OR json_remove(NEW.state,'$.version','$.status','$.released_by','$.released_at_unix_nanos')!=json_remove(OLD.state,'$.version','$.status','$.released_by','$.released_at_unix_nanos')
 THEN RAISE(ABORT,'PRIVACY_RESTRICTION_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_privacy_restriction_no_delete BEFORE DELETE ON crm_privacy_communication_restrictions
BEGIN SELECT RAISE(ABORT,'PRIVACY_RESTRICTION_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_restriction_receipt_no_update BEFORE UPDATE ON crm_privacy_restriction_receipts
BEGIN SELECT RAISE(ABORT,'PRIVACY_RESTRICTION_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_restriction_receipt_no_delete BEFORE DELETE ON crm_privacy_restriction_receipts
BEGIN SELECT RAISE(ABORT,'PRIVACY_RESTRICTION_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_restriction_placed AFTER INSERT ON crm_privacy_communication_restrictions BEGIN
 INSERT INTO crm_privacy_restriction_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_privacy.restriction.place',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_privacy_restriction_released AFTER UPDATE ON crm_privacy_communication_restrictions BEGIN
 INSERT INTO crm_privacy_restriction_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_privacy.restriction.release',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
-- A communication restriction cannot silently change its canonical binding.
-- Block the unavailable restriction-transfer path, preserving original references.
CREATE TRIGGER crm_identity_merge_restriction_guard BEFORE INSERT ON crm_identity_merge_records
WHEN EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions h WHERE h.tenant=NEW.tenant AND h.status='active'
 AND (h.party_id=NEW.source_party OR h.party_id=NEW.survivor_party))
BEGIN SELECT RAISE(ABORT,'IDENTITY_MERGE_RESTRICTION_ACTIVE'); END;

-- Privacy is authoritative at the existing Enrichment commit boundaries.
-- Keep these independent of the large structural guards (D1 expression depth).
CREATE TRIGGER crm_enrichment_privacy_create_guard BEFORE INSERT ON crm_enrichment_requests
WHEN EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions p
 WHERE p.tenant=NEW.tenant AND p.party_id=NEW.party_id AND p.status='active'
 AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;
CREATE TRIGGER crm_enrichment_privacy_dispatch_guard BEFORE UPDATE ON crm_enrichment_requests
WHEN NEW.status='dispatched' AND EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions p
 WHERE p.tenant=NEW.tenant AND p.party_id=NEW.party_id AND p.status='active'
 AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;
CREATE TRIGGER crm_enrichment_privacy_response_guard BEFORE INSERT ON crm_enrichment_request_receipts
WHEN NEW.provider_receipt_id IS NOT NULL AND EXISTS(
 SELECT 1 FROM crm_enrichment_requests q JOIN crm_privacy_communication_restrictions p
 ON p.tenant=q.tenant AND p.party_id=q.party_id
 WHERE q.tenant=NEW.tenant AND q.id=json_extract(NEW.state,'$.request_id')
 AND p.status='active' AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;
CREATE TRIGGER crm_enrichment_privacy_application_guard BEFORE INSERT ON crm_enrichment_applications
WHEN EXISTS(SELECT 1 FROM crm_enrichment_requests q JOIN crm_privacy_communication_restrictions p
 ON p.tenant=q.tenant AND p.party_id=q.party_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.request_id AND p.status='active'
 AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;

-- The original Parties source import always appends field observations in
-- the same D1 batch as its source binding, receipt and audit. Guard that
-- commit boundary so a restriction racing preflight rolls back the batch.
CREATE TRIGGER crm_party_source_observation_privacy_guard
BEFORE INSERT ON crm_party_source_field_observations
WHEN EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions p
 WHERE p.tenant=NEW.tenant AND p.party_id=NEW.party_id AND p.status='active'
 AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;

-- Search immutable import mapping versions within original source/tenant.
CREATE INDEX crm_customer_data_import_job_source_mapping
 ON crm_customer_data_import_jobs(tenant,source_id,json_extract(state,'$.mapping_version_id'),id);
CREATE INDEX crm_customer_data_import_job_source_page
 ON crm_customer_data_import_jobs(tenant,source_id,id);
CREATE INDEX crm_customer_data_import_job_mapping_page
 ON crm_customer_data_import_jobs(tenant,json_extract(state,'$.mapping_version_id'),id);

-- Internal synchronization evidence: append-only cursor and per-record
-- acknowledgements, with one atomic receipt/audit for each local operation.
CREATE TABLE crm_customer_data_sync_inbound (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 source_id TEXT NOT NULL,
 sequence INTEGER NOT NULL CHECK(sequence>0),
 cursor_sha256 TEXT NOT NULL CHECK(length(cursor_sha256)=64 AND cursor_sha256 NOT GLOB '*[^0-9a-f]*'),
 previous_cursor_sha256 TEXT NOT NULL,
 import_job_id TEXT NOT NULL,
 import_job_version INTEGER NOT NULL CHECK(import_job_version>0),
 mapping_version_id TEXT NOT NULL,
 artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64 AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'),
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL, actor TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,sequence),
 UNIQUE(tenant,source_id,cursor_sha256),
 UNIQUE(tenant,source_id,import_job_id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_party_import_sources(tenant,id),
 FOREIGN KEY(tenant,import_job_id) REFERENCES crm_customer_data_import_jobs(tenant,id)
);
CREATE TABLE crm_customer_data_sync_outbound (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 source_id TEXT NOT NULL,
 external_id_sha256 TEXT NOT NULL,
 party_id TEXT NOT NULL,
 party_version INTEGER NOT NULL CHECK(party_version>0),
 envelope_sha256 TEXT NOT NULL CHECK(length(envelope_sha256)=64 AND envelope_sha256 NOT GLOB '*[^0-9a-f]*'),
 idem_key TEXT NOT NULL, idem_digest TEXT NOT NULL, request_id TEXT NOT NULL, actor TEXT NOT NULL,
 PRIMARY KEY(tenant,source_id,external_id_sha256,party_version),
 FOREIGN KEY(tenant,source_id,external_id_sha256) REFERENCES crm_party_source_identities(tenant,source_id,external_id_sha256),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id)
);
CREATE TABLE crm_customer_data_sync_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL,
 digest TEXT NOT NULL,
 state TEXT NOT NULL,
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_customer_data_sync_inbound_guard BEFORE INSERT ON crm_customer_data_sync_inbound BEGIN
 SELECT CASE WHEN NEW.sequence!=COALESCE((SELECT MAX(sequence) FROM crm_customer_data_sync_inbound
   WHERE tenant=NEW.tenant AND source_id=NEW.source_id),0)+1
  OR NEW.previous_cursor_sha256 IS NOT COALESCE((SELECT cursor_sha256 FROM crm_customer_data_sync_inbound
   WHERE tenant=NEW.tenant AND source_id=NEW.source_id ORDER BY sequence DESC LIMIT 1),'')
  OR NEW.previous_cursor_sha256=NEW.cursor_sha256
  OR NOT EXISTS(SELECT 1 FROM crm_customer_data_import_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.import_job_id
    AND j.source_id=NEW.source_id AND j.status='completed' AND j.version=NEW.import_job_version
    AND json_extract(j.state,'$.job_id')=NEW.import_job_id
    AND json_extract(j.state,'$.source.source_system_id')=NEW.source_id
    AND json_extract(j.state,'$.mapping_version_id')=NEW.mapping_version_id
    AND json_extract(j.state,'$.source.content_sha256')=NEW.artifact_sha256
    AND json_extract(j.state,'$.invalid_rows')=0
    AND json_extract(j.state,'$.total_rows')=json_extract(j.state,'$.valid_rows')
    AND json_extract(j.state,'$.total_rows')=json_extract(j.state,'$.succeeded_rows')
    AND json_extract(j.state,'$.total_rows')=json_extract(j.state,'$.checkpoint_row_position'))
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_INBOUND_CONFLICT') END;
END;
CREATE TRIGGER crm_customer_data_sync_outbound_guard BEFORE INSERT ON crm_customer_data_sync_outbound BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_party_source_identities b
  JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
  WHERE b.tenant=NEW.tenant AND b.source_id=NEW.source_id AND b.external_id_sha256=NEW.external_id_sha256
   AND b.party_id=NEW.party_id AND p.version=NEW.party_version)
  OR EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
   AND (m.source_party=NEW.party_id OR m.survivor_party=NEW.party_id))
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_OUTBOUND_CONFLICT') END;
END;
-- A new outbound acknowledgement cannot race an original Privacy directive.
CREATE TRIGGER crm_customer_data_sync_outbound_privacy_guard
BEFORE INSERT ON crm_customer_data_sync_outbound
WHEN EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions p
 WHERE p.tenant=NEW.tenant AND p.party_id=NEW.party_id AND p.status='active'
 AND json_extract(p.state,'$.scope')='processing_and_communication')
BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;
CREATE TRIGGER crm_customer_data_sync_inbound_receipt AFTER INSERT ON crm_customer_data_sync_inbound BEGIN
 INSERT INTO crm_customer_data_sync_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('source_id',NEW.source_id,'sequence',NEW.sequence,'cursor_sha256',NEW.cursor_sha256,
   'import_job_id',NEW.import_job_id,'import_job_version',NEW.import_job_version,'mapping_version_id',NEW.mapping_version_id,
   'artifact_sha256',NEW.artifact_sha256),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.sync.inbound.commit',NEW.import_job_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_sync_outbound_receipt AFTER INSERT ON crm_customer_data_sync_outbound BEGIN
 INSERT INTO crm_customer_data_sync_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,
  json_object('source_id',NEW.source_id,'external_id_sha256',NEW.external_id_sha256,'party_id',NEW.party_id,
   'party_version',NEW.party_version,'envelope_sha256',NEW.envelope_sha256),NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.sync.outbound.acknowledge',NEW.party_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_sync_inbound_no_update BEFORE UPDATE ON crm_customer_data_sync_inbound
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_sync_inbound_no_delete BEFORE DELETE ON crm_customer_data_sync_inbound
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_sync_outbound_no_update BEFORE UPDATE ON crm_customer_data_sync_outbound
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_sync_outbound_no_delete BEFORE DELETE ON crm_customer_data_sync_outbound
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_sync_receipts_no_update BEFORE UPDATE ON crm_customer_data_sync_receipts
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_sync_receipts_no_delete BEFORE DELETE ON crm_customer_data_sync_receipts
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;

CREATE INDEX crm_customer_data_privacy_receipt_artifact
 ON crm_customer_data_operation_receipts(tenant,json_extract(result_state,'$.artifact_id'),key);
CREATE INDEX crm_customer_data_privacy_receipt_job
 ON crm_customer_data_operation_receipts(tenant,json_extract(result_state,'$.job_id'),key);
CREATE INDEX crm_customer_data_sync_inbound_subject_row
 ON crm_customer_data_import_rows(tenant,json_extract(state,'$.target_party_id'),job_id)
 WHERE status='succeeded';
CREATE INDEX crm_customer_data_sync_outbound_subject
 ON crm_customer_data_sync_outbound(tenant,party_id,source_id,external_id_sha256,party_version);

-- Preserve original active parent/subsidiary topology. Other relation types
-- are unaffected; inactive historical edges remain available for audit.
CREATE INDEX crm_party_relationship_hierarchy_from
 ON crm_party_relationship_records(tenant,from_party,to_party)
 WHERE json_extract(state,'$.status')='active'
   AND json_extract(state,'$.relationship_type.code')='parent_subsidiary';
CREATE INDEX crm_party_relationship_hierarchy_to
 ON crm_party_relationship_records(tenant,to_party,from_party)
 WHERE json_extract(state,'$.status')='active'
   AND json_extract(state,'$.relationship_type.code')='parent_subsidiary';
CREATE TRIGGER crm_party_relationship_hierarchy_insert_guard
 BEFORE INSERT ON crm_party_relationship_records
 WHEN json_extract(NEW.state,'$.status')='active'
  AND json_extract(NEW.state,'$.relationship_type.code')='parent_subsidiary'
 BEGIN
  SELECT CASE WHEN EXISTS(
   SELECT 1 FROM crm_party_relationship_records r WHERE r.tenant=NEW.tenant AND r.id<>NEW.id
    AND r.to_party=NEW.to_party AND json_extract(r.state,'$.status')='active'
    AND json_extract(r.state,'$.relationship_type.code')='parent_subsidiary'
  ) OR EXISTS(
   WITH RECURSIVE descendants(party_id) AS (
     SELECT NEW.to_party UNION
     SELECT r.to_party FROM crm_party_relationship_records r
     JOIN descendants d ON r.from_party=d.party_id
     WHERE r.tenant=NEW.tenant AND r.id<>NEW.id
      AND json_extract(r.state,'$.status')='active'
      AND json_extract(r.state,'$.relationship_type.code')='parent_subsidiary'
   )
   SELECT 1 FROM descendants WHERE party_id=NEW.from_party
  ) THEN RAISE(ABORT,'PARTY_RELATIONSHIPS_HIERARCHY_CONFLICT') END;
 END;
CREATE TRIGGER crm_party_relationship_hierarchy_update_guard
 BEFORE UPDATE ON crm_party_relationship_records
 WHEN json_extract(NEW.state,'$.status')='active'
  AND json_extract(NEW.state,'$.relationship_type.code')='parent_subsidiary'
 BEGIN
  SELECT CASE WHEN EXISTS(
   SELECT 1 FROM crm_party_relationship_records r WHERE r.tenant=NEW.tenant AND r.id<>NEW.id
    AND r.to_party=NEW.to_party AND json_extract(r.state,'$.status')='active'
    AND json_extract(r.state,'$.relationship_type.code')='parent_subsidiary'
  ) OR EXISTS(
   WITH RECURSIVE descendants(party_id) AS (
     SELECT NEW.to_party UNION
     SELECT r.to_party FROM crm_party_relationship_records r
     JOIN descendants d ON r.from_party=d.party_id
     WHERE r.tenant=NEW.tenant AND r.id<>NEW.id
      AND json_extract(r.state,'$.status')='active'
      AND json_extract(r.state,'$.relationship_type.code')='parent_subsidiary'
   )
   SELECT 1 FROM descendants WHERE party_id=NEW.from_party
  ) THEN RAISE(ABORT,'PARTY_RELATIONSHIPS_HIERARCHY_CONFLICT') END;
 END;

-- A bounded Privacy export is one original subject, never a tenant-wide selection.
CREATE INDEX crm_customer_data_export_privacy_case
 ON crm_customer_data_export_jobs(tenant,json_extract(state,'$.specification.scope.privacy_subject.case_id'),id)
 WHERE json_extract(state,'$.specification.scope.privacy_subject.case_id') IS NOT NULL;
CREATE TRIGGER crm_customer_data_export_privacy_create_guard
 BEFORE INSERT ON crm_customer_data_export_jobs
 WHEN json_extract(NEW.state,'$.specification.scope.privacy_subject') IS NOT NULL
 BEGIN
  SELECT CASE WHEN NOT EXISTS(
   SELECT 1 FROM crm_privacy_case_records c
   WHERE c.tenant=NEW.tenant
    AND c.id=json_extract(NEW.state,'$.specification.scope.privacy_subject.case_id')
    AND c.version=json_extract(NEW.state,'$.specification.scope.privacy_subject.case_version')
    AND (json_extract(c.state,'$.status.code')='subject_verified'
     OR (EXISTS(SELECT 1 FROM crm_privacy_approved_party_export_target v
           WHERE v.tenant=c.tenant AND v.case_id=c.id AND v.case_version=c.version)
        AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=c.tenant
           AND u.email=NEW.actor AND u.active=1 AND u.role='admin')))
    AND json_extract(c.state,'$.kind') IN ('access','portability_export')
    AND json_extract(c.state,'$.subject_binding.canonical_party_id')=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id')
    AND json_extract(c.state,'$.subject_binding.submitted_party_id')=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id')
    AND json_extract(c.state,'$.subject_binding.identity_resolution_generation')='1'
  ) OR EXISTS(
   SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
    AND (m.source_party=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id')
      OR m.survivor_party=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id'))
  ) THEN RAISE(ABORT,'PRIVACY_EXPORT_CASE_CHANGED') END;
 END;
CREATE TRIGGER crm_customer_data_export_privacy_update_guard
 BEFORE UPDATE ON crm_customer_data_export_jobs
 WHEN json_extract(OLD.state,'$.specification.scope.privacy_subject') IS NOT NULL
   OR json_extract(NEW.state,'$.specification.scope.privacy_subject') IS NOT NULL
 BEGIN
  SELECT CASE WHEN json_extract(OLD.state,'$.specification') IS NOT json_extract(NEW.state,'$.specification')
   THEN RAISE(ABORT,'PRIVACY_EXPORT_SCOPE_IMMUTABLE') END;
  SELECT CASE WHEN NEW.status!='cancelled' AND (NOT EXISTS(
   SELECT 1 FROM crm_privacy_case_records c WHERE c.tenant=NEW.tenant
    AND c.id=json_extract(NEW.state,'$.specification.scope.privacy_subject.case_id')
    AND c.version=json_extract(NEW.state,'$.specification.scope.privacy_subject.case_version')
    AND (json_extract(c.state,'$.status.code')='subject_verified'
     OR EXISTS(SELECT 1 FROM crm_privacy_approved_party_export_target v
      WHERE v.tenant=c.tenant AND v.case_id=c.id AND v.case_version=c.version))
    AND json_extract(c.state,'$.kind') IN ('access','portability_export')
    AND json_extract(c.state,'$.subject_binding.canonical_party_id')=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id')
   ) OR EXISTS(
   SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
    AND (m.source_party=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id')
      OR m.survivor_party=json_extract(NEW.state,'$.specification.scope.privacy_subject.party_id'))
   )) THEN RAISE(ABORT,'PRIVACY_EXPORT_CASE_CHANGED') END;
 END;
CREATE TRIGGER crm_customer_data_export_privacy_selection_guard
 BEFORE INSERT ON crm_customer_data_export_selection
 WHEN EXISTS(SELECT 1 FROM crm_customer_data_export_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id
  AND json_extract(j.state,'$.specification.scope.privacy_subject') IS NOT NULL
  AND (NEW.manifest_position<>1 OR NEW.party_id IS NOT json_extract(j.state,'$.specification.scope.privacy_subject.party_id')
   OR NOT EXISTS(SELECT 1 FROM crm_privacy_case_records c
     WHERE c.tenant=j.tenant
      AND c.id=json_extract(j.state,'$.specification.scope.privacy_subject.case_id')
      AND c.version=json_extract(j.state,'$.specification.scope.privacy_subject.case_version')
      AND (json_extract(c.state,'$.status.code')='subject_verified'
       OR EXISTS(SELECT 1 FROM crm_privacy_approved_party_export_target v
         WHERE v.tenant=c.tenant AND v.case_id=c.id AND v.case_version=c.version
          AND v.party_id=NEW.party_id AND v.party_resource_version=NEW.party_resource_version)))))
 BEGIN SELECT RAISE(ABORT,'PRIVACY_EXPORT_SUBJECT_MISMATCH'); END;

-- Ordinary exports must not disclose a selected subject under a live
-- processing restriction. An immutable mixed artifact is withheld as a
-- whole, rather than silently rewriting it or dropping another Party.
-- Subject-specific Privacy disclosure keeps its existing case authorization.
CREATE VIEW crm_customer_data_restricted_export_jobs AS
 SELECT s.tenant,s.job_id FROM crm_customer_data_export_selection s
 JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
 JOIN crm_privacy_communication_restrictions p ON p.tenant=s.tenant AND p.party_id=s.party_id
 WHERE json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
 AND p.status='active' AND json_extract(p.state,'$.scope')='processing_and_communication';
CREATE TRIGGER crm_customer_data_export_processing_selection_guard
 BEFORE INSERT ON crm_customer_data_export_selection
 WHEN EXISTS(SELECT 1 FROM crm_customer_data_export_jobs j
  JOIN crm_privacy_communication_restrictions p ON p.tenant=j.tenant AND p.party_id=NEW.party_id
  WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id
  AND json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
  AND p.status='active' AND json_extract(p.state,'$.scope')='processing_and_communication')
 BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;
CREATE TRIGGER crm_customer_data_export_processing_commit_guard
 BEFORE UPDATE ON crm_customer_data_export_jobs
 WHEN NEW.status!='cancelled' AND EXISTS(
  SELECT 1 FROM crm_customer_data_restricted_export_jobs r
  WHERE r.tenant=NEW.tenant AND r.job_id=NEW.id)
 BEGIN SELECT RAISE(ABORT,'PRIVACY_PROCESSING_RESTRICTED'); END;

-- Immutable owner observations and explicitly finalized discovery evidence.
-- Neither authorizes execution or mutates a foreign owner.
CREATE INDEX crm_privacy_submission_receipt_case
 ON crm_privacy_case_receipts(tenant,json_extract(state,'$.case_id'))
 WHERE json_extract(state,'$.status.code')='submitted';
CREATE TABLE crm_privacy_scope_captures (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 case_version INTEGER NOT NULL CHECK(case_version>0),
 party_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 source_capture_id TEXT,
 discovery_state TEXT CHECK(discovery_state IS NULL OR json_valid(discovery_state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,idem_key),
 CHECK((source_capture_id IS NULL)=(discovery_state IS NULL)),
 CHECK(source_capture_id IS NULL OR source_capture_id<>id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 FOREIGN KEY(tenant,source_capture_id) REFERENCES crm_privacy_scope_captures(tenant,id)
);
CREATE INDEX crm_privacy_scope_capture_case ON crm_privacy_scope_captures(tenant,case_id);
CREATE UNIQUE INDEX crm_privacy_scope_finalized_source
 ON crm_privacy_scope_captures(tenant,source_capture_id) WHERE source_capture_id IS NOT NULL;
CREATE TRIGGER crm_privacy_scope_capture_guard BEFORE INSERT ON crm_privacy_scope_captures BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id
   AND c.version=NEW.case_version AND c.created_by=NEW.actor
   AND json_extract(c.state,'$.status.code')='subject_verified'
   AND json_extract(c.state,'$.subject_binding.canonical_party_id')=NEW.party_id
   AND json_extract(c.state,'$.subject_binding.submitted_party_id')=NEW.party_id
   AND json_extract(c.state,'$.subject_binding.verified_by')=NEW.actor
   AND json_extract(c.state,'$.subject_binding.identity_resolution_generation')='1')
  OR NOT EXISTS(SELECT 1 FROM crm_contact_point_records p WHERE p.tenant=NEW.tenant
   AND p.id=json_extract(NEW.state,'$.ownership_contact_id') AND p.party_id=NEW.party_id
   AND p.version=json_extract(NEW.state,'$.ownership_contact_version'))
  OR EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=NEW.tenant AND m.status='active'
   AND (m.source_party=NEW.party_id OR m.survivor_party=NEW.party_id))
  THEN RAISE(ABORT,'PRIVACY_SCOPE_CAPTURE_INVALID') END;
 SELECT CASE WHEN NEW.discovery_state IS NOT NULL AND (
  NOT EXISTS(SELECT 1 FROM crm_privacy_scope_captures s WHERE s.tenant=NEW.tenant
   AND s.id=NEW.source_capture_id AND s.case_id=NEW.case_id AND s.case_version=NEW.case_version
   AND s.party_id=NEW.party_id AND s.actor=NEW.actor AND s.state=NEW.state
   AND s.discovery_state IS NULL)
  OR json_extract(NEW.discovery_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.discovery_state,'$.privacy_case_id') IS NOT NEW.case_id
  OR json_extract(NEW.discovery_state,'$.canonical_party_id') IS NOT NEW.party_id
  OR json_extract(NEW.discovery_state,'$.identity_resolution_generation') IS NOT '1'
  OR NOT EXISTS(SELECT 1 FROM crm_privacy_case_receipts r WHERE r.tenant=NEW.tenant
   AND json_extract(r.state,'$.case_id')=NEW.case_id
   AND json_extract(r.state,'$.status.code')='submitted'
   AND json_extract(r.state,'$.version')='2'
   AND length(r.original_request_id)>0
   AND upper(json_extract(r.state,'$.kind'))=json_extract(NEW.discovery_state,'$.purpose_code')
   AND CAST(json_extract(r.state,'$.last_transition_at_unix_nanos') AS INTEGER)/1000000
       =CAST(json_extract(NEW.discovery_state,'$.effective_request_at_unix_ms') AS INTEGER)))
  THEN RAISE(ABORT,'PRIVACY_DISCOVERY_CAPTURE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_scope_capture_no_update BEFORE UPDATE ON crm_privacy_scope_captures
 BEGIN SELECT RAISE(ABORT,'PRIVACY_SCOPE_CAPTURE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_scope_capture_no_delete BEFORE DELETE ON crm_privacy_scope_captures
 BEGIN SELECT RAISE(ABORT,'PRIVACY_SCOPE_CAPTURE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_scope_capture_audit AFTER INSERT ON crm_privacy_scope_captures BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_privacy.scope.capture_own',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

-- Exact subject-bound export inventory; never scan tenant-wide mixed artifacts.
CREATE INDEX crm_customer_data_export_privacy_subject
 ON crm_customer_data_export_jobs(tenant,json_extract(state,'$.specification.scope.privacy_subject.party_id'),id)
 WHERE json_extract(state,'$.specification.scope.privacy_subject.party_id') IS NOT NULL;

-- Original Privacy owner: immutable plan and retention evidence. The three
-- existing domain transitions, receipt and audit commit in one SQLite write.
CREATE TABLE crm_privacy_action_plans (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 capture_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 authority_reference TEXT NOT NULL CHECK(length(trim(authority_reference))>0),
 plan_state TEXT NOT NULL CHECK(json_valid(plan_state)),
 retention_state TEXT NOT NULL CHECK(json_valid(retention_state)),
 scoping_state TEXT NOT NULL CHECK(json_valid(scoping_state)),
 scoped_state TEXT NOT NULL CHECK(json_valid(scoped_state)),
 final_state TEXT NOT NULL CHECK(json_valid(final_state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,case_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,capture_id) REFERENCES crm_privacy_scope_captures(tenant,id)
);
CREATE TRIGGER crm_privacy_plan_guard BEFORE INSERT ON crm_privacy_action_plans BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_scope_captures s ON s.tenant=c.tenant AND s.case_id=c.id AND s.id=NEW.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE (
     c.tenant=NEW.tenant
     AND c.id=NEW.case_id
     AND c.version=NEW.source_version
     AND c.created_by=NEW.actor
     AND s.actor=NEW.actor
   )
   AND (
     s.case_version=NEW.source_version
     AND c.state=json_extract(s.state,'$.case_state')
     AND s.discovery_state IS NOT NULL
     AND json_extract(c.state,'$.status.code')='subject_verified'
     AND json_extract(NEW.plan_state,'$.lineage.scope_snapshot_id')=json_extract(s.discovery_state,'$.snapshot_id')
   )
   AND (
     json_extract(NEW.plan_state,'$.lineage.scope_snapshot_binding_digest')=json_extract(s.discovery_state,'$.binding_digest')
     AND json_extract(NEW.plan_state,'$.lineage.policy_version')=json_extract(c.state,'$.policy_version')
     AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
    AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
     AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
     AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active'
     AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state))
   )
  )
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.plan_state,'$.plan_id') IS NOT NEW.id
  OR json_extract(NEW.plan_state,'$.lineage.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.plan_state,'$.lineage.privacy_case_id') IS NOT NEW.case_id
  OR CAST(json_extract(NEW.plan_state,'$.lineage.source_case_version') AS INTEGER) IS NOT NEW.source_version+2
  OR json_extract(NEW.plan_state,'$.lineage.approval_required') IS NOT 1
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.plan_state,'$.lineage.crypto_shred_supported') IS NOT 0
  OR json_extract(NEW.retention_state,'$.action_plan_id') IS NOT NEW.id
  OR json_extract(NEW.retention_state,'$.action_plan_digest') IS NOT json_extract(NEW.plan_state,'$.plan_digest')
  OR json_extract(NEW.scoping_state,'$.status.code') IS NOT 'scoping'
  OR json_extract(NEW.scoped_state,'$.status.code') IS NOT 'scoped'
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.final_state,'$.status.code') IS NOT 'awaiting_approval'
  OR CAST(json_extract(NEW.scoping_state,'$.version') AS INTEGER) IS NOT NEW.source_version+1
  OR CAST(json_extract(NEW.scoped_state,'$.version') AS INTEGER) IS NOT NEW.source_version+2
  OR CAST(json_extract(NEW.final_state,'$.version') AS INTEGER) IS NOT NEW.source_version+3
  OR json_extract(NEW.scoping_state,'$.case_id') IS NOT NEW.case_id
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.scoped_state,'$.case_id') IS NOT NEW.case_id
  OR json_extract(NEW.final_state,'$.case_id') IS NOT NEW.case_id
  OR json_extract(NEW.scoping_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.scoped_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.final_state,'$.tenant_id') IS NOT NEW.tenant
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.scoped_state,'$.scope_snapshot_id') IS NOT json_extract(NEW.plan_state,'$.lineage.scope_snapshot_id')
  OR json_extract(NEW.final_state,'$.action_plan_id') IS NOT NEW.id
  OR json_extract(NEW.final_state,'$.scope_snapshot_id') IS NOT json_extract(NEW.plan_state,'$.lineage.scope_snapshot_id')
 THEN RAISE(ABORT,'PRIVACY_PLAN_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_plan_no_update BEFORE UPDATE ON crm_privacy_action_plans
 BEGIN SELECT RAISE(ABORT,'PRIVACY_PLAN_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_plan_no_delete BEFORE DELETE ON crm_privacy_action_plans
 BEGIN SELECT RAISE(ABORT,'PRIVACY_PLAN_IMMUTABLE'); END;

DROP TRIGGER crm_privacy_case_transition_audit;
CREATE TRIGGER crm_privacy_case_transition_audit
AFTER UPDATE ON crm_privacy_case_records BEGIN
 SELECT CASE WHEN NEW.actor IS NULL OR length(trim(NEW.actor))=0
  THEN RAISE(ABORT,'PRIVACY_AUDIT_ACTOR_REQUIRED') END;
 INSERT INTO crm_privacy_case_receipts(tenant,key,digest,state,original_request_id)
 VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,NEW.state,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,
   CASE
     WHEN json_extract(OLD.state,'$.status.code')='draft'
      AND json_extract(NEW.state,'$.status.code')='submitted'
       THEN 'customer_privacy.submit'
     WHEN json_extract(OLD.state,'$.status.code')='submitted'
      AND json_extract(NEW.state,'$.status.code')='subject_verified'
       THEN 'customer_privacy.subject.verify_own'
     WHEN json_extract(OLD.state,'$.status.code')='subject_verified'
      AND json_extract(NEW.state,'$.status.code')='scoping'
       THEN 'customer_privacy.scope.begin'
     WHEN json_extract(OLD.state,'$.status.code')='scoping'
      AND json_extract(NEW.state,'$.status.code')='scoped'
       THEN 'customer_privacy.scope.record'
     WHEN json_extract(OLD.state,'$.status.code')='scoped'
      AND json_extract(NEW.state,'$.status.code')='awaiting_approval'
       THEN 'customer_privacy.plan.submit_for_approval'
     WHEN json_extract(OLD.state,'$.status.code')='awaiting_approval'
      AND json_extract(NEW.state,'$.status.code')='planned'
       THEN 'customer_privacy.case.approve'
     WHEN json_extract(OLD.state,'$.status.code')='planned'
      AND json_extract(NEW.state,'$.status.code') IN ('completed','partially_completed')
      AND EXISTS(SELECT 1 FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant
       AND f.case_id=NEW.id AND f.source_version=OLD.version AND f.prior_state=OLD.state
       AND f.final_state=NEW.state AND f.idem_key=NEW.idem_key AND f.idem_digest=NEW.idem_digest
       AND f.request_id=NEW.request_id AND f.actor=NEW.actor)
       THEN 'customer_privacy.case.finish'
     WHEN json_extract(OLD.state,'$.status.code') IN (
          'draft','submitted','subject_verified','scoping','scoped','planned',
          'awaiting_approval','rescope_required','failed_retryable')
      AND json_extract(NEW.state,'$.status.code')='cancelled'
       THEN 'customer_privacy.cancel'
     ELSE RAISE(ABORT,'PRIVACY_AUDIT_TRANSITION_UNRECOGNIZED')
   END,
   NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;

CREATE TRIGGER crm_privacy_plan_transition AFTER INSERT ON crm_privacy_action_plans BEGIN
 UPDATE crm_privacy_case_records SET state=NEW.scoping_state,version=NEW.source_version+1,
  idem_key='scope-begin:'||NEW.id,idem_digest=NEW.idem_digest,request_id=NEW.request_id,actor=NEW.actor
 WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.source_version;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_PLAN_SCOPE_BEGIN_CONFLICT') END;
 UPDATE crm_privacy_case_records SET state=NEW.scoped_state,version=NEW.source_version+2,
  idem_key='scope-record:'||NEW.id,idem_digest=NEW.idem_digest,request_id=NEW.request_id,actor=NEW.actor
 WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.source_version+1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_PLAN_SCOPE_RECORD_CONFLICT') END;
 UPDATE crm_privacy_case_records SET state=NEW.final_state,version=NEW.source_version+3,
  idem_key=NEW.idem_key,idem_digest=NEW.idem_digest,request_id=NEW.request_id,actor=NEW.actor
 WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.source_version+2;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_PLAN_CASE_CONFLICT') END;
END;

-- Approval is a separate immutable decision; neither plan nor approval
-- grants any direct foreign-owner mutation.
CREATE TABLE crm_privacy_plan_approvals (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 case_id TEXT NOT NULL,
 plan_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 prior_state TEXT NOT NULL CHECK(json_valid(prior_state)),
 case_state TEXT NOT NULL CHECK(json_valid(case_state)),
 retention_state TEXT NOT NULL CHECK(json_valid(retention_state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id),
 UNIQUE(tenant,plan_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,plan_id) REFERENCES crm_privacy_action_plans(tenant,id)
);
CREATE TRIGGER crm_privacy_approval_guard BEFORE INSERT ON crm_privacy_plan_approvals BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=NEW.plan_id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE (
     c.tenant=NEW.tenant
     AND c.id=NEW.case_id
     AND c.version=NEW.source_version
     AND c.state=NEW.prior_state
     AND c.state=a.final_state
   )
   AND (
     c.created_by=s.actor
     AND s.actor=a.actor
     AND s.discovery_state IS NOT NULL
     AND json_extract(c.state,'$.status.code')='awaiting_approval'
     AND json_extract(c.state,'$.action_plan_id')=NEW.plan_id
   )
   AND (
     json_extract(c.state,'$.scope_snapshot_id')=json_extract(s.discovery_state,'$.snapshot_id')
     AND json_extract(c.state,'$.subject_binding.verified_by')=s.actor
     AND json_extract(a.plan_state,'$.lineage.approval_required')=1
     AND json_extract(a.plan_state,'$.lineage.crypto_shred_supported')=0
     AND json_extract(NEW.retention_state,'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
   )
   AND (
     json_extract(NEW.retention_state,'$.items')=json_extract(a.retention_state,'$.items')
     AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
    AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
     AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
     AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active'
     AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state))
   )
  )
 THEN RAISE(ABORT,'PRIVACY_APPROVAL_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_APPROVAL_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.case_state,'$.status.code') IS NOT 'planned'
  OR CAST(json_extract(NEW.case_state,'$.version') AS INTEGER) IS NOT NEW.source_version+1
  OR json_extract(NEW.case_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.case_state,'$.case_id') IS NOT NEW.case_id
  OR json_extract(NEW.case_state,'$.action_plan_id') IS NOT NEW.plan_id
 THEN RAISE(ABORT,'PRIVACY_APPROVAL_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.case_state,'$.scope_snapshot_id') IS NOT json_extract(NEW.prior_state,'$.scope_snapshot_id')
  OR json_extract(NEW.case_state,'$.subject_binding') IS NOT json_extract(NEW.prior_state,'$.subject_binding')
  OR json_extract(NEW.case_state,'$.approval.approved_by') IS NOT NEW.actor
  OR json_extract(NEW.case_state,'$.approval.approved_at_unix_nanos') IS NOT json_extract(NEW.retention_state,'$.evaluated_at_unix_nanos')
  OR json_extract(NEW.retention_state,'$.action_plan_id') IS NOT NEW.plan_id
 THEN RAISE(ABORT,'PRIVACY_APPROVAL_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.retention_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.retention_state,'$.privacy_case_id') IS NOT NEW.case_id
 THEN RAISE(ABORT,'PRIVACY_APPROVAL_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_approval_no_update BEFORE UPDATE ON crm_privacy_plan_approvals
 BEGIN SELECT RAISE(ABORT,'PRIVACY_APPROVAL_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_approval_no_delete BEFORE DELETE ON crm_privacy_plan_approvals
 BEGIN SELECT RAISE(ABORT,'PRIVACY_APPROVAL_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_approval_transition AFTER INSERT ON crm_privacy_plan_approvals BEGIN
 UPDATE crm_privacy_case_records SET state=NEW.case_state,version=NEW.source_version+1,
  idem_key=NEW.idem_key,idem_digest=NEW.idem_digest,request_id=NEW.request_id,actor=NEW.actor
 WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.source_version AND state=NEW.prior_state;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_APPROVAL_CASE_CONFLICT') END;
END;

-- A plan-linked communication restriction is an original-owner deny effect.
-- It is not a full-case execution outcome or a general processing restriction.
CREATE TRIGGER crm_privacy_approved_restriction_guard
BEFORE INSERT ON crm_privacy_communication_restrictions
WHEN NEW.approved_plan_id IS NOT NULL BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=NEW.approved_plan_id
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=NEW.tenant AND c.id=NEW.privacy_case_id AND c.version=NEW.privacy_case_version
   AND c.state=v.case_state AND c.version=v.source_version+1
   AND json_extract(c.state,'$.status.code')='planned'
   AND json_extract(c.state,'$.kind')='restrict_processing'
   AND json_extract(c.state,'$.action_plan_id')=a.id
   AND json_extract(c.state,'$.subject_binding.canonical_party_id')=NEW.party_id
   AND s.party_id=NEW.party_id
   AND EXISTS(SELECT 1 FROM json_each(v.retention_state,'$.items') i
    WHERE json_extract(i.value,'$.owner_module_id')='crm.parties'
     AND json_extract(i.value,'$.resource_type')='crm.parties.party'
     AND json_extract(i.value,'$.resource_id')=NEW.party_id
     AND json_extract(i.value,'$.final_action')='restrict_only')
   AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active'
     AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state)))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_APPROVED_RESTRICTION_SOURCE_INVALID') END;
END;

-- Exact original Party disclosure item from an approved Access/Portability
-- plan. The existing CSV owner uses this predicate at create, selection,
-- commit and byte disclosure; it never certifies the entire manifest.
CREATE VIEW crm_privacy_approved_party_export_target AS
 SELECT c.tenant,c.id AS case_id,c.version AS case_version,s.party_id,
        r.version AS party_resource_version
 FROM crm_privacy_case_records c
 JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
  AND a.id=json_extract(c.state,'$.action_plan_id')
 JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
 JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
 JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
  AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
 JOIN crm_party_records r ON r.tenant=s.tenant AND r.id=s.party_id
 WHERE c.state=v.case_state AND c.version=v.source_version+1
  AND json_extract(c.state,'$.status.code')='planned'
  AND json_extract(c.state,'$.kind') IN ('access','portability_export')
  AND json_extract(c.state,'$.subject_binding.canonical_party_id')=s.party_id
  AND json_extract(c.state,'$.subject_binding.submitted_party_id')=s.party_id
  AND json_extract(c.state,'$.subject_binding.identity_resolution_generation')='1'
  AND json_extract(c.state,'$.scope_snapshot_id')=json_extract(s.discovery_state,'$.snapshot_id')
  AND EXISTS(SELECT 1 FROM json_each(a.plan_state,'$.items') i
   WHERE json_extract(i.value,'$.owner_module_id')='crm.parties'
    AND json_extract(i.value,'$.resource_type')='crm.parties.party'
    AND json_extract(i.value,'$.resource_id')=s.party_id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=r.version
    AND json_extract(i.value,'$.action')='retain')
  AND EXISTS(SELECT 1 FROM json_each(v.retention_state,'$.items') i
   WHERE json_extract(i.value,'$.owner_module_id')='crm.parties'
    AND json_extract(i.value,'$.resource_type')='crm.parties.party'
    AND json_extract(i.value,'$.resource_id')=s.party_id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=r.version
    AND json_extract(i.value,'$.final_action')='retain')
  AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
   AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
  AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
  AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active'
    AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state));

-- The original Customer Data owner stores one immutable JSON disclosure per
-- approved manifest. No new queue or external storage. The existing
-- PrivacyAccessExportReference is the durable metadata and content receipt.
CREATE TABLE crm_customer_data_privacy_exports (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 case_version INTEGER NOT NULL,
 party_id TEXT NOT NULL,
 file_id TEXT NOT NULL,
 content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
 size_bytes INTEGER NOT NULL CHECK(size_bytes>0 AND size_bytes<=262144),
 reference_state TEXT NOT NULL CHECK(json_valid(reference_state)),
 payload TEXT CHECK(payload IS NULL OR (json_valid(payload) AND length(CAST(payload AS BLOB))=size_bytes)),
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 erase_case_id TEXT,
 erase_case_version INTEGER,
 erase_attempt_state TEXT CHECK(erase_attempt_state IS NULL OR json_valid(erase_attempt_state)),
 erase_outcome_state TEXT CHECK(erase_outcome_state IS NULL OR json_valid(erase_outcome_state)),
 erase_key TEXT CHECK(erase_key IS NULL OR length(erase_key) BETWEEN 8 AND 120),
 erase_digest TEXT,
 erase_request_id TEXT,
 erase_actor TEXT,
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,case_id,case_version),
 UNIQUE(tenant,file_id),
 UNIQUE(tenant,idem_key),
 UNIQUE(tenant,erase_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,erase_case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,party_id) REFERENCES crm_party_records(tenant,id),
 CHECK((payload IS NOT NULL AND erase_case_id IS NULL AND erase_case_version IS NULL
  AND erase_attempt_state IS NULL AND erase_outcome_state IS NULL AND erase_key IS NULL
  AND erase_digest IS NULL AND erase_request_id IS NULL AND erase_actor IS NULL)
 OR (payload IS NULL AND erase_case_id IS NOT NULL AND erase_case_version IS NOT NULL
  AND erase_attempt_state IS NOT NULL AND erase_outcome_state IS NOT NULL AND erase_key IS NOT NULL
  AND erase_digest IS NOT NULL AND erase_request_id IS NOT NULL AND erase_actor IS NOT NULL))
);
CREATE INDEX crm_customer_data_privacy_exports_subject
 ON crm_customer_data_privacy_exports(tenant,party_id,id);

-- The exact approved live case, holds, proof contact, identity, and each
-- disclosed owner version must remain current. Unresolved manifest entries
-- never expand the actual disclosure authorization.
-- Preserve evaluation outcomes and definitions, but allow authorized
-- minimization of the historical subject name in its original input row.
ALTER TABLE crm_data_quality_evaluation_inputs
 ADD COLUMN privacy_version INTEGER NOT NULL DEFAULT 1 CHECK(privacy_version IN (1,2));

CREATE VIEW crm_customer_data_privacy_export_current AS
 SELECT e.tenant,e.id FROM crm_customer_data_privacy_exports e
 JOIN crm_privacy_approved_party_export_target v
 ON v.tenant=e.tenant AND v.case_id=e.case_id AND v.case_version=e.case_version AND v.party_id=e.party_id
 WHERE e.payload IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM json_each(e.reference_state,'$.manifest.items') i
  WHERE CASE json_extract(i.value,'$.resource_type')
   WHEN 'crm.parties.party' THEN NOT EXISTS(
    SELECT 1 FROM crm_party_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.contact-points.contact-point' THEN NOT EXISTS(
    SELECT 1 FROM crm_contact_point_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.consents.authorization' THEN NOT EXISTS(
    SELECT 1 FROM crm_consent_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.customer-accounts.account' THEN NOT EXISTS(
    SELECT 1 FROM crm_account_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.party-relationships.party-relationship' THEN NOT EXISTS(
    SELECT 1 FROM crm_party_relationship_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.identity-resolution.merge-operation' THEN NOT EXISTS(
    SELECT 1 FROM crm_identity_merge_records o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER)
     AND o.status<>'active')
   WHEN 'crm.data-quality.evaluation-job' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_evaluation_jobs o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.data-quality.evaluation-input' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_evaluation_inputs o WHERE o.tenant=e.tenant
     AND o.job_id=json_extract(i.value,'$.resource_id')
     AND o.privacy_version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.data-quality.rule-outcome' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_rule_outcomes o WHERE o.tenant=e.tenant
     AND o.outcome_id=json_extract(i.value,'$.resource_id'))
   WHEN 'crm.data-quality.completeness-result' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_completeness_results o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id'))
   WHEN 'crm.data-quality.finding' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_findings o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   WHEN 'crm.data-quality.finding-observation' THEN NOT EXISTS(
    SELECT 1 FROM crm_data_quality_finding_observations o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id'))
   WHEN 'customer_enrichment.request' THEN NOT EXISTS(
    SELECT 1 FROM crm_enrichment_requests o WHERE o.tenant=e.tenant
     AND o.id=json_extract(i.value,'$.resource_id')
     AND o.version=CAST(json_extract(i.value,'$.resource_version') AS INTEGER))
   ELSE 0 END);
CREATE TRIGGER crm_customer_data_privacy_export_commit
 AFTER INSERT ON crm_customer_data_privacy_exports BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_customer_data_privacy_export_current v
  WHERE v.tenant=NEW.tenant AND v.id=NEW.id)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_EXPORT_AUTHORIZATION_CHANGED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.privacy.save',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
-- The original file owner clears bytes exactly once, with its approved
-- outcome and audit in the same commit. Original metadata remains immutable.
CREATE INDEX crm_customer_data_privacy_export_erase_case
 ON crm_customer_data_privacy_exports(tenant,erase_case_id,erase_case_version,file_id)
 WHERE erase_case_id IS NOT NULL;
CREATE TRIGGER crm_customer_data_privacy_export_erase_guard
 BEFORE UPDATE ON crm_customer_data_privacy_exports BEGIN
 SELECT CASE WHEN OLD.payload IS NULL OR NEW.payload IS NOT NULL
  OR NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id OR NEW.case_id IS NOT OLD.case_id
  OR NEW.case_version IS NOT OLD.case_version OR NEW.party_id IS NOT OLD.party_id
  OR NEW.file_id IS NOT OLD.file_id OR NEW.content_sha256 IS NOT OLD.content_sha256
  OR NEW.size_bytes IS NOT OLD.size_bytes OR NEW.reference_state IS NOT OLD.reference_state
  OR NEW.idem_key IS NOT OLD.idem_key OR NEW.request_id IS NOT OLD.request_id OR NEW.actor IS NOT OLD.actor
 THEN RAISE(ABORT,'PRIVACY_EXPORT_IMMUTABLE') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=OLD.tenant AND c.id=NEW.erase_case_id AND c.version=NEW.erase_case_version
   AND c.state=v.case_state AND c.version=v.source_version+1
   AND json_extract(c.state,'$.status.code')='planned'
   AND json_extract(c.state,'$.kind')='erasure'
   AND s.party_id=OLD.party_id
   AND json_extract(c.state,'$.subject_binding.canonical_party_id')=OLD.party_id
   AND json_extract(c.state,'$.subject_binding.submitted_party_id')=OLD.party_id
   AND json_extract(NEW.erase_attempt_state,'$.action_plan_id')=a.id
   AND json_extract(NEW.erase_attempt_state,'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
   AND json_extract(NEW.erase_attempt_state,'$.retention_decision_id')=json_extract(v.retention_state,'$.decision_id')
   AND json_extract(NEW.erase_attempt_state,'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
   AND EXISTS(SELECT 1 FROM json_each(v.retention_state,'$.items') i
    WHERE json_extract(i.value,'$.owner_module_id')='crm.customer-data-operations'
     AND json_extract(i.value,'$.resource_type')='crm.customer-data-operations.privacy-disclosure-artifact'
     AND json_extract(i.value,'$.resource_id')=OLD.file_id
     AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=1
     AND json_extract(i.value,'$.final_action')='delete'
     AND json_extract(i.value,'$.legal_hold') IS NULL
     AND json_extract(i.value,'$.item_digest')=json_extract(NEW.erase_attempt_state,'$.item_digest')
     AND json_extract(i.value,'$.sequence')=json_extract(NEW.erase_attempt_state,'$.item_sequence'))
   AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
    AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
   AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active'
    AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state)))
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.erase_actor AND u.tenant_id=OLD.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_EXPORT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.erase_attempt_state,'$.tenant_id') IS NOT OLD.tenant
  OR json_extract(NEW.erase_attempt_state,'$.privacy_case_id') IS NOT NEW.erase_case_id
  OR json_extract(NEW.erase_attempt_state,'$.owner_module_id') IS NOT 'crm.customer-data-operations'
  OR json_extract(NEW.erase_attempt_state,'$.resource_type') IS NOT 'crm.customer-data-operations.privacy-disclosure-artifact'
  OR json_extract(NEW.erase_attempt_state,'$.resource_id') IS NOT OLD.file_id
  OR CAST(json_extract(NEW.erase_attempt_state,'$.resource_version') AS INTEGER) IS NOT 1
  OR json_extract(NEW.erase_attempt_state,'$.action_code') IS NOT 'delete'
  OR json_extract(NEW.erase_outcome_state,'$.tenant_id') IS NOT OLD.tenant
  OR json_extract(NEW.erase_outcome_state,'$.privacy_case_id') IS NOT NEW.erase_case_id
  OR json_extract(NEW.erase_outcome_state,'$.attempt_id') IS NOT json_extract(NEW.erase_attempt_state,'$.attempt_id')
  OR json_extract(NEW.erase_outcome_state,'$.attempt_digest') IS NOT json_extract(NEW.erase_attempt_state,'$.attempt_digest')
  OR json_extract(NEW.erase_outcome_state,'$.status') IS NOT 'succeeded'
  OR json_extract(NEW.erase_outcome_state,'$.safe_failure_code') IS NOT NULL
  OR length(NEW.erase_digest)<>64 OR length(NEW.erase_request_id)=0
 THEN RAISE(ABORT,'PRIVACY_EXPORT_ERASURE_EVIDENCE_INVALID') END;
END;
CREATE TRIGGER crm_customer_data_privacy_export_erase_audit
 AFTER UPDATE ON crm_customer_data_privacy_exports BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.privacy.erase',
  NEW.file_id,datetime('now'),NEW.erase_request_id,NEW.erase_actor);
END;
CREATE TRIGGER crm_customer_data_privacy_export_no_delete
 BEFORE DELETE ON crm_customer_data_privacy_exports
 BEGIN SELECT RAISE(ABORT,'PRIVACY_EXPORT_EVIDENCE_IMMUTABLE'); END;

-- Terminal evidence closes the exact approved plan, not an assertion that
-- all other owners were erased. The optional final proof redaction is part
-- of the same original-owner transaction, never an intermediate state.
CREATE TABLE crm_privacy_case_completions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 case_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 prior_state TEXT NOT NULL CHECK(json_valid(prior_state)),
 final_state TEXT NOT NULL CHECK(json_valid(final_state)),
 report_state TEXT NOT NULL CHECK(json_valid(report_state)),
 quality_inputs_state TEXT NOT NULL CHECK(json_valid(quality_inputs_state) AND json_type(quality_inputs_state)='array'),
 quality_findings_state TEXT NOT NULL CHECK(json_valid(quality_findings_state) AND json_type(quality_findings_state)='array'),
 import_rows_state TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(import_rows_state) AND json_type(import_rows_state)='array'),
 enrichment_suggestions_state TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(enrichment_suggestions_state) AND json_type(enrichment_suggestions_state)='array'),
 accounts_state TEXT NOT NULL CHECK(json_valid(accounts_state) AND json_type(accounts_state)='array'),
 relationships_state TEXT NOT NULL CHECK(json_valid(relationships_state) AND json_type(relationships_state)='array'),
 party_state TEXT CHECK(party_state IS NULL OR json_valid(party_state)),
 proof_state TEXT CHECK(proof_state IS NULL OR json_valid(proof_state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id)
);
CREATE UNIQUE INDEX crm_privacy_completed_party_minimization
 ON crm_privacy_case_completions(tenant,json_extract(party_state,'$.party_id'))
 WHERE party_state IS NOT NULL;
CREATE INDEX crm_party_receipt_resource
 ON crm_party_receipts(tenant,json_extract(state,'$.party_id'));
-- Independent BEFORE INSERT checks keep SQLite schema reparse expressions shallow.
CREATE TRIGGER crm_privacy_case_completion_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 -- Validate the unique case/plan/approval/scope binding and live authority.
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE (
    c.tenant=NEW.tenant
    AND c.id=NEW.case_id
    AND c.version=NEW.source_version
    AND c.state=NEW.prior_state
   )
   AND (
    c.state=v.case_state
    AND c.version=v.source_version+1
    AND json_extract(c.state,'$.status.code')='planned'
    AND json_extract(c.state,'$.subject_binding.canonical_party_id')=s.party_id
   )
   AND (
    json_extract(c.state,'$.subject_binding.submitted_party_id')=s.party_id
    AND json_extract(NEW.final_state,'$.case_id')=c.id
    AND json_extract(NEW.final_state,'$.tenant_id')=c.tenant
    AND json_extract(NEW.final_state,'$.kind')=json_extract(c.state,'$.kind')
   )
   AND (
    json_extract(NEW.final_state,'$.subject_binding')=json_extract(c.state,'$.subject_binding')
    AND json_extract(NEW.final_state,'$.scope_snapshot_id')=json_extract(c.state,'$.scope_snapshot_id')
    AND json_extract(NEW.final_state,'$.action_plan_id')=a.id
    AND json_extract(NEW.final_state,'$.approval')=json_extract(c.state,'$.approval')
   )
   AND (
    CAST(json_extract(NEW.final_state,'$.version') AS INTEGER)=NEW.source_version+3
    AND json_extract(NEW.report_state,'$.total_count')=json_array_length(v.retention_state,'$.items')
    AND json_extract(NEW.report_state,'$.settled_count')+json_array_length(NEW.report_state,'$.unresolved')=
    json_extract(NEW.report_state,'$.total_count')
    AND json_extract(NEW.final_state,'$.status.code')=CASE
    WHEN json_array_length(NEW.report_state,'$.unresolved')=0 THEN 'completed' ELSE 'partially_completed' END
   )
   AND (
    NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
    AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
    AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
    AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
    AND h.party_id=s.party_id AND h.status='active'
    AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state))
   )
 )
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_quality_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 -- Validate only the approved historical quality-input transitions.
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.source_version
   AND (json_array_length(NEW.quality_inputs_state)=0 OR (
    json_extract(c.state,'$.kind')='erasure'
    AND json_array_length(NEW.quality_inputs_state)=(SELECT COUNT(DISTINCT json_extract(x.value,'$.job_id')) FROM json_each(NEW.quality_inputs_state) x)
    AND NOT EXISTS(SELECT 1 FROM json_each(NEW.quality_inputs_state) x WHERE NOT EXISTS(
     SELECT 1 FROM crm_data_quality_evaluation_inputs q
     JOIN crm_data_quality_evaluation_jobs j ON j.tenant=q.tenant AND j.id=q.job_id AND j.party_id=s.party_id
     JOIN json_each(v.retention_state,'$.items') i
     WHERE (
       q.tenant=c.tenant
       AND q.job_id=json_extract(x.value,'$.job_id')
       AND q.privacy_version=1
       AND json_extract(x.value,'$.source_version')=1
      )
      AND (
       json_extract(x.value,'$.result_version')=2
       AND json_extract(json_extract(x.value,'$.state'),'$.receipt_kind')='privacy_minimized_v1'
       AND json_extract(json_extract(x.value,'$.state'),'$.job_id')=q.job_id
       AND json_extract(json_extract(x.value,'$.state'),'$.party_id')=s.party_id
      )
      AND (
       json_extract(json_extract(x.value,'$.state'),'$.kind')=json_extract(q.state,'$.kind')
       AND json_extract(json_extract(x.value,'$.state'),'$.party_resource_version')=json_extract(q.state,'$.party_resource_version')
       AND json_extract(json_extract(x.value,'$.state'),'$.captured_at')=json_extract(q.state,'$.captured_at')
       AND json_type(json_extract(x.value,'$.state'),'$.display_name') IS NULL
      )
      AND (
       length(json_extract(json_extract(x.value,'$.state'),'$.original_sha256'))=64
       AND json_extract(i.value,'$.owner_module_id')='crm.data-quality'
       AND json_extract(i.value,'$.resource_type')='crm.data-quality.evaluation-input'
       AND json_extract(i.value,'$.resource_id')=q.job_id
      )
      AND (
       CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=1
       AND json_extract(i.value,'$.final_action')='anonymize'
       AND json_extract(i.value,'$.legal_hold') IS NULL
       AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(x.value,'$.attempt_state'),'$.item_digest')
      )
      AND (
       json_extract(i.value,'$.sequence')=json_extract(json_extract(x.value,'$.attempt_state'),'$.item_sequence')
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.tenant_id')=c.tenant
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.privacy_case_id')=c.id
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.owner_module_id')='crm.data-quality'
      )
      AND (
       json_extract(json_extract(x.value,'$.attempt_state'),'$.resource_type')='crm.data-quality.evaluation-input'
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.resource_id')=q.job_id
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.action_code')='anonymize'
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.action_plan_id')=a.id
      )
      AND (
       json_extract(json_extract(x.value,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
       AND json_extract(json_extract(x.value,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
       AND json_extract(json_extract(x.value,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(x.value,'$.attempt_state'),'$.attempt_id')
       AND json_extract(json_extract(x.value,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(x.value,'$.attempt_state'),'$.attempt_digest')
      )
      AND (
       json_extract(json_extract(x.value,'$.outcome_state'),'$.status')='succeeded'
      )))))
 )
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_party_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 -- Validate the original Party minimization and its receipt.
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.source_version
   AND (NEW.party_state IS NULL OR (
    (
     json_extract(c.state,'$.kind')='erasure'
     AND json_extract(NEW.party_state,'$.party_id')=s.party_id
     AND EXISTS(SELECT 1 FROM crm_party_records p2 WHERE (
      p2.tenant=c.tenant
      AND p2.id=s.party_id
      AND p2.version=json_extract(NEW.party_state,'$.source_version')
      AND json_extract(p2.state,'$.kind')='person'
     )
     AND (
      json_extract(json_extract(NEW.party_state,'$.state'),'$.party_id')=p2.id
      AND json_extract(json_extract(NEW.party_state,'$.state'),'$.kind')='person'
      AND json_extract(json_extract(NEW.party_state,'$.state'),'$.created_at_unix_nanos')=json_extract(p2.state,'$.created_at_unix_nanos')
      AND json_extract(json_extract(NEW.party_state,'$.state'),'$.display_name') LIKE 'minimized person %'
     )
     AND (
      json_extract(json_extract(NEW.party_state,'$.state'),'$.version')=p2.version+1
      AND json_extract(NEW.party_state,'$.result_version')=p2.version+1
     ))
     AND EXISTS(SELECT 1 FROM json_each(v.retention_state,'$.items') i
     WHERE (
       json_extract(i.value,'$.owner_module_id')='crm.parties'
       AND json_extract(i.value,'$.resource_type')='crm.parties.party'
       AND json_extract(i.value,'$.resource_id')=s.party_id
       AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=json_extract(NEW.party_state,'$.source_version')
      )
      AND (
       json_extract(i.value,'$.final_action')='anonymize'
       AND json_extract(i.value,'$.legal_hold') IS NULL
       AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.item_digest')
       AND json_extract(i.value,'$.sequence')=json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.item_sequence')
      ))
    )
    AND (
     json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.tenant_id')=c.tenant
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.privacy_case_id')=c.id
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.resource_id')=s.party_id
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.owner_module_id')='crm.parties'
    )
    AND (
     json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.resource_type')='crm.parties.party'
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.action_code')='anonymize'
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.action_plan_id')=a.id
     AND json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
    )
    AND (
     json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
     AND json_extract(json_extract(NEW.party_state,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.attempt_id')
     AND json_extract(json_extract(NEW.party_state,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(NEW.party_state,'$.attempt_state'),'$.attempt_digest')
     AND json_extract(json_extract(NEW.party_state,'$.outcome_state'),'$.status')='succeeded'
    )
    AND (
     NOT EXISTS(SELECT 1 FROM crm_privacy_case_records o WHERE o.tenant=c.tenant AND o.id<>c.id
     AND json_extract(o.state,'$.subject_binding.canonical_party_id')=s.party_id
     AND json_extract(o.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
    )))
 )
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_proof_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 -- Validate final proof-contact removal only for fully settled cases.
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.source_version
   AND (NEW.proof_state IS NULL OR (
    json_extract(c.state,'$.kind')='erasure'
    AND json_extract(NEW.final_state,'$.status.code')='completed'
    AND json_array_length(NEW.report_state,'$.unresolved')=0
    AND json_extract(NEW.proof_state,'$.contact_id')=p.id
    AND json_extract(NEW.proof_state,'$.source_version')=p.version
    AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_records o WHERE o.tenant=c.tenant AND o.id<>c.id
     AND json_extract(o.state,'$.subject_binding.canonical_party_id')=s.party_id
     AND json_extract(o.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))))
 )
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_effect_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 -- Validate actual saved export or active restriction effects.
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id
   AND p.id=json_extract(s.state,'$.ownership_contact_id') AND p.version=json_extract(s.state,'$.ownership_contact_version')
  WHERE c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.source_version
   AND (json_extract(c.state,'$.kind') NOT IN ('access','portability_export') OR EXISTS(
    SELECT 1 FROM crm_customer_data_privacy_exports e
    JOIN crm_customer_data_privacy_export_current q ON q.tenant=e.tenant AND q.id=e.id
    WHERE e.tenant=c.tenant AND e.case_id=c.id AND e.case_version=c.version
     AND e.file_id=json_extract(NEW.report_state,'$.effect_id')))
   AND (json_extract(c.state,'$.kind')<>'restrict_processing' OR EXISTS(
    SELECT 1 FROM crm_privacy_communication_restrictions e WHERE e.tenant=c.tenant
     AND e.privacy_case_id=c.id AND e.privacy_case_version=c.version AND e.approved_plan_id=a.id
     AND e.status='active' AND e.id=json_extract(NEW.report_state,'$.effect_id')))
 )
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_report_guard
 BEFORE INSERT ON crm_privacy_case_completions BEGIN
 SELECT CASE WHEN (NEW.proof_state IS NOT NULL) IS NOT json_extract(NEW.report_state,'$.proof_erased')
  OR (NEW.party_state IS NOT NULL) IS NOT json_extract(NEW.report_state,'$.party_minimized')
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_PROOF_INVALID') END;
END;
CREATE TRIGGER crm_privacy_case_completion_no_update BEFORE UPDATE ON crm_privacy_case_completions
 BEGIN SELECT RAISE(ABORT,'PRIVACY_COMPLETION_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_case_completion_no_delete BEFORE DELETE ON crm_privacy_case_completions
 BEGIN SELECT RAISE(ABORT,'PRIVACY_COMPLETION_IMMUTABLE'); END;

-- The historical input may transition only to the exact approved minimal
-- receipt once. The existing job, outcomes and completeness stay immutable.
DROP TRIGGER crm_data_quality_input_immutable_update;
CREATE TRIGGER crm_data_quality_input_immutable_update
 BEFORE UPDATE ON crm_data_quality_evaluation_inputs BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.job_id IS NOT OLD.job_id
  OR OLD.privacy_version<>1 OR NEW.privacy_version<>2
  OR NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f
   JOIN json_each(f.quality_inputs_state) x
   WHERE f.tenant=OLD.tenant AND json_extract(x.value,'$.job_id')=OLD.job_id
    AND json_extract(x.value,'$.source_version')=OLD.privacy_version
    AND json_extract(x.value,'$.result_version')=NEW.privacy_version
    AND json_extract(x.value,'$.state')=NEW.state)
 THEN RAISE(ABORT,'DATA_QUALITY_EVALUATION_INPUT_IMMUTABLE') END;
END;

-- An anonymized Party remains an original reference for its business
-- relationships. Prevent later writes from resurrecting the personal name.
CREATE TRIGGER crm_party_privacy_minimized_guard
 BEFORE UPDATE ON crm_party_records
 WHEN EXISTS(SELECT 1 FROM crm_privacy_case_completions f
  WHERE f.tenant=OLD.tenant AND f.party_state IS NOT NULL
   AND json_extract(f.party_state,'$.party_id')=OLD.id)
 BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f
  WHERE f.tenant=OLD.tenant AND f.party_state IS NOT NULL
   AND json_extract(f.party_state,'$.party_id')=OLD.id
   AND OLD.version=json_extract(f.party_state,'$.source_version')
   AND NEW.version=json_extract(f.party_state,'$.result_version')
   AND NEW.state=json_extract(f.party_state,'$.state')
   AND NEW.search_name=json_extract(f.party_state,'$.search_name')
   AND NEW.idem_key=json_extract(f.party_state,'$.idem_key')
   AND NEW.idem_digest=json_extract(f.party_state,'$.idem_digest')
   AND NEW.request_id=f.request_id AND NEW.actor=f.actor)
 THEN RAISE(ABORT,'PARTIES_PRIVACY_MINIMIZED') END;
END;

-- Irreversible ContactPoint minimization. The original owner
-- transition and prior payload minimization share one atomic D1 commit.
CREATE INDEX crm_contact_point_receipt_resource
 ON crm_contact_point_receipts(tenant,json_extract(state,'$.contact_point_id'));
CREATE TABLE crm_privacy_contact_redactions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 case_id TEXT NOT NULL,
 case_version INTEGER NOT NULL CHECK(case_version>0),
 contact_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 result_version INTEGER NOT NULL CHECK(result_version=source_version+1),
 attempt_state TEXT NOT NULL CHECK(json_valid(attempt_state)),
 outcome_state TEXT NOT NULL CHECK(json_valid(outcome_state)),
 redacted_state TEXT NOT NULL CHECK(json_valid(redacted_state)),
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 request_id TEXT NOT NULL,
 actor TEXT NOT NULL,
 PRIMARY KEY(tenant,case_id,contact_id),
 UNIQUE(tenant,contact_id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_records(tenant,id),
 FOREIGN KEY(tenant,contact_id) REFERENCES crm_contact_point_records(tenant,id)
);
CREATE UNIQUE INDEX crm_privacy_contact_redaction_target_key
 ON crm_privacy_contact_redactions(tenant,json_extract(attempt_state,'$.target_idempotency_key'));
CREATE TRIGGER crm_privacy_contact_redaction_guard
BEFORE INSERT ON crm_privacy_contact_redactions BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_records c
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id
   AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.case_id=a.case_id AND v.plan_id=a.id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_contact_point_records proof ON proof.tenant=s.tenant AND proof.party_id=s.party_id
   AND proof.id=json_extract(s.state,'$.ownership_contact_id')
   AND proof.version=json_extract(s.state,'$.ownership_contact_version')
  JOIN crm_contact_point_records p ON p.tenant=s.tenant AND p.party_id=s.party_id AND p.id=NEW.contact_id
  WHERE (
     c.tenant=NEW.tenant
     AND c.id=NEW.case_id
     AND c.version=NEW.case_version
     AND c.state=v.case_state
     AND c.version=v.source_version+1
   )
   AND (
     json_extract(c.state,'$.status.code')='planned'
     AND json_extract(c.state,'$.kind')='erasure'
     AND json_extract(c.state,'$.subject_binding.canonical_party_id')=s.party_id
     AND json_extract(c.state,'$.subject_binding.submitted_party_id')=s.party_id
     AND (p.id<>proof.id OR EXISTS(
      SELECT 1 FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id
       AND f.source_version=NEW.case_version AND json_extract(f.proof_state,'$.contact_id')=NEW.contact_id
       AND json_extract(f.proof_state,'$.idem_key')=NEW.idem_key
       AND f.request_id=NEW.request_id AND f.actor=NEW.actor))
   )
   AND (
     p.version=NEW.source_version
     AND json_extract(p.state,'$.normalized_value')<>''
     AND json_extract(NEW.redacted_state,'$.contact_point_id')=p.id
     AND json_extract(NEW.redacted_state,'$.party_id')=p.party_id
     AND json_extract(NEW.redacted_state,'$.kind')=json_extract(p.state,'$.kind')
   )
   AND (
     json_extract(NEW.redacted_state,'$.created_at_unix_nanos')=json_extract(p.state,'$.created_at_unix_nanos')
     AND CAST(json_extract(NEW.redacted_state,'$.updated_at_unix_nanos') AS INTEGER)>=CAST(json_extract(p.state,'$.updated_at_unix_nanos') AS INTEGER)
     AND json_extract(NEW.attempt_state,'$.action_plan_id')=a.id
     AND json_extract(NEW.attempt_state,'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
     AND json_extract(NEW.attempt_state,'$.retention_decision_id')=json_extract(v.retention_state,'$.decision_id')
   )
   AND (
     json_extract(NEW.attempt_state,'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
     AND EXISTS(SELECT 1 FROM json_each(v.retention_state,'$.items') i
    WHERE json_extract(i.value,'$.owner_module_id')='crm.contact-points'
     AND json_extract(i.value,'$.resource_type')='crm.contact-points.contact-point'
     AND json_extract(i.value,'$.resource_id')=p.id
     AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=p.version
     AND json_extract(i.value,'$.final_action') IN ('delete','anonymize')
     AND json_extract(i.value,'$.legal_hold') IS NULL
     AND json_extract(i.value,'$.item_digest')=json_extract(NEW.attempt_state,'$.item_digest')
     AND json_extract(i.value,'$.sequence')=json_extract(NEW.attempt_state,'$.item_sequence')
     AND json_extract(i.value,'$.final_action')=json_extract(NEW.attempt_state,'$.action_code'))
     AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=s.tenant
    AND i.status='active' AND (i.source_party=s.party_id OR i.survivor_party=s.party_id))
     AND (SELECT COUNT(*) FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active')=json_array_length(s.state,'$.active_holds')
     AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=s.tenant
     AND h.party_id=s.party_id AND h.status='active'
     AND NOT EXISTS(SELECT 1 FROM json_each(s.state,'$.active_holds') e WHERE e.value=h.state))
   )
  )
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.email=NEW.actor AND u.tenant_id=NEW.tenant AND u.active=1 AND u.role='admin')
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.redacted_state,'$.normalized_value') IS NOT ''
  OR json_extract(NEW.redacted_state,'$.display_value') IS NOT ''
  OR json_extract(NEW.redacted_state,'$.status') IS NOT 'inactive'
  OR json_extract(NEW.redacted_state,'$.preferred') IS NOT 0
  OR json_extract(NEW.redacted_state,'$.verification.state') IS NOT 'unverified'
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.redacted_state,'$.verification.evidence_ref') IS NOT NULL
  OR json_extract(NEW.redacted_state,'$.valid_from_unix_nanos') IS NOT NULL
  OR json_extract(NEW.redacted_state,'$.valid_until_unix_nanos') IS NOT NULL
  OR json_extract(NEW.redacted_state,'$.version') IS NOT NEW.result_version
  OR json_extract(NEW.attempt_state,'$.tenant_id') IS NOT NEW.tenant
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.attempt_state,'$.privacy_case_id') IS NOT NEW.case_id
  OR json_extract(NEW.attempt_state,'$.owner_module_id') IS NOT 'crm.contact-points'
  OR json_extract(NEW.attempt_state,'$.resource_type') IS NOT 'crm.contact-points.contact-point'
  OR json_extract(NEW.attempt_state,'$.resource_id') IS NOT NEW.contact_id
  OR CAST(json_extract(NEW.attempt_state,'$.resource_version') AS INTEGER) IS NOT NEW.source_version
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.outcome_state,'$.tenant_id') IS NOT NEW.tenant
  OR json_extract(NEW.outcome_state,'$.privacy_case_id') IS NOT NEW.case_id
  OR json_extract(NEW.outcome_state,'$.attempt_id') IS NOT json_extract(NEW.attempt_state,'$.attempt_id')
  OR json_extract(NEW.outcome_state,'$.attempt_digest') IS NOT json_extract(NEW.attempt_state,'$.attempt_digest')
  OR json_extract(NEW.outcome_state,'$.status') IS NOT 'succeeded'
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
 SELECT CASE WHEN json_extract(NEW.outcome_state,'$.safe_failure_code') IS NOT NULL
 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_SOURCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_contact_redaction_no_update BEFORE UPDATE ON crm_privacy_contact_redactions
 BEGIN SELECT RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_contact_redaction_no_delete BEFORE DELETE ON crm_privacy_contact_redactions
 BEGIN SELECT RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_contact_redaction_apply AFTER INSERT ON crm_privacy_contact_redactions BEGIN
 UPDATE crm_contact_point_records SET state=NEW.redacted_state,version=NEW.result_version,
  idem_key=NEW.idem_key,idem_digest=NEW.idem_digest,request_id=NEW.request_id,
  actor=NEW.actor,last_action='contact_points.privacy.redact'
 WHERE tenant=NEW.tenant AND id=NEW.contact_id AND version=NEW.source_version;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_CONTACT_ERASURE_VERSION_CONFLICT') END;
 -- Retain the exact old commit version and request provenance, but never
 -- preserve the historical endpoint or verification payload.
 UPDATE crm_contact_point_receipts
 SET state=json_object('receipt_kind','privacy_minimized_v1',
  'contact_point_id',NEW.contact_id,'version',json_extract(state,'$.version'))
 WHERE tenant=NEW.tenant AND json_extract(state,'$.contact_point_id')=NEW.contact_id
  AND key<>NEW.idem_key;
END;

-- Apply the final proof effect before the terminal state invalidates its live
-- authorization. All effects, original receipts and audit roll back together.
-- Account owner evidence: one irreversible label minimization per exclusive
-- personal Account. Original business identity, associations and versions stay.
CREATE INDEX crm_account_privacy_receipt_resource
 ON crm_account_receipts(tenant,json_extract(state,'$.account_id'));
CREATE TABLE crm_privacy_account_minimizations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 account_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,account_id),
 FOREIGN KEY(tenant,account_id) REFERENCES crm_account_records(tenant,id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE TRIGGER crm_privacy_account_minimization_guard
 BEFORE INSERT ON crm_privacy_account_minimizations BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_completions f
  JOIN crm_privacy_case_records c ON c.tenant=f.tenant AND c.id=f.case_id AND c.version=f.source_version
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_account_records o ON o.tenant=c.tenant AND o.id=NEW.account_id
  JOIN json_each(v.retention_state,'$.items') i
  WHERE (f.tenant=NEW.tenant AND f.case_id=NEW.case_id
    AND json_extract(c.state,'$.kind')='erasure'
    AND c.state=f.prior_state)
   AND (o.primary_party=s.party_id AND json_array_length(o.state,'$.party_associations')=1
    AND json_extract(o.state,'$.party_associations[0].party_id')=s.party_id
    AND o.version=json_extract(NEW.state,'$.source_version'))
   AND (json_extract(i.value,'$.owner_module_id')='crm.customer-accounts'
    AND json_extract(i.value,'$.resource_type')='crm.customer-accounts.account'
    AND json_extract(i.value,'$.resource_id')=o.id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=o.version)
   AND (json_extract(i.value,'$.final_action')='anonymize'
    AND json_extract(i.value,'$.legal_hold') IS NULL
    AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_digest')
    AND json_extract(i.value,'$.sequence')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_sequence'))
   AND EXISTS(SELECT 1 FROM json_each(f.accounts_state) x WHERE x.value=NEW.state)
   AND NOT EXISTS(SELECT 1 FROM crm_account_receipts r WHERE r.tenant=o.tenant
    AND json_extract(r.state,'$.account_id')=o.id AND
    (json_array_length(r.state,'$.party_associations') IS NOT 1
     OR json_extract(r.state,'$.party_associations[0].party_id') IS NOT s.party_id))
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_records other WHERE other.tenant=c.tenant AND other.id<>c.id
    AND json_extract(other.state,'$.subject_binding.canonical_party_id')=s.party_id
    AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 )
 THEN RAISE(ABORT,'ACCOUNT_PRIVACY_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_account_records o WHERE o.tenant=NEW.tenant AND o.id=NEW.account_id
   AND (json_extract(NEW.state,'$.account_id')=o.id
    AND json_extract(json_extract(NEW.state,'$.state'),'$.account_id')=o.id
    AND json_extract(NEW.state,'$.result_version')=o.version+1
    AND json_extract(json_extract(NEW.state,'$.state'),'$.version')=o.version+1)
   AND (json_extract(json_extract(NEW.state,'$.state'),'$.status')=json_extract(o.state,'$.status')
    AND json_extract(json_extract(NEW.state,'$.state'),'$.party_associations')=json_extract(o.state,'$.party_associations')
    AND json_extract(json_extract(NEW.state,'$.state'),'$.created_at_unix_nanos')=json_extract(o.state,'$.created_at_unix_nanos')
    AND json_extract(json_extract(NEW.state,'$.state'),'$.name') LIKE 'minimized account %')
 )
 THEN RAISE(ABORT,'ACCOUNT_PRIVACY_STATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
   ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.tenant_id')=NEW.tenant
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_id')=NEW.account_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.owner_module_id')='crm.customer-accounts')
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_type')='crm.customer-accounts.account'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_code')='anonymize'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_id')=a.id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_id')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.status')='succeeded')
 )
 THEN RAISE(ABORT,'ACCOUNT_PRIVACY_EVIDENCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_account_minimization_no_update BEFORE UPDATE ON crm_privacy_account_minimizations
 BEGIN SELECT RAISE(ABORT,'ACCOUNT_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_account_minimization_no_delete BEFORE DELETE ON crm_privacy_account_minimizations
 BEGIN SELECT RAISE(ABORT,'ACCOUNT_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_account_privacy_minimized_guard
 BEFORE UPDATE ON crm_account_records
 WHEN EXISTS(SELECT 1 FROM crm_privacy_account_minimizations m WHERE m.tenant=OLD.tenant AND m.account_id=OLD.id)
 BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_account_minimizations m
  WHERE m.tenant=OLD.tenant AND m.account_id=OLD.id
   AND json_extract(NEW.state,'$.name')=json_extract(json_extract(m.state,'$.state'),'$.name')
   AND NEW.search_name=json_extract(m.state,'$.search_name')
   AND json_extract(NEW.state,'$.party_associations')=json_extract(OLD.state,'$.party_associations')
 )
 THEN RAISE(ABORT,'CUSTOMER_ACCOUNTS_PRIVACY_MINIMIZED') END;
END;
CREATE TRIGGER crm_privacy_account_minimization_apply
 AFTER INSERT ON crm_privacy_account_minimizations BEGIN
 UPDATE crm_account_records SET state=json_extract(NEW.state,'$.state'),
  version=json_extract(NEW.state,'$.result_version'),
  search_name=json_extract(NEW.state,'$.search_name'),
  idem_key=json_extract(NEW.state,'$.idem_key'),idem_digest=json_extract(NEW.state,'$.idem_digest'),
  request_id=(SELECT f.request_id FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id),
  actor=(SELECT f.actor FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id)
 WHERE tenant=NEW.tenant AND id=NEW.account_id AND version=json_extract(NEW.state,'$.source_version');
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'ACCOUNT_PRIVACY_UNCONFIRMED') END;
 UPDATE crm_account_receipts SET state=json_set(state,'$.name',json_extract(json_extract(NEW.state,'$.state'),'$.name'))
 WHERE tenant=NEW.tenant AND json_extract(state,'$.account_id')=NEW.account_id
  AND key<>json_extract(NEW.state,'$.idem_key');
END;

-- Original relationship owner minimizes temporal data without removing
-- topology. A counterparty hold protects the shared record.
CREATE INDEX crm_relationship_privacy_receipt_resource
 ON crm_party_relationship_receipts(tenant,json_extract(state,'$.party_relationship_id'));
CREATE TABLE crm_privacy_relationship_minimizations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 relationship_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,relationship_id),
 FOREIGN KEY(tenant,relationship_id) REFERENCES crm_party_relationship_records(tenant,id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE TRIGGER crm_privacy_relationship_minimization_guard
 BEFORE INSERT ON crm_privacy_relationship_minimizations BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_completions f
  JOIN crm_privacy_case_records c ON c.tenant=f.tenant AND c.id=f.case_id AND c.version=f.source_version
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_party_relationship_records o ON o.tenant=c.tenant AND o.id=NEW.relationship_id
  JOIN json_each(v.retention_state,'$.items') i
  WHERE (f.tenant=NEW.tenant AND f.case_id=NEW.case_id
    AND json_extract(c.state,'$.kind')='erasure'
    AND c.state=f.prior_state)
   AND ((o.from_party=s.party_id OR o.to_party=s.party_id)
    AND o.version=json_extract(NEW.state,'$.source_version'))
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_legal_holds h WHERE h.tenant=o.tenant
    AND h.status='active' AND h.party_id=CASE WHEN o.from_party=s.party_id THEN o.to_party ELSE o.from_party END)
   AND (json_extract(i.value,'$.owner_module_id')='crm.party-relationships'
    AND json_extract(i.value,'$.resource_type')='crm.party-relationships.party-relationship'
    AND json_extract(i.value,'$.resource_id')=o.id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=o.version)
   AND (json_extract(i.value,'$.final_action')='anonymize'
    AND json_extract(i.value,'$.legal_hold') IS NULL
    AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_digest')
    AND json_extract(i.value,'$.sequence')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_sequence'))
   AND EXISTS(SELECT 1 FROM json_each(f.relationships_state) x WHERE x.value=NEW.state)
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_records other WHERE other.tenant=c.tenant AND other.id<>c.id
    AND json_extract(other.state,'$.subject_binding.canonical_party_id')=s.party_id
    AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 )
 THEN RAISE(ABORT,'RELATIONSHIP_PRIVACY_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_party_relationship_records o WHERE o.tenant=NEW.tenant AND o.id=NEW.relationship_id
   AND (json_extract(NEW.state,'$.relationship_id')=o.id
    AND json_extract(json_extract(NEW.state,'$.state'),'$.party_relationship_id')=o.id
    AND json_extract(NEW.state,'$.result_version')=o.version+1
    AND json_extract(json_extract(NEW.state,'$.state'),'$.version')=o.version+1)
   AND (json_extract(json_extract(NEW.state,'$.state'),'$.status')='inactive'
    AND json_extract(json_extract(NEW.state,'$.state'),'$.from_party_id')=o.from_party
    AND json_extract(json_extract(NEW.state,'$.state'),'$.to_party_id')=o.to_party
    AND json_extract(json_extract(NEW.state,'$.state'),'$.relationship_type')=json_extract(o.state,'$.relationship_type'))
   AND (json_extract(json_extract(NEW.state,'$.state'),'$.created_at_unix_nanos')=json_extract(o.state,'$.created_at_unix_nanos')
    AND json_extract(json_extract(NEW.state,'$.state'),'$.updated_at_unix_nanos')>=json_extract(o.state,'$.updated_at_unix_nanos')
    AND json_type(json_extract(NEW.state,'$.state'),'$.valid_from_unix_nanos')='null'
    AND json_type(json_extract(NEW.state,'$.state'),'$.valid_until_unix_nanos')='null')
 )
 THEN RAISE(ABORT,'RELATIONSHIP_PRIVACY_STATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
   ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.tenant_id')=NEW.tenant
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_id')=NEW.relationship_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.owner_module_id')='crm.party-relationships')
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_type')='crm.party-relationships.party-relationship'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_code')='anonymize'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_id')=a.id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_id')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.status')='succeeded')
 )
 THEN RAISE(ABORT,'RELATIONSHIP_PRIVACY_EVIDENCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_relationship_minimization_no_update BEFORE UPDATE ON crm_privacy_relationship_minimizations
 BEGIN SELECT RAISE(ABORT,'RELATIONSHIP_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_relationship_minimization_no_delete BEFORE DELETE ON crm_privacy_relationship_minimizations
 BEGIN SELECT RAISE(ABORT,'RELATIONSHIP_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_relationship_privacy_minimized_guard
 BEFORE UPDATE ON crm_party_relationship_records
 WHEN EXISTS(SELECT 1 FROM crm_privacy_relationship_minimizations m WHERE m.tenant=OLD.tenant AND m.relationship_id=OLD.id)
 BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_relationship_minimizations m
  WHERE m.tenant=OLD.tenant AND m.relationship_id=OLD.id
   AND NEW.version=json_extract(m.state,'$.result_version')
   AND NEW.state=json_extract(m.state,'$.state')
   AND NEW.idem_key=json_extract(m.state,'$.idem_key')
   AND NEW.idem_digest=json_extract(m.state,'$.idem_digest')
   AND NEW.from_party=OLD.from_party AND NEW.to_party=OLD.to_party
 )
 THEN RAISE(ABORT,'PARTY_RELATIONSHIPS_PRIVACY_MINIMIZED') END;
END;
CREATE TRIGGER crm_privacy_relationship_minimization_apply
 AFTER INSERT ON crm_privacy_relationship_minimizations BEGIN
 UPDATE crm_party_relationship_records SET state=json_extract(NEW.state,'$.state'),
  version=json_extract(NEW.state,'$.result_version'),
  idem_key=json_extract(NEW.state,'$.idem_key'),idem_digest=json_extract(NEW.state,'$.idem_digest'),
  request_id=(SELECT f.request_id FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id),
  actor=(SELECT f.actor FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id)
 WHERE tenant=NEW.tenant AND id=NEW.relationship_id AND version=json_extract(NEW.state,'$.source_version');
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'RELATIONSHIP_PRIVACY_UNCONFIRMED') END;
 UPDATE crm_party_relationship_receipts SET state=json_set(state,'$.valid_from_unix_nanos',NULL,'$.valid_until_unix_nanos',NULL)
 WHERE tenant=NEW.tenant AND json_extract(state,'$.party_relationship_id')=NEW.relationship_id
  AND key<>json_extract(NEW.state,'$.idem_key');
END;

-- Original Quality decisions are retained. The only free-text subject
-- payload in a finding is its waiver reason. Preserve the canonical
-- observation, stewardship status, original actor and receipt versions.
CREATE INDEX crm_quality_privacy_receipt_resource
 ON crm_data_quality_receipts(tenant,json_extract(state,'$.finding_id'));
CREATE TABLE crm_privacy_quality_finding_minimizations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 finding_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,finding_id),
 FOREIGN KEY(tenant,finding_id) REFERENCES crm_data_quality_findings(tenant,id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE TRIGGER crm_privacy_quality_finding_minimization_guard
 BEFORE INSERT ON crm_privacy_quality_finding_minimizations BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_completions f
  JOIN crm_privacy_case_records c ON c.tenant=f.tenant AND c.id=f.case_id AND c.version=f.source_version
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_data_quality_findings o ON o.tenant=c.tenant AND o.id=NEW.finding_id
  JOIN json_each(v.retention_state,'$.items') i
  WHERE (f.tenant=NEW.tenant AND f.case_id=NEW.case_id
    AND json_extract(c.state,'$.kind')='erasure'
    AND c.state=f.prior_state)
   AND (o.party_id=s.party_id AND o.version=json_extract(NEW.state,'$.source_version'))
   AND (json_extract(i.value,'$.owner_module_id')='crm.data-quality'
    AND json_extract(i.value,'$.resource_type')='crm.data-quality.finding'
    AND json_extract(i.value,'$.resource_id')=o.id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=o.version)
   AND (json_extract(i.value,'$.final_action')='anonymize'
    AND json_extract(i.value,'$.legal_hold') IS NULL
    AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_digest')
    AND json_extract(i.value,'$.sequence')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_sequence'))
   AND EXISTS(SELECT 1 FROM json_each(f.quality_findings_state) x WHERE x.value=NEW.state)
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_records other WHERE other.tenant=c.tenant AND other.id<>c.id
    AND json_extract(other.state,'$.subject_binding.canonical_party_id')=s.party_id
    AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 )
 THEN RAISE(ABORT,'QUALITY_FINDING_PRIVACY_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_data_quality_findings o WHERE o.tenant=NEW.tenant AND o.id=NEW.finding_id
   AND (json_extract(NEW.state,'$.finding_id')=o.id
    AND json_extract(NEW.state,'$.result_version')=o.version+1
    AND json_extract(NEW.state,'$.source_version')=o.version)
   AND json_extract(NEW.state,'$.state')=CASE WHEN json_extract(o.state,'$.waiver_reason') IS NULL
    THEN o.state ELSE json_set(o.state,'$.waiver_reason','privacy_minimized') END
   AND (json_extract(o.state,'$.waiver_reason') IS NOT NULL OR EXISTS(
    SELECT 1 FROM crm_data_quality_receipts r WHERE r.tenant=o.tenant
     AND json_extract(r.state,'$.finding_id')=o.id
     AND json_extract(json_extract(r.state,'$.state'),'$.waiver_reason') IS NOT NULL))
 )
 THEN RAISE(ABORT,'QUALITY_FINDING_PRIVACY_STATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
   ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.tenant_id')=NEW.tenant
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_id')=NEW.finding_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.owner_module_id')='crm.data-quality')
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_type')='crm.data-quality.finding'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_code')='anonymize'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_id')=a.id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_id')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.status')='succeeded')
 )
 THEN RAISE(ABORT,'QUALITY_FINDING_PRIVACY_EVIDENCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_quality_finding_minimization_no_update BEFORE UPDATE ON crm_privacy_quality_finding_minimizations
 BEGIN SELECT RAISE(ABORT,'QUALITY_FINDING_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_quality_finding_minimization_no_delete BEFORE DELETE ON crm_privacy_quality_finding_minimizations
 BEGIN SELECT RAISE(ABORT,'QUALITY_FINDING_PRIVACY_EVIDENCE_IMMUTABLE'); END;
-- Permit precisely the authorized redaction, never arbitrary receipt edits.
DROP TRIGGER crm_data_quality_receipt_immutable_update;
CREATE TRIGGER crm_data_quality_receipt_immutable_update
 BEFORE UPDATE ON crm_data_quality_receipts BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_quality_finding_minimizations m
   WHERE m.tenant=OLD.tenant AND m.finding_id=json_extract(OLD.state,'$.finding_id')
    AND json_extract(json_extract(OLD.state,'$.state'),'$.waiver_reason') IS NOT NULL
    AND NEW.state=json_set(OLD.state,'$.state',''||json_set(json_extract(OLD.state,'$.state'),'$.waiver_reason','privacy_minimized'))
 )
 OR NEW.tenant IS NOT OLD.tenant OR NEW.key IS NOT OLD.key OR NEW.operation IS NOT OLD.operation
 OR NEW.digest IS NOT OLD.digest OR NEW.original_request_id IS NOT OLD.original_request_id
 THEN RAISE(ABORT,'DATA_QUALITY_RECEIPT_IMMUTABLE') END;
END;
-- A historical steward may now be inactive. Permit only the exact approved
-- privacy transition to retain that historical assignment without reassigning.
DROP TRIGGER crm_data_quality_finding_assignee_guard;
CREATE TRIGGER crm_data_quality_finding_assignee_guard
 BEFORE UPDATE ON crm_data_quality_findings
 WHEN json_extract(NEW.state,'$.assigned_actor_id') IS NOT NULL
 AND NOT EXISTS(
  SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
   AND u.email=json_extract(NEW.state,'$.assigned_actor_id')
   AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'
 )
 AND NOT EXISTS(
  SELECT 1 FROM crm_privacy_quality_finding_minimizations m
  WHERE m.tenant=OLD.tenant AND m.finding_id=OLD.id
   AND OLD.version=json_extract(m.state,'$.source_version')
   AND NEW.version=json_extract(m.state,'$.result_version')
   AND NEW.state=json_extract(m.state,'$.state')
   AND NEW.last_action='observe'
 )
 BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN'); END;
CREATE TRIGGER crm_quality_privacy_minimized_guard
 BEFORE UPDATE ON crm_data_quality_findings
 WHEN EXISTS(SELECT 1 FROM crm_privacy_quality_finding_minimizations m WHERE m.tenant=OLD.tenant AND m.finding_id=OLD.id)
 AND (NEW.last_action='waive' OR COALESCE(json_extract(NEW.state,'$.waiver_reason'),'privacy_minimized')<>'privacy_minimized')
 BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_FINDING_PRIVACY_MINIMIZED'); END;
CREATE TRIGGER crm_quality_privacy_receipt_guard
 BEFORE INSERT ON crm_data_quality_receipts
 WHEN EXISTS(SELECT 1 FROM crm_privacy_quality_finding_minimizations m
  WHERE m.tenant=NEW.tenant AND m.finding_id=json_extract(NEW.state,'$.finding_id'))
 AND COALESCE(json_extract(json_extract(NEW.state,'$.state'),'$.waiver_reason'),'privacy_minimized')<>'privacy_minimized'
 BEGIN SELECT RAISE(ABORT,'DATA_QUALITY_FINDING_PRIVACY_MINIMIZED'); END;
CREATE TRIGGER crm_privacy_quality_finding_minimization_apply
 AFTER INSERT ON crm_privacy_quality_finding_minimizations BEGIN
 UPDATE crm_data_quality_findings SET state=json_extract(NEW.state,'$.state'),
  version=json_extract(NEW.state,'$.result_version'),
  last_action='observe',idem_key=NULL,idem_digest=NULL,
  request_id=(SELECT f.request_id FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id),
  actor=(SELECT f.actor FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id)
 WHERE tenant=NEW.tenant AND id=NEW.finding_id AND version=json_extract(NEW.state,'$.source_version');
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'QUALITY_FINDING_PRIVACY_UNCONFIRMED') END;
 UPDATE crm_data_quality_receipts
 SET state=json_set(state,'$.state',''||json_set(json_extract(state,'$.state'),'$.waiver_reason','privacy_minimized'))
 WHERE tenant=NEW.tenant AND json_extract(state,'$.finding_id')=NEW.finding_id
  AND json_extract(json_extract(state,'$.state'),'$.waiver_reason') IS NOT NULL;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'data_quality.finding.privacy.minimize',NEW.finding_id,
  datetime('now'),f.request_id,f.actor
 FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id;
END;

-- Data Operations retains terminal row identity and result, not prepared names.
-- Mixed raw source artifacts and their receipts are deliberately untouched.
CREATE TABLE crm_privacy_import_row_minimizations (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 job_id TEXT NOT NULL,
 row_id TEXT NOT NULL,
 case_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id,row_id),
 FOREIGN KEY(tenant,job_id,row_id) REFERENCES crm_customer_data_import_rows(tenant,job_id,row_id),
 FOREIGN KEY(tenant,case_id) REFERENCES crm_privacy_case_completions(tenant,case_id)
);
CREATE TRIGGER crm_privacy_import_row_minimization_guard
 BEFORE INSERT ON crm_privacy_import_row_minimizations BEGIN
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_case_completions f
  JOIN crm_privacy_case_records c ON c.tenant=f.tenant AND c.id=f.case_id AND c.version=f.source_version
  JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=json_extract(c.state,'$.action_plan_id')
  JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  JOIN crm_privacy_scope_captures s ON s.tenant=a.tenant AND s.id=a.capture_id
  JOIN crm_customer_data_import_rows r ON r.tenant=c.tenant AND r.job_id=NEW.job_id AND r.row_id=NEW.row_id
  JOIN crm_customer_data_import_jobs j ON j.tenant=r.tenant AND j.id=r.job_id
  JOIN json_each(v.retention_state,'$.items') i
  WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id
   AND c.state=f.prior_state AND json_extract(c.state,'$.kind')='erasure'
   AND (json_extract(r.state,'$.prepared_party.party_id')=s.party_id AND (
    (r.status='succeeded' AND json_extract(r.state,'$.target_party_id')=s.party_id)
    OR (r.status IN ('valid','failed_retryable') AND j.status='cancelled' AND EXISTS(
     SELECT 1 FROM crm_party_source_identities b WHERE b.tenant=r.tenant AND b.source_id=j.source_id
      AND b.external_id_sha256=r.source_external_id_sha256 AND b.party_id=s.party_id))))
   AND (json_extract(i.value,'$.owner_module_id')='crm.customer-data-operations'
    AND json_extract(i.value,'$.resource_type')='crm.customer-data-operations.import-row'
    AND json_extract(i.value,'$.resource_id')=r.row_id
    AND CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=r.version)
   AND (json_extract(i.value,'$.final_action')='anonymize'
    AND json_extract(i.value,'$.legal_hold') IS NULL
    AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_digest')
    AND json_extract(i.value,'$.sequence')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.item_sequence'))
   AND EXISTS(SELECT 1 FROM json_each(f.import_rows_state) x WHERE x.value=NEW.state)
   AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_records other WHERE other.tenant=c.tenant AND other.id<>c.id
    AND json_extract(other.state,'$.subject_binding.canonical_party_id')=s.party_id
    AND json_extract(other.state,'$.status.code') NOT IN ('completed','partially_completed','denied','cancelled','failed_terminal'))
 ) THEN RAISE(ABORT,'IMPORT_ROW_PRIVACY_SOURCE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_customer_data_import_rows r
  WHERE r.tenant=NEW.tenant AND r.job_id=NEW.job_id AND r.row_id=NEW.row_id
   AND json_extract(NEW.state,'$.job_id')=r.job_id
   AND json_extract(NEW.state,'$.row_id')=r.row_id
   AND json_extract(NEW.state,'$.source_version')=r.version
   AND json_extract(NEW.state,'$.result_version')=r.version+1
   AND json_extract(NEW.state,'$.state')=json_set(r.state,'$.prepared_party.display_name','privacy_minimized','$.version',r.version+1)
   AND length(json_extract(NEW.state,'$.original_sha256'))=64
 ) THEN RAISE(ABORT,'IMPORT_ROW_PRIVACY_STATE_INVALID') END;
 SELECT CASE WHEN NOT EXISTS(
  SELECT 1 FROM crm_privacy_action_plans a JOIN crm_privacy_plan_approvals v
   ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
  WHERE a.tenant=NEW.tenant AND a.case_id=NEW.case_id
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.tenant_id')=NEW.tenant
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.privacy_case_id')=NEW.case_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_id')=NEW.row_id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.owner_module_id')='crm.customer-data-operations')
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.resource_type')='crm.customer-data-operations.import-row'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_code')='anonymize'
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_id')=a.id
    AND json_extract(json_extract(NEW.state,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest'))
   AND (json_extract(json_extract(NEW.state,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_id')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_id')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(NEW.state,'$.attempt_state'),'$.attempt_digest')
    AND json_extract(json_extract(NEW.state,'$.outcome_state'),'$.status')='succeeded')
 ) THEN RAISE(ABORT,'IMPORT_ROW_PRIVACY_EVIDENCE_INVALID') END;
END;
CREATE TRIGGER crm_privacy_import_row_minimization_no_update BEFORE UPDATE ON crm_privacy_import_row_minimizations
 BEGIN SELECT RAISE(ABORT,'IMPORT_ROW_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_privacy_import_row_minimization_no_delete BEFORE DELETE ON crm_privacy_import_row_minimizations
 BEGIN SELECT RAISE(ABORT,'IMPORT_ROW_PRIVACY_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_import_row_privacy_minimized_guard
 BEFORE UPDATE ON crm_customer_data_import_rows
 WHEN EXISTS(SELECT 1 FROM crm_privacy_import_row_minimizations m
  WHERE m.tenant=OLD.tenant AND m.job_id=OLD.job_id AND m.row_id=OLD.row_id)
 AND NOT EXISTS(SELECT 1 FROM crm_privacy_import_row_minimizations m
  WHERE m.tenant=OLD.tenant AND m.job_id=OLD.job_id AND m.row_id=OLD.row_id
   AND OLD.version=json_extract(m.state,'$.source_version')
   AND NEW.version=json_extract(m.state,'$.result_version')
   AND NEW.state=json_extract(m.state,'$.state') AND NEW.status=OLD.status)
 BEGIN SELECT RAISE(ABORT,'IMPORT_ROW_PRIVACY_MINIMIZED'); END;
CREATE TRIGGER crm_privacy_import_row_minimization_apply
 AFTER INSERT ON crm_privacy_import_row_minimizations BEGIN
 UPDATE crm_customer_data_import_rows SET state=json_extract(NEW.state,'$.state'),
  version=json_extract(NEW.state,'$.result_version'),
  request_id=(SELECT f.request_id FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id)
 WHERE tenant=NEW.tenant AND job_id=NEW.job_id AND row_id=NEW.row_id
  AND version=json_extract(NEW.state,'$.source_version');
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'IMPORT_ROW_PRIVACY_UNCONFIRMED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.row.privacy.minimize',NEW.row_id,
  datetime('now'),f.request_id,f.actor
 FROM crm_privacy_case_completions f WHERE f.tenant=NEW.tenant AND f.case_id=NEW.case_id;
END;

-- One existing completion transaction owns redaction authority. No second
-- suggestion table or shadow payload is introduced.
CREATE TRIGGER crm_privacy_enrichment_suggestion_guard
 BEFORE INSERT ON crm_privacy_case_completions
 WHEN json_array_length(NEW.enrichment_suggestions_state)>0 BEGIN
 SELECT CASE WHEN json_array_length(NEW.enrichment_suggestions_state)<>
  (SELECT COUNT(DISTINCT json_extract(x.value,'$.suggestion_id')) FROM json_each(NEW.enrichment_suggestions_state) x)
  OR EXISTS(SELECT 1 FROM json_each(NEW.enrichment_suggestions_state) x WHERE NOT EXISTS(
   SELECT 1 FROM crm_privacy_case_records c
   JOIN crm_privacy_action_plans a ON a.tenant=c.tenant AND a.case_id=c.id AND a.id=json_extract(c.state,'$.action_plan_id')
   JOIN crm_privacy_plan_approvals v ON v.tenant=a.tenant AND v.plan_id=a.id AND v.case_id=a.case_id
   JOIN crm_privacy_scope_captures p ON p.tenant=a.tenant AND p.id=a.capture_id
   JOIN crm_enrichment_requests q ON q.tenant=c.tenant AND q.party_id=p.party_id
   JOIN crm_enrichment_request_receipts r ON r.tenant=q.tenant AND json_extract(r.state,'$.request_id')=q.id
   JOIN json_each(r.suggestion_states) s
   JOIN json_each(v.retention_state,'$.items') i
   WHERE (c.tenant=NEW.tenant AND c.id=NEW.case_id AND c.version=NEW.source_version
     AND c.state=NEW.prior_state AND json_extract(c.state,'$.kind')='erasure')
   AND (r.provider_receipt_id=json_extract(x.value,'$.provider_receipt_id')
     AND json_extract(s.value,'$.suggestion_id')=json_extract(x.value,'$.suggestion_id')
     AND json_extract(s.value,'$.target.resource_id')=p.party_id
     AND length(json_extract(s.value,'$.proposed_value'))>0)
   AND (json_extract(x.value,'$.state')=json_set(s.value,'$.proposed_value','')
     AND json_extract(i.value,'$.resource_type')='customer_enrichment.suggestion'
     AND json_extract(i.value,'$.owner_module_id')='crm.customer-enrichment'
     AND json_extract(i.value,'$.resource_id')=json_extract(s.value,'$.suggestion_id'))
   AND (CAST(json_extract(i.value,'$.resource_version') AS INTEGER)=1
     AND json_extract(i.value,'$.final_action')='anonymize'
     AND json_extract(i.value,'$.legal_hold') IS NULL
     AND json_extract(i.value,'$.item_digest')=json_extract(json_extract(x.value,'$.attempt_state'),'$.item_digest'))
   AND (json_extract(json_extract(x.value,'$.attempt_state'),'$.privacy_case_id')=c.id
     AND json_extract(json_extract(x.value,'$.attempt_state'),'$.tenant_id')=c.tenant
     AND json_extract(json_extract(x.value,'$.attempt_state'),'$.resource_id')=json_extract(s.value,'$.suggestion_id')
     AND json_extract(json_extract(x.value,'$.attempt_state'),'$.action_code')='anonymize')
   AND (json_extract(json_extract(x.value,'$.attempt_state'),'$.action_plan_digest')=json_extract(a.plan_state,'$.plan_digest')
     AND json_extract(json_extract(x.value,'$.attempt_state'),'$.retention_decision_digest')=json_extract(v.retention_state,'$.decision_digest')
     AND json_extract(json_extract(x.value,'$.outcome_state'),'$.attempt_digest')=json_extract(json_extract(x.value,'$.attempt_state'),'$.attempt_digest')
     AND json_extract(json_extract(x.value,'$.outcome_state'),'$.status')='succeeded')
  )) THEN RAISE(ABORT,'ENRICHMENT_PRIVACY_MINIMIZATION_INVALID') END;
END;
DROP TRIGGER crm_enrichment_request_receipt_no_update;
CREATE TRIGGER crm_enrichment_request_receipt_no_update BEFORE UPDATE ON crm_enrichment_request_receipts
 WHEN NOT (
  NEW.tenant IS OLD.tenant AND NEW.key IS OLD.key AND NEW.digest IS OLD.digest
  AND NEW.state IS OLD.state AND NEW.version IS OLD.version AND NEW.original_request_id IS OLD.original_request_id
  AND NEW.provider_receipt_id IS OLD.provider_receipt_id AND NEW.provider_generation IS OLD.provider_generation
  AND NEW.provider_response_state IS OLD.provider_response_state AND NEW.provider_actor IS OLD.provider_actor
  AND NEW.suggestion_states IS NOT OLD.suggestion_states
  AND EXISTS(SELECT 1 FROM crm_privacy_case_completions f
   JOIN crm_privacy_case_records c ON c.tenant=f.tenant AND c.id=f.case_id AND c.version=f.source_version AND c.state=f.prior_state
   WHERE f.tenant=OLD.tenant AND EXISTS(SELECT 1 FROM json_each(f.enrichment_suggestions_state) x
    WHERE json_extract(x.value,'$.provider_receipt_id')=OLD.provider_receipt_id)
   AND NEW.suggestion_states=(SELECT json_group_array(COALESCE(
    (SELECT json_extract(x.value,'$.state') FROM json_each(f.enrichment_suggestions_state) x
     WHERE json_extract(x.value,'$.provider_receipt_id')=OLD.provider_receipt_id
      AND json_extract(x.value,'$.suggestion_id')=json_extract(s.value,'$.suggestion_id')),s.value))
    FROM json_each(OLD.suggestion_states) s))
 ) BEGIN SELECT RAISE(ABORT,'ENRICHMENT_REQUEST_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_privacy_case_completion_apply
 AFTER INSERT ON crm_privacy_case_completions BEGIN
 UPDATE crm_enrichment_request_receipts SET suggestion_states=(
  SELECT json_group_array(COALESCE(
   (SELECT json_extract(x.value,'$.state') FROM json_each(NEW.enrichment_suggestions_state) x
    WHERE json_extract(x.value,'$.provider_receipt_id')=crm_enrichment_request_receipts.provider_receipt_id
     AND json_extract(x.value,'$.suggestion_id')=json_extract(s.value,'$.suggestion_id')),s.value))
  FROM json_each(crm_enrichment_request_receipts.suggestion_states) s)
 WHERE tenant=NEW.tenant AND provider_receipt_id IN
  (SELECT json_extract(x.value,'$.provider_receipt_id') FROM json_each(NEW.enrichment_suggestions_state) x);
 SELECT CASE WHEN changes()<>(SELECT COUNT(DISTINCT json_extract(x.value,'$.provider_receipt_id'))
  FROM json_each(NEW.enrichment_suggestions_state) x)
 THEN RAISE(ABORT,'ENRICHMENT_PRIVACY_MINIMIZATION_UNCONFIRMED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_enrichment.suggestion.privacy.minimize',
  json_extract(x.value,'$.suggestion_id'),datetime('now'),NEW.request_id,NEW.actor
 FROM json_each(NEW.enrichment_suggestions_state) x;
 INSERT INTO crm_privacy_import_row_minimizations(tenant,job_id,row_id,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.job_id'),json_extract(x.value,'$.row_id'),NEW.case_id,x.value
 FROM json_each(NEW.import_rows_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.import_rows_state)
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_IMPORT_ROW_UNCONFIRMED') END;
 INSERT INTO crm_privacy_quality_finding_minimizations(tenant,finding_id,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.finding_id'),NEW.case_id,x.value
 FROM json_each(NEW.quality_findings_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.quality_findings_state)
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_QUALITY_FINDING_UNCONFIRMED') END;
 INSERT INTO crm_privacy_relationship_minimizations(tenant,relationship_id,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.relationship_id'),NEW.case_id,x.value
 FROM json_each(NEW.relationships_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.relationships_state)
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_RELATIONSHIP_UNCONFIRMED') END;
 INSERT INTO crm_privacy_account_minimizations(tenant,account_id,case_id,state)
 SELECT NEW.tenant,json_extract(x.value,'$.account_id'),NEW.case_id,x.value
 FROM json_each(NEW.accounts_state) x;
 SELECT CASE WHEN changes()<>json_array_length(NEW.accounts_state)
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_ACCOUNT_UNCONFIRMED') END;
 UPDATE crm_data_quality_evaluation_inputs SET privacy_version=2,
  state=(SELECT json_extract(x.value,'$.state') FROM json_each(NEW.quality_inputs_state) x
   WHERE json_extract(x.value,'$.job_id')=crm_data_quality_evaluation_inputs.job_id)
 WHERE tenant=NEW.tenant AND privacy_version=1
  AND job_id IN (SELECT json_extract(x.value,'$.job_id') FROM json_each(NEW.quality_inputs_state) x);
 SELECT CASE WHEN changes()<>json_array_length(NEW.quality_inputs_state)
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_QUALITY_UNCONFIRMED') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'data_quality.evaluation.input.minimize',
  json_extract(x.value,'$.job_id'),datetime('now'),NEW.request_id,NEW.actor
 FROM json_each(NEW.quality_inputs_state) x;
 UPDATE crm_party_records SET state=json_extract(NEW.party_state,'$.state'),
  version=json_extract(NEW.party_state,'$.result_version'),
  search_name=json_extract(NEW.party_state,'$.search_name'),
  idem_key=json_extract(NEW.party_state,'$.idem_key'),idem_digest=json_extract(NEW.party_state,'$.idem_digest'),
  request_id=NEW.request_id,actor=NEW.actor
 WHERE NEW.party_state IS NOT NULL AND tenant=NEW.tenant
  AND id=json_extract(NEW.party_state,'$.party_id') AND version=json_extract(NEW.party_state,'$.source_version');
 SELECT CASE WHEN NEW.party_state IS NOT NULL AND changes()<>1
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_PARTY_UNCONFIRMED') END;
 UPDATE crm_party_receipts
 SET state=json_object('receipt_kind','privacy_minimized_v1','party_id',json_extract(state,'$.party_id'),
  'kind',json_extract(state,'$.kind'),'version',json_extract(state,'$.version'))
 WHERE NEW.party_state IS NOT NULL AND tenant=NEW.tenant
  AND json_extract(state,'$.party_id')=json_extract(NEW.party_state,'$.party_id')
  AND key<>json_extract(NEW.party_state,'$.idem_key');
 INSERT INTO crm_privacy_contact_redactions(tenant,case_id,case_version,contact_id,source_version,
  result_version,attempt_state,outcome_state,redacted_state,idem_key,idem_digest,request_id,actor)
 SELECT NEW.tenant,NEW.case_id,NEW.source_version,json_extract(NEW.proof_state,'$.contact_id'),
  json_extract(NEW.proof_state,'$.source_version'),json_extract(NEW.proof_state,'$.result_version'),
  json_extract(NEW.proof_state,'$.attempt_state'),json_extract(NEW.proof_state,'$.outcome_state'),
  json_extract(NEW.proof_state,'$.redacted_state'),json_extract(NEW.proof_state,'$.idem_key'),
  json_extract(NEW.proof_state,'$.idem_digest'),NEW.request_id,NEW.actor
 WHERE NEW.proof_state IS NOT NULL;
 SELECT CASE WHEN NEW.proof_state IS NOT NULL AND changes()<>1
 THEN RAISE(ABORT,'PRIVACY_COMPLETION_PROOF_UNCONFIRMED') END;
 UPDATE crm_privacy_case_records SET state=NEW.final_state,version=NEW.source_version+3,
  idem_key=NEW.idem_key,idem_digest=NEW.idem_digest,request_id=NEW.request_id,actor=NEW.actor
 WHERE tenant=NEW.tenant AND id=NEW.case_id AND version=NEW.source_version AND state=NEW.prior_state;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'PRIVACY_COMPLETION_CASE_CONFLICT') END;
END;
