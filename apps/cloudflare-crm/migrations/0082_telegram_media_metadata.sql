-- Provider-observed content type only. No file bytes or download/scan authority.
ALTER TABLE crm_telegram_messages ADD COLUMN media_kind TEXT
  CHECK(media_kind IS NULL OR (media_kind IN ('photo','document','unsupported') AND state<>'tombstoned'));
-- Only provider-observed identifiers and validated descriptive metadata.
-- No file_reference/access_hash, URL or bytes are retained.
ALTER TABLE crm_telegram_messages ADD COLUMN media_source_id TEXT
  CHECK(media_source_id IS NULL OR (media_kind IS NOT NULL AND media_kind IN ('photo','document')
    AND state<>'tombstoned' AND length(media_source_id) BETWEEN 1 AND 20
    AND CAST(CAST(media_source_id AS INTEGER) AS TEXT)=media_source_id
    AND CAST(media_source_id AS INTEGER)<>0));
ALTER TABLE crm_telegram_messages ADD COLUMN media_type TEXT
  CHECK(media_type IS NULL OR (media_source_id IS NOT NULL AND media_kind='document'
    AND length(media_type) BETWEEN 3 AND 255 AND state<>'tombstoned'));
ALTER TABLE crm_telegram_messages ADD COLUMN media_size_bytes INTEGER
  CHECK(media_size_bytes IS NULL OR (media_source_id IS NOT NULL AND media_kind='document'
    AND media_size_bytes>=0 AND state<>'tombstoned'));

-- Local Email account registry. This is not a provider identity proof:
-- no transport credentials, verified sender or external send state exist here.
CREATE TABLE crm_email_accounts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  account_id TEXT NOT NULL CHECK(length(account_id) BETWEEN 1 AND 128),
  owner_identity TEXT NOT NULL CHECK(length(owner_identity)>0 AND owner_identity NOT LIKE 'service:%'),
  address TEXT NOT NULL CHECK(length(address) BETWEEN 3 AND 254),
  mode TEXT NOT NULL CHECK(mode IN ('personal','shared')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version=1),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  actor_identity TEXT NOT NULL CHECK(actor_identity NOT LIKE 'service:%'),
  request_id TEXT NOT NULL CHECK(length(request_id)>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(tenant,account_id),
  UNIQUE(tenant,address)
);

CREATE TABLE crm_email_account_grants (
  tenant TEXT NOT NULL,
  grant_id TEXT NOT NULL CHECK(length(grant_id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('employee','team')),
  subject_id TEXT NOT NULL CHECK(length(subject_id)>0),
  permission TEXT NOT NULL CHECK(permission IN ('read','reply')),
  status TEXT NOT NULL CHECK(status IN ('active','revoked')),
  version INTEGER NOT NULL CHECK((status='active' AND version=1) OR (status='revoked' AND version=2)),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
  created_by TEXT NOT NULL CHECK(created_by NOT LIKE 'service:%'),
  actor_identity TEXT NOT NULL CHECK(actor_identity NOT LIKE 'service:%'),
  request_id TEXT NOT NULL CHECK(length(request_id)>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(tenant,grant_id),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_email_accounts(tenant,account_id)
);

CREATE UNIQUE INDEX crm_email_grant_active
 ON crm_email_account_grants(tenant,account_id,subject_kind,subject_id,permission)
 WHERE status='active';
CREATE INDEX crm_email_grant_account ON crm_email_account_grants(tenant,account_id,grant_id);
CREATE INDEX crm_email_grant_subject ON crm_email_account_grants(tenant,subject_kind,subject_id,status,account_id);

-- Only live enrolled human identities can read or author a local draft.
-- An administrator's role alone does not grant message access.
CREATE VIEW crm_email_account_access AS
 SELECT a.tenant,a.account_id,u.email AS identity,1 AS can_reply
 FROM crm_email_accounts a JOIN crm_users u
 ON u.tenant_id=a.tenant AND u.email=a.owner_identity
 WHERE u.active=1 AND u.email NOT LIKE 'service:%'
 UNION ALL
 SELECT g.tenant,g.account_id,u.email,CASE WHEN g.permission='reply' THEN 1 ELSE 0 END
 FROM crm_email_account_grants g JOIN crm_email_accounts a
 ON a.tenant=g.tenant AND a.account_id=g.account_id AND a.mode='shared'
 JOIN crm_users u ON u.tenant_id=g.tenant AND u.email=g.subject_id
 WHERE g.status='active' AND g.subject_kind='employee' AND u.active=1 AND u.email NOT LIKE 'service:%'
 UNION ALL
 SELECT g.tenant,g.account_id,u.email,CASE WHEN g.permission='reply' THEN 1 ELSE 0 END
 FROM crm_email_account_grants g JOIN crm_email_accounts a
 ON a.tenant=g.tenant AND a.account_id=g.account_id AND a.mode='shared'
 JOIN crm_access_teams tm ON tm.tenant=g.tenant AND tm.id=g.subject_id
 JOIN json_each(tm.state,'$.member_emails') m
 JOIN crm_users u ON u.tenant_id=g.tenant AND u.email=m.value
 WHERE g.status='active' AND g.subject_kind='team'
 AND json_extract(tm.state,'$.active')=1 AND u.active=1 AND u.email NOT LIKE 'service:%';

CREATE TABLE crm_email_mutation_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('account.create','grant.create','grant.revoke','draft.create','observation.read')),
  account_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL CHECK(resource_version>0),
  actor_identity TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,idempotency_key),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_email_accounts(tenant,account_id)
);
CREATE TRIGGER crm_email_receipt_no_update BEFORE UPDATE ON crm_email_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_email_receipt_no_delete BEFORE DELETE ON crm_email_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_email_account_insert_guard BEFORE INSERT ON crm_email_accounts BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_email_mutation_receipts r
  WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_users u
  WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity AND u.active=1
  AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS (SELECT 1 FROM crm_users u
  WHERE u.tenant_id=NEW.tenant AND u.email=NEW.owner_identity AND u.active=1
  AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_ACCOUNT_ACTOR_INVALID') END;
END;
CREATE TRIGGER crm_email_account_no_update BEFORE UPDATE ON crm_email_accounts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_ACCOUNT_IMMUTABLE'); END;
CREATE TRIGGER crm_email_account_no_delete BEFORE DELETE ON crm_email_accounts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_ACCOUNT_IMMUTABLE'); END;

CREATE TRIGGER crm_email_grant_insert_guard BEFORE INSERT ON crm_email_account_grants BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_email_mutation_receipts r
  WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
 SELECT CASE WHEN NEW.status<>'active' OR NEW.created_by<>NEW.actor_identity
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR NOT EXISTS (SELECT 1 FROM crm_email_accounts a WHERE a.tenant=NEW.tenant
  AND a.account_id=NEW.account_id AND a.mode='shared')
 OR (NEW.subject_kind='employee' AND NOT EXISTS (SELECT 1 FROM crm_users u
  WHERE u.tenant_id=NEW.tenant AND u.email=NEW.subject_id AND u.active=1 AND u.email NOT LIKE 'service:%'))
 OR (NEW.subject_kind='team' AND NOT EXISTS (SELECT 1 FROM crm_access_teams tm
  WHERE tm.tenant=NEW.tenant AND tm.id=NEW.subject_id AND json_extract(tm.state,'$.active')=1))
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_GRANT_INVALID') END;
END;
CREATE TRIGGER crm_email_grant_update_guard BEFORE UPDATE ON crm_email_account_grants BEGIN
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_email_mutation_receipts r
  WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
 SELECT CASE WHEN OLD.status<>'active' OR NEW.status<>'revoked'
 OR NEW.version<>OLD.version+1 OR NEW.updated_at<=OLD.updated_at
 OR NEW.tenant<>OLD.tenant OR NEW.grant_id<>OLD.grant_id OR NEW.account_id<>OLD.account_id
 OR NEW.subject_kind<>OLD.subject_kind OR NEW.subject_id<>OLD.subject_id
 OR NEW.permission<>OLD.permission OR NEW.created_at<>OLD.created_at OR NEW.created_by<>OLD.created_by
 OR NOT EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant
  AND u.email=NEW.actor_identity AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_GRANT_TRANSITION_INVALID') END;
END;
CREATE TRIGGER crm_email_grant_no_delete BEFORE DELETE ON crm_email_account_grants
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_GRANT_IMMUTABLE'); END;

CREATE TRIGGER crm_email_account_insert_receipt AFTER INSERT ON crm_email_accounts BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
   resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,'account.create',NEW.account_id,NEW.account_id,
   NEW.version,NEW.actor_identity,NEW.payload_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.account.create',
   NEW.account_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_email_grant_insert_receipt AFTER INSERT ON crm_email_account_grants BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
   resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,'grant.create',NEW.account_id,NEW.grant_id,
   NEW.version,NEW.actor_identity,NEW.payload_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.grant.create',
   NEW.grant_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_email_grant_revoke_receipt AFTER UPDATE ON crm_email_account_grants BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
   resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,'grant.revoke',NEW.account_id,NEW.grant_id,
   NEW.version,NEW.actor_identity,NEW.payload_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.grant.revoke',
   NEW.grant_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Unsent local drafts are not provider observations, verified inbound mail,
-- outbound attempts or delivery receipts. Encrypt all customer content.
CREATE TABLE crm_email_drafts (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  draft_id TEXT NOT NULL CHECK(length(draft_id) BETWEEN 1 AND 128),
  thread_id TEXT NOT NULL,
  parent_draft_id TEXT,
  parent_observation_id TEXT CHECK(parent_observation_id IS NULL OR (length(parent_observation_id)=64 AND parent_observation_id NOT GLOB '*[^0-9a-f]*')),
  party_id TEXT,
  contact_point_id TEXT,
  contact_point_version INTEGER,
  customer_account_id TEXT,
  customer_account_version INTEGER,
  ciphertext BLOB NOT NULL CHECK(length(ciphertext)>=16),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  state TEXT NOT NULL DEFAULT 'local_only' CHECK(state='local_only'),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version=1),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  actor_identity TEXT NOT NULL CHECK(actor_identity NOT LIKE 'service:%'),
  request_id TEXT NOT NULL CHECK(length(request_id)>0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(tenant,account_id,draft_id),
  UNIQUE(tenant,draft_id),
  CHECK((party_id IS NULL AND contact_point_id IS NULL AND contact_point_version IS NULL
    AND customer_account_id IS NULL AND customer_account_version IS NULL)
    OR (party_id IS NOT NULL AND contact_point_id IS NOT NULL AND contact_point_version>0
    AND ((customer_account_id IS NULL AND customer_account_version IS NULL)
      OR (customer_account_id IS NOT NULL AND customer_account_version>0)))),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_email_accounts(tenant,account_id),
  FOREIGN KEY(tenant,account_id,thread_id) REFERENCES crm_email_drafts(tenant,account_id,draft_id),
  FOREIGN KEY(tenant,account_id,parent_draft_id) REFERENCES crm_email_drafts(tenant,account_id,draft_id),
  FOREIGN KEY(tenant,account_id,parent_observation_id) REFERENCES crm_email_observations(tenant,account_id,message_key),
  CHECK((parent_draft_id IS NULL AND thread_id=draft_id)
    OR (parent_draft_id IS NOT NULL AND parent_draft_id<>draft_id AND thread_id<>draft_id))
);
CREATE INDEX crm_email_draft_timeline ON crm_email_drafts(tenant,account_id,created_at DESC,draft_id DESC);
CREATE INDEX crm_email_draft_thread ON crm_email_drafts(tenant,account_id,thread_id,created_at DESC,draft_id DESC);
CREATE INDEX crm_email_draft_party ON crm_email_drafts(tenant,party_id,draft_id) WHERE party_id IS NOT NULL;
CREATE INDEX crm_email_draft_observation ON crm_email_drafts(tenant,party_id,account_id,parent_observation_id)
 WHERE party_id IS NOT NULL AND parent_observation_id IS NOT NULL;
CREATE TRIGGER crm_email_draft_insert_guard BEFORE INSERT ON crm_email_drafts BEGIN
 SELECT CASE WHEN NEW.party_id IS NOT NULL AND NOT (
  EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
    AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
  AND EXISTS (SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id)
  AND EXISTS (SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
    AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id AND cp.version=NEW.contact_point_version
    AND json_extract(cp.state,'$.kind')='email' AND json_extract(cp.state,'$.status')='active')
  AND (NEW.customer_account_id IS NULL OR EXISTS (SELECT 1 FROM crm_account_records a
    WHERE a.tenant=NEW.tenant AND a.id=NEW.customer_account_id AND a.primary_party=NEW.party_id
      AND a.version=NEW.customer_account_version AND json_extract(a.state,'$.status')='active'))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_PARTY_LINK_INVALID') END;
 SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_email_mutation_receipts r
  WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM crm_email_account_access x
  WHERE x.tenant=NEW.tenant AND x.account_id=NEW.account_id AND x.identity=NEW.actor_identity AND x.can_reply=1)
 OR (NEW.parent_draft_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM crm_email_drafts p
  WHERE p.tenant=NEW.tenant AND p.account_id=NEW.account_id AND p.draft_id=NEW.parent_draft_id
    AND p.thread_id=NEW.thread_id AND p.parent_observation_id IS NEW.parent_observation_id))
 OR (NEW.parent_observation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM crm_email_observations o
  WHERE o.tenant=NEW.tenant AND o.account_id=NEW.account_id AND o.message_key=NEW.parent_observation_id
    AND o.direction='inbound'))
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_SCOPE_INVALID') END;
END;
CREATE TRIGGER crm_email_draft_no_update BEFORE UPDATE ON crm_email_drafts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_email_draft_no_delete BEFORE DELETE ON crm_email_drafts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_DRAFT_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER crm_email_draft_insert_receipt AFTER INSERT ON crm_email_drafts BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
   resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,'draft.create',NEW.account_id,NEW.draft_id,
   NEW.version,NEW.actor_identity,NEW.payload_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.draft.create',
   NEW.draft_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Receipts describe an exact committed resource transition, not arbitrary evidence.
CREATE TRIGGER crm_email_receipt_insert_guard BEFORE INSERT ON crm_email_mutation_receipts BEGIN
 SELECT CASE WHEN NOT (
  (NEW.operation='account.create' AND EXISTS (SELECT 1 FROM crm_email_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id AND a.account_id=NEW.resource_id
      AND a.version=NEW.resource_version AND a.actor_identity=NEW.actor_identity
      AND a.idempotency_key=NEW.idempotency_key AND a.payload_digest=NEW.payload_digest
      AND a.request_id=NEW.original_request_id))
  OR (NEW.operation IN ('grant.create','grant.revoke') AND EXISTS (SELECT 1 FROM crm_email_account_grants g
    WHERE g.tenant=NEW.tenant AND g.account_id=NEW.account_id AND g.grant_id=NEW.resource_id
      AND g.version=NEW.resource_version AND g.actor_identity=NEW.actor_identity
      AND g.idempotency_key=NEW.idempotency_key AND g.payload_digest=NEW.payload_digest
      AND g.request_id=NEW.original_request_id
      AND ((NEW.operation='grant.create' AND g.status='active') OR (NEW.operation='grant.revoke' AND g.status='revoked'))))
  OR (NEW.operation='draft.create' AND EXISTS (SELECT 1 FROM crm_email_drafts d
    WHERE d.tenant=NEW.tenant AND d.account_id=NEW.account_id AND d.draft_id=NEW.resource_id
      AND d.version=NEW.resource_version AND d.actor_identity=NEW.actor_identity
      AND d.idempotency_key=NEW.idempotency_key AND d.payload_digest=NEW.payload_digest
      AND d.request_id=NEW.original_request_id))
  OR (NEW.operation='observation.read' AND EXISTS (SELECT 1 FROM crm_email_read_marks m
    WHERE m.tenant=NEW.tenant AND m.account_id=NEW.account_id AND m.message_key=NEW.resource_id
      AND NEW.resource_version=1 AND m.actor_identity=NEW.actor_identity
      AND m.idempotency_key=NEW.idempotency_key AND m.payload_digest=NEW.payload_digest
      AND m.request_id=NEW.original_request_id))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_RECEIPT_RESOURCE_MISMATCH') END;
END;

-- Immutable external observations are deliberately separate from local drafts.
-- No public mutation or configured provider is introduced by this migration.
-- Adapter-supplied identity and reference keys are mailbox-scoped keyed hashes;
-- original headers, source identifiers, participants and content are encrypted.
CREATE TABLE crm_email_observations (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  message_key TEXT NOT NULL CHECK(length(message_key)=64 AND message_key NOT GLOB '*[^0-9a-f]*'),
  source_key TEXT NOT NULL CHECK(length(source_key)=64 AND source_key NOT GLOB '*[^0-9a-f]*'),
  direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
  occurred_at INTEGER NOT NULL CHECK(occurred_at>=0),
  observed_at INTEGER NOT NULL CHECK(observed_at>=0),
  reference_keys TEXT NOT NULL CHECK(json_valid(reference_keys) AND json_type(reference_keys)='array'),
  ciphertext BLOB NOT NULL CHECK(length(ciphertext)>=16),
  nonce BLOB NOT NULL CHECK(length(nonce)=12),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  PRIMARY KEY(tenant,account_id,message_key),
  UNIQUE(tenant,message_key),
  UNIQUE(tenant,account_id,source_key),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_email_accounts(tenant,account_id)
);
CREATE INDEX crm_email_observation_timeline
 ON crm_email_observations(tenant,account_id,occurred_at DESC,message_key DESC);
CREATE TRIGGER crm_email_observation_insert_guard BEFORE INSERT ON crm_email_observations
BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM json_each(NEW.reference_keys) r
   WHERE r.type<>'text' OR length(r.value)<>64 OR r.value GLOB '*[^0-9a-f]*'
     OR r.value=NEW.message_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_REFERENCE_INVALID') END;
END;
CREATE TRIGGER crm_email_observation_no_update BEFORE UPDATE ON crm_email_observations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_OBSERVATION_IMMUTABLE'); END;

-- Exact RFC reference edges are a mailbox-scoped projection of authenticated
-- encrypted headers. Missing parents are allowed; they remain pending until
-- their original observation is committed. This index supports both ancestor
-- and descendant traversal without subject matching or ciphertext scans.
CREATE TABLE crm_email_observation_references (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  referenced_message_key TEXT NOT NULL CHECK(length(referenced_message_key)=64 AND referenced_message_key NOT GLOB '*[^0-9a-f]*'),
  message_key TEXT NOT NULL CHECK(length(message_key)=64 AND message_key NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY(tenant,account_id,referenced_message_key,message_key),
  FOREIGN KEY(tenant,account_id,message_key)
    REFERENCES crm_email_observations(tenant,account_id,message_key)
);
CREATE INDEX crm_email_observation_reference_child
  ON crm_email_observation_references(tenant,account_id,message_key,referenced_message_key);
CREATE TRIGGER crm_email_observation_reference_insert_guard BEFORE INSERT ON crm_email_observation_references BEGIN
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM crm_email_observations o
    JOIN json_each(o.reference_keys) r ON r.value=NEW.referenced_message_key
    WHERE o.tenant=NEW.tenant AND o.account_id=NEW.account_id AND o.message_key=NEW.message_key
  ) THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_INVALID') END;
END;
CREATE TRIGGER crm_email_observation_reference_project AFTER INSERT ON crm_email_observations BEGIN
  INSERT OR IGNORE INTO crm_email_observation_references(
    tenant,account_id,referenced_message_key,message_key
  )
  SELECT NEW.tenant,NEW.account_id,r.value,NEW.message_key
  FROM json_each(NEW.reference_keys) r;
END;
CREATE TRIGGER crm_email_observation_reference_no_update BEFORE UPDATE ON crm_email_observation_references
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_IMMUTABLE'); END;
CREATE TRIGGER crm_email_observation_reference_no_delete BEFORE DELETE ON crm_email_observation_references
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_IMMUTABLE'); END;

-- Explicit local read marker, scoped to the current human, not provider state.
CREATE TABLE crm_email_read_marks (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  actor_identity TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,account_id,message_key,actor_identity),
  FOREIGN KEY(tenant,account_id,message_key) REFERENCES crm_email_observations(tenant,account_id,message_key)
);
CREATE TRIGGER crm_email_read_mark_guard BEFORE INSERT ON crm_email_read_marks BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_email_account_access x
   WHERE x.tenant=NEW.tenant AND x.account_id=NEW.account_id AND x.identity=NEW.actor_identity)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_READ_SCOPE_INVALID') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_email_mutation_receipts r
   WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT') END;
END;
CREATE TRIGGER crm_email_read_mark_no_update BEFORE UPDATE ON crm_email_read_marks
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_READ_MARK_IMMUTABLE'); END;
CREATE TRIGGER crm_email_read_mark_no_delete BEFORE DELETE ON crm_email_read_marks
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_READ_MARK_IMMUTABLE'); END;
CREATE TRIGGER crm_email_read_mark_receipt AFTER INSERT ON crm_email_read_marks BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
   resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.idempotency_key,'observation.read',NEW.account_id,NEW.message_key,
   1,NEW.actor_identity,NEW.payload_digest,NEW.request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.observation.read',
   NEW.message_key,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

-- Count durable SENDING fences, not claims, reads or guesses about delivery.
-- Five post-upgrade fences per intent. Legacy pre-0082 attempts cannot be
-- reconstructed from lease generations and are not fabricated.
CREATE TABLE crm_telegram_dispatch_attempts (
  tenant TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  lease_generation INTEGER NOT NULL CHECK(lease_generation>0),
  sending_version INTEGER NOT NULL CHECK(sending_version>1),
  fenced_at INTEGER NOT NULL CHECK(fenced_at>=0),
  PRIMARY KEY(tenant,outbox_id,lease_generation),
  UNIQUE(tenant,outbox_id,sending_version),
  FOREIGN KEY(tenant,outbox_id) REFERENCES crm_telegram_outbox(tenant,outbox_id)
);
CREATE TRIGGER crm_telegram_dispatch_attempt_guard BEFORE UPDATE ON crm_telegram_outbox
WHEN NEW.state IN ('sending','retry_scheduled')
BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM crm_telegram_dispatch_attempts a
  WHERE a.tenant=NEW.tenant AND a.outbox_id=NEW.outbox_id)>=5
 THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_ATTEMPTS_EXHAUSTED') END;
END;
CREATE TRIGGER crm_telegram_dispatch_attempt_record AFTER UPDATE ON crm_telegram_outbox
WHEN NEW.state='sending'
BEGIN
 INSERT INTO crm_telegram_dispatch_attempts(tenant,outbox_id,lease_generation,sending_version,fenced_at)
 VALUES(NEW.tenant,NEW.outbox_id,NEW.lease_generation,NEW.version,NEW.updated_at);
END;
CREATE TRIGGER crm_telegram_dispatch_attempt_insert_guard BEFORE INSERT ON crm_telegram_dispatch_attempts
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_telegram_outbox o
  WHERE o.tenant=NEW.tenant AND o.outbox_id=NEW.outbox_id AND o.state='sending'
    AND o.lease_generation=NEW.lease_generation AND o.version=NEW.sending_version
    AND o.updated_at=NEW.fenced_at)
 THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_ATTEMPT_FENCE_INVALID') END;
END;
CREATE TRIGGER crm_telegram_dispatch_attempt_no_update BEFORE UPDATE ON crm_telegram_dispatch_attempts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_ATTEMPT_IMMUTABLE'); END;
CREATE TRIGGER crm_telegram_dispatch_attempt_no_delete BEFORE DELETE ON crm_telegram_dispatch_attempts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_ATTEMPT_IMMUTABLE'); END;

-- A manual reconciliation request is durable and audited independently of
-- the provider outcome. Its receipt proves the request, never delivery.
CREATE TABLE crm_telegram_recheck_requests (
  tenant TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  outbox_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL CHECK(expected_version>0),
  actor_identity TEXT NOT NULL CHECK(actor_identity NOT LIKE 'service:%'),
  request_id TEXT NOT NULL CHECK(length(request_id)>0),
  PRIMARY KEY(tenant,idempotency_key),
  FOREIGN KEY(tenant,outbox_id) REFERENCES crm_telegram_outbox(tenant,outbox_id)
);
CREATE TRIGGER crm_telegram_recheck_request_guard BEFORE INSERT ON crm_telegram_recheck_requests
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_telegram_outbox o JOIN crm_telegram_accounts a
    ON a.tenant=o.tenant AND a.account_id=o.account_id
   JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id
   JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=NEW.actor_identity
   WHERE o.tenant=NEW.tenant AND o.outbox_id=NEW.outbox_id AND o.version=NEW.expected_version
    AND a.status='active' AND g.status='active' AND g.permission='reply' AND u.active=1
    AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
    AND ((g.subject_kind='employee' AND g.subject_id=u.email)
      OR (g.subject_kind='team' AND EXISTS (
       SELECT 1 FROM crm_access_teams tm JOIN json_each(tm.state,'$.member_emails') m
       WHERE tm.tenant=a.tenant AND tm.id=g.subject_id AND json_extract(tm.state,'$.active')=1 AND m.value=u.email)))
 ) THEN RAISE(ABORT,'COMMUNICATIONS_RECHECK_SCOPE_OR_VERSION_INVALID') END;
END;
CREATE TRIGGER crm_telegram_recheck_request_audit AFTER INSERT ON crm_telegram_recheck_requests
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.outbox.recheck',
  NEW.outbox_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;
CREATE TRIGGER crm_telegram_recheck_request_no_update BEFORE UPDATE ON crm_telegram_recheck_requests
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_RECHECK_REQUEST_IMMUTABLE'); END;
CREATE TRIGGER crm_telegram_recheck_request_no_delete BEFORE DELETE ON crm_telegram_recheck_requests
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_RECHECK_REQUEST_IMMUTABLE'); END;

-- A revoked reply grant cannot leave permanently unclaimable queued work.
-- Serialize the cancellation with the grant mutation. An already crossed
-- SENDING boundary is uncertain and must still be reconciled, never cancelled.
CREATE TRIGGER crm_telegram_grant_revoke_cancel_unsent
AFTER UPDATE OF status ON crm_telegram_account_grants
WHEN OLD.status='active' AND NEW.status='revoked' AND NEW.permission='reply'
BEGIN
  UPDATE crm_telegram_outbox SET state='cancelled',lease_expires_at=NULL,
    retry_after=NULL,error_code='reply_not_authorized',version=version+1,
    updated_at=MAX(updated_at+1,NEW.updated_at)
  WHERE tenant=NEW.tenant AND account_id=NEW.account_id
    AND reply_grant_id=NEW.grant_id AND reply_grant_version=OLD.version
    AND state IN ('queued','claimed','retry_scheduled');
END;

-- Read-only projection of the durable authority pinned by an outbox intent.
-- The original 0068 claim/send guards remain the final write boundary.
-- A stale membership or team version cannot become valid again merely
-- because the human obtains a fresh grant. This view does not authorize
-- provider effects: the account lease and live Consent check are separate.
CREATE VIEW crm_telegram_outbox_reply_authority AS
SELECT o.tenant,o.outbox_id
FROM crm_telegram_outbox o
JOIN crm_telegram_accounts a ON a.tenant=o.tenant AND a.account_id=o.account_id
JOIN crm_telegram_account_grants g ON g.tenant=o.tenant AND g.grant_id=o.reply_grant_id
  AND g.account_id=o.account_id
JOIN crm_telegram_reply_permits p ON p.tenant=o.tenant AND p.permit_id=o.reply_permit_id
  AND p.conversation_id=o.conversation_id
JOIN crm_telegram_conversations c ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id
  AND c.account_id=o.account_id
JOIN crm_telegram_messages m ON m.tenant=p.tenant AND m.message_id=p.source_inbound_message_id
  AND m.conversation_id=p.conversation_id
JOIN crm_users u ON u.tenant_id=o.tenant AND u.email=o.actor_identity
WHERE a.status='active' AND a.session_generation=o.session_generation
  AND c.status='open' AND p.status='active' AND p.issued_at<=o.created_at
  AND m.direction='inbound' AND m.origin='telegram'
  AND g.status='active' AND g.permission='reply' AND g.version=o.reply_grant_version
  AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
  AND u.active=1 AND u.version=o.actor_membership_version AND u.email NOT LIKE 'service:%'
  AND ((g.subject_kind='employee' AND g.subject_id=u.email AND o.reply_team_version IS NULL)
    OR (g.subject_kind='team' AND EXISTS (
      SELECT 1 FROM crm_access_teams tm JOIN json_each(tm.state,'$.member_emails') member
      WHERE tm.tenant=o.tenant AND tm.id=g.subject_id AND tm.version=o.reply_team_version
        AND json_extract(tm.state,'$.active')=1 AND member.value=u.email)));
