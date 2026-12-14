-- P378: the original Telegram account owns editable intake policy and its receipts.
ALTER TABLE crm_telegram_accounts ADD COLUMN intake_config_version INTEGER NOT NULL DEFAULT 1 CHECK(intake_config_version>0);
ALTER TABLE crm_telegram_accounts ADD COLUMN intake_configured_by TEXT;

-- Extend the closed operation enum, preserving every historical receipt verbatim.
-- The staging table exists only during this migration; no second receipt owner.
CREATE TABLE crm_telegram_receipts_upgrade AS SELECT * FROM crm_telegram_mutation_receipts;
DROP TABLE crm_telegram_mutation_receipts;
CREATE TABLE crm_telegram_mutation_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  operation TEXT NOT NULL CHECK(operation IN (
    'account.start_connection','account.confirm_connection','account.disconnect','account.configure_intake',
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
      'account.start_connection','account.confirm_connection','account.disconnect','account.configure_intake'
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
INSERT INTO crm_telegram_mutation_receipts SELECT * FROM crm_telegram_receipts_upgrade;
DROP TABLE crm_telegram_receipts_upgrade;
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

DROP TRIGGER crm_telegram_intake_config_immutable;
DROP TRIGGER crm_telegram_account_version_guard;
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
      OLD.status=NEW.status AND NEW.status NOT IN ('revocation_pending','revoked','disabled')
      AND NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
      AND NEW.intake_config_version=OLD.intake_config_version+1
      AND NEW.intake_configured_by=NEW.updated_by
      AND NEW.session_ref IS OLD.session_ref
      AND NEW.session_key_version IS OLD.session_key_version
      AND NEW.telegram_user_id IS OLD.telegram_user_id
      AND NEW.session_generation=OLD.session_generation
      AND NEW.lease_owner IS OLD.lease_owner
      AND NEW.lease_generation=OLD.lease_generation
      AND NEW.lease_expires_at IS OLD.lease_expires_at
    )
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

CREATE TRIGGER crm_telegram_intake_config_edit_guard BEFORE UPDATE ON crm_telegram_accounts
WHEN NEW.auto_case_queue_id IS NOT OLD.auto_case_queue_id
 OR NEW.intake_config_version<>OLD.intake_config_version
 OR NEW.intake_configured_by IS NOT OLD.intake_configured_by
BEGIN
 SELECT CASE WHEN NEW.auto_case_queue_id IS OLD.auto_case_queue_id
 OR NEW.intake_config_version<>OLD.intake_config_version+1
 OR NEW.intake_configured_by IS NOT NEW.updated_by
 OR NEW.status<>OLD.status OR NEW.status IN ('revocation_pending','revoked','disabled')
 OR NEW.session_ref IS NOT OLD.session_ref OR NEW.session_key_version IS NOT OLD.session_key_version
 OR NEW.telegram_user_id IS NOT OLD.telegram_user_id OR NEW.session_generation<>OLD.session_generation
 OR NEW.lease_owner IS NOT OLD.lease_owner OR NEW.lease_generation<>OLD.lease_generation
 OR NEW.lease_expires_at IS NOT OLD.lease_expires_at
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.updated_by
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
 OR (NEW.auto_case_queue_id IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1))
 THEN RAISE(ABORT,'COMMUNICATIONS_TELEGRAM_INTAKE_CONFIG_FENCE') END;
END;

CREATE TRIGGER crm_telegram_intake_config_edit_audit AFTER UPDATE ON crm_telegram_accounts
WHEN NEW.intake_config_version<>OLD.intake_config_version
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.telegram.account.configure_intake',
 NEW.account_id,datetime('now'),NEW.request_id,NEW.updated_by);
END;

-- The initial policy retains existing 0108 pins. Every actual edit changes the
-- immutable pin, so disabling/re-enabling or rerouting cannot revive old input.
DROP VIEW crm_telegram_intake_grant_authority;
DROP VIEW crm_telegram_intake_authority;
CREATE VIEW crm_telegram_intake_authority AS
 SELECT a.tenant,a.account_id,c.conversation_id,c.peer_user_id,c.party_id,c.contact_point_id,cp.version contact_version,a.session_generation,a.auto_case_queue_id queue_id,a.intake_config_version
 FROM crm_telegram_accounts a JOIN crm_telegram_conversations c ON c.tenant=a.tenant AND c.account_id=a.account_id
 JOIN crm_contact_point_records cp ON cp.tenant=c.tenant AND cp.id=c.contact_point_id AND cp.party_id=c.party_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=COALESCE(a.intake_configured_by,a.created_by) AND u.active=1 AND u.role='admin'
 JOIN crm_telegram_account_readers r ON r.tenant=a.tenant AND r.account_id=a.account_id AND r.identity=COALESCE(a.intake_configured_by,a.created_by)
 JOIN crm_support_queues q ON q.tenant=a.tenant AND q.id=a.auto_case_queue_id AND q.active=1
 JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id AND json_extract(t.state,'$.active')=1
 WHERE a.status IN ('active','sync_gap') AND c.status<>'suppressed'
 AND json_extract(cp.state,'$.kind')='messaging' AND json_extract(cp.state,'$.status')='active'
 AND json_extract(cp.state,'$.verification.state')='verified'
 AND json_extract(cp.state,'$.normalized_value')='telegram:'||CAST(c.peer_user_id AS TEXT)
 AND (json_extract(cp.state,'$.valid_from_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_from_unix_nanos') AS INTEGER)<=unixepoch('now')*1000000000)
 AND (json_extract(cp.state,'$.valid_until_unix_nanos') IS NULL OR CAST(json_extract(cp.state,'$.valid_until_unix_nanos') AS INTEGER)>unixepoch('now')*1000000000);
CREATE VIEW crm_telegram_intake_grant_authority AS
 SELECT x.*,CASE WHEN x.intake_config_version=1 THEN json_array(g.grant_id,g.version,u.version,tm.version)
 ELSE json_array(g.grant_id,g.version,u.version,tm.version,x.intake_config_version) END grant_pin
 FROM crm_telegram_intake_authority x
 JOIN crm_telegram_accounts a ON a.tenant=x.tenant AND a.account_id=x.account_id
 JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=COALESCE(a.intake_configured_by,a.created_by) AND u.active=1 AND u.role='admin'
 JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id AND g.status='active'
 LEFT JOIN crm_access_teams tm ON tm.tenant=g.tenant AND tm.id=g.subject_id AND g.subject_kind='team'
 WHERE (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id))
 AND ((g.subject_kind='employee' AND g.subject_id=u.email)
 OR (g.subject_kind='team' AND json_extract(tm.state,'$.active')=1 AND EXISTS(
 SELECT 1 FROM json_each(tm.state,'$.member_emails') m WHERE m.value=u.email)));
