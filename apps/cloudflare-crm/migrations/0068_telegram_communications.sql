-- #550: Telegram Communications business records.
-- MTProto auth/session material is stored encrypted in the adapter's protected
-- session store. D1 contains only opaque references and key/generation metadata.
-- Message bodies are application-encrypted before they reach D1.

CREATE TABLE crm_telegram_accounts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  account_id TEXT NOT NULL,
  owner_identity TEXT NOT NULL CHECK(length(trim(owner_identity)) BETWEEN 1 AND 256 AND owner_identity NOT LIKE 'service:%'),
  expected_telegram_user_id INTEGER CHECK(expected_telegram_user_id IS NULL OR expected_telegram_user_id > 0),
  telegram_user_id INTEGER CHECK(telegram_user_id IS NULL OR telegram_user_id > 0),
  mode TEXT NOT NULL CHECK(mode IN ('shared','personal')),
  assignment_kind TEXT CHECK(assignment_kind IS NULL OR assignment_kind IN ('employee','team')),
  assignment_id TEXT,
  status TEXT NOT NULL CHECK(status IN (
    'pending_qr','pending_identity_review','active','sync_gap',
    'reauth_required','revocation_pending','revoked','disabled'
  )),
  session_ref TEXT,
  session_key_version INTEGER CHECK(session_key_version IS NULL OR session_key_version > 0),
  session_generation INTEGER NOT NULL DEFAULT 1 CHECK(session_generation > 0),
  lease_owner TEXT CHECK(lease_owner IS NULL OR length(trim(lease_owner)) > 0),
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0),
  lease_expires_at INTEGER CHECK(lease_expires_at IS NULL OR lease_expires_at >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  created_by TEXT NOT NULL CHECK(length(trim(created_by)) > 0 AND created_by NOT LIKE 'service:%'),
  updated_by TEXT NOT NULL CHECK(length(trim(updated_by)) > 0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  PRIMARY KEY(tenant, account_id),
  CHECK(
    (mode='shared' AND assignment_kind IS NULL AND assignment_id IS NULL)
    OR
    (mode='personal' AND assignment_kind IS NOT NULL AND assignment_id IS NOT NULL AND length(trim(assignment_id)) > 0)
  ),
  CHECK((session_ref IS NULL AND session_key_version IS NULL) OR
        (session_ref IS NOT NULL AND session_key_version IS NOT NULL)),
  CHECK((lease_owner IS NULL AND lease_expires_at IS NULL) OR
        (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK(status NOT IN ('active','sync_gap','pending_identity_review','revocation_pending')
        OR (telegram_user_id IS NOT NULL AND session_ref IS NOT NULL AND session_key_version IS NOT NULL)),
  CHECK(status NOT IN ('revoked','disabled') OR session_ref IS NULL)
);

-- A live Telegram user identity cannot be claimed by two tenants. Revoked or
-- disabled bindings release the identity only after server-side logout/revoke.
CREATE UNIQUE INDEX crm_telegram_account_live_identity
  ON crm_telegram_accounts(telegram_user_id)
  WHERE telegram_user_id IS NOT NULL AND status NOT IN ('revoked','disabled');

CREATE INDEX crm_telegram_account_tenant_status
  ON crm_telegram_accounts(tenant,status,updated_at DESC,account_id);

CREATE INDEX crm_telegram_account_runtime_reference
  ON crm_telegram_accounts(session_ref,session_generation)
  WHERE status='active';

CREATE TABLE crm_telegram_account_grants (
  tenant TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  subject_kind TEXT NOT NULL CHECK(subject_kind IN ('employee','team')),
  subject_id TEXT NOT NULL CHECK(length(trim(subject_id)) > 0),
  permission TEXT NOT NULL CHECK(permission IN ('read','reply')),
  status TEXT NOT NULL CHECK(status IN ('active','revoked')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  created_by TEXT NOT NULL CHECK(length(trim(created_by)) > 0 AND created_by NOT LIKE 'service:%'),
  updated_by TEXT NOT NULL CHECK(length(trim(updated_by)) > 0 AND updated_by NOT LIKE 'service:%'),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  PRIMARY KEY(tenant,grant_id),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_telegram_accounts(tenant,account_id)
);

-- Keep revoked grant history and allow a fresh grant without mutating it.
CREATE UNIQUE INDEX crm_telegram_grants_active_unique
  ON crm_telegram_account_grants(tenant,account_id,subject_kind,subject_id,permission)
  WHERE status='active';

CREATE INDEX crm_telegram_grants_subject
  ON crm_telegram_account_grants(tenant,subject_kind,subject_id,status,account_id);

CREATE TABLE crm_telegram_conversations (
  tenant TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  peer_user_id INTEGER NOT NULL CHECK(peer_user_id > 0),
  party_id TEXT,
  contact_point_id TEXT,
  party_link_source TEXT CHECK(party_link_source IS NULL OR party_link_source IN ('verified_identity','manual_review','imported')),
  assigned_kind TEXT CHECK(assigned_kind IS NULL OR assigned_kind IN ('employee','team')),
  assigned_id TEXT,
  peer_username TEXT,
  peer_display_name TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','suppressed')),
  unread_count INTEGER NOT NULL DEFAULT 0 CHECK(unread_count >= 0),
  last_message_at INTEGER,
  last_message_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  created_by TEXT NOT NULL CHECK(length(trim(created_by)) > 0),
  updated_by TEXT NOT NULL CHECK(length(trim(updated_by)) > 0),
  created_request_id TEXT NOT NULL CHECK(length(trim(created_request_id)) > 0),
  updated_request_id TEXT NOT NULL CHECK(length(trim(updated_request_id)) > 0),
  last_action TEXT NOT NULL CHECK(last_action IN (
    'create','inbound_update','assign','link_party','status','mark_read'
  )),
  PRIMARY KEY(tenant,conversation_id),
  UNIQUE(tenant,account_id,peer_user_id),
  UNIQUE(tenant,account_id,conversation_id),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_telegram_accounts(tenant,account_id),
  CHECK((assigned_kind IS NULL AND assigned_id IS NULL)
     OR (assigned_kind IS NOT NULL AND assigned_id IS NOT NULL AND length(trim(assigned_id))>0)),
  CHECK((party_id IS NULL AND contact_point_id IS NULL AND party_link_source IS NULL)
     OR (party_id IS NOT NULL AND contact_point_id IS NOT NULL AND party_link_source IS NOT NULL)),
  CHECK((last_message_at IS NULL AND last_message_id IS NULL)
     OR (last_message_at IS NOT NULL AND last_message_id IS NOT NULL))
);

CREATE TRIGGER crm_telegram_conversation_insert_guard
BEFORE INSERT ON crm_telegram_conversations BEGIN
  SELECT CASE WHEN NEW.status<>'open' OR NEW.version<>1 OR NEW.unread_count<>0
      OR NEW.last_action<>'create'
      OR NEW.created_by<>'service:telegram-runtime'
      OR NEW.updated_by<>'service:telegram-runtime'
      OR NEW.created_request_id<>NEW.updated_request_id
    THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_INITIAL_STATE_INVALID') END;
END;

CREATE TRIGGER crm_telegram_conversation_update_guard
BEFORE UPDATE ON crm_telegram_conversations BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant
    OR NEW.conversation_id IS NOT OLD.conversation_id
    OR NEW.account_id IS NOT OLD.account_id
    OR NEW.peer_user_id IS NOT OLD.peer_user_id
    OR NEW.created_at IS NOT OLD.created_at
    OR NEW.created_by IS NOT OLD.created_by
    OR NEW.created_request_id IS NOT OLD.created_request_id
    OR NEW.version<>OLD.version+1
    OR NEW.updated_at<=OLD.updated_at
    OR length(trim(NEW.updated_by))=0
    OR length(trim(NEW.updated_request_id))=0
    THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_IMMUTABLE_FIELDS') END;

  SELECT CASE WHEN NEW.last_action='inbound_update' AND NOT (
      NEW.updated_by='service:telegram-runtime'
      AND NEW.status IS OLD.status
      AND NEW.assigned_kind IS OLD.assigned_kind
      AND NEW.assigned_id IS OLD.assigned_id
      AND NEW.party_id IS OLD.party_id
      AND NEW.contact_point_id IS OLD.contact_point_id
      AND NEW.party_link_source IS OLD.party_link_source
      AND NEW.unread_count>=OLD.unread_count
      AND NEW.last_message_at IS NOT NULL
      AND (OLD.last_message_at IS NULL OR NEW.last_message_at>=OLD.last_message_at)
      AND NEW.last_message_id IS NOT NULL
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_INBOUND_UPDATE_INVALID') END;

  SELECT CASE WHEN NEW.last_action='assign' AND NOT (
      EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.updated_by AND u.active=1 AND u.role='admin')
      AND (NEW.assigned_kind IS NULL OR EXISTS (
        SELECT 1 FROM crm_telegram_account_grants g JOIN crm_telegram_accounts a
          ON a.tenant=g.tenant AND a.account_id=g.account_id
        WHERE g.tenant=NEW.tenant AND g.account_id=NEW.account_id AND g.status='active'
          AND g.subject_kind=NEW.assigned_kind AND g.subject_id=NEW.assigned_id
          AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
          AND ((g.subject_kind='employee' AND EXISTS (SELECT 1 FROM crm_users u
              WHERE u.tenant_id=g.tenant AND u.email=g.subject_id AND u.active=1 AND u.email NOT LIKE 'service:%'))
            OR (g.subject_kind='team' AND EXISTS (SELECT 1 FROM crm_access_teams tm
              JOIN json_each(tm.state,'$.member_emails') m
              JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value AND u.active=1
              WHERE tm.tenant=g.tenant AND tm.id=g.subject_id AND json_extract(tm.state,'$.active')=1 AND u.email NOT LIKE 'service:%')))
      ))
      AND NEW.updated_by NOT LIKE 'service:%'
      AND NEW.status IS OLD.status
      AND NEW.party_id IS OLD.party_id
      AND NEW.contact_point_id IS OLD.contact_point_id
      AND NEW.party_link_source IS OLD.party_link_source
      AND NEW.unread_count=OLD.unread_count
      AND NEW.last_message_at IS OLD.last_message_at
      AND NEW.last_message_id IS OLD.last_message_id
      AND NEW.peer_username IS OLD.peer_username
      AND NEW.peer_display_name IS OLD.peer_display_name
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_ASSIGNMENT_INVALID') END;

  SELECT CASE WHEN NEW.last_action='link_party' AND NOT (
      OLD.party_id IS NULL AND NEW.party_id IS NOT NULL AND NEW.party_link_source='manual_review'
      AND EXISTS (SELECT 1 FROM crm_party_records p WHERE p.tenant=NEW.tenant AND p.id=NEW.party_id)
      AND EXISTS (SELECT 1 FROM crm_contact_point_records cp WHERE cp.tenant=NEW.tenant
        AND cp.id=NEW.contact_point_id AND cp.party_id=NEW.party_id
        AND json_extract(cp.state,'$.kind')='messaging' AND json_extract(cp.state,'$.status')='active'
        AND json_extract(cp.state,'$.normalized_value')='telegram:'||CAST(NEW.peer_user_id AS TEXT))
      AND NOT EXISTS (SELECT 1 FROM crm_telegram_conversations c WHERE c.tenant=NEW.tenant
        AND c.peer_user_id=NEW.peer_user_id AND c.party_id IS NOT NULL AND c.party_id<>NEW.party_id)
      AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.updated_by AND u.active=1 AND u.role='admin')
      AND NEW.updated_by NOT LIKE 'service:%'
      AND NEW.status IS OLD.status
      AND NEW.assigned_kind IS OLD.assigned_kind
      AND NEW.assigned_id IS OLD.assigned_id
      AND NEW.unread_count=OLD.unread_count
      AND NEW.last_message_at IS OLD.last_message_at
      AND NEW.last_message_id IS OLD.last_message_id
      AND NEW.peer_username IS OLD.peer_username
      AND NEW.peer_display_name IS OLD.peer_display_name
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_PARTY_LINK_INVALID') END;

  SELECT CASE WHEN NEW.last_action='status' AND NOT (
      NEW.updated_by NOT LIKE 'service:%'
      AND NEW.assigned_kind IS OLD.assigned_kind
      AND NEW.assigned_id IS OLD.assigned_id
      AND NEW.party_id IS OLD.party_id
      AND NEW.contact_point_id IS OLD.contact_point_id
      AND NEW.party_link_source IS OLD.party_link_source
      AND NEW.unread_count=OLD.unread_count
      AND NEW.last_message_at IS OLD.last_message_at
      AND NEW.last_message_id IS OLD.last_message_id
      AND NEW.peer_username IS OLD.peer_username
      AND NEW.peer_display_name IS OLD.peer_display_name
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_STATUS_INVALID') END;

  SELECT CASE WHEN NEW.last_action='mark_read' AND NOT (
      NEW.updated_by NOT LIKE 'service:%'
      AND OLD.unread_count>0 AND NEW.unread_count=0
      AND NEW.status IS OLD.status
      AND NEW.assigned_kind IS OLD.assigned_kind
      AND NEW.assigned_id IS OLD.assigned_id
      AND NEW.party_id IS OLD.party_id
      AND NEW.contact_point_id IS OLD.contact_point_id
      AND NEW.party_link_source IS OLD.party_link_source
      AND NEW.last_message_at IS OLD.last_message_at
      AND NEW.last_message_id IS OLD.last_message_id
      AND NEW.peer_username IS OLD.peer_username
      AND NEW.peer_display_name IS OLD.peer_display_name
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_MARK_READ_INVALID') END;

  SELECT CASE WHEN NEW.last_action NOT IN (
      'inbound_update','assign','link_party','status','mark_read'
    ) THEN RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_ACTION_INVALID') END;
END;

CREATE TRIGGER crm_telegram_conversation_audit_insert
AFTER INSERT ON crm_telegram_conversations BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    'communications.telegram.conversation.create',NEW.conversation_id,
    datetime('now'),NEW.created_request_id,NEW.created_by);
END;

CREATE TRIGGER crm_telegram_conversation_audit_update
AFTER UPDATE ON crm_telegram_conversations BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    'communications.telegram.conversation.' || NEW.last_action,
    NEW.conversation_id,datetime('now'),NEW.updated_request_id,NEW.updated_by);
END;


CREATE INDEX crm_telegram_conversations_inbox
  ON crm_telegram_conversations(tenant,account_id,status,last_message_at DESC,conversation_id);

CREATE INDEX crm_telegram_conversations_party
  ON crm_telegram_conversations(tenant,party_id,last_message_at DESC);

CREATE INDEX crm_telegram_conversations_peer_policy
  ON crm_telegram_conversations(tenant,peer_user_id,status);

CREATE TABLE crm_telegram_messages (
  tenant TEXT NOT NULL,
  message_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  provider_message_id INTEGER NOT NULL CHECK(provider_message_id > 0),
  sender_user_id INTEGER NOT NULL CHECK(sender_user_id > 0),
  direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
  origin TEXT NOT NULL CHECK(origin IN ('telegram','crm_reply')),
  actor_identity TEXT CHECK(actor_identity IS NULL OR (length(trim(actor_identity)) > 0 AND actor_identity NOT LIKE 'service:%')),
  actor_membership_version INTEGER CHECK(actor_membership_version IS NULL OR actor_membership_version > 0),
  reply_permit_id TEXT,
  body_ciphertext BLOB,
  body_nonce BLOB,
  encryption_key_version INTEGER CHECK(encryption_key_version IS NULL OR encryption_key_version > 0),
  state TEXT NOT NULL CHECK(state IN ('received','accepted_by_telegram','edited','tombstoned')),
  occurred_at INTEGER NOT NULL CHECK(occurred_at >= 0),
  recorded_at INTEGER NOT NULL CHECK(recorded_at >= occurred_at),
  edited_at INTEGER,
  deleted_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  recorded_by TEXT NOT NULL CHECK(length(trim(recorded_by)) > 0),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  updated_by TEXT CHECK(updated_by IS NULL OR updated_by='service:telegram-runtime'),
  update_request_id TEXT CHECK(update_request_id IS NULL OR length(trim(update_request_id)) > 0),
  PRIMARY KEY(tenant,message_id),
  UNIQUE(tenant,conversation_id,provider_message_id),
  FOREIGN KEY(tenant,conversation_id) REFERENCES crm_telegram_conversations(tenant,conversation_id),
  CHECK(
    (origin='crm_reply' AND direction='outbound' AND actor_identity IS NOT NULL
      AND actor_membership_version IS NOT NULL AND reply_permit_id IS NOT NULL)
    OR
    (origin='telegram' AND actor_identity IS NULL AND actor_membership_version IS NULL AND reply_permit_id IS NULL)
  ),
  CHECK((body_ciphertext IS NULL AND body_nonce IS NULL AND encryption_key_version IS NULL)
     OR (body_ciphertext IS NOT NULL AND length(body_ciphertext) >= 16
       AND body_nonce IS NOT NULL AND length(body_nonce)=12
       AND encryption_key_version IS NOT NULL)),
  CHECK((state='tombstoned' AND body_ciphertext IS NULL AND deleted_at IS NOT NULL)
     OR (state<>'tombstoned' AND body_ciphertext IS NOT NULL AND deleted_at IS NULL)),
  CHECK((state IN ('received','accepted_by_telegram') AND edited_at IS NULL)
     OR (state='edited' AND edited_at IS NOT NULL AND deleted_at IS NULL)
     OR state='tombstoned'),
  CHECK(state<>'accepted_by_telegram' OR origin='crm_reply'),
  CHECK((updated_by IS NULL AND update_request_id IS NULL)
     OR (updated_by='service:telegram-runtime' AND length(trim(update_request_id))>0))
);

CREATE INDEX crm_telegram_messages_history
  ON crm_telegram_messages(tenant,conversation_id,provider_message_id DESC);

CREATE TABLE crm_telegram_reply_permits (
  tenant TEXT NOT NULL,
  permit_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  source_inbound_message_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose='customer_support'),
  status TEXT NOT NULL CHECK(status IN ('active','revoked')),
  issued_at INTEGER NOT NULL CHECK(issued_at >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  issuer_kind TEXT NOT NULL CHECK(issuer_kind='inbound_message'),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  PRIMARY KEY(tenant,permit_id),
  UNIQUE(tenant,conversation_id,source_inbound_message_id,purpose),
  FOREIGN KEY(tenant,conversation_id) REFERENCES crm_telegram_conversations(tenant,conversation_id),
  FOREIGN KEY(tenant,source_inbound_message_id) REFERENCES crm_telegram_messages(tenant,message_id)
);

CREATE TABLE crm_telegram_outbox (
  tenant TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  reply_permit_id TEXT NOT NULL,
  reply_grant_id TEXT NOT NULL CHECK(length(trim(reply_grant_id))>0),
  reply_grant_version INTEGER NOT NULL CHECK(reply_grant_version>0),
  reply_team_version INTEGER CHECK(reply_team_version IS NULL OR reply_team_version>0),
  session_generation INTEGER NOT NULL CHECK(session_generation > 0),
  session_lease_owner TEXT CHECK(session_lease_owner IS NULL OR length(trim(session_lease_owner)) > 0),
  session_lease_generation INTEGER CHECK(session_lease_generation IS NULL OR session_lease_generation > 0),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  random_id INTEGER NOT NULL CHECK(random_id <> 0),
  payload_digest BLOB NOT NULL CHECK(length(payload_digest)=32),
  body_ciphertext BLOB NOT NULL CHECK(length(body_ciphertext) >= 16),
  body_nonce BLOB NOT NULL CHECK(length(body_nonce)=12),
  encryption_key_version INTEGER NOT NULL CHECK(encryption_key_version > 0),
  actor_identity TEXT NOT NULL CHECK(length(trim(actor_identity)) > 0 AND actor_identity NOT LIKE 'service:%'),
  actor_membership_version INTEGER NOT NULL CHECK(actor_membership_version > 0),
  state TEXT NOT NULL CHECK(state IN ('queued','claimed','sending','retry_scheduled','accepted_by_telegram','unknown','failed','cancelled')),
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation >= 0),
  lease_expires_at INTEGER,
  retry_after INTEGER,
  provider_message_id INTEGER CHECK(provider_message_id IS NULL OR provider_message_id > 0),
  error_code TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  updated_at INTEGER NOT NULL CHECK(updated_at >= created_at),
  request_id TEXT NOT NULL CHECK(length(trim(request_id)) > 0),
  PRIMARY KEY(tenant,outbox_id),
  UNIQUE(tenant,account_id,idempotency_key),
  UNIQUE(tenant,account_id,random_id),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_telegram_accounts(tenant,account_id),
  FOREIGN KEY(tenant,account_id,conversation_id) REFERENCES crm_telegram_conversations(tenant,account_id,conversation_id),
  FOREIGN KEY(tenant,reply_permit_id) REFERENCES crm_telegram_reply_permits(tenant,permit_id),
  FOREIGN KEY(tenant,reply_grant_id) REFERENCES crm_telegram_account_grants(tenant,grant_id),
  CHECK((state='accepted_by_telegram' AND provider_message_id IS NOT NULL)
     OR (state<>'accepted_by_telegram' AND provider_message_id IS NULL)),
  CHECK((state IN ('claimed','sending') AND lease_expires_at IS NOT NULL)
     OR (state NOT IN ('claimed','sending') AND lease_expires_at IS NULL)),
  CHECK((state='retry_scheduled' AND retry_after IS NOT NULL)
     OR (state<>'retry_scheduled' AND retry_after IS NULL)),
  CHECK((session_lease_owner IS NULL AND session_lease_generation IS NULL)
      OR (session_lease_owner IS NOT NULL AND session_lease_generation IS NOT NULL)),
  CHECK(state NOT IN ('claimed','sending') OR session_lease_owner IS NOT NULL)
);

CREATE INDEX crm_telegram_outbox_claim
  ON crm_telegram_outbox(tenant,account_id,state,retry_after,created_at,outbox_id);

-- Fetch-event wakeups look up only the exact committed human request.
CREATE INDEX crm_telegram_outbox_request
  ON crm_telegram_outbox(tenant,request_id,actor_identity);

-- Exact acceptance must identify one and only one CRM intent within a peer.
CREATE UNIQUE INDEX crm_telegram_outbox_provider_receipt
  ON crm_telegram_outbox(tenant,account_id,conversation_id,provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE TABLE crm_telegram_sync_state (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL CHECK(session_generation > 0),
  pts INTEGER NOT NULL CHECK(pts >= 0),
  qts INTEGER NOT NULL CHECK(qts >= 0),
  date INTEGER NOT NULL CHECK(date >= 0),
  seq INTEGER NOT NULL CHECK(seq >= 0),
  status TEXT NOT NULL CHECK(status IN ('current','gap')),
  gap_detected_at INTEGER,
  updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
  last_attempted_at INTEGER NOT NULL DEFAULT 0 CHECK(last_attempted_at >= 0),
  recovery_retry_at INTEGER CHECK(recovery_retry_at IS NULL OR recovery_retry_at > 0),
  message_cursor_revision INTEGER CHECK(message_cursor_revision IS NULL OR message_cursor_revision > 0),
  message_cursor_peer_user_id INTEGER,
  message_cursor_message_id INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  PRIMARY KEY(tenant,account_id,session_generation),
  CHECK((message_cursor_revision IS NULL AND message_cursor_peer_user_id IS NULL AND message_cursor_message_id IS NULL) OR
        (message_cursor_revision IS NOT NULL AND message_cursor_peer_user_id IS NOT NULL AND message_cursor_message_id IS NOT NULL)),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_telegram_accounts(tenant,account_id),
  CHECK((status='gap' AND gap_detected_at IS NOT NULL) OR (status='current' AND gap_detected_at IS NULL))
);

CREATE TABLE crm_telegram_update_receipts (
  tenant TEXT NOT NULL,
  account_id TEXT NOT NULL,
  session_generation INTEGER NOT NULL CHECK(session_generation > 0),
  update_key TEXT NOT NULL CHECK(length(update_key) BETWEEN 1 AND 256),
  update_type TEXT NOT NULL CHECK(length(update_type) BETWEEN 1 AND 128),
  pts_count INTEGER NOT NULL CHECK(pts_count >= 0),
  payload_digest BLOB NOT NULL CHECK(length(payload_digest)=32),
  received_at INTEGER NOT NULL CHECK(received_at >= 0),
  processed_at INTEGER NOT NULL CHECK(processed_at >= received_at),
  cursor_pts INTEGER NOT NULL CHECK(cursor_pts >= 0),
  cursor_qts INTEGER NOT NULL CHECK(cursor_qts >= 0),
  cursor_date INTEGER NOT NULL CHECK(cursor_date >= 0),
  cursor_seq INTEGER NOT NULL CHECK(cursor_seq >= 0),
  PRIMARY KEY(tenant,account_id,session_generation,update_key),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_telegram_accounts(tenant,account_id)
);

CREATE INDEX crm_telegram_update_receipts_processed
  ON crm_telegram_update_receipts(tenant,account_id,session_generation,processed_at);

-- Idempotency receipts for user-initiated Communications mutations. The owner
-- writes the receipt in the same D1 batch as the corresponding state change.
CREATE TABLE crm_telegram_mutation_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  operation TEXT NOT NULL CHECK(operation IN (
    'account.start_connection','account.confirm_connection','account.disconnect',
    'account.grant.set','account.grant.revoke',
    'conversation.assign','conversation.link_party','conversation.status',
    'conversation.mark_read','outbox.queue_reply'
  )),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 8 AND 120),
  payload_digest BLOB NOT NULL CHECK(length(payload_digest)=32),
  resource_kind TEXT NOT NULL CHECK(resource_kind IN ('account','grant','conversation','outbox')),
  resource_id TEXT NOT NULL CHECK(length(trim(resource_id))>0),
  resource_version INTEGER NOT NULL CHECK(resource_version>0),
  original_request_id TEXT NOT NULL CHECK(length(trim(original_request_id))>0),
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK(
    (operation IN (
      'account.start_connection','account.confirm_connection','account.disconnect'
    ) AND resource_kind='account')
    OR (operation IN ('account.grant.set','account.grant.revoke')
      AND resource_kind='grant')
    OR (operation IN (
      'conversation.assign','conversation.link_party','conversation.status',
      'conversation.mark_read'
    ) AND resource_kind='conversation')
    OR (operation='outbox.queue_reply' AND resource_kind='outbox')
  ),
  PRIMARY KEY(tenant,operation,idempotency_key)
);

CREATE INDEX crm_telegram_mutation_receipts_resource
  ON crm_telegram_mutation_receipts(tenant,resource_kind,resource_id,created_at);

-- A mutation receipt can only certify the exact resource version written in
-- the same D1 batch. It cannot be attached to a different resource or tenant.
CREATE TRIGGER crm_telegram_mutation_receipt_insert_guard
BEFORE INSERT ON crm_telegram_mutation_receipts BEGIN
  SELECT CASE WHEN NOT (
    (NEW.resource_kind='account' AND EXISTS (
      SELECT 1 FROM crm_telegram_accounts a
      WHERE a.tenant=NEW.tenant AND a.account_id=NEW.resource_id
        AND a.version=NEW.resource_version
    ))
    OR (NEW.resource_kind='grant' AND EXISTS (
      SELECT 1 FROM crm_telegram_account_grants g
      WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.resource_id
        AND g.version=NEW.resource_version
    ))
    OR (NEW.resource_kind='conversation' AND EXISTS (
      SELECT 1 FROM crm_telegram_conversations c
      WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.resource_id
        AND c.version=NEW.resource_version AND c.updated_request_id=NEW.original_request_id
    ))
    OR (NEW.resource_kind='outbox' AND EXISTS (
      SELECT 1 FROM crm_telegram_outbox o
      WHERE o.tenant=NEW.tenant AND o.outbox_id=NEW.resource_id
        AND o.version=1 AND NEW.resource_version=1 AND o.state='queued'
        AND o.idempotency_key=NEW.idempotency_key
        AND o.payload_digest=NEW.payload_digest
        AND o.request_id=NEW.original_request_id
        AND o.created_at=NEW.created_at
    ))
  ) THEN RAISE(ABORT,'COMMUNICATIONS_MUTATION_RECEIPT_RESOURCE_VERSION_MISMATCH') END;
END;

CREATE TRIGGER crm_telegram_mutation_receipt_no_update
BEFORE UPDATE ON crm_telegram_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_MUTATION_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_mutation_receipt_no_delete
BEFORE DELETE ON crm_telegram_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_MUTATION_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_account_insert_guard
BEFORE INSERT ON crm_telegram_accounts BEGIN
  SELECT CASE WHEN NEW.status<>'pending_qr' OR NEW.version<>1
      OR NEW.session_generation<>1 OR NEW.telegram_user_id IS NOT NULL
      OR NEW.session_ref IS NOT NULL OR NEW.lease_owner IS NOT NULL
      OR NEW.lease_generation<>0 OR NEW.lease_expires_at IS NOT NULL
    THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_INITIAL_STATE_INVALID') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_users u
    WHERE u.tenant_id=NEW.tenant AND u.email=NEW.owner_identity
      AND u.active=1 AND u.email NOT LIKE 'service:%'
  ) THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_OWNER_NOT_ACTIVE') END;
  SELECT CASE WHEN NEW.mode='personal' AND (
      (NEW.assignment_kind='employee' AND NOT EXISTS (
        SELECT 1 FROM crm_users u
        WHERE u.tenant_id=NEW.tenant AND u.email=NEW.assignment_id
          AND u.active=1 AND u.email NOT LIKE 'service:%'
      ))
      OR (NEW.assignment_kind='team' AND NOT EXISTS (
        SELECT 1 FROM crm_access_teams tm
        WHERE tm.tenant=NEW.tenant AND tm.id=NEW.assignment_id
          AND json_extract(tm.state,'$.active')=1
      ))
    ) THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_ASSIGNMENT_NOT_ACTIVE') END;
END;

CREATE TRIGGER crm_telegram_account_version_guard
BEFORE UPDATE ON crm_telegram_accounts BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.account_id IS NOT OLD.account_id
    OR NEW.owner_identity IS NOT OLD.owner_identity
    OR NEW.expected_telegram_user_id IS NOT OLD.expected_telegram_user_id
    OR NEW.mode IS NOT OLD.mode
    OR NEW.assignment_kind IS NOT OLD.assignment_kind OR NEW.assignment_id IS NOT OLD.assignment_id
    OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
    OR NEW.version<>OLD.version+1 OR NEW.session_generation<OLD.session_generation
    OR NEW.lease_generation<OLD.lease_generation
    OR NEW.updated_at<=OLD.updated_at
    THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_IMMUTABLE_FIELDS') END;

  -- A new generation fences the previous session before reauth or logout.
  SELECT CASE WHEN NEW.session_generation<>OLD.session_generation
    AND NOT (
      NEW.session_generation=OLD.session_generation+1
      AND (
        (OLD.status IN ('active','sync_gap','pending_identity_review')
          AND NEW.status IN ('reauth_required','revocation_pending'))
        OR (OLD.status='reauth_required' AND NEW.status='revocation_pending')
      )
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_GENERATION_TRANSITION_INVALID') END;
  SELECT CASE WHEN (
      (OLD.status IN ('active','sync_gap','pending_identity_review')
        AND NEW.status IN ('reauth_required','revocation_pending'))
      OR (OLD.status='reauth_required' AND NEW.status='revocation_pending')
    ) AND NEW.session_generation<>OLD.session_generation+1
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_GENERATION_NOT_FENCED') END;

  SELECT CASE WHEN OLD.telegram_user_id IS NOT NULL
      AND NEW.telegram_user_id IS NOT OLD.telegram_user_id
    THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_IDENTITY_IMMUTABLE') END;
  SELECT CASE WHEN OLD.telegram_user_id IS NULL AND NEW.telegram_user_id IS NOT NULL
      AND OLD.status<>'pending_qr'
    THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_IDENTITY_SET_OUTSIDE_QR') END;
  SELECT CASE WHEN OLD.telegram_user_id IS NULL AND NEW.telegram_user_id IS NOT NULL
      AND NEW.expected_telegram_user_id IS NOT NULL
      AND NEW.telegram_user_id IS NOT NEW.expected_telegram_user_id
    THEN RAISE(ABORT,'COMMUNICATIONS_EXPECTED_TELEGRAM_ID_MISMATCH') END;
  SELECT CASE WHEN (
      NEW.telegram_user_id IS NOT OLD.telegram_user_id
      OR NEW.session_ref IS NOT OLD.session_ref
      OR NEW.session_key_version IS NOT OLD.session_key_version
    ) AND NEW.updated_by<>'service:telegram-runtime'
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_MUTATION_REQUIRES_RUNTIME') END;
  SELECT CASE WHEN OLD.status<>NEW.status AND NEW.status IN (
      'pending_identity_review','sync_gap','reauth_required','revoked'
    ) AND NEW.updated_by<>'service:telegram-runtime'
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_STATE_REQUIRES_RUNTIME') END;
  SELECT CASE WHEN OLD.status IN ('pending_qr','sync_gap','reauth_required')
      AND NEW.status='active' AND NEW.updated_by<>'service:telegram-runtime'
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_ACTIVATION_REQUIRES_RUNTIME') END;

  -- Session reference and key version move together and only at lifecycle
  -- boundaries: QR completion, reauth cleanup/reconnect, or completed logout.
  SELECT CASE WHEN
      (NEW.session_ref IS NOT OLD.session_ref)
      <> (NEW.session_key_version IS NOT OLD.session_key_version)
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_REFERENCE_KEY_VERSION_MISMATCH') END;
  SELECT CASE WHEN NEW.session_ref IS NOT OLD.session_ref AND NOT (
      (OLD.status='pending_qr' AND NEW.status IN ('pending_identity_review','active')
        AND OLD.session_ref IS NULL AND NEW.session_ref IS NOT NULL)
      OR (OLD.status='reauth_required' AND NEW.status='reauth_required'
        AND OLD.session_ref IS NOT NULL AND NEW.session_ref IS NULL)
      OR (OLD.status='reauth_required' AND NEW.status='active'
        AND OLD.session_ref IS NULL AND NEW.session_ref IS NOT NULL)
      OR (OLD.status='revocation_pending' AND NEW.status='revoked'
        AND OLD.session_ref IS NOT NULL AND NEW.session_ref IS NULL)
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_SESSION_REFERENCE_TRANSITION_INVALID') END;

  -- Lifecycle changes do not acquire, renew or release the process lease.
  -- Lease operations are separate, service-authenticated, same-state updates.
  SELECT CASE WHEN OLD.status<>NEW.status AND (
      NEW.lease_owner IS NOT OLD.lease_owner
      OR NEW.lease_generation<>OLD.lease_generation
      OR NEW.lease_expires_at IS NOT OLD.lease_expires_at
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_LEASE_LIFECYCLE_CONFLICT') END;

  SELECT CASE WHEN NOT (
    (OLD.status='pending_qr' AND NEW.status IN ('pending_identity_review','active'))
    OR (OLD.status='pending_identity_review' AND NEW.status IN ('active','revocation_pending'))
    OR (OLD.status='active' AND NEW.status IN ('sync_gap','reauth_required','revocation_pending'))
    OR (OLD.status='sync_gap' AND NEW.status IN ('active','reauth_required','revocation_pending'))
    OR (OLD.status='reauth_required' AND NEW.status='active'
      AND OLD.session_ref IS NULL AND OLD.session_key_version IS NULL)
    OR (OLD.status='reauth_required' AND NEW.status='revocation_pending'
      AND OLD.session_ref IS NOT NULL AND OLD.session_key_version IS NOT NULL)
    OR (OLD.status='revocation_pending' AND NEW.status='revoked')
    OR (OLD.status='revoked' AND NEW.status='pending_qr')
    OR (
      OLD.status='reauth_required' AND NEW.status='reauth_required'
      AND OLD.session_ref IS NOT NULL AND NEW.session_ref IS NULL
      AND OLD.session_key_version IS NOT NULL AND NEW.session_key_version IS NULL
      AND NEW.telegram_user_id IS OLD.telegram_user_id
      AND NEW.session_generation=OLD.session_generation
      AND NEW.lease_owner IS OLD.lease_owner
      AND NEW.lease_generation=OLD.lease_generation
      AND NEW.lease_expires_at IS OLD.lease_expires_at
      AND NEW.updated_by='service:telegram-runtime'
    )
    OR (
      OLD.status=NEW.status
      AND NEW.session_ref IS OLD.session_ref
      AND NEW.session_key_version IS OLD.session_key_version
      AND NEW.telegram_user_id IS OLD.telegram_user_id
      AND NEW.session_generation=OLD.session_generation
      AND NEW.updated_by='service:telegram-runtime'
      AND (
        -- First lease acquisition.
        (OLD.lease_owner IS NULL AND NEW.lease_owner IS NOT NULL
          AND NEW.lease_expires_at>NEW.updated_at
          AND NEW.lease_generation=OLD.lease_generation+1
          AND NEW.status IN ('active','sync_gap'))
        -- Renewal by the current owner does not change the fencing generation.
        OR (OLD.lease_owner IS NOT NULL AND NEW.lease_owner IS OLD.lease_owner
          AND OLD.lease_expires_at IS NOT NULL
          AND NEW.lease_expires_at>OLD.lease_expires_at
          AND NEW.lease_expires_at>NEW.updated_at
          AND NEW.lease_generation=OLD.lease_generation
          AND NEW.status IN ('active','sync_gap'))
        -- Takeover is allowed only after the previous lease has expired.
        OR (OLD.lease_owner IS NOT NULL AND NEW.lease_owner IS NOT NULL
          AND NEW.lease_owner IS NOT OLD.lease_owner
          AND OLD.lease_expires_at IS NOT NULL
          AND OLD.lease_expires_at<=NEW.updated_at
          AND NEW.lease_expires_at>NEW.updated_at
          AND NEW.lease_generation=OLD.lease_generation+1
          AND NEW.status IN ('active','sync_gap'))
        -- Release preserves the fencing generation.
        OR (OLD.lease_owner IS NOT NULL AND NEW.lease_owner IS NULL
          AND NEW.lease_expires_at IS NULL
          AND NEW.lease_generation=OLD.lease_generation)
      )
    )
  ) THEN RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_TRANSITION_INVALID') END;
END;

CREATE TRIGGER crm_telegram_account_audit_insert
AFTER INSERT ON crm_telegram_accounts BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.account.create',
    NEW.account_id,datetime('now'),NEW.request_id,NEW.created_by);
END;

CREATE TRIGGER crm_telegram_account_audit_update
AFTER UPDATE ON crm_telegram_accounts
WHEN NEW.status IS NOT OLD.status
  OR NEW.session_ref IS NOT OLD.session_ref
  OR NEW.session_generation<>OLD.session_generation
  OR NEW.telegram_user_id IS NOT OLD.telegram_user_id
BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.account.update',
    NEW.account_id,datetime('now'),NEW.request_id,NEW.updated_by);
END;

-- Audit lease ownership changes (acquire/takeover/release), not periodic
-- renewals. This keeps diagnostics useful without flooding business audit.
CREATE TRIGGER crm_telegram_account_lease_audit
AFTER UPDATE ON crm_telegram_accounts
WHEN NEW.lease_owner IS NOT OLD.lease_owner
BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE
      WHEN OLD.lease_owner IS NULL THEN 'communications.telegram.account.lease.acquire'
      WHEN NEW.lease_owner IS NULL THEN 'communications.telegram.account.lease.release'
      ELSE 'communications.telegram.account.lease.takeover'
    END,
    NEW.account_id,datetime('now'),NEW.request_id,NEW.updated_by);
END;

CREATE TRIGGER crm_telegram_account_no_delete
BEFORE DELETE ON crm_telegram_accounts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_ACCOUNT_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_grant_subject_guard
BEFORE INSERT ON crm_telegram_account_grants BEGIN
  SELECT CASE WHEN NEW.status<>'active' OR NEW.version<>1
    THEN RAISE(ABORT,'COMMUNICATIONS_GRANT_INITIAL_STATE_INVALID') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id
      AND (a.mode='shared' OR (
        a.mode='personal'
        AND a.assignment_kind=NEW.subject_kind
        AND a.assignment_id=NEW.subject_id
      ))
  ) THEN RAISE(ABORT,'COMMUNICATIONS_GRANT_SUBJECT_INVALID') END;
  SELECT CASE WHEN (
      NEW.subject_kind='employee' AND NOT EXISTS (
        SELECT 1 FROM crm_users u
        WHERE u.tenant_id=NEW.tenant AND u.email=NEW.subject_id
          AND u.active=1 AND u.email NOT LIKE 'service:%'
      )
    ) OR (
      NEW.subject_kind='team' AND NOT EXISTS (
        SELECT 1 FROM crm_access_teams tm
        WHERE tm.tenant=NEW.tenant AND tm.id=NEW.subject_id
          AND json_extract(tm.state,'$.active')=1
      )
    ) THEN RAISE(ABORT,'COMMUNICATIONS_GRANT_SUBJECT_NOT_ACTIVE') END;
END;

CREATE TRIGGER crm_telegram_grant_version_guard
BEFORE UPDATE ON crm_telegram_account_grants BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.grant_id IS NOT OLD.grant_id
    OR NEW.account_id IS NOT OLD.account_id OR NEW.subject_kind IS NOT OLD.subject_kind
    OR NEW.subject_id IS NOT OLD.subject_id OR NEW.permission IS NOT OLD.permission
    OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
    OR NEW.version<>OLD.version+1 OR NEW.updated_at<=OLD.updated_at
    THEN RAISE(ABORT,'COMMUNICATIONS_GRANT_IMMUTABLE_FIELDS') END;
  SELECT CASE WHEN OLD.status='revoked' AND NEW.status<>'revoked'
    THEN RAISE(ABORT,'COMMUNICATIONS_GRANT_REVOCATION_IMMUTABLE') END;
END;

CREATE TRIGGER crm_telegram_grant_audit_insert
AFTER INSERT ON crm_telegram_account_grants BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.grant.create',
    NEW.grant_id,datetime('now'),NEW.request_id,NEW.created_by);
END;

CREATE TRIGGER crm_telegram_grant_audit_update
AFTER UPDATE ON crm_telegram_account_grants BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.grant.update',
    NEW.grant_id,datetime('now'),NEW.request_id,NEW.updated_by);
END;

CREATE TRIGGER crm_telegram_grant_no_delete
BEFORE DELETE ON crm_telegram_account_grants
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_GRANT_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_conversation_no_delete
BEFORE DELETE ON crm_telegram_conversations
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_CONVERSATION_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_message_update_guard
BEFORE UPDATE ON crm_telegram_messages BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.message_id IS NOT OLD.message_id
    OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.provider_message_id IS NOT OLD.provider_message_id
    OR NEW.sender_user_id IS NOT OLD.sender_user_id OR NEW.direction IS NOT OLD.direction
    OR NEW.origin IS NOT OLD.origin OR NEW.actor_identity IS NOT OLD.actor_identity
    OR NEW.actor_membership_version IS NOT OLD.actor_membership_version
    OR NEW.reply_permit_id IS NOT OLD.reply_permit_id
    OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.recorded_by IS NOT OLD.recorded_by
    OR NEW.request_id IS NOT OLD.request_id OR NEW.version<>OLD.version+1
    THEN RAISE(ABORT,'COMMUNICATIONS_MESSAGE_IMMUTABLE_FIELDS') END;
  SELECT CASE WHEN OLD.state='tombstoned'
      OR NEW.state NOT IN ('edited','tombstoned')
      OR NEW.updated_by IS NOT 'service:telegram-runtime'
      OR NEW.update_request_id IS NULL
      OR length(trim(NEW.update_request_id))=0
    THEN RAISE(ABORT,'COMMUNICATIONS_MESSAGE_EDIT_NOT_ALLOWED') END;
  SELECT CASE WHEN NEW.state='edited' AND (
      NEW.edited_at IS NULL
      OR NEW.edited_at<=COALESCE(OLD.edited_at,OLD.occurred_at)
      OR NEW.deleted_at IS NOT NULL
    ) THEN RAISE(ABORT,'COMMUNICATIONS_MESSAGE_EDIT_TIMESTAMP_INVALID') END;
  SELECT CASE WHEN NEW.state='tombstoned' AND (
      NEW.deleted_at IS NULL
      OR NEW.deleted_at<COALESCE(OLD.edited_at,OLD.occurred_at)
    ) THEN RAISE(ABORT,'COMMUNICATIONS_MESSAGE_DELETE_TIMESTAMP_INVALID') END;
END;

CREATE TRIGGER crm_telegram_message_no_delete
BEFORE DELETE ON crm_telegram_messages
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_MESSAGE_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_message_audit_insert
AFTER INSERT ON crm_telegram_messages BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE WHEN NEW.origin='crm_reply' THEN 'communications.telegram.message.sent'
         ELSE 'communications.telegram.message.received' END,
    NEW.message_id,datetime('now'),NEW.request_id,COALESCE(NEW.actor_identity,NEW.recorded_by));
END;

-- Establish the first support permit atomically with a genuine incoming
-- message. The message's immutable ID is also the permit ID, in its own
-- namespace. Later messages must not silently revive a revoked relationship.
-- Consent suppression and current CRM grants remain separate send gates.
CREATE TRIGGER crm_telegram_message_establish_reply_permit
AFTER INSERT ON crm_telegram_messages
WHEN NEW.direction='inbound' AND NEW.origin='telegram' AND NEW.state<>'tombstoned'
BEGIN
  INSERT INTO crm_telegram_reply_permits (
    tenant,permit_id,conversation_id,source_inbound_message_id,purpose,
    status,issued_at,version,issuer_kind,request_id
  )
  SELECT NEW.tenant,NEW.message_id,NEW.conversation_id,NEW.message_id,
    'customer_support','active',MAX(NEW.recorded_at,NEW.occurred_at),
    1,'inbound_message',NEW.request_id
  WHERE EXISTS (
    SELECT 1 FROM crm_telegram_conversations c
    JOIN crm_telegram_accounts a ON a.tenant=c.tenant AND a.account_id=c.account_id
    WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.conversation_id
      AND c.status='open' AND a.status IN ('active','sync_gap')
  ) AND NOT EXISTS (
    SELECT 1 FROM crm_telegram_reply_permits p
    WHERE p.tenant=NEW.tenant AND p.conversation_id=NEW.conversation_id
      AND p.purpose='customer_support'
  );
END;

CREATE TRIGGER crm_telegram_message_audit_update
AFTER UPDATE ON crm_telegram_messages BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,
    CASE WHEN NEW.state='tombstoned'
      THEN 'communications.telegram.message.tombstoned'
      ELSE 'communications.telegram.message.edited' END,
    NEW.message_id,datetime('now'),NEW.update_request_id,NEW.updated_by);
END;

-- The refusal is attached to the stable provider identity, not to an
-- account, username, CRM Party link or temporary ReplyPermit.
CREATE VIEW crm_telegram_suppressed_peers AS
  SELECT DISTINCT tenant,peer_user_id
  FROM crm_telegram_conversations WHERE status='suppressed';

CREATE TRIGGER crm_telegram_outbox_insert_guard
BEFORE INSERT ON crm_telegram_outbox BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM crm_telegram_conversations c
    JOIN crm_telegram_suppressed_peers p
      ON p.tenant=c.tenant AND p.peer_user_id=c.peer_user_id
    WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.conversation_id
  ) THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_PEER_SUPPRESSED') END;
  SELECT CASE WHEN NEW.state<>'queued' OR NEW.version<>1
      OR NEW.lease_generation<>0 OR NEW.lease_expires_at IS NOT NULL
      OR NEW.session_lease_owner IS NOT NULL OR NEW.session_lease_generation IS NOT NULL
      OR NEW.retry_after IS NOT NULL OR NEW.provider_message_id IS NOT NULL
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_INITIAL_STATE_INVALID') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_reply_permits p
    JOIN crm_telegram_messages m
      ON m.tenant=p.tenant AND m.message_id=p.source_inbound_message_id
    JOIN crm_telegram_conversations c
      ON c.tenant=p.tenant AND c.conversation_id=p.conversation_id
    JOIN crm_telegram_accounts a
      ON a.tenant=c.tenant AND a.account_id=c.account_id
    JOIN crm_telegram_account_grants g
      ON g.tenant=NEW.tenant AND g.grant_id=NEW.reply_grant_id
        AND g.account_id=NEW.account_id
    WHERE p.tenant=NEW.tenant AND p.permit_id=NEW.reply_permit_id
      AND p.conversation_id=NEW.conversation_id AND p.status='active'
      AND p.issued_at<=NEW.created_at
      AND m.conversation_id=p.conversation_id AND m.direction='inbound'
      AND m.origin='telegram'
      AND c.account_id=NEW.account_id AND c.status='open' AND a.status='active'
      AND a.session_generation=NEW.session_generation
      AND g.permission='reply' AND g.status='active'
      AND g.version=NEW.reply_grant_version
      AND (
        (g.subject_kind='employee' AND g.subject_id=NEW.actor_identity
          AND NEW.reply_team_version IS NULL
          AND NEW.actor_identity NOT LIKE 'service:%'
          AND EXISTS (
            SELECT 1 FROM crm_users u
            WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
              AND u.active=1 AND u.version=NEW.actor_membership_version
          ))
        OR (g.subject_kind='team' AND NEW.reply_team_version IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM crm_access_teams tm
            JOIN json_each(tm.state,'$.member_emails') m
            JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value
            WHERE tm.tenant=NEW.tenant AND tm.id=g.subject_id
              AND tm.version=NEW.reply_team_version
              AND json_extract(tm.state,'$.active')=1
              AND m.value=NEW.actor_identity
              AND u.active=1 AND u.version=NEW.actor_membership_version
              AND u.email NOT LIKE 'service:%'
          ))
      )
  ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_REPLY_PERMIT_INVALID') END;
END;

CREATE TRIGGER crm_telegram_outbox_update_guard
BEFORE UPDATE ON crm_telegram_outbox BEGIN
  SELECT CASE WHEN NEW.state IN ('claimed','sending') AND EXISTS (
    SELECT 1 FROM crm_telegram_conversations c
    JOIN crm_telegram_suppressed_peers p
      ON p.tenant=c.tenant AND p.peer_user_id=c.peer_user_id
    WHERE c.tenant=NEW.tenant AND c.conversation_id=NEW.conversation_id
  ) THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_PEER_SUPPRESSED') END;
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.outbox_id IS NOT OLD.outbox_id
    OR NEW.account_id IS NOT OLD.account_id OR NEW.conversation_id IS NOT OLD.conversation_id
    OR NEW.reply_permit_id IS NOT OLD.reply_permit_id
    OR NEW.reply_grant_id IS NOT OLD.reply_grant_id
    OR NEW.reply_grant_version IS NOT OLD.reply_grant_version
    OR NEW.reply_team_version IS NOT OLD.reply_team_version
    OR NEW.session_generation IS NOT OLD.session_generation
    OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.random_id IS NOT OLD.random_id
    OR NEW.payload_digest IS NOT OLD.payload_digest OR NEW.body_ciphertext IS NOT OLD.body_ciphertext
    OR NEW.body_nonce IS NOT OLD.body_nonce OR NEW.encryption_key_version IS NOT OLD.encryption_key_version
    OR NEW.actor_identity IS NOT OLD.actor_identity OR NEW.actor_membership_version IS NOT OLD.actor_membership_version
    OR NEW.created_at IS NOT OLD.created_at OR NEW.request_id IS NOT OLD.request_id
    OR NEW.lease_generation<OLD.lease_generation
    OR NEW.version<>OLD.version+1 OR NEW.updated_at<=OLD.updated_at
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_IMMUTABLE_FIELDS') END;

  SELECT CASE WHEN NEW.state='retry_scheduled' AND (
      NEW.error_code IS NOT 'flood_wait' OR NEW.retry_after<=NEW.updated_at
    ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_PROVIDER_RETRY_INVALID') END;

  SELECT CASE WHEN (NEW.state='retry_scheduled' AND NEW.retry_after IS NULL)
      OR (NEW.state<>'retry_scheduled' AND NEW.retry_after IS NOT NULL)
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_RETRY_TIME_INVALID') END;

  -- Each claim advances its own fencing generation exactly once.
  SELECT CASE WHEN NEW.state='claimed'
      AND (NEW.lease_generation<>OLD.lease_generation+1
        OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at<=NEW.updated_at)
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_CLAIM_LEASE_INVALID') END;
  SELECT CASE WHEN NEW.state<>'claimed' AND NEW.lease_generation<>OLD.lease_generation
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_LEASE_GENERATION_IMMUTABLE') END;

  -- A claimed item is bound to the exact account-session lease held by the
  -- adapter. A stale process cannot claim or start sending after takeover.
  SELECT CASE WHEN NEW.state IN ('claimed','sending') AND NOT EXISTS (
    SELECT 1 FROM crm_telegram_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id
      AND a.status='active'
      AND a.session_generation=NEW.session_generation
      AND a.lease_owner=NEW.session_lease_owner
      AND a.lease_generation=NEW.session_lease_generation
      AND a.lease_expires_at>NEW.updated_at
  ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_SESSION_LEASE_STALE') END;

  SELECT CASE WHEN NEW.state IN ('claimed','sending') AND NOT EXISTS (
    SELECT 1 FROM crm_telegram_account_grants g
    WHERE g.tenant=NEW.tenant AND g.grant_id=NEW.reply_grant_id
      AND g.account_id=NEW.account_id AND g.status='active'
      AND g.permission='reply' AND g.version=NEW.reply_grant_version
      AND (
        (g.subject_kind='employee' AND g.subject_id=NEW.actor_identity
          AND NEW.reply_team_version IS NULL
          AND NEW.actor_identity NOT LIKE 'service:%'
          AND EXISTS (
            SELECT 1 FROM crm_users u
            WHERE u.tenant_id=NEW.tenant AND u.email=NEW.actor_identity
              AND u.active=1 AND u.version=NEW.actor_membership_version
          ))
        OR (g.subject_kind='team' AND NEW.reply_team_version IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM crm_access_teams tm
            JOIN json_each(tm.state,'$.member_emails') m
            JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value
            WHERE tm.tenant=NEW.tenant AND tm.id=g.subject_id
              AND tm.version=NEW.reply_team_version
              AND json_extract(tm.state,'$.active')=1
              AND m.value=NEW.actor_identity
              AND u.active=1 AND u.version=NEW.actor_membership_version
              AND u.email NOT LIKE 'service:%'
          ))
      )
  ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_REPLY_GRANT_STALE') END;

  SELECT CASE WHEN NEW.state IN ('claimed','sending') AND NOT EXISTS (
    SELECT 1 FROM crm_telegram_reply_permits p
    JOIN crm_telegram_messages m
      ON m.tenant=p.tenant AND m.message_id=p.source_inbound_message_id
    JOIN crm_telegram_conversations c
      ON c.tenant=p.tenant AND c.conversation_id=p.conversation_id
    WHERE p.tenant=NEW.tenant AND p.permit_id=NEW.reply_permit_id
      AND p.conversation_id=NEW.conversation_id AND p.status='active'
      AND p.issued_at<=NEW.updated_at
      AND m.conversation_id=p.conversation_id AND m.direction='inbound'
      AND m.origin='telegram'
      AND c.account_id=NEW.account_id AND c.status='open'
  ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_REPLY_PERMIT_STALE') END;

  SELECT CASE WHEN NEW.state='claimed' AND (
      NEW.session_lease_owner IS NULL OR NEW.session_lease_generation IS NULL
      OR (OLD.state='claimed' AND
        (OLD.lease_expires_at IS NULL OR OLD.lease_expires_at>NEW.updated_at))
      OR (OLD.state='retry_scheduled' AND
        (OLD.retry_after IS NULL OR OLD.retry_after>NEW.updated_at))
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_NOT_CLAIMABLE') END;

  SELECT CASE WHEN NEW.state='sending' AND (
      NEW.lease_generation<>OLD.lease_generation
      OR NEW.lease_expires_at IS NOT OLD.lease_expires_at
      OR NEW.lease_expires_at IS NULL OR NEW.lease_expires_at<=NEW.updated_at
      OR NEW.session_lease_owner IS NOT OLD.session_lease_owner
      OR NEW.session_lease_generation IS NOT OLD.session_lease_generation
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_SEND_LEASE_INVALID') END;

  SELECT CASE WHEN NEW.state NOT IN ('claimed') AND (
      NEW.session_lease_owner IS NOT OLD.session_lease_owner
      OR NEW.session_lease_generation IS NOT OLD.session_lease_generation
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_SESSION_LEASE_IMMUTABLE') END;

  SELECT CASE WHEN NOT (
    (OLD.state='queued' AND NEW.state IN ('claimed','cancelled'))
    OR (OLD.state='claimed' AND NEW.state IN ('claimed','sending','cancelled')
        AND (NEW.state<>'claimed' OR NEW.lease_generation>OLD.lease_generation))
    OR (OLD.state='sending' AND NEW.state IN ('accepted_by_telegram','unknown','failed','retry_scheduled'))
    OR (OLD.state='retry_scheduled' AND NEW.state IN ('claimed','cancelled')
        AND (NEW.state<>'claimed' OR NEW.lease_generation>OLD.lease_generation))
    OR (OLD.state='unknown' AND NEW.state IN ('accepted_by_telegram','retry_scheduled','failed'))
  ) THEN RAISE(ABORT,'COMMUNICATIONS_OUTBOX_TRANSITION_INVALID') END;
END;

-- Cancel unsent intentions in the same commit as the refusal. A send
-- already started is not declared cancelled: its exact receipt may arrive.
CREATE TRIGGER crm_telegram_peer_suppression_cancel_unsent
AFTER UPDATE OF status ON crm_telegram_conversations
WHEN NEW.status='suppressed' AND OLD.status<>'suppressed'
BEGIN
  UPDATE crm_telegram_outbox SET state='cancelled',lease_expires_at=NULL,
    retry_after=NULL,error_code='peer_suppressed',version=version+1,
    updated_at=MAX(updated_at+1,NEW.updated_at)
  WHERE tenant=NEW.tenant AND state IN ('queued','claimed','retry_scheduled')
    AND conversation_id IN (
      SELECT conversation_id FROM crm_telegram_conversations
      WHERE tenant=NEW.tenant AND peer_user_id=NEW.peer_user_id
    );
END;

CREATE TRIGGER crm_telegram_outbox_no_delete
BEFORE DELETE ON crm_telegram_outbox
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_OUTBOX_HISTORY_IMMUTABLE'); END;

-- The tenant/operation key follows the existing CRM mutation receipt scope.
-- Receipt, immutable send intent and audit either all commit or all roll back.
CREATE TRIGGER crm_telegram_outbox_audit_insert
AFTER INSERT ON crm_telegram_outbox BEGIN
  INSERT INTO crm_telegram_mutation_receipts (
    tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,
    resource_version,original_request_id,created_at
  ) VALUES (
    NEW.tenant,'outbox.queue_reply',NEW.idempotency_key,NEW.payload_digest,'outbox',
    NEW.outbox_id,NEW.version,NEW.request_id,NEW.created_at
  );
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.outbox.create',
    NEW.outbox_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_telegram_outbox_audit_update
AFTER UPDATE ON crm_telegram_outbox BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.outbox.transition',
    NEW.outbox_id,datetime('now'),NEW.request_id,NEW.actor_identity);
END;

CREATE TRIGGER crm_telegram_reply_permit_insert_guard
BEFORE INSERT ON crm_telegram_reply_permits BEGIN
  SELECT CASE WHEN NEW.status<>'active' OR NEW.version<>1
      OR NEW.issuer_kind<>'inbound_message'
    THEN RAISE(ABORT,'COMMUNICATIONS_REPLY_PERMIT_INITIAL_STATE_INVALID') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_messages m
    JOIN crm_telegram_conversations c
      ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id
    WHERE m.tenant=NEW.tenant
      AND m.message_id=NEW.source_inbound_message_id
      AND m.conversation_id=NEW.conversation_id
      AND m.direction='inbound' AND m.origin='telegram'
      AND m.state<>'tombstoned' AND c.status='open'
      AND m.occurred_at<=NEW.issued_at
  ) THEN RAISE(ABORT,'COMMUNICATIONS_REPLY_PERMIT_SOURCE_INVALID') END;
END;

CREATE TRIGGER crm_telegram_reply_permit_update_guard
BEFORE UPDATE ON crm_telegram_reply_permits BEGIN
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.permit_id IS NOT OLD.permit_id
    OR NEW.conversation_id IS NOT OLD.conversation_id
    OR NEW.source_inbound_message_id IS NOT OLD.source_inbound_message_id
    OR NEW.purpose IS NOT OLD.purpose OR NEW.issued_at IS NOT OLD.issued_at
    OR NEW.issuer_kind IS NOT OLD.issuer_kind
    OR NEW.request_id IS NOT OLD.request_id OR NEW.version<>OLD.version+1
    OR NEW.status<>'revoked' OR OLD.status<>'active'
    THEN RAISE(ABORT,'COMMUNICATIONS_REPLY_PERMIT_IMMUTABLE_FIELDS') END;
END;

CREATE TRIGGER crm_telegram_reply_permit_audit_insert
AFTER INSERT ON crm_telegram_reply_permits BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.reply_permit.create',
    NEW.permit_id,datetime('now'),NEW.request_id,'system:communications-inbound');
END;

CREATE TRIGGER crm_telegram_reply_permit_audit_update
AFTER UPDATE ON crm_telegram_reply_permits BEGIN
  INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
  VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.reply_permit.update',
    NEW.permit_id,datetime('now'),NEW.request_id,'system:communications-inbound');
END;

CREATE TRIGGER crm_telegram_reply_permit_no_delete
BEFORE DELETE ON crm_telegram_reply_permits
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_REPLY_PERMIT_HISTORY_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_update_receipt_no_update
BEFORE UPDATE ON crm_telegram_update_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_UPDATE_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_update_receipt_no_delete
BEFORE DELETE ON crm_telegram_update_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_UPDATE_RECEIPT_IMMUTABLE'); END;

CREATE TRIGGER crm_telegram_update_receipt_generation_guard
BEFORE INSERT ON crm_telegram_update_receipts BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id
      AND a.session_generation=NEW.session_generation
      AND a.status IN ('active','sync_gap')
  ) THEN RAISE(ABORT,'COMMUNICATIONS_UPDATE_RECEIPT_GENERATION_STALE') END;
END;

CREATE TRIGGER crm_telegram_sync_state_insert_guard
BEFORE INSERT ON crm_telegram_sync_state BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id
      AND a.session_generation=NEW.session_generation
      AND a.status IN ('active','sync_gap')
  ) THEN RAISE(ABORT,'COMMUNICATIONS_SYNC_CURSOR_GENERATION_STALE') END;
END;

CREATE TRIGGER crm_telegram_sync_state_update_guard
BEFORE UPDATE ON crm_telegram_sync_state BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM crm_telegram_accounts a
    WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id
      AND a.session_generation=NEW.session_generation
      AND a.status IN ('active','sync_gap')
  ) THEN RAISE(ABORT,'COMMUNICATIONS_SYNC_CURSOR_GENERATION_STALE') END;
  SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.account_id IS NOT OLD.account_id
    OR NEW.session_generation IS NOT OLD.session_generation
    OR NEW.last_attempted_at<OLD.last_attempted_at
    OR NEW.pts<OLD.pts OR NEW.qts<OLD.qts OR NEW.date<OLD.date OR NEW.seq<OLD.seq
    OR (OLD.message_cursor_revision IS NOT NULL AND NEW.message_cursor_revision IS NULL)
    OR (OLD.message_cursor_revision IS NOT NULL AND NEW.message_cursor_revision IS NOT NULL AND (
      NEW.message_cursor_revision<OLD.message_cursor_revision OR
      (NEW.message_cursor_revision=OLD.message_cursor_revision AND NEW.message_cursor_peer_user_id<OLD.message_cursor_peer_user_id) OR
      (NEW.message_cursor_revision=OLD.message_cursor_revision AND NEW.message_cursor_peer_user_id=OLD.message_cursor_peer_user_id
       AND NEW.message_cursor_message_id<OLD.message_cursor_message_id)))
    OR NEW.version<>OLD.version+1 OR NEW.updated_at<=OLD.updated_at
    THEN RAISE(ABORT,'COMMUNICATIONS_SYNC_CURSOR_REGRESSION') END;
  SELECT CASE WHEN (NEW.pts<>OLD.pts OR NEW.qts<>OLD.qts
      OR NEW.date<>OLD.date OR NEW.seq<>OLD.seq)
    AND NOT EXISTS (
      SELECT 1 FROM crm_telegram_update_receipts r
      WHERE r.tenant=NEW.tenant AND r.account_id=NEW.account_id
        AND r.session_generation=NEW.session_generation
        AND r.cursor_pts=NEW.pts AND r.pts_count=NEW.pts-OLD.pts
        AND r.cursor_qts=NEW.qts AND r.cursor_date=NEW.date
        AND r.cursor_seq=NEW.seq AND r.processed_at<=NEW.updated_at
    )
    THEN RAISE(ABORT,'COMMUNICATIONS_SYNC_CURSOR_NOT_DURABLY_ACKNOWLEDGED') END;
END;

CREATE TRIGGER crm_telegram_sync_state_no_delete
BEFORE DELETE ON crm_telegram_sync_state
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_SYNC_CURSOR_HISTORY_IMMUTABLE'); END;

-- Telegram Activities are immutable source references, not copied message bodies.
CREATE UNIQUE INDEX crm_activity_telegram_message_unique ON crm_activity_interactions(
  tenant,json_extract(state,'$.telegram_source.message_id')
) WHERE json_extract(state,'$.kind')='telegram';

CREATE TRIGGER crm_activity_telegram_source_guard
BEFORE INSERT ON crm_activity_interactions
WHEN json_extract(NEW.state,'$.kind')='telegram' OR json_extract(NEW.state,'$.telegram_source') IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT (
    json_extract(NEW.state,'$.kind')='telegram' AND NEW.deal_id IS NULL
    AND EXISTS (SELECT 1 FROM crm_telegram_messages m
      JOIN crm_telegram_conversations c ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id
      LEFT JOIN crm_telegram_outbox receipt ON receipt.tenant=m.tenant AND receipt.account_id=c.account_id
        AND receipt.conversation_id=m.conversation_id AND receipt.provider_message_id=m.provider_message_id
        AND receipt.state='accepted_by_telegram' AND m.direction='outbound'
      JOIN crm_account_records client ON client.tenant=c.tenant AND client.primary_party=c.party_id
      WHERE m.tenant=NEW.tenant AND client.id=NEW.account_id
      AND m.message_id=json_extract(NEW.state,'$.telegram_source.message_id')
      AND c.conversation_id=json_extract(NEW.state,'$.telegram_source.conversation_id')
      AND m.sender_user_id=json_extract(NEW.state,'$.telegram_source.provider_sender_id')
      AND m.occurred_at=json_extract(NEW.state,'$.occurred_at_nanos')
      AND m.recorded_at=json_extract(NEW.state,'$.recorded_at_nanos')
      AND m.state<>'tombstoned'
      AND ((m.direction='inbound' AND json_extract(NEW.state,'$.telegram_source.inbound')=1
            AND NEW.actor='telegram:'||CAST(m.sender_user_id AS TEXT)
            AND json_extract(NEW.state,'$.text')='Telegram: inbound message')
        OR (m.direction='outbound' AND (m.origin='crm_reply' OR receipt.outbox_id IS NOT NULL)
            AND json_extract(NEW.state,'$.telegram_source.inbound')=0
            AND NEW.actor=COALESCE(receipt.actor_identity,m.actor_identity)
            AND json_extract(NEW.state,'$.text')='Telegram: accepted CRM reply'))
      AND NEW.actor=json_extract(NEW.state,'$.author'))
  ) THEN RAISE(ABORT,'ACTIVITIES_TELEGRAM_SOURCE_INVALID') END;
END;

-- Reuse the original account READ semantics at every resource boundary.
-- A reader is an active human with an effective employee/team grant.
CREATE VIEW crm_telegram_account_readers AS
 SELECT DISTINCT a.tenant,a.account_id,u.email AS identity
 FROM crm_telegram_accounts a
 JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.active=1
 WHERE a.status IN ('active','sync_gap') AND u.email NOT LIKE 'service:%'
 AND g.status='active'
 AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
 AND ((g.subject_kind='employee' AND g.subject_id=u.email)
 OR (g.subject_kind='team' AND EXISTS (
   SELECT 1 FROM crm_access_teams tm JOIN json_each(tm.state,'$.member_emails') m
   WHERE tm.tenant=a.tenant AND tm.id=g.subject_id
     AND json_extract(tm.state,'$.active')=1 AND m.value=u.email)));

CREATE VIEW crm_activity_telegram_interaction_readers AS
 SELECT DISTINCT i.tenant,i.id AS interaction_id,r.identity
 FROM crm_activity_interactions i
 JOIN crm_telegram_messages m ON m.tenant=i.tenant
   AND m.message_id=json_extract(i.state,'$.telegram_source.message_id')
 JOIN crm_telegram_conversations c ON c.tenant=m.tenant
   AND c.conversation_id=m.conversation_id
   AND c.conversation_id=json_extract(i.state,'$.telegram_source.conversation_id')
 JOIN crm_account_records client ON client.tenant=c.tenant
   AND client.id=i.account_id AND client.primary_party=c.party_id
 JOIN crm_telegram_account_readers r ON r.tenant=c.tenant AND r.account_id=c.account_id
 WHERE json_extract(i.state,'$.kind')='telegram';

-- All Interaction kinds emit the existing Activities event. The normal
-- automation owner inherits the source's effective access, not a new policy.
-- Keep the existing 0038 event trigger unchanged.
CREATE TRIGGER crm_activity_automation_source_access_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN NEW.source_type='interaction_created' AND EXISTS (
 SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=NEW.tenant
   AND i.id=NEW.source_id AND json_extract(i.state,'$.kind')='telegram'
)
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_activity_telegram_interaction_readers r
    WHERE r.tenant=NEW.tenant AND r.interaction_id=NEW.source_id
      AND r.identity=NEW.requested_by
 ) THEN RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED') END;
END;

CREATE TRIGGER crm_activity_automation_attempt_source_access_guard
BEFORE UPDATE OF lease_request_id ON crm_activity_automation_runs
WHEN NEW.lease_request_id IS NOT OLD.lease_request_id
 AND NEW.lease_request_id IS NOT NULL AND NEW.source_type='interaction_created'
 AND EXISTS (SELECT 1 FROM crm_activity_interactions i WHERE i.tenant=NEW.tenant
   AND i.id=NEW.source_id AND json_extract(i.state,'$.kind')='telegram')
BEGIN
 SELECT CASE WHEN NOT EXISTS (
   SELECT 1 FROM crm_activity_telegram_interaction_readers r
    WHERE r.tenant=NEW.tenant AND r.interaction_id=NEW.source_id
      AND r.identity=NEW.lease_actor
 ) THEN RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED') END;
END;

CREATE TRIGGER crm_activity_task_automation_source_access_guard
BEFORE INSERT ON crm_activity_task_records
WHEN EXISTS (
 SELECT 1 FROM crm_activity_automation_runs run
 JOIN crm_activity_interactions i ON i.tenant=run.tenant AND i.id=run.source_id
 WHERE run.tenant=NEW.tenant AND run.task_id=NEW.id AND run.source_type='interaction_created'
 AND json_extract(i.state,'$.kind')='telegram'
 AND NOT EXISTS (SELECT 1 FROM crm_activity_telegram_interaction_readers r
   WHERE r.tenant=run.tenant AND r.interaction_id=run.source_id AND r.identity=NEW.actor)
)
BEGIN SELECT RAISE(ABORT,'ACTIVITIES_SOURCE_ACCESS_DENIED'); END;
