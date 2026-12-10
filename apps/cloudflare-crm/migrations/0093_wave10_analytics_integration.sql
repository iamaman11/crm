-- Frozen bridge-only evidence for already-scanned open deals outside the
-- quota period/scope. Original source counts, formula and reports stay intact.
-- Historical reports are deliberately not backfilled.
CREATE TABLE crm_sales_performance_bridge_context (
 tenant TEXT NOT NULL,
 report_id TEXT NOT NULL,
 deal_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 PRIMARY KEY(tenant,report_id,deal_id),
 FOREIGN KEY(tenant,report_id) REFERENCES crm_sales_performance_reports(tenant,id) ON DELETE CASCADE,
 CHECK(json_extract(state,'$.deal_id')=deal_id),
 CHECK(json_extract(state,'$.disposition') IN ('outside_period','outside_scope'))
);
-- Bound current order economics cohort selection with original-owner indexes.
CREATE INDEX idx_crm_order_economics_period ON crm_order_records(tenant,created_at_unix_nanos,order_id);
CREATE INDEX idx_crm_order_economics_account_period ON crm_order_records(tenant,account_id,created_at_unix_nanos,order_id);
-- Source-owned contract lifecycle. Version zero preserves the frozen protocol.
CREATE TABLE crm_customer_data_sync_contract_events (
 tenant TEXT NOT NULL, source_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0), schema_version INTEGER NOT NULL CHECK(schema_version=1),
 state TEXT NOT NULL CHECK(state IN ('active','suspended')),
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
 actor TEXT NOT NULL, request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120), idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 PRIMARY KEY(tenant,source_id,revision), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,source_id) REFERENCES crm_party_import_sources(tenant,id)
);
CREATE TRIGGER crm_sync_contract_revision_guard BEFORE INSERT ON crm_customer_data_sync_contract_events BEGIN
 SELECT CASE WHEN NEW.revision<>COALESCE((SELECT MAX(revision) FROM crm_customer_data_sync_contract_events
 WHERE tenant=NEW.tenant AND source_id=NEW.source_id),0)+1
 OR NEW.state IS (SELECT state FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=NEW.source_id ORDER BY revision DESC LIMIT 1)
 OR EXISTS(SELECT 1 FROM crm_customer_data_sync_receipts WHERE tenant=NEW.tenant AND key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_CONTRACT_REVISION_CONFLICT') END;
END;
CREATE TRIGGER crm_sync_contract_audit AFTER INSERT ON crm_customer_data_sync_contract_events BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'customer_data.sync.contract.change',NEW.source_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sync_contract_no_update BEFORE UPDATE ON crm_customer_data_sync_contract_events
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
CREATE TRIGGER crm_sync_contract_no_delete BEFORE DELETE ON crm_customer_data_sync_contract_events
 BEGIN SELECT RAISE(ABORT,'CUSTOMER_DATA_SYNC_EVIDENCE_IMMUTABLE'); END;
ALTER TABLE crm_customer_data_sync_inbound ADD COLUMN contract_revision INTEGER NOT NULL DEFAULT 0 CHECK(contract_revision>=0);
ALTER TABLE crm_customer_data_sync_outbound ADD COLUMN contract_revision INTEGER NOT NULL DEFAULT 0 CHECK(contract_revision>=0);
CREATE TRIGGER crm_sync_inbound_contract_guard BEFORE INSERT ON crm_customer_data_sync_inbound BEGIN
 SELECT CASE WHEN NEW.contract_revision<>COALESCE((SELECT MAX(revision) FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=NEW.source_id),0)
 OR COALESCE((SELECT state FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=NEW.source_id ORDER BY revision DESC LIMIT 1),'active')<>'active'
 OR EXISTS(SELECT 1 FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_CONTRACT_AUTHORITY_CONFLICT') END;
END;
CREATE TRIGGER crm_sync_outbound_contract_guard BEFORE INSERT ON crm_customer_data_sync_outbound BEGIN
 SELECT CASE WHEN NEW.contract_revision<>COALESCE((SELECT MAX(revision) FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=NEW.source_id),0)
 OR COALESCE((SELECT state FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND source_id=NEW.source_id ORDER BY revision DESC LIMIT 1),'active')<>'active'
 OR EXISTS(SELECT 1 FROM crm_customer_data_sync_contract_events WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'CUSTOMER_DATA_SYNC_CONTRACT_AUTHORITY_CONFLICT') END;
END;
-- Frozen context is never editable after a successful report save.
CREATE TRIGGER crm_sales_bridge_context_no_update BEFORE UPDATE ON crm_sales_performance_bridge_context
 BEGIN SELECT RAISE(ABORT,'SALES_FORECAST_BRIDGE_CONTEXT_IMMUTABLE'); END;
-- One-way revocation of a named recipient; original report and evidence stay frozen.
CREATE TABLE crm_sales_performance_recipient_revocations (
 tenant TEXT NOT NULL, report_id TEXT NOT NULL, recipient_email TEXT NOT NULL,
 reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
 actor TEXT NOT NULL, request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 PRIMARY KEY(tenant,report_id,recipient_email), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,report_id) REFERENCES crm_sales_performance_reports(tenant,id)
);
CREATE TRIGGER crm_sales_report_revoke_guard BEFORE INSERT ON crm_sales_performance_recipient_revocations BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM crm_sales_performance_reports r WHERE r.tenant=NEW.tenant AND r.id=NEW.report_id AND (json_extract(r.state,'$.recipient_email')=NEW.recipient_email OR EXISTS(SELECT 1 FROM json_each(r.state,'$.recipients') x WHERE json_extract(x.value,'$.email')=NEW.recipient_email)))
 OR EXISTS(SELECT 1 FROM crm_sales_performance_reports r WHERE r.tenant=NEW.tenant AND r.idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'SALES_REPORT_RECIPIENT_REVOKE_CONFLICT') END;
END;
CREATE TRIGGER crm_sales_report_revoke_audit AFTER INSERT ON crm_sales_performance_recipient_revocations BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.performance_report.recipient.revoke',NEW.report_id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_report_revoke_no_update BEFORE UPDATE ON crm_sales_performance_recipient_revocations
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_RECIPIENT_REVOCATION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_report_revoke_no_delete BEFORE DELETE ON crm_sales_performance_recipient_revocations
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_RECIPIENT_REVOCATION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_report_save_revocation_key_guard BEFORE INSERT ON crm_sales_performance_reports BEGIN
 SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_sales_performance_recipient_revocations WHERE tenant=NEW.tenant AND idem_key=NEW.idem_key)
 THEN RAISE(ABORT,'SALES_REPORT_RECIPIENT_REVOKE_CONFLICT') END;
END;

-- One-time internal release of an existing immutable report reference.
-- A release is not email delivery, a new report capture, or a new access grant.
CREATE TABLE crm_sales_report_delivery_intents (
 tenant TEXT NOT NULL, id TEXT NOT NULL, report_id TEXT NOT NULL,
 recipient_email TEXT NOT NULL, member_version INTEGER NOT NULL CHECK(member_version>0),
 due_at INTEGER NOT NULL CHECK(due_at>0), actor TEXT NOT NULL, request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120), idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,idem_key),
 FOREIGN KEY(tenant,report_id) REFERENCES crm_sales_performance_reports(tenant,id)
);
CREATE INDEX idx_crm_sales_report_delivery_due ON crm_sales_report_delivery_intents(due_at,tenant,id);
CREATE INDEX idx_crm_sales_report_delivery_report ON crm_sales_report_delivery_intents(tenant,report_id,id);
CREATE TABLE crm_sales_report_delivery_outcomes (
 tenant TEXT NOT NULL, delivery_id TEXT NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('released','excluded')),
 processed_at INTEGER NOT NULL CHECK(processed_at>0),
 exclusion_reason TEXT NOT NULL CHECK(
  (outcome='released' AND exclusion_reason='none') OR
  (outcome='excluded' AND exclusion_reason IN ('revoked','membership_inactive','membership_changed','report_scope'))),
 PRIMARY KEY(tenant,delivery_id),
 FOREIGN KEY(tenant,delivery_id) REFERENCES crm_sales_report_delivery_intents(tenant,id)
);
CREATE TRIGGER crm_sales_report_delivery_outcome_guard BEFORE INSERT ON crm_sales_report_delivery_outcomes BEGIN
 SELECT CASE WHEN NEW.processed_at<(SELECT due_at FROM crm_sales_report_delivery_intents WHERE tenant=NEW.tenant AND id=NEW.delivery_id)
 THEN RAISE(ABORT,'SALES_REPORT_DELIVERY_NOT_DUE') END;
END;
CREATE TRIGGER crm_sales_report_delivery_intent_audit AFTER INSERT ON crm_sales_report_delivery_intents BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.report_delivery.schedule',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_report_delivery_outcome_audit AFTER INSERT ON crm_sales_report_delivery_outcomes BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 SELECT lower(hex(randomblob(16))),NEW.tenant,'sales.report_delivery.'||NEW.outcome,NEW.delivery_id,datetime('now'),i.request_id,'service:crm-report-delivery'
 FROM crm_sales_report_delivery_intents i WHERE i.tenant=NEW.tenant AND i.id=NEW.delivery_id;
END;
CREATE TRIGGER crm_sales_report_delivery_intent_no_update BEFORE UPDATE ON crm_sales_report_delivery_intents
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_DELIVERY_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_report_delivery_intent_no_delete BEFORE DELETE ON crm_sales_report_delivery_intents
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_DELIVERY_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_report_delivery_outcome_no_update BEFORE UPDATE ON crm_sales_report_delivery_outcomes
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_DELIVERY_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_report_delivery_outcome_no_delete BEFORE DELETE ON crm_sales_report_delivery_outcomes
 BEGIN SELECT RAISE(ABORT,'SALES_REPORT_DELIVERY_IMMUTABLE'); END;

-- Personal inbox keyset read: current actor is always part of the scope.
CREATE INDEX idx_crm_sales_report_delivery_inbox ON crm_sales_report_delivery_intents(tenant,recipient_email,id);

-- Immutable named report definitions: no cached business facts and no new grants.
CREATE TABLE crm_sales_business_report_definitions (
 tenant TEXT NOT NULL, id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(json_valid(state)),
 admin_only INTEGER NOT NULL CHECK(admin_only IN (0,1)),
 actor TEXT NOT NULL, request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL CHECK(length(idem_key) BETWEEN 8 AND 120),
 idem_digest TEXT NOT NULL CHECK(length(idem_digest)=64),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,idem_key),
 CHECK(json_extract(state,'$.id')=id),
 CHECK(json_extract(state,'$.admin_only')=admin_only)
);
CREATE TRIGGER crm_sales_business_report_definition_audit AFTER INSERT ON crm_sales_business_report_definitions BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'sales.business_report.definition.save',NEW.id,datetime('now'),NEW.request_id,NEW.actor);
END;
CREATE TRIGGER crm_sales_business_report_definition_no_update BEFORE UPDATE ON crm_sales_business_report_definitions
 BEGIN SELECT RAISE(ABORT,'BUSINESS_REPORT_DEFINITION_IMMUTABLE'); END;
CREATE TRIGGER crm_sales_business_report_definition_no_delete BEFORE DELETE ON crm_sales_business_report_definitions
 BEGIN SELECT RAISE(ABORT,'BUSINESS_REPORT_DEFINITION_IMMUTABLE'); END;

-- Sales read-side partner attribution scope; original events remain authoritative.
CREATE INDEX idx_crm_partner_performance_scope ON crm_sales_partner_registration_events(tenant,partner_account_id,version,registration_id);

-- One bounded tenant-local counter, shared by the two original sync journals.
-- The owner INSERT contains an atomic quota predicate; these AFTER triggers
-- account only actual committed rows and roll back with receipts/audit.
CREATE TABLE crm_customer_data_sync_quota (
 tenant TEXT PRIMARY KEY, minute INTEGER NOT NULL CHECK(minute>=0),
 used INTEGER NOT NULL CHECK(used BETWEEN 1 AND 120)
);
CREATE TRIGGER crm_sync_inbound_quota AFTER INSERT ON crm_customer_data_sync_inbound BEGIN
 INSERT INTO crm_customer_data_sync_quota(tenant,minute,used)
 VALUES(NEW.tenant,unixepoch()/60,1)
 ON CONFLICT(tenant) DO UPDATE SET used=CASE WHEN minute=excluded.minute THEN used+1 ELSE 1 END,minute=excluded.minute;
END;
CREATE TRIGGER crm_sync_outbound_quota AFTER INSERT ON crm_customer_data_sync_outbound BEGIN
 INSERT INTO crm_customer_data_sync_quota(tenant,minute,used)
 VALUES(NEW.tenant,unixepoch()/60,1)
 ON CONFLICT(tenant) DO UPDATE SET used=CASE WHEN minute=excluded.minute THEN used+1 ELSE 1 END,minute=excluded.minute;
END;
