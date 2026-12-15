-- Original Account owner state now includes typed custom fields. Erasure must
-- remove them from historical replay receipts in the same approved operation.
DROP TRIGGER crm_account_privacy_minimized_guard;
DROP TRIGGER crm_privacy_account_minimization_apply;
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
   AND json_type(NEW.state,'$.fields') IS NULL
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
 UPDATE crm_account_receipts SET state=json_remove(
  json_set(state,'$.name',json_extract(json_extract(NEW.state,'$.state'),'$.name')),'$.fields')
 WHERE tenant=NEW.tenant AND json_extract(state,'$.account_id')=NEW.account_id
  AND key<>json_extract(NEW.state,'$.idem_key');
END;
