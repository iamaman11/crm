-- #525: bounded, tenant-scoped CSV import/export jobs. This is not a generic file store.
CREATE TABLE crm_customer_data_source_artifacts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 expected_size_bytes INTEGER NOT NULL CHECK(expected_size_bytes BETWEEN 1 AND 262144),
 expected_sha256 TEXT NOT NULL CHECK(length(expected_sha256)=64 AND expected_sha256 NOT GLOB '*[^0-9a-f]*'),
 received_size_bytes INTEGER NOT NULL DEFAULT 0 CHECK(received_size_bytes>=0),
 next_chunk_index INTEGER NOT NULL DEFAULT 1 CHECK(next_chunk_index>=1),
 finalized INTEGER NOT NULL DEFAULT 0 CHECK(finalized IN (0,1)),
 created_by TEXT NOT NULL,
 request_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(tenant,id)
);
CREATE TABLE crm_customer_data_source_chunks (
 tenant TEXT NOT NULL,
 artifact_id TEXT NOT NULL,
 chunk_index INTEGER NOT NULL CHECK(chunk_index BETWEEN 1 AND 16),
 chunk_sha256 TEXT NOT NULL CHECK(length(chunk_sha256)=64 AND chunk_sha256 NOT GLOB '*[^0-9a-f]*'),
 chunk_hex TEXT NOT NULL,
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 16384),
 PRIMARY KEY(tenant,artifact_id,chunk_index),
 FOREIGN KEY(tenant,artifact_id) REFERENCES crm_customer_data_source_artifacts(tenant,id),
 CHECK(length(chunk_hex)=size_bytes*2 AND chunk_hex NOT GLOB '*[^0-9a-f]*')
);
CREATE TRIGGER crm_customer_data_source_chunk_guard BEFORE INSERT ON crm_customer_data_source_chunks BEGIN
 SELECT CASE WHEN NOT EXISTS (
  SELECT 1 FROM crm_customer_data_source_artifacts
  WHERE tenant=NEW.tenant AND id=NEW.artifact_id AND finalized=0
   AND next_chunk_index=NEW.chunk_index
   AND received_size_bytes+NEW.size_bytes<=expected_size_bytes
 ) THEN RAISE(ABORT,'CUSTOMER_DATA_SOURCE_CHUNK_ORDER_CONFLICT') END;
END;
CREATE TRIGGER crm_customer_data_source_chunk_advance AFTER INSERT ON crm_customer_data_source_chunks BEGIN
 UPDATE crm_customer_data_source_artifacts
  SET received_size_bytes=received_size_bytes+NEW.size_bytes,
      next_chunk_index=next_chunk_index+1
  WHERE tenant=NEW.tenant AND id=NEW.artifact_id;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.source_chunk.append',
   NEW.artifact_id,datetime('now'),a.request_id,a.created_by
  FROM crm_customer_data_source_artifacts a
  WHERE a.tenant=NEW.tenant AND a.id=NEW.artifact_id;
END;
CREATE TRIGGER crm_customer_data_source_chunk_no_update BEFORE UPDATE ON crm_customer_data_source_chunks
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_source_chunk_no_delete BEFORE DELETE ON crm_customer_data_source_chunks
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_source_artifact_update_guard BEFORE UPDATE ON crm_customer_data_source_artifacts
WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
 OR NEW.expected_size_bytes IS NOT OLD.expected_size_bytes
 OR NEW.expected_sha256 IS NOT OLD.expected_sha256
 OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
 OR NEW.request_id IS NOT OLD.request_id OR OLD.finalized=1
 OR NEW.finalized<OLD.finalized
 OR (NEW.finalized=0 AND (NEW.next_chunk_index<>OLD.next_chunk_index+1
     OR NEW.received_size_bytes<=OLD.received_size_bytes
     OR NEW.received_size_bytes-OLD.received_size_bytes>16384))
 OR (NEW.finalized=1 AND (NEW.next_chunk_index<>OLD.next_chunk_index
     OR NEW.received_size_bytes<>OLD.received_size_bytes
     OR NEW.received_size_bytes<>OLD.expected_size_bytes OR NEW.next_chunk_index<=1))
BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_ARTIFACT_UPDATE_CONFLICT'); END;
CREATE TRIGGER crm_customer_data_source_artifact_no_delete BEFORE DELETE ON crm_customer_data_source_artifacts
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SOURCE_ARTIFACT_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_source_artifact_created AFTER INSERT ON crm_customer_data_source_artifacts BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.source_artifact.create',
  NEW.id,datetime('now'),NEW.request_id,NEW.created_by);
END;
CREATE TRIGGER crm_customer_data_source_artifact_finalized AFTER UPDATE ON crm_customer_data_source_artifacts
WHEN NEW.finalized=1 AND OLD.finalized=0 BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.source_artifact.finalize',
  NEW.id,datetime('now'),NEW.request_id,NEW.created_by);
END;

CREATE TABLE crm_customer_data_operation_receipts (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 key TEXT NOT NULL CHECK(length(key) BETWEEN 8 AND 120),
 operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 96),
 digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
 result_state TEXT NOT NULL CHECK(json_valid(result_state)),
 original_request_id TEXT NOT NULL,
 PRIMARY KEY(tenant,key)
);
CREATE TRIGGER crm_customer_data_operation_receipt_created AFTER INSERT ON crm_customer_data_operation_receipts BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.operation.receipt',
  NEW.operation,datetime('now'),NEW.original_request_id,'system');
END;
CREATE TRIGGER crm_customer_data_operation_receipt_no_update BEFORE UPDATE ON crm_customer_data_operation_receipts
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_OPERATION_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_operation_receipt_no_delete BEFORE DELETE ON crm_customer_data_operation_receipts
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_OPERATION_RECEIPT_IMMUTABLE'); END;

CREATE TABLE crm_customer_data_import_jobs (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 artifact_id TEXT NOT NULL,
 source_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 status TEXT NOT NULL CHECK(status IN ('created','validated','executing','completed','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 actor TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64 AND idem_digest NOT GLOB '*[^0-9a-f]*'),
 request_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,artifact_id) REFERENCES crm_customer_data_source_artifacts(tenant,id),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_party_import_sources(tenant,id)
);
CREATE INDEX crm_customer_data_import_jobs_status ON crm_customer_data_import_jobs(tenant,status,updated_at,id);
CREATE TABLE crm_customer_data_import_rows (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 row_position INTEGER NOT NULL CHECK(row_position BETWEEN 1 AND 100000),
 row_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 status TEXT NOT NULL CHECK(status IN ('valid','invalid','failed_retryable','succeeded')),
 source_external_id_sha256 TEXT CHECK(source_external_id_sha256 IS NULL OR (length(source_external_id_sha256)=64 AND source_external_id_sha256 NOT GLOB '*[^0-9a-f]*')),
 expected_party_version INTEGER CHECK(expected_party_version IS NULL OR expected_party_version>0),
 version INTEGER NOT NULL CHECK(version>0),
 request_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(tenant,job_id,row_position),
 UNIQUE(tenant,job_id,row_id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_import_jobs(tenant,id)
);
CREATE INDEX crm_customer_data_import_rows_status ON crm_customer_data_import_rows(tenant,job_id,status,row_position);
CREATE INDEX crm_customer_data_import_rows_source_identity ON crm_customer_data_import_rows(tenant,job_id,source_external_id_sha256) WHERE source_external_id_sha256 IS NOT NULL;
CREATE TRIGGER crm_customer_data_import_job_update_guard BEFORE UPDATE ON crm_customer_data_import_jobs BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
  OR NEW.artifact_id IS NOT OLD.artifact_id OR NEW.source_id IS NOT OLD.source_id
  OR NEW.actor IS NOT OLD.actor OR NEW.idem_key IS NOT OLD.idem_key
  OR NEW.idem_digest IS NOT OLD.idem_digest OR NEW.created_at IS NOT OLD.created_at
  OR NEW.version<>OLD.version+1 OR json_extract(NEW.state,'$.version')<>NEW.version
  THEN RAISE(ABORT,'CUSTOMER_DATA_IMPORT_JOB_VERSION_CONFLICT') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.job.'||NEW.status,
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_import_job_created AFTER INSERT ON crm_customer_data_import_jobs BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.job.create',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_import_job_no_delete BEFORE DELETE ON crm_customer_data_import_jobs
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_IMPORT_JOB_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_import_row_update_guard BEFORE UPDATE ON crm_customer_data_import_rows BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.job_id IS NOT OLD.job_id
  OR NEW.row_position IS NOT OLD.row_position OR NEW.row_id IS NOT OLD.row_id
  OR NEW.expected_party_version IS NOT OLD.expected_party_version
  OR NEW.source_external_id_sha256 IS NOT OLD.source_external_id_sha256
  OR NEW.version<>OLD.version+1 OR json_extract(NEW.state,'$.version')<>NEW.version
  THEN RAISE(ABORT,'CUSTOMER_DATA_IMPORT_ROW_VERSION_CONFLICT') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.row.'||NEW.status,
  NEW.row_id,datetime('now'),NEW.request_id,j.actor
 FROM crm_customer_data_import_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_import_row_created AFTER INSERT ON crm_customer_data_import_rows BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.import.row.validate',
  NEW.row_id,datetime('now'),NEW.request_id,j.actor
 FROM crm_customer_data_import_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_import_row_no_delete BEFORE DELETE ON crm_customer_data_import_rows
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_IMPORT_ROW_IMMUTABLE'); END;

CREATE TABLE crm_customer_data_export_jobs (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 status TEXT NOT NULL CHECK(status IN ('created','selecting','ready','executing','completed','failed_retryable','cancelled')),
 version INTEGER NOT NULL CHECK(version>0),
 actor TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64 AND idem_digest NOT GLOB '*[^0-9a-f]*'),
 request_id TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(tenant,id),
 UNIQUE(tenant,idem_key)
);
CREATE INDEX crm_customer_data_export_jobs_status ON crm_customer_data_export_jobs(tenant,status,updated_at,id);
CREATE TABLE crm_customer_data_export_selection (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 manifest_position INTEGER NOT NULL CHECK(manifest_position BETWEEN 1 AND 100000),
 party_id TEXT NOT NULL,
 party_resource_version INTEGER NOT NULL CHECK(party_resource_version>0),
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id,manifest_position),
 UNIQUE(tenant,job_id,party_id),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_export_jobs(tenant,id)
);
CREATE TABLE crm_customer_data_export_stages (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 manifest_position INTEGER NOT NULL CHECK(manifest_position BETWEEN 1 AND 100000),
 state TEXT NOT NULL CHECK(json_valid(state)),
 row_sha256 TEXT NOT NULL CHECK(length(row_sha256)=64 AND row_sha256 NOT GLOB '*[^0-9a-f]*'),
 PRIMARY KEY(tenant,job_id,manifest_position),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_export_jobs(tenant,id)
);
CREATE TABLE crm_customer_data_export_outcomes (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 manifest_position INTEGER NOT NULL CHECK(manifest_position BETWEEN 1 AND 100000),
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,job_id,manifest_position),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_export_jobs(tenant,id)
);
CREATE TABLE crm_customer_data_export_chunks (
 tenant TEXT NOT NULL,
 job_id TEXT NOT NULL,
 chunk_index INTEGER NOT NULL CHECK(chunk_index BETWEEN 0 AND 100),
 chunk_sha256 TEXT NOT NULL CHECK(length(chunk_sha256)=64 AND chunk_sha256 NOT GLOB '*[^0-9a-f]*'),
 chunk_hex TEXT NOT NULL,
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 16384),
 PRIMARY KEY(tenant,job_id,chunk_index),
 FOREIGN KEY(tenant,job_id) REFERENCES crm_customer_data_export_jobs(tenant,id),
 CHECK(length(chunk_hex)=size_bytes*2 AND chunk_hex NOT GLOB '*[^0-9a-f]*')
);
CREATE TRIGGER crm_customer_data_export_chunk_guard BEFORE INSERT ON crm_customer_data_export_chunks BEGIN
 SELECT CASE WHEN NEW.chunk_index<>COALESCE((SELECT MAX(chunk_index)+1 FROM crm_customer_data_export_chunks
  WHERE tenant=NEW.tenant AND job_id=NEW.job_id),0)
  THEN RAISE(ABORT,'CUSTOMER_DATA_EXPORT_CHUNK_ORDER_CONFLICT') END;
 SELECT CASE WHEN COALESCE((SELECT SUM(size_bytes) FROM crm_customer_data_export_chunks
  WHERE tenant=NEW.tenant AND job_id=NEW.job_id),0)+NEW.size_bytes>262144
  THEN RAISE(ABORT,'CUSTOMER_DATA_EXPORT_ARTIFACT_SIZE_LIMIT') END;
END;
CREATE TRIGGER crm_customer_data_export_job_update_guard BEFORE UPDATE ON crm_customer_data_export_jobs BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.id IS NOT OLD.id
  OR NEW.actor IS NOT OLD.actor OR NEW.idem_key IS NOT OLD.idem_key
  OR NEW.idem_digest IS NOT OLD.idem_digest OR NEW.created_at IS NOT OLD.created_at
  OR NEW.version<>OLD.version+1 OR json_extract(NEW.state,'$.version')<>NEW.version
  THEN RAISE(ABORT,'CUSTOMER_DATA_EXPORT_JOB_VERSION_CONFLICT') END;
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.job.'||NEW.status,
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_export_job_created AFTER INSERT ON crm_customer_data_export_jobs BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.job.create',
  NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_customer_data_export_job_no_delete BEFORE DELETE ON crm_customer_data_export_jobs
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_JOB_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_selection_created AFTER INSERT ON crm_customer_data_export_selection BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.selection.freeze',
  NEW.party_id,datetime('now'),j.request_id,j.actor
 FROM crm_customer_data_export_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_export_selection_no_update BEFORE UPDATE ON crm_customer_data_export_selection
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_SELECTION_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_selection_no_delete BEFORE DELETE ON crm_customer_data_export_selection
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_SELECTION_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_stage_created AFTER INSERT ON crm_customer_data_export_stages BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.row.stage',
  NEW.job_id||':'||NEW.manifest_position,datetime('now'),j.request_id,j.actor
 FROM crm_customer_data_export_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_export_stage_no_update BEFORE UPDATE ON crm_customer_data_export_stages
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_STAGE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_stage_no_delete BEFORE DELETE ON crm_customer_data_export_stages
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_STAGE_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_outcome_created AFTER INSERT ON crm_customer_data_export_outcomes BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.row.reconcile',
  NEW.job_id||':'||NEW.manifest_position,datetime('now'),j.request_id,j.actor
 FROM crm_customer_data_export_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_export_outcome_no_update BEFORE UPDATE ON crm_customer_data_export_outcomes
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_OUTCOME_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_outcome_no_delete BEFORE DELETE ON crm_customer_data_export_outcomes
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_OUTCOME_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_chunk_created AFTER INSERT ON crm_customer_data_export_chunks BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'customer_data.export.artifact_chunk.create',
  NEW.job_id,datetime('now'),j.request_id,j.actor
 FROM crm_customer_data_export_jobs j WHERE j.tenant=NEW.tenant AND j.id=NEW.job_id;
END;
CREATE TRIGGER crm_customer_data_export_chunk_no_update BEFORE UPDATE ON crm_customer_data_export_chunks
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_CHUNK_IMMUTABLE'); END;
CREATE TRIGGER crm_customer_data_export_chunk_no_delete BEFORE DELETE ON crm_customer_data_export_chunks
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_EXPORT_CHUNK_IMMUTABLE'); END;
