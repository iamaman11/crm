-- P378: edit the original mailbox policy, preserving registration identity and receipts.
ALTER TABLE crm_email_accounts ADD COLUMN intake_actor_identity TEXT;
ALTER TABLE crm_email_accounts ADD COLUMN intake_request_id TEXT;
ALTER TABLE crm_email_accounts ADD COLUMN intake_idempotency_key TEXT;
ALTER TABLE crm_email_accounts ADD COLUMN intake_payload_digest TEXT;

-- Extend the closed receipt operation enum without retaining a second store.
CREATE TABLE crm_email_receipts_upgrade AS SELECT * FROM crm_email_mutation_receipts;
DROP TABLE crm_email_mutation_receipts;
CREATE TABLE crm_email_mutation_receipts (
  tenant TEXT NOT NULL REFERENCES crm_tenants(id),
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('account.create','grant.create','grant.revoke','draft.create','observation.read','account.configure_intake')),
  account_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  resource_version INTEGER NOT NULL CHECK(resource_version>0),
  actor_identity TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  original_request_id TEXT NOT NULL,
  PRIMARY KEY(tenant,idempotency_key),
  FOREIGN KEY(tenant,account_id) REFERENCES crm_email_accounts(tenant,account_id)
);
INSERT INTO crm_email_mutation_receipts SELECT * FROM crm_email_receipts_upgrade;
DROP TABLE crm_email_receipts_upgrade;
CREATE TRIGGER crm_email_receipt_no_update BEFORE UPDATE ON crm_email_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_email_receipt_no_delete BEFORE DELETE ON crm_email_mutation_receipts
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_RECEIPT_IMMUTABLE'); END;
CREATE TRIGGER crm_email_original_receipt_revision_key_guard BEFORE INSERT ON crm_email_mutation_receipts
WHEN EXISTS(SELECT 1 FROM crm_email_draft_revisions r WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_email_receipt_ingress_key_guard BEFORE INSERT ON crm_email_mutation_receipts
WHEN EXISTS(SELECT 1 FROM crm_email_observations o WHERE o.tenant=NEW.tenant AND o.ingress_key=NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT'); END;

DROP TRIGGER crm_email_account_no_update;
CREATE TRIGGER crm_email_account_intake_update_guard BEFORE UPDATE ON crm_email_accounts BEGIN
 SELECT CASE WHEN NEW.tenant IS NOT OLD.tenant OR NEW.account_id IS NOT OLD.account_id
 OR NEW.owner_identity IS NOT OLD.owner_identity OR NEW.address IS NOT OLD.address
 OR NEW.mode IS NOT OLD.mode OR NEW.version IS NOT OLD.version OR NEW.created_at IS NOT OLD.created_at
 OR NEW.actor_identity IS NOT OLD.actor_identity OR NEW.request_id IS NOT OLD.request_id
 OR NEW.idempotency_key IS NOT OLD.idempotency_key OR NEW.payload_digest IS NOT OLD.payload_digest
 OR NEW.intake_config_version<>OLD.intake_config_version+1
 OR (NEW.ingress_adapter_identity IS OLD.ingress_adapter_identity AND NEW.auto_case_queue_id IS OLD.auto_case_queue_id)
 OR NEW.intake_actor_identity IS NULL OR NEW.intake_actor_identity LIKE 'service:%'
 OR NEW.intake_request_id IS NULL OR length(NEW.intake_request_id)=0
 OR NEW.intake_idempotency_key IS NULL OR length(NEW.intake_idempotency_key) NOT BETWEEN 8 AND 120
 OR NEW.intake_payload_digest IS NULL OR length(NEW.intake_payload_digest)<>64
 OR NEW.intake_payload_digest GLOB '*[^0-9a-f]*'
 OR EXISTS(SELECT 1 FROM crm_email_all_mutation_receipts r WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.intake_idempotency_key)
 OR NOT EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.intake_actor_identity AND u.active=1 AND u.role='admin')
 OR (NEW.ingress_adapter_identity IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.ingress_adapter_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%'))
 OR (NEW.auto_case_queue_id IS NOT NULL AND (NEW.ingress_adapter_identity IS NULL OR NOT EXISTS(
 SELECT 1 FROM crm_support_queues q JOIN crm_access_teams t ON t.tenant=q.tenant AND t.id=q.team_id
 WHERE q.tenant=NEW.tenant AND q.id=NEW.auto_case_queue_id AND q.active=1 AND json_extract(t.state,'$.active')=1)))
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_INTAKE_CONFIG_FENCE') END;
END;

CREATE TRIGGER crm_email_account_intake_update_receipt AFTER UPDATE ON crm_email_accounts BEGIN
 INSERT INTO crm_email_mutation_receipts(tenant,idempotency_key,operation,account_id,resource_id,
 resource_version,actor_identity,payload_digest,original_request_id)
 VALUES(NEW.tenant,NEW.intake_idempotency_key,'account.configure_intake',NEW.account_id,NEW.account_id,
 NEW.intake_config_version,NEW.intake_actor_identity,NEW.intake_payload_digest,NEW.intake_request_id);
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.account.configure_intake',
 NEW.account_id,datetime('now'),NEW.intake_request_id,NEW.intake_actor_identity);
END;
