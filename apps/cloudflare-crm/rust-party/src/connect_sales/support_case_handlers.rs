//! Typed Support RPC boundary over the original owner and signed context.
use super::*;
use crate::{diagnostics, support_cases as owner};
use crm_support::{CaseStatus, LifecycleCommand, Priority};
use proto::crm::support::v2 as wire;

pub(super) struct SupportV2Service(pub SalesV2Service);

impl OwnedService for SupportV2Service {
    const OWNER: &'static str = crm_support::MODULE_ID;
}

pub(super) fn checked_id(raw: &str) -> std::result::Result<(), ConnectError> {
    if raw != raw.trim() || raw.contains('/') || crm_module_sdk::RecordId::try_new(raw).is_err() {
        return Err(ConnectError::invalid_argument("SUPPORT_ID_INVALID"));
    }
    Ok(())
}

fn wire_status(status: CaseStatus) -> wire::CaseStatus {
    match status {
        CaseStatus::Open => wire::CaseStatus::CASE_STATUS_OPEN,
        CaseStatus::InProgress => wire::CaseStatus::CASE_STATUS_IN_PROGRESS,
        CaseStatus::Resolved => wire::CaseStatus::CASE_STATUS_RESOLVED,
    }
}

fn parse_status(
    status: buffa::EnumValue<wire::CaseStatus>,
) -> std::result::Result<CaseStatus, ConnectError> {
    match status {
        s if s == wire::CaseStatus::CASE_STATUS_OPEN => Ok(CaseStatus::Open),
        s if s == wire::CaseStatus::CASE_STATUS_IN_PROGRESS => Ok(CaseStatus::InProgress),
        s if s == wire::CaseStatus::CASE_STATUS_RESOLVED => Ok(CaseStatus::Resolved),
        _ => Err(ConnectError::invalid_argument("SUPPORT_STATUS_INVALID")),
    }
}

pub(super) fn parse_priority(
    priority: buffa::EnumValue<wire::CasePriority>,
) -> std::result::Result<Priority, ConnectError> {
    match priority {
        p if p == wire::CasePriority::CASE_PRIORITY_LOW => Ok(Priority::Low),
        p if p == wire::CasePriority::CASE_PRIORITY_NORMAL => Ok(Priority::Normal),
        p if p == wire::CasePriority::CASE_PRIORITY_HIGH => Ok(Priority::High),
        p if p == wire::CasePriority::CASE_PRIORITY_URGENT => Ok(Priority::Urgent),
        _ => Err(ConnectError::invalid_argument("SUPPORT_PRIORITY_INVALID")),
    }
}

fn queue_wire(q: owner::Queue) -> wire::SupportQueue {
    wire::SupportQueue {
        queue_id: q.id,
        name: q.name,
        active: q.active == 1,
        team_id: q.team_id,
        version: q.version,
        ..Default::default()
    }
}

fn time(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        ..Default::default()
    }
}

fn commercial_scope_wire(
    value: &crm_contracts::service_terms::ResolvedServiceScope,
) -> wire::CaseCommercialScope {
    use crm_contracts::{EffectiveState, service_terms::TermsSource};
    use proto::crm::contracts::v2 as contract;
    let state = match value.contract_state {
        EffectiveState::Draft => contract::ContractState::CONTRACT_STATE_DRAFT,
        EffectiveState::Scheduled => contract::ContractState::CONTRACT_STATE_SCHEDULED,
        EffectiveState::Active => contract::ContractState::CONTRACT_STATE_ACTIVE,
        EffectiveState::Expired => contract::ContractState::CONTRACT_STATE_EXPIRED,
        EffectiveState::Terminated => contract::ContractState::CONTRACT_STATE_TERMINATED,
    };
    let source = |value| match value {
        TermsSource::ContractLine => {
            wire::CommercialTermsSource::COMMERCIAL_TERMS_SOURCE_CONTRACT_LINE
        }
        TermsSource::ContractDefault => {
            wire::CommercialTermsSource::COMMERCIAL_TERMS_SOURCE_CONTRACT_DEFAULT
        }
        TermsSource::AgreedPlan => wire::CommercialTermsSource::COMMERCIAL_TERMS_SOURCE_AGREED_PLAN,
        TermsSource::CatalogDefault => {
            wire::CommercialTermsSource::COMMERCIAL_TERMS_SOURCE_CATALOG_DEFAULT
        }
        TermsSource::Unspecified => {
            wire::CommercialTermsSource::COMMERCIAL_TERMS_SOURCE_UNSPECIFIED
        }
    };
    wire::CaseCommercialScope {
        contract_id: value.contract_id.clone(),
        contract_version: value.contract_version,
        contract_revision: value.contract_revision,
        contract_state: state.into(),
        account_id: value.account_id.clone(),
        line: Some(contract::CommercialServiceLine {
            line_index: value.line.line_index,
            catalog_item_id: value.line.catalog_item_id.clone(),
            catalog_item_version_id: value.line.catalog_item_version_id.clone(),
            price_book_version_id: value.line.price_book_version_id.clone(),
            ..Default::default()
        })
        .into(),
        service_code: value.service_code.clone(),
        as_of: Some(ContactPointV2Service::timestamp(value.as_of)).into(),
        agreed_plan: value
            .agreed_plan
            .as_ref()
            .map(|plan| contract::AgreedServicePlanReference {
                plan_id: plan.plan_id.clone(),
                version: plan.version,
                ..Default::default()
            })
            .into(),
        sla_source: source(value.sla_source).into(),
        sla: value
            .sla
            .as_ref()
            .map(super::service_terms_wire::sla_wire)
            .into(),
        warranty_source: source(value.warranty_source).into(),
        warranty: value
            .warranty
            .as_ref()
            .map(super::service_terms_wire::warranty_wire)
            .into(),
        instance_warranty: value
            .instance_warranty
            .as_ref()
            .map(super::service_terms_wire::instance_warranty_wire)
            .into(),
        ..Default::default()
    }
}

pub(super) fn case_wire(c: owner::Case) -> wire::Case {
    let priority = match c.priority {
        Priority::Low => wire::CasePriority::CASE_PRIORITY_LOW,
        Priority::Normal => wire::CasePriority::CASE_PRIORITY_NORMAL,
        Priority::High => wire::CasePriority::CASE_PRIORITY_HIGH,
        Priority::Urgent => wire::CasePriority::CASE_PRIORITY_URGENT,
    };
    wire::Case {
        case_id: c.id,
        party_id: c.party_id,
        account_id: c.account_id,
        subject: c.subject,
        description: c.description,
        priority: priority.into(),
        status: wire_status(c.status).into(),
        queue_id: c.queue_id,
        team_id: c.team_id,
        assignee_identity: c.assignee,
        version: c.version,
        created_at: time(c.created_at).into(),
        updated_at: time(c.updated_at).into(),
        commercial_scope: c
            .commercial_scope
            .as_ref()
            .map(commercial_scope_wire)
            .into(),
        ..Default::default()
    }
}

fn public_reply_wire(reply: owner::PublicReply) -> wire::CasePublicReply {
    let template_use = match (
        reply.template_id,
        reply.template_version,
        reply.template_steps,
    ) {
        (Some(template_id), Some(template_version), Some(steps)) => {
            Some(wire::CaseReplyTemplateUse {
                template_id,
                template_version,
                completed_steps: steps,
                macro_action: match reply.macro_action.as_deref() {
                    Some("start") => wire::CaseReplyMacroAction::CASE_REPLY_MACRO_ACTION_START,
                    Some("resolve") => wire::CaseReplyMacroAction::CASE_REPLY_MACRO_ACTION_RESOLVE,
                    _ => wire::CaseReplyMacroAction::CASE_REPLY_MACRO_ACTION_UNSPECIFIED,
                }
                .into(),
                macro_reason: reply.macro_reason.unwrap_or_default(),
                ..Default::default()
            })
        }
        _ => None,
    };
    wire::CasePublicReply {
        version: reply.version,
        case_version: reply.case_version,
        text: reply.body,
        occurred_at: time(reply.occurred_at).into(),
        author_identity: reply.actor,
        request_id: reply.request_id,
        from_customer: reply.customer_grant_id.is_some(),
        template_use: template_use.into(),
        ..Default::default()
    }
}

fn exception_wire(row: owner::service_exceptions::Exception) -> wire::CaseServiceException {
    let kind = match row.kind.as_str() {
        "continue_service" => {
            wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_CONTINUE_SERVICE
        }
        "review_entitlement" => {
            wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_REVIEW_ENTITLEMENT
        }
        "review_warranty" => {
            wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_REVIEW_WARRANTY
        }
        _ => wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_UNSPECIFIED,
    };
    wire::CaseServiceException {
        version: row.version,
        case_version: row.case_version,
        kind: kind.into(),
        reason: row.reason,
        contract_id: row.contract_id,
        contract_version: row.contract_version,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn template_wire(row: owner::reply_templates::Template) -> wire::CaseReplyTemplate {
    wire::CaseReplyTemplate {
        template_id: row.template_id,
        version: row.version,
        name: row.name,
        text: row.body,
        steps: row.steps,
        active: row.active == 1,
        occurred_at: time(row.occurred_at).into(),
        ..Default::default()
    }
}

fn portal_grant_wire(grant: owner::portal::Grant, effective: bool) -> wire::CasePortalGrant {
    wire::CasePortalGrant {
        grant_id: grant.grant_id,
        case_id: grant.case_id,
        contact_point_id: grant.contact_point_id,
        subject_identity: grant.subject,
        contact_version: grant.contact_version,
        version: grant.version,
        expires_at: time(grant.expires_at).into(),
        revoked: grant.action == "revoke",
        effective,
        allow_intake: grant.allow_intake == 1,
        ..Default::default()
    }
}

fn portal_measurement(kind: &str) -> std::result::Result<wire::FeedbackMeasurement, ConnectError> {
    match kind {
        "csat" => Ok(wire::FeedbackMeasurement::FEEDBACK_MEASUREMENT_CSAT),
        "nps" => Ok(wire::FeedbackMeasurement::FEEDBACK_MEASUREMENT_NPS),
        "ces" => Ok(wire::FeedbackMeasurement::FEEDBACK_MEASUREMENT_CES),
        _ => Err(ConnectError::internal(
            "SUPPORT_PORTAL_FEEDBACK_KIND_INVALID",
        )),
    }
}
fn portal_feedback_wire(
    row: owner::portal_outcomes::Feedback,
    staff: bool,
) -> std::result::Result<wire::PortalFeedback, ConnectError> {
    let outcome = match row.outcome.as_str() {
        "answer" => wire::FeedbackEvidenceOutcome::FEEDBACK_EVIDENCE_OUTCOME_ANSWER,
        "no_response" => wire::FeedbackEvidenceOutcome::FEEDBACK_EVIDENCE_OUTCOME_NO_RESPONSE,
        _ => return Err(ConnectError::internal("SUPPORT_PORTAL_FEEDBACK_INVALID")),
    };
    Ok(wire::PortalFeedback {
        survey_id: row.survey_id,
        survey_version: row.survey_version,
        case_version: row.case_version,
        measurement: portal_measurement(&row.kind)?.into(),
        outcome: outcome.into(),
        score: row.score,
        comment: row.comment,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        respondent_identity: if staff { row.actor } else { String::new() },
        ..Default::default()
    })
}
fn portal_knowledge_wire(
    row: owner::portal_outcomes::KnowledgeOutcome,
    staff: bool,
) -> std::result::Result<wire::PortalKnowledgeOutcome, ConnectError> {
    let outcome = match row.outcome.as_str() {
        "solved_without_new_case" => {
            wire::PortalKnowledgeOutcomeKind::PORTAL_KNOWLEDGE_OUTCOME_KIND_SOLVED_WITHOUT_NEW_CASE
        }
        "new_case_opened" => {
            wire::PortalKnowledgeOutcomeKind::PORTAL_KNOWLEDGE_OUTCOME_KIND_NEW_CASE_OPENED
        }
        _ => return Err(ConnectError::internal("SUPPORT_PORTAL_KNOWLEDGE_INVALID")),
    };
    Ok(wire::PortalKnowledgeOutcome {
        article_id: row.article_id,
        revision_id: row.revision_id,
        locale: row.locale,
        revision_version: row.revision_version,
        article_title: row.article_title,
        outcome: outcome.into(),
        opened_case_id: row.opened_case_id,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        respondent_identity: if staff { row.actor } else { String::new() },
        ..Default::default()
    })
}
fn portal_reply_wire(reply: owner::PublicReply) -> wire::PortalReply {
    wire::PortalReply {
        version: reply.version,
        text: reply.body,
        from_customer: reply.customer_grant_id.is_some(),
        occurred_at: time(reply.occurred_at).into(),
        ..Default::default()
    }
}

fn portal_scope(
    scope: Option<&wire::PortalCaseScope>,
) -> std::result::Result<&wire::PortalCaseScope, ConnectError> {
    let scope =
        scope.ok_or_else(|| ConnectError::invalid_argument("SUPPORT_PORTAL_SCOPE_REQUIRED"))?;
    checked_id(&scope.grant_id)?;
    checked_id(&scope.case_id)?;
    Ok(scope)
}

fn event_wire(e: owner::Event) -> std::result::Result<wire::CaseEvent, ConnectError> {
    let snapshot = serde_json::from_str::<owner::Case>(&e.snapshot)
        .map_err(|_| ConnectError::internal("SUPPORT_EVENT_DECODE_FAILED"))?;
    Ok(wire::CaseEvent {
        version: e.version,
        kind: e.kind,
        from_status: e
            .from_status
            .map(wire_status)
            .unwrap_or(wire::CaseStatus::CASE_STATUS_UNSPECIFIED)
            .into(),
        to_status: wire_status(e.to_status).into(),
        reason: e.reason,
        actor: e.actor,
        occurred_at: time(e.occurred_at).into(),
        request_id: e.request_id,
        internal_note: e.visibility.as_ref().map(|_| e.note_text),
        visibility: e.visibility,
        snapshot: case_wire(snapshot).into(),
        ..Default::default()
    })
}

pub(super) fn page(
    page: Option<&core_v2::PageRequest>,
) -> std::result::Result<(&str, usize), ConnectError> {
    let size = page.map(|p| p.page_size).filter(|n| *n > 0).unwrap_or(25);
    if size > 100 {
        return Err(ConnectError::invalid_argument("page_size exceeds 100"));
    }
    Ok((
        page.map(|p| p.page_token.as_str()).unwrap_or_default(),
        size as usize,
    ))
}

pub(super) fn page_info(cursor: Option<String>) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: cursor.unwrap_or_default(),
        ..Default::default()
    }
}

impl SupportV2Service {
    async fn require_portal(
        &self,
        db: &D1Database,
        scope: &wire::PortalCaseScope,
    ) -> std::result::Result<String, ConnectError> {
        owner::portal::resolve_scope(db, &scope.grant_id, &scope.case_id, &self.0.actor)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_PORTAL_NOT_FOUND"))
    }

    async fn portal_grant_view(
        &self,
        db: &D1Database,
        grant: owner::portal::Grant,
    ) -> std::result::Result<wire::CasePortalGrant, ConnectError> {
        let effective = owner::portal::authorized(
            db,
            &grant.tenant,
            &grant.grant_id,
            &grant.case_id,
            &grant.subject,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        Ok(portal_grant_wire(grant, effective))
    }

    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> owner::Context<'a> {
        owner::Context {
            db,
            key,
            tenant: &self.0.tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
        }
    }

    fn read_error(&self, error: worker::Error) -> ConnectError {
        diagnostics::read_error(&self.0.request_id, &error)
    }

    fn write_result<T>(
        &self,
        operation: &'static str,
        result: Result<crate::d1_write::WriteResult<owner::Saved<T>>>,
        version: impl FnOnce(&T) -> i64,
    ) -> std::result::Result<(T, core_v2::MutationReceipt), ConnectError> {
        let saved = result
            .map_err(|_| diagnostics::mutation_preparation_failure(operation, &self.0.request_id))?
            .map_err(|failure| {
                diagnostics::mutation_error(operation, &self.0.request_id, failure)
            })?;
        let receipt = diagnostics::receipt(
            operation,
            &self.0.request_id,
            Some(&saved.original_request_id),
            version(&saved.record),
            saved.replayed,
            None,
        );
        Ok((saved.record, receipt))
    }

    async fn change(
        &self,
        id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        change: owner::Change,
        operation: &'static str,
    ) -> std::result::Result<(wire::Case, core_v2::MutationReceipt), ConnectError> {
        checked_id(id)?;
        let (key, version) = wire_precondition(pre, false)?;
        let db = self.0.d1()?;
        let (record, receipt) = self.write_result(
            operation,
            owner::change_case(
                &self.context(&db, &key),
                id,
                version.unwrap_or_default(),
                change,
            )
            .await,
            |record| record.version,
        )?;
        Ok((case_wire(record), receipt))
    }

    async fn evidence(
        &self,
        db: &D1Database,
        raw: Option<&str>,
        kind: &str,
        id: &str,
    ) -> std::result::Result<Option<core_v2::MutationCommitEvidence>, ConnectError> {
        let Some(key) = receipt_key(raw)? else {
            return Ok(None);
        };
        Ok(owner::evidence(db, &self.0.tenant, key, kind, id)
            .await
            .map_err(|e| self.read_error(e))?
            .map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.0.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            ))
    }
}

fn report_priority(priority: Priority) -> wire::CasePriority {
    match priority {
        Priority::Low => wire::CasePriority::CASE_PRIORITY_LOW,
        Priority::Normal => wire::CasePriority::CASE_PRIORITY_NORMAL,
        Priority::High => wire::CasePriority::CASE_PRIORITY_HIGH,
        Priority::Urgent => wire::CasePriority::CASE_PRIORITY_URGENT,
    }
}

fn report_milestone(
    value: crm_support::reporting::Observation,
    case_version: Option<i64>,
    sla_version: Option<i64>,
) -> wire::ReportMilestone {
    use crm_support::reporting::Observation;
    use wire::ReportObservationState as State;
    match value {
        Observation::Recorded {
            at,
            wall_seconds,
            sla,
        } => wire::ReportMilestone {
            state: State::REPORT_OBSERVATION_STATE_RECORDED.into(),
            occurred_at_unix_seconds: Some(at),
            wall_seconds: Some(wall_seconds),
            business_seconds: sla.map(|s| s.business_seconds),
            breached: sla.map(|s| s.breached),
            case_event_version: case_version,
            sla_event_version: sla_version,
            ..Default::default()
        },
        other => wire::ReportMilestone {
            state: match other {
                Observation::OutsideInterval => State::REPORT_OBSERVATION_STATE_OUTSIDE_INTERVAL,
                Observation::Unknown => State::REPORT_OBSERVATION_STATE_UNKNOWN,
                Observation::NotApplicable => State::REPORT_OBSERVATION_STATE_NOT_APPLICABLE,
                Observation::Recorded { .. } => unreachable!(),
            }
            .into(),
            ..Default::default()
        },
    }
}

fn report_clock(
    value: crm_support::reporting::ClockObservation,
    sla_version: Option<i64>,
) -> wire::ReportClock {
    use crm_support::reporting::ClockState;
    use wire::ReportClockState as State;
    wire::ReportClock {
        state: match value.state {
            ClockState::Unknown => State::REPORT_CLOCK_STATE_UNKNOWN,
            ClockState::Running => State::REPORT_CLOCK_STATE_RUNNING,
            ClockState::Paused => State::REPORT_CLOCK_STATE_PAUSED,
            ClockState::Completed => State::REPORT_CLOCK_STATE_COMPLETED,
        }
        .into(),
        breached: value.breached,
        sla_version,
        ..Default::default()
    }
}

fn report_milestone_summary(
    value: crm_support::reporting::MilestoneSummary,
) -> wire::ReportMilestoneSummary {
    wire::ReportMilestoneSummary {
        samples: value.samples,
        wall_mean_millis: value.wall_mean_millis(),
        sla_samples: value.sla_samples,
        business_mean_millis: value.business_mean_millis(),
        sla_breached: value.sla_breached,
        sla_unknown: value.sla_unknown,
        unknown: value.unknown,
        outside_interval: value.outside_interval,
        not_applicable: value.not_applicable,
        ..Default::default()
    }
}

fn report_clock_summary(value: crm_support::reporting::ClockSummary) -> wire::ReportClockSummary {
    wire::ReportClockSummary {
        unknown: value.unknown,
        running: value.running,
        paused: value.paused,
        completed: value.completed,
        breached: value.breached,
        not_breached: value.not_breached,
        ..Default::default()
    }
}

fn report_summary(value: crm_support::reporting::Summary) -> wire::ServiceReportSummary {
    wire::ServiceReportSummary {
        cases: value.cases,
        backlog: value.backlog,
        resolved: value.resolved,
        age_samples: value.age_samples,
        age_mean_millis: value.age_mean_millis(),
        age_unknown: value.age_unknown,
        reopened_cases: value.reopened_cases,
        groups: value
            .groups
            .into_iter()
            .map(|group| wire::ServiceReportBacklogGroup {
                queue_id: group.queue_id,
                assignee_identity: group.assignee,
                status: wire_status(group.status).into(),
                priority: report_priority(group.priority).into(),
                count: group.count,
                ..Default::default()
            })
            .collect(),
        first_response: Some(report_milestone_summary(value.first_response)).into(),
        first_public_response: Some(report_milestone_summary(value.first_public_response)).into(),
        first_resolution: Some(report_milestone_summary(value.first_resolution)).into(),
        response_clock: Some(report_clock_summary(value.response_clock)).into(),
        resolution_clock: Some(report_clock_summary(value.resolution_clock)).into(),
        ..Default::default()
    }
}

fn report_case(row: crate::support_reporting::ReportRow) -> wire::ServiceReportCase {
    let facts = row.facts;
    wire::ServiceReportCase {
        case_id: row.id,
        subject: row.subject,
        queue_id: facts.queue_id,
        assignee_identity: facts.assignee,
        status: wire_status(facts.status).into(),
        priority: report_priority(facts.priority).into(),
        case_version: row.version,
        age_seconds: facts.age_seconds,
        first_response: Some(report_milestone(
            facts.first_response,
            row.response_case_version,
            row.response_sla_version,
        ))
        .into(),
        first_public_response: Some(report_milestone(
            facts.first_public_response,
            None,
            row.public_sla_version,
        ))
        .into(),
        first_public_reply_version: row.public_reply_version,
        first_resolution: Some(report_milestone(
            facts.first_resolution,
            row.resolution_case_version,
            row.resolution_sla_version,
        ))
        .into(),
        reopened_in_interval: facts.reopened_in_interval,
        response_clock: Some(report_clock(facts.response_clock, row.current_sla_version)).into(),
        resolution_clock: Some(report_clock(
            facts.resolution_clock,
            row.current_sla_version,
        ))
        .into(),
        ..Default::default()
    }
}

impl wire::CaseService for SupportV2Service {
    #[worker::send]
    async fn get_service_report(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetServiceReportRequest>,
    ) -> ServiceResult<wire::GetServiceReportResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        for id in [
            input.queue_id.as_deref(),
            input.party_id.as_deref(),
            input.account_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            checked_id(id)?;
        }
        let interval = crm_support::reporting::Interval::new(
            input.from_unix_seconds,
            input.to_unix_seconds,
            crate::now_nanos() / 1_000_000_000,
        )
        .map_err(|_| ConnectError::invalid_argument("SUPPORT_REPORT_INTERVAL_INVALID"))?;
        let filters = owner::Filters {
            queue: input.queue_id,
            status: input.status.map(parse_status).transpose()?,
            priority: input.priority.map(parse_priority).transpose()?,
            assignee: input.assignee_identity,
            party: input.party_id,
            account: input.account_id,
            ..Default::default()
        };
        let report = crate::support_reporting::report(
            &self.0.d1()?,
            &self.0.tenant,
            cursor,
            size,
            filters,
            interval,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let complete_scope = cursor.is_empty() && report.next.is_none();
        RpcResponse::ok(wire::GetServiceReportResponse {
            cases: report.rows.into_iter().map(report_case).collect(),
            summary: Some(report_summary(report.summary)).into(),
            page_info: page_info(report.next).into(),
            captured_at_unix_seconds: report.captured,
            from_unix_seconds: interval.from,
            to_unix_seconds: interval.to,
            complete_scope,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_queue(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateQueueRequest>,
    ) -> ServiceResult<wire::CreateQueueResponse> {
        let input = req.to_owned_message();
        let (key, version) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let (record, receipt) = self.write_result(
            "CreateQueue",
            owner::save_queue(
                &self.context(&db, &key),
                &input.queue_id,
                &input.name,
                &input.team_id,
                true,
                version,
            )
            .await,
            |record| record.version,
        )?;
        RpcResponse::ok(wire::CreateQueueResponse {
            queue: queue_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_queue(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::UpdateQueueRequest>,
    ) -> ServiceResult<wire::UpdateQueueResponse> {
        let input = req.to_owned_message();
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.0.d1()?;
        let (record, receipt) = self.write_result(
            "UpdateQueue",
            owner::save_queue(
                &self.context(&db, &key),
                &input.queue_id,
                &input.name,
                &input.team_id,
                input.active,
                version,
            )
            .await,
            |record| record.version,
        )?;
        RpcResponse::ok(wire::UpdateQueueResponse {
            queue: queue_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateCaseRequest>,
    ) -> ServiceResult<wire::CreateCaseResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let request = owner::CreateInput {
            id: input.case_id,
            party_id: input.party_id,
            account_id: input.account_id,
            subject: input.subject,
            description: input.description,
            priority: parse_priority(input.priority)?,
            queue_id: input.queue_id,
            assignee: input.assignee_identity,
            commercial_scope: input
                .commercial_scope
                .as_option()
                .map(|scope| {
                    Ok::<_, ConnectError>(crm_contracts::service_terms::ServiceScopeRequest {
                        contract_id: scope.contract_id.clone(),
                        contract_version: scope.contract_version,
                        line_index: scope.line_index.ok_or_else(|| {
                            ConnectError::invalid_argument("SUPPORT_COMMERCIAL_LINE_REQUIRED")
                        })?,
                        service_code: scope.service_code.clone(),
                        instance: scope.instance.as_option().map(|value| {
                            crm_contracts::service_terms::ServiceInstanceReference {
                                instance_id: value.instance_id.clone(),
                                version: value.version,
                            }
                        }),
                    })
                })
                .transpose()?,
        };
        let (record, receipt) = self.write_result(
            "CreateCase",
            owner::create_case(&self.context(&db, &key), request).await,
            |record| record.version,
        )?;
        RpcResponse::ok(wire::CreateCaseResponse {
            case: case_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn assign_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AssignCaseRequest>,
    ) -> ServiceResult<wire::AssignCaseResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Assign {
            queue_id: input.queue_id,
            assignee: input.assignee_identity,
        };
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "AssignCase",
            )
            .await?;
        RpcResponse::ok(wire::AssignCaseResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn change_case_priority(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeCasePriorityRequest>,
    ) -> ServiceResult<wire::ChangeCasePriorityResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Priority(parse_priority(input.priority)?);
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "ChangeCasePriority",
            )
            .await?;
        RpcResponse::ok(wire::ChangeCasePriorityResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn correct_case_commercial_scope(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CorrectCaseCommercialScopeRequest>,
    ) -> ServiceResult<wire::CorrectCaseCommercialScopeResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        if input.clear_scope == input.selection.as_option().is_some() {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_COMMERCIAL_CORRECTION_SELECTION_REQUIRED",
            ));
        }
        let selection = input
            .selection
            .as_option()
            .map(|scope| {
                Ok::<_, ConnectError>(crm_contracts::service_terms::ServiceScopeRequest {
                    contract_id: scope.contract_id.clone(),
                    contract_version: scope.contract_version,
                    line_index: scope.line_index.ok_or_else(|| {
                        ConnectError::invalid_argument("SUPPORT_COMMERCIAL_LINE_REQUIRED")
                    })?,
                    service_code: scope.service_code.clone(),
                    instance: scope.instance.as_option().map(|value| {
                        crm_contracts::service_terms::ServiceInstanceReference {
                            instance_id: value.instance_id.clone(),
                            version: value.version,
                        }
                    }),
                })
            })
            .transpose()?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.0.d1()?;
        let (record, receipt) = self.write_result(
            "CorrectCaseCommercialScope",
            owner::correct_commercial_scope(
                &self.context(&db, &key),
                &input.case_id,
                version.unwrap_or_default(),
                selection,
                &input.reason,
            )
            .await,
            |record| record.version,
        )?;
        RpcResponse::ok(wire::CorrectCaseCommercialScopeResponse {
            case: case_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn start_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::StartCaseRequest>,
    ) -> ServiceResult<wire::StartCaseResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Lifecycle(LifecycleCommand::Start, String::new());
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "StartCase",
            )
            .await?;
        RpcResponse::ok(wire::StartCaseResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn resolve_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ResolveCaseRequest>,
    ) -> ServiceResult<wire::ResolveCaseResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Lifecycle(LifecycleCommand::Resolve, input.resolution_reason);
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "ResolveCase",
            )
            .await?;
        RpcResponse::ok(wire::ResolveCaseResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn reopen_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ReopenCaseRequest>,
    ) -> ServiceResult<wire::ReopenCaseResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Lifecycle(LifecycleCommand::Reopen, input.reopen_reason);
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "ReopenCase",
            )
            .await?;
        RpcResponse::ok(wire::ReopenCaseResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn add_internal_note(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AddInternalNoteRequest>,
    ) -> ServiceResult<wire::AddInternalNoteResponse> {
        let input = req.to_owned_message();
        let change = owner::Change::Note(input.text);
        let (case, receipt) = self
            .change(
                &input.case_id,
                input.precondition.as_option(),
                change,
                "AddInternalNote",
            )
            .await?;
        RpcResponse::ok(wire::AddInternalNoteResponse {
            case: case.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_case_service_exception(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCaseServiceExceptionRequest>,
    ) -> ServiceResult<wire::RecordCaseServiceExceptionResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        if input.expected_case_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CASE_VERSION_REQUIRED",
            ));
        }
        let kind = match input.kind {
            value if value == wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_CONTINUE_SERVICE => "continue_service",
            value if value == wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_REVIEW_ENTITLEMENT => "review_entitlement",
            value if value == wire::CaseServiceExceptionKind::CASE_SERVICE_EXCEPTION_KIND_REVIEW_WARRANTY => "review_warranty",
            _ => return Err(ConnectError::invalid_argument("SUPPORT_SERVICE_EXCEPTION_KIND_INVALID")),
        };
        let pre = input.precondition.as_option();
        let create = pre.is_some_and(|p| p.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.0.d1()?;
        let (row, receipt) = self.write_result(
            "RecordCaseServiceException",
            owner::service_exceptions::record(
                &self.context(&db, &key),
                &input.case_id,
                input.expected_case_version,
                expected.unwrap_or_default(),
                kind,
                &input.reason,
            )
            .await,
            |row| row.version,
        )?;
        RpcResponse::ok(wire::RecordCaseServiceExceptionResponse {
            exception: Some(exception_wire(row)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_service_exceptions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseServiceExceptionsRequest>,
    ) -> ServiceResult<wire::ListCaseServiceExceptionsResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| {
                    ConnectError::invalid_argument("SUPPORT_SERVICE_EXCEPTION_CURSOR_INVALID")
                })?
        };
        let db = self.0.d1()?;
        if owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        let (rows, version, next) =
            owner::service_exceptions::list(&db, &self.0.tenant, &input.case_id, cursor, size)
                .await
                .map_err(|e| self.read_error(e))?;
        let confirmed = if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            owner::service_exceptions::evidence(&db, &self.0.tenant, &input.case_id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.0.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
        } else {
            None
        };
        RpcResponse::ok(wire::ListCaseServiceExceptionsResponse {
            exceptions: rows.into_iter().map(exception_wire).collect(),
            exception_version: version,
            page_info: page_info(next).into(),
            confirmed_mutation: confirmed.into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_case_reply_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveCaseReplyTemplateRequest>,
    ) -> ServiceResult<wire::SaveCaseReplyTemplateResponse> {
        let input = req.to_owned_message();
        checked_id(&input.template_id)?;
        let pre = input.precondition.as_option();
        let create = pre.is_some_and(|p| p.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.0.d1()?;
        let (row, receipt) = self.write_result(
            "SaveCaseReplyTemplate",
            owner::reply_templates::save(
                &self.context(&db, &key),
                &input.template_id,
                expected.unwrap_or_default(),
                crm_support::reply_templates::Content {
                    name: input.name,
                    text: input.text,
                    steps: input.steps,
                    active: input.active,
                },
            )
            .await,
            |row| row.version,
        )?;
        RpcResponse::ok(wire::SaveCaseReplyTemplateResponse {
            template: Some(template_wire(row)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_reply_templates(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseReplyTemplatesRequest>,
    ) -> ServiceResult<wire::ListCaseReplyTemplatesResponse> {
        let input = req.to_owned_message();
        if let Some(id) = input.template_id.as_deref() {
            checked_id(id)?;
        }
        if input.include_history && input.template_id.is_none() {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_TEMPLATE_ID_REQUIRED",
            ));
        }
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            if input.include_history {
                if cursor.parse::<i64>().ok().filter(|v| *v > 0).is_none() {
                    return Err(ConnectError::invalid_argument(
                        "SUPPORT_TEMPLATE_CURSOR_INVALID",
                    ));
                }
            } else {
                checked_id(cursor)?;
            }
        }
        let db = self.0.d1()?;
        let (rows, next) = owner::reply_templates::list(
            &db,
            &self.0.tenant,
            input.template_id.as_deref(),
            input.include_history,
            cursor,
            size,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let confirmed = if let (Some(id), Some(key)) = (
            input.template_id.as_deref(),
            receipt_key(input.receipt_idempotency_key.as_deref())?,
        ) {
            owner::reply_templates::evidence(&db, &self.0.tenant, id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.0.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
        } else {
            None
        };
        RpcResponse::ok(wire::ListCaseReplyTemplatesResponse {
            templates: rows.into_iter().map(template_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn add_case_public_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AddCasePublicReplyRequest>,
    ) -> ServiceResult<wire::AddCasePublicReplyResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        if input.expected_case_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CASE_VERSION_REQUIRED",
            ));
        }
        let pre = input.precondition.as_option();
        let create = pre.is_some_and(|value| value.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.0.d1()?;
        let application = input
            .template_use
            .as_option()
            .map(|app| {
                use crm_support::reply_templates::MacroAction;
                use wire::CaseReplyMacroAction as Action;
                let macro_action = match app.macro_action {
                    buffa::EnumValue::Known(Action::CASE_REPLY_MACRO_ACTION_UNSPECIFIED) => None,
                    buffa::EnumValue::Known(Action::CASE_REPLY_MACRO_ACTION_START) => {
                        Some(MacroAction::Start)
                    }
                    buffa::EnumValue::Known(Action::CASE_REPLY_MACRO_ACTION_RESOLVE) => {
                        Some(MacroAction::Resolve)
                    }
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "SUPPORT_MACRO_ACTION_INVALID",
                        ));
                    }
                };
                Ok(owner::reply_templates::Application {
                    template_id: app.template_id.clone(),
                    template_version: app.template_version,
                    completed_steps: app.completed_steps.clone(),
                    macro_action,
                    macro_reason: app.macro_reason.clone(),
                })
            })
            .transpose()?;
        let (reply, receipt) = self.write_result(
            "AddCasePublicReply",
            owner::add_public_reply(
                &self.context(&db, &key),
                &input.case_id,
                input.expected_case_version,
                expected.unwrap_or_default(),
                &input.text,
                None,
                application,
            )
            .await,
            |record| record.version,
        )?;
        RpcResponse::ok(wire::AddCasePublicReplyResponse {
            reply: Some(public_reply_wire(reply)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_public_replies(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCasePublicRepliesRequest>,
    ) -> ServiceResult<wire::ListCasePublicRepliesResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|value| *value > 0)
                .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_REPLY_CURSOR_INVALID"))?
        };
        let db = self.0.d1()?;
        if owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        let (replies, version, next) =
            owner::list_public_replies(&db, &self.0.tenant, &input.case_id, cursor, size)
                .await
                .map_err(|e| self.read_error(e))?;
        let confirmed = if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            owner::public_reply_evidence(&db, &self.0.tenant, &input.case_id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.0.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
        } else {
            None
        };
        let first = owner::first_public_response(&db, &self.0.tenant, &input.case_id, version)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListCasePublicRepliesResponse {
            replies: replies.into_iter().map(public_reply_wire).collect(),
            conversation_version: version,
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            confirmed_mutation: confirmed.into(),
            first_public_response_at: first.as_ref().map(|r| time(r.occurred_at)).into(),
            first_public_response_version: first.map(|r| r.version),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn issue_case_portal_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::IssueCasePortalGrantRequest>,
    ) -> ServiceResult<wire::IssueCasePortalGrantResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        checked_id(&input.grant_id)?;
        checked_id(&input.contact_point_id)?;
        let expires_at = input
            .expires_at
            .as_option()
            .filter(|value| value.nanos == 0)
            .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_PORTAL_EXPIRY_REQUIRED"))?
            .seconds;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let (grant, receipt) = self.write_result(
            "IssueCasePortalGrant",
            owner::portal::mutate(
                &self.context(&db, &key),
                &input.grant_id,
                &input.case_id,
                0,
                owner::portal::Command::Issue {
                    contact_id: &input.contact_point_id,
                    case_version: input.expected_case_version,
                    expires_at,
                    allow_intake: input.allow_intake,
                },
            )
            .await,
            |row| row.version,
        )?;
        let grant = self.portal_grant_view(&db, grant).await?;
        RpcResponse::ok(wire::IssueCasePortalGrantResponse {
            grant: Some(grant).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revoke_case_portal_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RevokeCasePortalGrantRequest>,
    ) -> ServiceResult<wire::RevokeCasePortalGrantResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        checked_id(&input.grant_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.0.d1()?;
        let (grant, receipt) = self.write_result(
            "RevokeCasePortalGrant",
            owner::portal::mutate(
                &self.context(&db, &key),
                &input.grant_id,
                &input.case_id,
                expected.unwrap_or_default(),
                owner::portal::Command::Revoke,
            )
            .await,
            |row| row.version,
        )?;
        let grant = self.portal_grant_view(&db, grant).await?;
        RpcResponse::ok(wire::RevokeCasePortalGrantResponse {
            grant: Some(grant).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_portal_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCasePortalGrantsRequest>,
    ) -> ServiceResult<wire::ListCasePortalGrantsResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let db = self.0.d1()?;
        if owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        let (rows, next) = owner::portal::list(&db, &self.0.tenant, &input.case_id, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        let mut grants = Vec::with_capacity(rows.len());
        for row in rows {
            grants.push(self.portal_grant_view(&db, row).await?);
        }
        let confirmed = if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            owner::portal::evidence(&db, &self.0.tenant, &input.case_id, key)
                .await
                .map_err(|e| self.read_error(e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.0.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
        } else {
            None
        };
        RpcResponse::ok(wire::ListCasePortalGrantsResponse {
            grants,
            page_info: page_info(next).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_portal_surveys(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPortalSurveysRequest>,
    ) -> ServiceResult<wire::ListPortalSurveysResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let case = owner::get_case(&db, &tenant, &scope.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_PORTAL_NOT_FOUND"))?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: "",
        };
        let (rows, next) = owner::portal_outcomes::surveys(&context, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        let mut surveys = Vec::with_capacity(rows.len());
        for row in rows {
            let answer =
                owner::portal_outcomes::own_feedback(&context, &scope.case_id, &row.survey_id)
                    .await
                    .map_err(|e| self.read_error(e))?
                    .map(|answer| portal_feedback_wire(answer, false))
                    .transpose()?;
            surveys.push(wire::PortalSurvey {
                survey_id: row.survey_id,
                version: row.version,
                question: row.question,
                measurement: portal_measurement(&row.kind)?.into(),
                answer: answer.into(),
                ..Default::default()
            });
        }
        self.require_portal(&db, scope).await?;
        RpcResponse::ok(wire::ListPortalSurveysResponse {
            surveys,
            page_info: page_info(next).into(),
            can_answer: case.status == CaseStatus::Resolved,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn submit_portal_feedback(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SubmitPortalFeedbackRequest>,
    ) -> ServiceResult<wire::SubmitPortalFeedbackResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        checked_id(&input.survey_id)?;
        let outcome = match input.outcome {
            x if x == wire::FeedbackEvidenceOutcome::FEEDBACK_EVIDENCE_OUTCOME_ANSWER => "answer",
            x if x == wire::FeedbackEvidenceOutcome::FEEDBACK_EVIDENCE_OUTCOME_NO_RESPONSE => {
                "no_response"
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SUPPORT_PORTAL_FEEDBACK_INVALID",
                ));
            }
        };
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: &key,
        };
        let (row, receipt) = self.write_result(
            "SubmitPortalFeedback",
            owner::portal_outcomes::save_feedback(
                &context,
                &scope.grant_id,
                &scope.case_id,
                owner::portal_outcomes::FeedbackInput {
                    case_version: input.expected_case_version,
                    survey_id: &input.survey_id,
                    survey_version: input.survey_version,
                    outcome,
                    score: input.score,
                    comment: &input.comment,
                },
            )
            .await,
            |_| 1,
        )?;
        RpcResponse::ok(wire::SubmitPortalFeedbackResponse {
            feedback: Some(portal_feedback_wire(row, false)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_portal_knowledge_outcome(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordPortalKnowledgeOutcomeRequest>,
    ) -> ServiceResult<wire::RecordPortalKnowledgeOutcomeResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        crate::knowledge::identity(&input.article_id, &input.locale, Some(&input.revision_id))?;
        if let Some(id) = input.opened_case_id.as_deref() {
            checked_id(id)?;
        }
        let outcome=match input.outcome {
            x if x==wire::PortalKnowledgeOutcomeKind::PORTAL_KNOWLEDGE_OUTCOME_KIND_SOLVED_WITHOUT_NEW_CASE=>"solved_without_new_case",
            x if x==wire::PortalKnowledgeOutcomeKind::PORTAL_KNOWLEDGE_OUTCOME_KIND_NEW_CASE_OPENED=>"new_case_opened",
            _=>return Err(ConnectError::invalid_argument("SUPPORT_PORTAL_KNOWLEDGE_OUTCOME_INVALID"))
        };
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: &key,
        };
        let command = owner::portal_outcomes::KnowledgeInput {
            article_id: &input.article_id,
            revision_id: &input.revision_id,
            locale: &input.locale,
            revision_version: input.revision_version,
            outcome,
            opened_case_id: input.opened_case_id.as_deref(),
        };
        let replay = owner::portal_outcomes::replay_knowledge_command(
            &context,
            &scope.grant_id,
            &scope.case_id,
            &command,
        )
        .await;
        let result = match replay {
            Ok(Ok(Some(row))) => Ok(Ok(row)),
            Ok(Ok(None)) => {
                let revisions = crate::knowledge::list_published_for_scope(
                    &db,
                    &tenant,
                    crate::knowledge::Filter {
                        article: &input.article_id,
                        locale: &input.locale,
                        category: "",
                        tag: "",
                        status: Some(crm_knowledge::Status::Published),
                        history: false,
                        search: Some(""),
                        request_id: &self.0.request_id,
                        after: "",
                        size: 1,
                    },
                )
                .await?;
                let revision = revisions
                    .into_iter()
                    .find(|r| {
                        r.revision_id == input.revision_id && r.version == input.revision_version
                    })
                    .ok_or_else(|| {
                        ConnectError::not_found("SUPPORT_PORTAL_KNOWLEDGE_REVISION_NOT_FOUND")
                    })?;
                owner::portal_outcomes::save_knowledge(
                    &context,
                    &scope.grant_id,
                    &scope.case_id,
                    command,
                    &revision.content.title,
                )
                .await
            }
            Ok(Err(e)) => Ok(Err(e)),
            Err(e) => Err(e),
        };
        let (row, receipt) = self.write_result("RecordPortalKnowledgeOutcome", result, |_| 1)?;
        RpcResponse::ok(wire::RecordPortalKnowledgeOutcomeResponse {
            outcome: Some(portal_knowledge_wire(row, false)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_customer_outcomes(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseCustomerOutcomesRequest>,
    ) -> ServiceResult<wire::ListCaseCustomerOutcomesResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = |cursor: &str| {
            if cursor.is_empty() {
                Ok(0)
            } else {
                cursor
                    .parse::<i64>()
                    .ok()
                    .filter(|v| *v > 0 && *v <= i64::MAX - 100)
                    .ok_or_else(|| {
                        ConnectError::invalid_argument("SUPPORT_PORTAL_OUTCOME_CURSOR_INVALID")
                    })
            }
        };
        let db = self.0.d1()?;
        if owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        let (feedback, fnx, summary) = owner::portal_outcomes::list_feedback(
            &db,
            &self.0.tenant,
            &input.case_id,
            offset(cursor)?,
            size,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let (knowledge, knx) = owner::portal_outcomes::list_knowledge(
            &db,
            &self.0.tenant,
            &input.case_id,
            offset(cursor)?,
            size,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let solved = knowledge
            .iter()
            .filter(|r| r.outcome == "solved_without_new_case")
            .count() as u32;
        let opened = knowledge
            .iter()
            .filter(|r| r.outcome == "new_case_opened")
            .count() as u32;
        let summary = super::support_depth_handlers::feedback_summary(summary);
        RpcResponse::ok(wire::ListCaseCustomerOutcomesResponse {
            feedback: feedback
                .into_iter()
                .map(|r| portal_feedback_wire(r, true))
                .collect::<std::result::Result<Vec<_>, _>>()?,
            knowledge: knowledge
                .into_iter()
                .map(|r| portal_knowledge_wire(r, true))
                .collect::<std::result::Result<Vec<_>, _>>()?,
            feedback_complete_scope: cursor.is_empty() && fnx.is_none(),
            page_info: page_info(fnx.or(knx)).into(),
            feedback_summary: summary,
            solved_without_new_case: solved,
            new_case_opened: opened,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_portal_cases(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPortalCasesRequest>,
    ) -> ServiceResult<wire::ListPortalCasesResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: "",
        };
        let (rows, next) = owner::portal::list_cases(&context, &scope.grant_id, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        let can_submit = owner::portal::intake_scope(&context, &scope.grant_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_some();
        self.require_portal(&db, scope).await?;
        RpcResponse::ok(wire::ListPortalCasesResponse {
            cases: rows
                .into_iter()
                .map(|row| wire::PortalCaseSummary {
                    case_id: row.id,
                    subject: row.subject,
                    status: wire_status(row.status).into(),
                    case_version: row.version,
                    created_at: time(row.created_at).into(),
                    submitted_under_grant: row.submitted_under_grant == 1,
                    ..Default::default()
                })
                .collect(),
            can_submit,
            page_info: page_info(next).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn submit_portal_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SubmitPortalCaseRequest>,
    ) -> ServiceResult<wire::SubmitPortalCaseResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        checked_id(&input.new_case_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: &key,
        };
        let (record, receipt) = self.write_result(
            "SubmitPortalCase",
            owner::create_portal_case(
                &context,
                &scope.grant_id,
                &scope.case_id,
                &input.new_case_id,
                &input.subject,
                &input.description,
            )
            .await,
            |row| row.version,
        )?;
        RpcResponse::ok(wire::SubmitPortalCaseResponse {
            case: Some(wire::PortalCaseSummary {
                case_id: record.id,
                subject: record.subject,
                status: wire_status(record.status).into(),
                case_version: record.version,
                created_at: time(record.created_at).into(),
                submitted_under_grant: true,
                ..Default::default()
            })
            .into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_portal_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPortalCaseRequest>,
    ) -> ServiceResult<wire::GetPortalCaseResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_REPLY_CURSOR_INVALID"))?
        };
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let case = owner::get_case(&db, &tenant, &scope.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_PORTAL_NOT_FOUND"))?;
        let (replies, version, next) =
            owner::list_public_replies(&db, &tenant, &scope.case_id, cursor, size)
                .await
                .map_err(|e| self.read_error(e))?;
        let confirmed = if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            let reply = owner::portal_reply_evidence(
                &db,
                &tenant,
                &scope.case_id,
                &scope.grant_id,
                &self.0.actor,
                key,
            )
            .await
            .map_err(|e| self.read_error(e))?;
            let proof = if reply.is_some() {
                reply
            } else {
                let context = owner::Context {
                    db: &db,
                    tenant: &tenant,
                    actor: &self.0.actor,
                    request_id: &self.0.request_id,
                    key,
                };
                let intake =
                    owner::portal::intake_evidence(&context, &scope.grant_id, &scope.case_id, key)
                        .await
                        .map_err(|e| self.read_error(e))?;
                if intake.is_some() {
                    intake
                } else {
                    owner::portal_outcomes::evidence(&context, &scope.grant_id, &scope.case_id, key)
                        .await
                        .map_err(|e| self.read_error(e))?
                }
            };
            proof.map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.0.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            )
        } else {
            None
        };
        self.require_portal(&db, scope).await?;
        RpcResponse::ok(wire::GetPortalCaseResponse {
            case_id: case.id,
            subject: case.subject,
            status: wire_status(case.status).into(),
            case_version: case.version,
            conversation_version: version,
            replies: replies.into_iter().map(portal_reply_wire).collect(),
            page_info: page_info(next).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn reply_portal_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ReplyPortalCaseRequest>,
    ) -> ServiceResult<wire::ReplyPortalCaseResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        if input.expected_case_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CASE_VERSION_REQUIRED",
            ));
        }
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let pre = input.precondition.as_option();
        let create = pre.is_some_and(|value| value.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let context = owner::Context {
            db: &db,
            tenant: &tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
            key: &key,
        };
        let (reply, receipt) = self.write_result(
            "ReplyPortalCase",
            owner::add_public_reply(
                &context,
                &scope.case_id,
                input.expected_case_version,
                expected.unwrap_or_default(),
                &input.text,
                Some(&scope.grant_id),
                None,
            )
            .await,
            |row| row.version,
        )?;
        RpcResponse::ok(wire::ReplyPortalCaseResponse {
            reply: Some(portal_reply_wire(reply)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn search_portal_knowledge(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SearchPortalKnowledgeRequest>,
    ) -> ServiceResult<wire::SearchPortalKnowledgeResponse> {
        let input = req.to_owned_message();
        let scope = portal_scope(input.scope.as_option())?;
        let (cursor, size) = page(input.page.as_option())?;
        let db = self.0.d1()?;
        let tenant = self.require_portal(&db, scope).await?;
        let mut rows = crate::knowledge::list_published_for_scope(
            &db,
            &tenant,
            crate::knowledge::Filter {
                article: "",
                locale: &input.locale,
                category: "",
                tag: "",
                status: Some(crm_knowledge::Status::Published),
                history: false,
                search: Some(&input.query),
                request_id: &self.0.request_id,
                after: cursor,
                size: size as u32,
            },
        )
        .await?;
        let next = if rows.len() > size {
            rows.pop();
            rows.last().map(|row| row.revision_id.clone())
        } else {
            None
        };
        self.require_portal(&db, scope).await?;
        let mut articles = Vec::with_capacity(rows.len());
        for row in rows {
            let own_outcome = owner::portal_outcomes::own_knowledge(
                &db,
                &tenant,
                &scope.case_id,
                &self.0.actor,
                &row.revision_id,
            )
            .await
            .map_err(|e| self.read_error(e))?
            .map(|record| portal_knowledge_wire(record, false))
            .transpose()?;
            articles.push(wire::PortalKnowledgeArticle {
                article_id: row.article_id,
                revision_id: row.revision_id,
                locale: row.locale,
                revision_number: row.revision_number,
                version: row.version,
                title: row.content.title,
                summary: row.content.summary,
                body: row.content.body,
                own_outcome: own_outcome.into(),
                ..Default::default()
            });
        }
        self.require_portal(&db, scope).await?;
        RpcResponse::ok(wire::SearchPortalKnowledgeResponse {
            articles,
            page_info: page_info(next).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_queue(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetQueueRequest>,
    ) -> ServiceResult<wire::GetQueueResponse> {
        let input = req.to_owned_message();
        checked_id(&input.queue_id)?;
        let db = self.0.d1()?;
        let record = owner::get_queue(&db, &self.0.tenant, &input.queue_id)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_QUEUE_NOT_FOUND"))?;
        let confirmed = self
            .evidence(
                &db,
                input.receipt_idempotency_key.as_deref(),
                "queue",
                &input.queue_id,
            )
            .await?;
        RpcResponse::ok(wire::GetQueueResponse {
            queue: queue_wire(record).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCaseRequest>,
    ) -> ServiceResult<wire::GetCaseResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let db = self.0.d1()?;
        let record = owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"))?;
        let confirmed = self
            .evidence(
                &db,
                input.receipt_idempotency_key.as_deref(),
                "case",
                &input.case_id,
            )
            .await?;
        let source = owner::communication_source(
            &db,
            &self.0.tenant,
            &self.0.actor,
            &input.case_id,
        )
        .await
        .map_err(|e| self.read_error(e))?;
        let source = source.map(|source| {
            use owner::CommunicationChannel as C;
            use wire::CaseCommunicationChannel as W;
            wire::CaseCommunicationSource {
                channel: match source.channel {
                    C::WebChat => W::CASE_COMMUNICATION_CHANNEL_WEB_CHAT,
                    C::Sms => W::CASE_COMMUNICATION_CHANNEL_SMS,
                    C::Telephony => W::CASE_COMMUNICATION_CHANNEL_TELEPHONY,
                    C::Telegram => W::CASE_COMMUNICATION_CHANNEL_TELEGRAM,
                    C::Email => W::CASE_COMMUNICATION_CHANNEL_EMAIL,
                }
                .into(),
                source_id: source.source_id,
                thread_id: (!source.thread_id.is_empty()).then_some(source.thread_id),
                record_id: source.record_id,
                ..Default::default()
            }
        });
        RpcResponse::ok(wire::GetCaseResponse {
            case: case_wire(record).into(),
            confirmed_mutation: confirmed.into(),
            communication_source: source.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_queues(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListQueuesRequest>,
    ) -> ServiceResult<wire::ListQueuesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let (queues, next) = owner::list_queues(&self.0.d1()?, &self.0.tenant, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListQueuesResponse {
            queues: queues.into_iter().map(queue_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_cases(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCasesRequest>,
    ) -> ServiceResult<wire::ListCasesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        for id in [
            input.queue_id.as_deref(),
            input.team_id.as_deref(),
            input.party_id.as_deref(),
            input.account_id.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            checked_id(id)?;
        }
        let filters = owner::Filters {
            queue: input.queue_id,
            status: input.status.map(parse_status).transpose()?,
            priority: input.priority.map(parse_priority).transpose()?,
            assignee: input.assignee_identity,
            team: input.team_id,
            party: input.party_id,
            account: input.account_id,
        };
        let (cases, next) = owner::list_cases(&self.0.d1()?, &self.0.tenant, cursor, size, filters)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListCasesResponse {
            cases: cases.into_iter().map(case_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseEventsRequest>,
    ) -> ServiceResult<wire::ListCaseEventsResponse> {
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_EVENT_CURSOR_INVALID"))?
        };
        let db = self.0.d1()?;
        if owner::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        let (events, next) = owner::list_events(&db, &self.0.tenant, &input.case_id, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListCaseEventsResponse {
            events: events
                .into_iter()
                .map(event_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: page_info(next).into(),
            ..Default::default()
        })
    }
}
