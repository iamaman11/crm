-- Ordinary SQL must append evidence, never rewrite or delete committed audit.
-- This is a D1 schema invariant, not external WORM or protection from a
-- database administrator who can replace the schema or restore the database.
-- A future governed retention migration must address this invariant explicitly.
CREATE TRIGGER crm_audit_append_only_update
BEFORE UPDATE ON crm_audit BEGIN
  SELECT RAISE(ABORT,'CRM_AUDIT_APPEND_ONLY');
END;

CREATE TRIGGER crm_audit_append_only_delete
BEFORE DELETE ON crm_audit BEGIN
  SELECT RAISE(ABORT,'CRM_AUDIT_APPEND_ONLY');
END;

-- SQLite REPLACE can delete a conflicting row without firing DELETE triggers
-- when recursive_triggers is off. Fence both primary key and explicit rowid.
CREATE TRIGGER crm_audit_append_only_insert
BEFORE INSERT ON crm_audit WHEN EXISTS(
  SELECT 1 FROM crm_audit WHERE id=NEW.id OR rowid=NEW.rowid
) BEGIN
  SELECT RAISE(ABORT,'CRM_AUDIT_APPEND_ONLY');
END;
