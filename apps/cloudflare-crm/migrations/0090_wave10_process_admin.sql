-- Original Access owner: one tenant-scoped immutable sequence of presentation
-- publications. Version zero is built-in; each successful insert is its own receipt.
CREATE TABLE crm_access_workspace_versions (
 tenant TEXT NOT NULL REFERENCES crm_tenants(id),
 version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
 workspace_name TEXT NOT NULL CHECK(length(workspace_name) BETWEEN 1 AND 80 AND trim(workspace_name)=workspace_name),
 format_locale TEXT NOT NULL CHECK(format_locale IN ('ru-RU','en-GB','pl-PL')),
 home_section TEXT NOT NULL CHECK(home_section IN ('accounts','workday')),
 actor TEXT NOT NULL,
 request_id TEXT NOT NULL,
 idem_key TEXT NOT NULL,
 idem_digest TEXT NOT NULL,
 PRIMARY KEY(tenant,version),
 UNIQUE(tenant,idem_key)
);
CREATE TRIGGER crm_access_workspace_insert_guard BEFORE INSERT ON crm_access_workspace_versions
BEGIN
 SELECT CASE WHEN NEW.version<>COALESCE((SELECT MAX(version) FROM crm_access_workspace_versions WHERE tenant=NEW.tenant),0)+1
 OR NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=NEW.tenant AND email=NEW.actor AND active=1 AND role='admin')
 THEN RAISE(ABORT,'ACCESS_WORKSPACE_PUBLICATION_FENCE') END;
END;
CREATE TRIGGER crm_access_workspace_no_update BEFORE UPDATE ON crm_access_workspace_versions
BEGIN SELECT RAISE(ABORT,'ACCESS_WORKSPACE_VERSION_IMMUTABLE'); END;
CREATE TRIGGER crm_access_workspace_no_delete BEFORE DELETE ON crm_access_workspace_versions
BEGIN SELECT RAISE(ABORT,'ACCESS_WORKSPACE_VERSION_RETAINED'); END;
CREATE TRIGGER crm_access_workspace_audit AFTER INSERT ON crm_access_workspace_versions
BEGIN
 INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor)
 VALUES(lower(hex(randomblob(16))),NEW.tenant,'access.workspace.publish','workspace',datetime('now'),NEW.request_id,NEW.actor);
END;
