-- A one-off commercial action uses the existing immutable Automation graph,
-- decision gates, scheduler and original Sales receipt; no separate review store.
CREATE VIEW crm_sales_quote_active_review_policy AS
 SELECT r.tenant,r.id AS rule_id,r.version AS rule_version,
 json_extract(n.value,'$.approve_quote.quote_id') AS quote_id,
 json_extract(n.value,'$.approve_quote.quote_revision') AS quote_revision,
 json_extract(n.value,'$.approve_quote.quote_version') AS quote_version
 FROM crm_activity_automation_rules r
 JOIN json_each(NULLIF(r.draft_actions_json,'')) n
 WHERE r.enabled=1 AND json_extract(n.value,'$.kind')='approve_quote';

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
 OR json_type(n.value,'$.approve_quote') IS NOT 'object'
 OR json_extract(n.value,'$.approve_quote.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.approve_quote.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.approve_quote.quote_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='approve_quote'
 AND json_extract(d.value,'$.approve_quote.quote_id')=json_extract(n.value,'$.approve_quote.quote_id'))<>1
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
 OR json_type(n.value,'$.priority') IS NOT NULL
 OR json_type(n.value,'$.due_after_seconds') IS NOT NULL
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
 OR json_type(n.value,'$.approve_quote') IS NOT 'object'
 OR json_extract(n.value,'$.approve_quote.account_id') IS NOT NEW.schedule_account_id
 OR json_type(n.value,'$.approve_quote.quote_id') IS NOT 'text'
 OR length(trim(json_extract(n.value,'$.approve_quote.quote_id')))=0
 OR (SELECT COUNT(*) FROM json_each(NEW.draft_actions_json) d
 WHERE json_extract(d.value,'$.kind')='approve_quote'
 AND json_extract(d.value,'$.approve_quote.quote_id')=json_extract(n.value,'$.approve_quote.quote_id'))<>1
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
 OR json_type(n.value,'$.priority') IS NOT NULL
 OR json_type(n.value,'$.due_after_seconds') IS NOT NULL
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

-- The run freezes the exact original target; it may never rebase to a new quote.
CREATE TRIGGER crm_activity_automation_quote_claim_guard
BEFORE INSERT ON crm_activity_automation_runs
WHEN json_array_length(NEW.graph_task_intents_json)>0
BEGIN
 SELECT RAISE(ABORT,'AUTOMATION_QUOTE_CLAIM_INVALID') WHERE EXISTS(
 SELECT 1 FROM crm_activity_automation_rule_versions v
 JOIN json_each(json_extract(v.state,'$.draft_actions_json')) n
 JOIN json_each(NEW.graph_task_intents_json) i ON i.key=n.key
 WHERE v.tenant=NEW.tenant AND v.rule_id=NEW.rule_id AND v.version=NEW.rule_version
 AND json_extract(n.value,'$.kind')='approve_quote' AND (
 NEW.source_schedule_millis<=0 OR NEW.manual_initiator_version<>0 OR NEW.omit_primary_task<>1
 OR json_extract(v.state,'$.trigger') IS NOT 'schedule_due'
 OR json_type(i.value,'$.id') IS NOT 'text' OR json_extract(i.value,'$.id') IN ('',NEW.task_id)
 OR json_extract(i.value,'$.approve_quote.account_id') IS NOT json_extract(n.value,'$.approve_quote.account_id')
 OR json_extract(i.value,'$.approve_quote.quote_id') IS NOT json_extract(n.value,'$.approve_quote.quote_id')
 OR json_extract(i.value,'$.approve_quote.quote_revision') IS NOT json_extract(n.value,'$.approve_quote.quote_revision')
 OR json_extract(i.value,'$.approve_quote.quote_version') IS NOT json_extract(n.value,'$.approve_quote.quote_version')
 OR json_extract(i.value,'$.resource_id') IS NOT json_extract(n.value,'$.approve_quote.quote_id')
 OR json_extract(i.value,'$.expected_resource_version') IS NOT json_extract(n.value,'$.approve_quote.quote_version')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(n.value,'$.approve_quote.account_id')
 OR json_extract(i.value,'$.account_id') IS NOT json_extract(NEW.task_intent,'$.account_id')
 OR json_extract(i.value,'$.deal_id') IS NOT NULL OR json_extract(i.value,'$.subject') IS NOT 'ApproveQuote'
 OR json_extract(i.value,'$.priority') IS NOT json_extract(NEW.task_intent,'$.priority')
 OR json_extract(i.value,'$.assignee_email') IS NOT json_extract(NEW.task_intent,'$.assignee_email')
 OR json_extract(i.value,'$.owner_team_id') IS NOT json_extract(NEW.task_intent,'$.owner_team_id')
 OR json_extract(i.value,'$.description') IS NOT NULL));
END;

-- Even a delegated or escalated slot cannot become the author's own vote.
CREATE TRIGGER crm_activity_automation_quote_vote_guard
BEFORE INSERT ON crm_activity_automation_approval_decisions
WHEN EXISTS(
 SELECT 1 FROM crm_activity_automation_action_intents i
 JOIN crm_sales_quote_events q ON q.tenant=i.tenant
 AND q.quote_id=json_extract(i.intent_json,'$.approve_quote.quote_id')
 AND q.version=json_extract(i.intent_json,'$.approve_quote.quote_version')
 WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number
 AND i.action_kind='approve_quote' AND q.author=NEW.actor)
BEGIN SELECT RAISE(ABORT,'SALES_QUOTE_REVIEWER_DENIED'); END;

-- The existing live owner admission proves the service lease, current rule
-- authority, cancellation, dependency receipts, and all required ready gates.
-- Pick the final actual affirmative vote deterministically, never the executor.
CREATE VIEW crm_sales_quote_automation_review_authority AS
 SELECT l.tenant,l.effect_key,l.request_id,q.quote_id,q.revision,q.version,d.actor AS reviewer
 FROM crm_activity_automation_live_owner_admission l
 JOIN crm_activity_automation_action_intents i ON i.tenant=l.tenant AND i.effect_key=l.effect_key
 JOIN crm_activity_automation_approval_gates g ON g.tenant=i.tenant AND g.run_seq=i.run_seq AND g.action_number=i.action_number
 JOIN crm_sales_quote_heads q ON q.tenant=i.tenant AND q.quote_id=json_extract(i.intent_json,'$.approve_quote.quote_id')
 JOIN crm_sales_deal_records deal ON deal.tenant=q.tenant AND deal.id=q.deal_id
 JOIN crm_activity_automation_approval_decisions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number
 WHERE l.action_kind='approve_quote' AND l.actor='service:crm-automation'
 AND q.status='submitted' AND q.revision=json_extract(i.intent_json,'$.approve_quote.quote_revision')
 AND q.version=json_extract(i.intent_json,'$.approve_quote.quote_version')
 AND q.version=json_extract(i.intent_json,'$.expected_resource_version')
 AND deal.account_id=json_extract(i.intent_json,'$.account_id')
 AND d.decision='approve' AND d.actor<>q.author AND d.actor NOT LIKE 'service:%'
 AND d.slot=(SELECT v.slot FROM crm_activity_automation_approval_decisions v
 WHERE v.tenant=i.tenant AND v.run_seq=i.run_seq AND v.action_number=i.action_number
 AND v.decision='approve' ORDER BY v.decided_at_unix_millis DESC,v.slot DESC LIMIT 1)
 AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_approval_decisions v
 WHERE v.tenant=i.tenant AND v.run_seq=i.run_seq AND v.action_number=i.action_number AND v.actor=q.author);

-- The original Sales write remains the only commercial effect. The human
-- reviewer is genuine durable vote evidence; the admission trace proves the
-- separate service execution. No reserved key may be used for another quote.
CREATE TRIGGER crm_sales_quote_automation_effect_guard
BEFORE INSERT ON crm_sales_quote_events
WHEN ((length(NEW.idem_key)=75 AND substr(NEW.idem_key,1,11)='automation-'
 AND substr(NEW.idem_key,12) NOT GLOB '*[^0-9a-f]*')
 OR EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i WHERE i.tenant=NEW.tenant AND i.effect_key=NEW.idem_key))
BEGIN
 SELECT RAISE(ABORT,'SALES_QUOTE_AUTOMATION_EFFECT_FENCE') WHERE NOT EXISTS(
 SELECT 1 FROM crm_sales_quote_automation_review_authority a
 WHERE a.tenant=NEW.tenant AND a.effect_key=NEW.idem_key AND a.request_id=NEW.request_id
 AND a.quote_id=NEW.quote_id AND a.revision=NEW.revision AND a.version+1=NEW.version
 AND a.reviewer=NEW.actor AND NEW.action='approve' AND NEW.status='approved');
END;

-- A configured review cannot be bypassed by a direct manual approve/reject.
-- Explicitly disabling that rule or revising the offer changes the policy;
-- no existing admitted action can execute after cancellation or revocation.
CREATE TRIGGER crm_sales_quote_configured_review_guard
BEFORE INSERT ON crm_sales_quote_events
WHEN NEW.action IN ('approve','reject')
 AND EXISTS(SELECT 1 FROM crm_sales_quote_active_review_policy p
 WHERE p.tenant=NEW.tenant AND p.quote_id=NEW.quote_id AND p.quote_revision=NEW.revision
 AND p.quote_version=NEW.version-1)
 AND NOT EXISTS(SELECT 1 FROM crm_sales_quote_automation_review_authority a
 WHERE a.tenant=NEW.tenant AND a.effect_key=NEW.idem_key AND a.request_id=NEW.request_id
 AND a.quote_id=NEW.quote_id AND a.revision=NEW.revision AND a.version+1=NEW.version
 AND a.reviewer=NEW.actor AND NEW.action='approve')
BEGIN SELECT RAISE(ABORT,'SALES_QUOTE_AUTOMATION_APPROVAL_REQUIRED'); END;
