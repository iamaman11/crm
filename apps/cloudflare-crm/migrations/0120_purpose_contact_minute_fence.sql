-- Match the existing Rust preference evaluator's UTC-minute fence.
-- Keep exact consent/contact expiry flags and the rolling 24-hour count.
-- No table, trigger, receipt or business row is changed.
DROP VIEW crm_purpose_contact_policy;
CREATE VIEW crm_purpose_contact_policy AS
 SELECT i.tenant,i.id,json_array(
  (SELECT CAST(version AS TEXT) FROM crm_party_records WHERE tenant=i.tenant AND id=i.party_id),
  (SELECT CAST(version AS TEXT) FROM crm_account_records WHERE tenant=i.tenant AND id=i.account_id),
  (SELECT json_array(CAST(version AS TEXT),
    json_extract(state,'$.valid_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.valid_until_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))
   FROM crm_contact_point_records WHERE tenant=i.tenant AND id=i.contact_point_id AND party_id=i.party_id),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT),
    json_extract(state,'$.effective_from_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.expires_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000),
    json_extract(state,'$.withdrawn_at_unix_nanos')<=(CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000))) FROM
    (SELECT id,version,state FROM crm_consent_records WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT json_group_array(json_array(id,CAST(version AS TEXT))) FROM
    (SELECT id,version FROM crm_privacy_communication_restrictions WHERE tenant=i.tenant AND party_id=i.party_id ORDER BY id)),
  (SELECT CAST(version AS TEXT) FROM crm_contact_preferences WHERE tenant=i.tenant AND party_id=i.party_id AND channel='email'),
  (SELECT COUNT(*) FROM crm_purpose_contact_effects WHERE tenant=i.tenant AND party_id=i.party_id
   AND started_at>unixepoch('now')-86400 AND started_at<=unixepoch('now')),
  (unixepoch('now') / 60),
  (SELECT e.version FROM crm_sales_cadence_enrollments e WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id),
  (SELECT s.allowed FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),
  (SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),
  CASE WHEN i.id LIKE 'automation-%' THEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents a
 JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq
 JOIN crm_activity_automation_rule_authority v ON v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.rule_version
 JOIN crm_activity_automation_execution_version e ON e.tenant=r.tenant AND e.rule_id=r.rule_id AND e.version=r.rule_version
 WHERE a.tenant=i.tenant AND a.effect_key=i.id AND a.action_kind='queue_purpose_contact'
 AND r.status='committed' AND r.cancel_request_id IS NULL AND r.source_stale=0) ELSE NULL END
 ) AS revision,
 EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.publisher_identity
  AND u.active=1 AND u.role='admin' AND u.version=i.publisher_version AND u.email NOT LIKE 'service:%')
 AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=i.tenant AND u.email=i.assignee_identity
  AND u.active=1 AND u.role IN ('admin','viewer') AND u.version=i.assignee_version AND u.email NOT LIKE 'service:%')
 AND (i.id NOT LIKE 'automation-%' OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents a
 JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq
 JOIN crm_activity_automation_rule_authority v ON v.tenant=r.tenant AND v.rule_id=r.rule_id AND v.version=r.rule_version
 JOIN crm_activity_automation_execution_version e ON e.tenant=r.tenant AND e.rule_id=r.rule_id AND e.version=r.rule_version
 WHERE a.tenant=i.tenant AND a.effect_key=i.id AND a.action_kind='queue_purpose_contact'
 AND r.status='committed' AND r.cancel_request_id IS NULL AND r.source_stale=0))
 AND (i.cadence_enrollment_id IS NULL OR EXISTS(SELECT 1 FROM crm_sales_cadence_enrollments e JOIN crm_sales_cadence_safety s ON s.tenant=e.tenant AND s.id=e.id
  WHERE e.tenant=i.tenant AND e.id=i.cadence_enrollment_id AND e.operation_key=i.id AND e.status IN ('claimed','unknown') AND s.allowed=1)) AS authority,
 COALESCE((SELECT s.campaign_gate FROM crm_sales_cadence_safety s WHERE s.tenant=i.tenant AND s.id=i.cadence_enrollment_id),'active') AS campaign_gate
 FROM crm_purpose_contact_intents i;
