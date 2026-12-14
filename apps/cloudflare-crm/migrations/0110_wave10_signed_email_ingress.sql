-- P378: explicit signed Email ingress on the original mailbox owner.
ALTER TABLE crm_email_accounts ADD COLUMN ingress_adapter_identity TEXT;
ALTER TABLE crm_email_observations ADD COLUMN ingress_actor_identity TEXT;
ALTER TABLE crm_email_observations ADD COLUMN ingress_key TEXT;
ALTER TABLE crm_email_observations ADD COLUMN ingress_digest TEXT;
ALTER TABLE crm_email_observations ADD COLUMN ingress_request_id TEXT;

CREATE TRIGGER crm_email_ingress_account_guard BEFORE INSERT ON crm_email_accounts
WHEN NEW.ingress_adapter_identity IS NOT NULL AND NOT EXISTS(
 SELECT 1 FROM crm_users u WHERE u.tenant_id=NEW.tenant AND u.email=NEW.ingress_adapter_identity
 AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_INGRESS_ADAPTER_INVALID'); END;

CREATE UNIQUE INDEX crm_email_ingress_key ON crm_email_observations(tenant,ingress_key)
 WHERE ingress_key IS NOT NULL;
CREATE TRIGGER crm_email_ingress_observation_guard BEFORE INSERT ON crm_email_observations
WHEN NEW.ingress_key IS NOT NULL OR NEW.ingress_actor_identity IS NOT NULL
 OR NEW.ingress_digest IS NOT NULL OR NEW.ingress_request_id IS NOT NULL
BEGIN
 SELECT CASE WHEN NEW.direction<>'inbound' OR NEW.ingress_key IS NULL
 OR length(NEW.ingress_key) NOT BETWEEN 8 AND 120 OR NEW.ingress_digest IS NULL
 OR length(NEW.ingress_digest)<>64 OR NEW.ingress_digest GLOB '*[^0-9a-f]*'
 OR NEW.ingress_request_id IS NULL OR length(NEW.ingress_request_id)=0
 OR NOT EXISTS(SELECT 1 FROM crm_email_accounts a JOIN crm_users u ON u.tenant_id=a.tenant
 AND u.email=a.ingress_adapter_identity AND u.active=1 AND u.role='admin'
 WHERE a.tenant=NEW.tenant AND a.account_id=NEW.account_id AND u.email=NEW.ingress_actor_identity)
 OR EXISTS(SELECT 1 FROM crm_email_all_mutation_receipts r WHERE r.tenant=NEW.tenant AND r.idempotency_key=NEW.ingress_key)
 THEN RAISE(ABORT,'COMMUNICATIONS_EMAIL_INGRESS_FENCE') END;
END;

-- The original immutable observation is its own receipt, as with draft revisions.
-- No additional receipt table, shadow observation, or transport is introduced.
DROP VIEW crm_email_all_mutation_receipts;
CREATE VIEW crm_email_all_mutation_receipts AS
 SELECT tenant,idempotency_key,operation,account_id,resource_id,resource_version,actor_identity,payload_digest,original_request_id
 FROM crm_email_mutation_receipts
 UNION ALL
 SELECT tenant,idempotency_key,operation,account_id,draft_id,version,actor_identity,payload_digest,request_id
 FROM crm_email_draft_revisions
 UNION ALL
 SELECT tenant,ingress_key,'observation.ingest',account_id,message_key,1,ingress_actor_identity,ingress_digest,ingress_request_id
 FROM crm_email_observations WHERE ingress_key IS NOT NULL;

CREATE TRIGGER crm_email_receipt_ingress_key_guard BEFORE INSERT ON crm_email_mutation_receipts
WHEN EXISTS(SELECT 1 FROM crm_email_observations o WHERE o.tenant=NEW.tenant AND o.ingress_key=NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT'); END;
CREATE TRIGGER crm_email_revision_ingress_key_guard BEFORE INSERT ON crm_email_draft_revisions
WHEN EXISTS(SELECT 1 FROM crm_email_observations o WHERE o.tenant=NEW.tenant AND o.ingress_key=NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT,'COMMUNICATIONS_EMAIL_IDEMPOTENCY_CONFLICT'); END;

CREATE TRIGGER crm_email_ingress_audit AFTER INSERT ON crm_email_observations
WHEN NEW.ingress_key IS NOT NULL
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'communications.email.observation.ingest',
 NEW.message_key,datetime('now'),NEW.ingress_request_id,NEW.ingress_actor_identity);
END;
