-- Preserve the published Rust TaskActionNode wire shape: None is JSON null
-- for priority and due_after_seconds. Other task-only values remain forbidden.
-- Keep the existing owner, tenant, exact revision and approval guards unchanged.

DROP TRIGGER crm_activity_automation_project_template_rule_insert;
CREATE TRIGGER crm_activity_automation_project_template_rule_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PROJECT_TEMPLATE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'apply_project_template' AND json_type(n.value,'$.apply_project_template') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='apply_project_template' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_type(n.value,'$.apply_project_template') IS NOT 'object'
 OR json_extract(n.value,'$.apply_project_template.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.apply_project_template.project_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.project_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.template_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_version') IS NOT 'integer'
 OR json_extract(n.value,'$.apply_project_template.template_version')<1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

DROP TRIGGER crm_activity_automation_project_template_rule_update;
CREATE TRIGGER crm_activity_automation_project_template_rule_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_PROJECT_TEMPLATE_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'apply_project_template' AND json_type(n.value,'$.apply_project_template') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='apply_project_template' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR json_type(n.value,'$.apply_project_template') IS NOT 'object'
 OR json_extract(n.value,'$.apply_project_template.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.apply_project_template.project_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.project_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.apply_project_template.template_id')))=0
 OR json_type(n.value,'$.apply_project_template.template_version') IS NOT 'integer'
 OR json_extract(n.value,'$.apply_project_template.template_version')<1
 OR COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0)));
END;

DROP TRIGGER crm_activity_automation_quote_rule_insert;
CREATE TRIGGER crm_activity_automation_quote_rule_insert
BEFORE INSERT ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'approve_quote' AND json_type(n.value,'$.approve_quote') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='approve_quote' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR NEW.omit_primary_task<>1 OR NEW.approval_mode<>'none'
 OR json_array_length(NEW.draft_actions_json)<>1
 OR json_type(n.value,'$.approve_quote') IS NOT 'object'
 OR json_extract(n.value,'$.approve_quote.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.approve_quote.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.approve_quote.quote_id')))=0
 OR json_type(n.value,'$.approve_quote.quote_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.approve_quote.quote_revision')<1
 OR json_type(n.value,'$.approve_quote.quote_version') IS NOT 'integer'
 OR json_extract(n.value,'$.approve_quote.quote_version')<json_extract(n.value,'$.approve_quote.quote_revision')
 OR json_extract(n.value,'$.approve_quote.quote_version')>=9223372036854775807
 OR json_type(n.value,'$.approval_policy') IS NOT 'object'
 OR COALESCE(json_extract(n.value,'$.approval_policy.mode'),'none') NOT IN ('single','serial','parallel'))));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='approve_quote' AND (
 COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_TARGET_STALE') WHERE NEW.enabled=1 AND EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE json_extract(n.value,'$.kind')='approve_quote' AND NOT EXISTS(
 SELECT 1 FROM crm_sales_quote_heads q
 JOIN crm_sales_deal_records d ON d.tenant=q.tenant AND d.id=q.deal_id
 WHERE q.tenant=NEW.tenant AND q.quote_id=json_extract(n.value,'$.approve_quote.quote_id')
 AND q.revision=json_extract(n.value,'$.approve_quote.quote_revision')
 AND q.version=json_extract(n.value,'$.approve_quote.quote_version')
 AND q.status='submitted' AND d.account_id=NEW.schedule_account_id
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.first_approver'),'')
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.second_approver'),'')
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.escalation_approver'),'')
 ));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_ALREADY_CONFIGURED') WHERE NEW.enabled=1 AND EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 JOIN crm_sales_quote_active_review_policy p ON p.tenant=NEW.tenant AND p.rule_id<>NEW.id
 AND p.quote_id=json_extract(n.value,'$.approve_quote.quote_id')
 AND p.quote_version=json_extract(n.value,'$.approve_quote.quote_version')
 WHERE json_extract(n.value,'$.kind')='approve_quote');
END;

DROP TRIGGER crm_activity_automation_quote_rule_update;
CREATE TRIGGER crm_activity_automation_quote_rule_update
BEFORE UPDATE ON crm_activity_automation_rules
WHEN NEW.draft_actions_json<>''
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE
 (COALESCE(json_extract(n.value,'$.kind'),'create_task')<>'approve_quote' AND json_type(n.value,'$.approve_quote') IS NOT NULL)
 OR (json_extract(n.value,'$.kind')='approve_quote' AND (
 NEW.trigger_kind<>'deal_created' OR NEW.schedule_start_millis<=0
 OR NEW.schedule_interval_seconds<>0 OR NEW.schedule_calendar_frequency<>0
 OR NEW.omit_primary_task<>1 OR NEW.approval_mode<>'none'
 OR json_array_length(NEW.draft_actions_json)<>1
 OR json_type(n.value,'$.approve_quote') IS NOT 'object'
 OR json_extract(n.value,'$.approve_quote.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.approve_quote.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.approve_quote.quote_id')))=0
 OR json_type(n.value,'$.approve_quote.quote_revision') IS NOT 'integer'
 OR json_extract(n.value,'$.approve_quote.quote_revision')<1
 OR json_type(n.value,'$.approve_quote.quote_version') IS NOT 'integer'
 OR json_extract(n.value,'$.approve_quote.quote_version')<json_extract(n.value,'$.approve_quote.quote_revision')
 OR json_extract(n.value,'$.approve_quote.quote_version')>=9223372036854775807
 OR json_type(n.value,'$.approval_policy') IS NOT 'object'
 OR COALESCE(json_extract(n.value,'$.approval_policy.mode'),'none') NOT IN ('single','serial','parallel'))));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_DEFINITION_INVALID') WHERE EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n WHERE json_extract(n.value,'$.kind')='approve_quote' AND (
 COALESCE(json_extract(n.value,'$.subject'),'')<>''
 OR COALESCE(json_extract(n.value,'$.target_action_key'),'')<>''
 OR json_type(n.value,'$.existing_task') IS NOT NULL
 OR json_type(n.value,'$.description_patch') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.clear_due'),0)<>0
 OR json_extract(n.value,'$.priority') IS NOT NULL
 OR json_extract(n.value,'$.due_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.reminder_after_seconds') IS NOT NULL
 OR json_type(n.value,'$.assignee_email') IS NOT NULL
 OR json_type(n.value,'$.owner_team_id') IS NOT NULL
 OR COALESCE(json_extract(n.value,'$.wait_for_completion'),0)<>0
 OR COALESCE(json_extract(n.value,'$.completion_join_any'),0)<>0));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_TARGET_STALE') WHERE NEW.enabled=1 AND EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 WHERE json_extract(n.value,'$.kind')='approve_quote' AND NOT EXISTS(
 SELECT 1 FROM crm_sales_quote_heads q
 JOIN crm_sales_deal_records d ON d.tenant=q.tenant AND d.id=q.deal_id
 WHERE q.tenant=NEW.tenant AND q.quote_id=json_extract(n.value,'$.approve_quote.quote_id')
 AND q.revision=json_extract(n.value,'$.approve_quote.quote_revision')
 AND q.version=json_extract(n.value,'$.approve_quote.quote_version')
 AND q.status='submitted' AND d.account_id=NEW.schedule_account_id
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.first_approver'),'')
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.second_approver'),'')
 AND q.author<>COALESCE(json_extract(n.value,'$.approval_policy.escalation_approver'),'')
 ));
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_ALREADY_CONFIGURED') WHERE NEW.enabled=1 AND EXISTS(
 SELECT 1 FROM json_each(NEW.draft_actions_json) n
 JOIN crm_sales_quote_active_review_policy p ON p.tenant=NEW.tenant AND p.rule_id<>NEW.id
 AND p.quote_id=json_extract(n.value,'$.approve_quote.quote_id')
 AND p.quote_version=json_extract(n.value,'$.approve_quote.quote_version')
 WHERE json_extract(n.value,'$.kind')='approve_quote');
END;
