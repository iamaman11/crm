//! Typed Support depth service; upstream capabilities use existing service traits.
use super::support_case_handlers::{checked_id, page, page_info};
use super::*;
use crate::{diagnostics, support_cases, support_depth as owner};
use buffa::Message;
use buffa::view::HasMessageView;
use crm_support::depth::{SuggestionOutcome, SurveyKind};
use owner::DepthRecord;
use prost::bytes::Bytes;
use proto::crm::knowledge::v2 as knowledge_wire;
use proto::crm::support::v2 as wire;
use sha2::{Digest, Sha256};

type Checked<T> = std::result::Result<T, ConnectError>;

pub(super) struct CaseDepthV2Service {
    env: Arc<Env>,
    actor: access::Actor,
    request_id: String,
}

impl OwnedService for CaseDepthV2Service {
    const OWNER: &'static str = crm_support::MODULE_ID;
}

impl CaseDepthV2Service {
    pub(super) fn new(env: Arc<Env>, actor: access::Actor, request_id: String) -> Self {
        Self {
            env,
            actor,
            request_id,
        }
    }

    fn admin(&self) -> bool {
        self.actor.role == "admin"
    }

    fn d1(&self) -> Checked<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }

    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> support_cases::Context<'a> {
        support_cases::Context {
            db,
            key,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
            request_id: &self.request_id,
        }
    }

    fn prepare<M: Message>(
        &self,
        operation: &'static str,
        input: &M,
        pre: Option<&core_v2::MutationPrecondition>,
        create_only: bool,
    ) -> Checked<(String, i64, String)> {
        if !self.admin() {
            return Err(ConnectError::permission_denied(
                "SUPPORT_DEPTH_WRITE_FORBIDDEN",
            ));
        }
        let create = create_only || pre.is_some_and(|p| p.expected_version.is_none());
        let (key, expected) = wire_precondition(pre, create)?;
        let version = owner::version_after(expected)
            .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_DEPTH_VERSION_INVALID"))?;
        let mut digest = Sha256::new();
        digest.update(operation.as_bytes());
        digest.update([0]);
        digest.update(self.actor.identity.as_bytes());
        digest.update([0]);
        digest.update(Message::encode_to_vec(input));
        Ok((key, version, format!("{:x}", digest.finalize())))
    }

    fn result<T: DepthRecord>(
        &self,
        operation: &'static str,
        saved: support_cases::Saved<T>,
    ) -> (T, core_v2::MutationReceipt) {
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            Some(&saved.original_request_id),
            saved.record.version(),
            saved.replayed,
            None,
        );
        (saved.record, receipt)
    }

    async fn replay<T: DepthRecord>(
        &self,
        operation: &'static str,
        ctx: &support_cases::Context<'_>,
        fingerprint: &str,
    ) -> Checked<Option<(T, core_v2::MutationReceipt)>> {
        owner::replay(ctx, fingerprint)
            .await
            .map(|saved| saved.map(|row| self.result(operation, row)))
            .map_err(|e| diagnostics::mutation_error(operation, &self.request_id, e))
    }

    async fn write<T: DepthRecord>(
        &self,
        operation: &'static str,
        ctx: &support_cases::Context<'_>,
        fingerprint: &str,
        record: &T,
    ) -> Checked<(T, core_v2::MutationReceipt)> {
        let saved = owner::write(ctx, fingerprint, record)
            .await
            .map_err(|_| diagnostics::mutation_preparation_failure(operation, &self.request_id))?
            .map_err(|e| diagnostics::mutation_error(operation, &self.request_id, e))?;
        Ok(self.result(operation, saved))
    }

    async fn case(&self, db: &D1Database, id: &str) -> Checked<support_cases::Case> {
        checked_id(id)?;
        support_cases::get_case(db, &self.actor.tenant, id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"))
    }

    async fn check_case_version(
        &self,
        db: &D1Database,
        id: &str,
        expected: i64,
    ) -> Checked<support_cases::Case> {
        let case = self.case(db, id).await?;
        if expected != case.version {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "SUPPORT_CASE_VERSION_CONFLICT",
            ));
        }
        Ok(case)
    }

    async fn search(
        &self,
        message: knowledge_wire::SearchArticlesRequest,
    ) -> Checked<knowledge_wire::SearchArticlesResponse> {
        let service = KnowledgeV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let body = Bytes::from(Message::encode_to_vec(&message));
        let view = knowledge_wire::SearchArticlesRequest::decode_view(&body)
            .map_err(|_| ConnectError::internal("SUPPORT_KNOWLEDGE_REQUEST_INVALID"))?;
        let request =
            ServiceRequest::<knowledge_wire::SearchArticlesRequest>::from_parts(&view, &body);
        let response = knowledge_wire::KnowledgeService::search_articles(
            &service,
            RequestContext::new(Default::default()),
            request,
        )
        .await?;
        Ok(response.body)
    }

    async fn check_task(&self, task_id: &str, case: &support_cases::Case) -> Checked<()> {
        checked_id(task_id)?;
        let service = TaskV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let message = task_wire::GetTaskRequest {
            task_id: task_id.to_owned(),
            ..Default::default()
        };
        let body = Bytes::from(Message::encode_to_vec(&message));
        let view = task_wire::GetTaskRequest::decode_view(&body)
            .map_err(|_| ConnectError::internal("SUPPORT_TASK_REQUEST_INVALID"))?;
        let request = ServiceRequest::<task_wire::GetTaskRequest>::from_parts(&view, &body);
        let response = task_wire::TaskService::get_task(
            &service,
            RequestContext::new(Default::default()),
            request,
        )
        .await?;
        let task = response
            .body
            .task
            .as_option()
            .ok_or_else(|| ConnectError::not_found("SUPPORT_TASK_NOT_FOUND"))?;
        if case.account_id.as_deref() != Some(task.account_id.as_str()) {
            return Err(ConnectError::permission_denied(
                "SUPPORT_TASK_ACCOUNT_MISMATCH",
            ));
        }
        Ok(())
    }

    async fn check_swarm_access(
        &self,
        participant_identity: &str,
        team_id: &str,
        kind: &str,
    ) -> Checked<String> {
        let service = MemberV2Service {
            env: Arc::clone(&self.env),
            actor: self.actor.clone(),
            request_id: self.request_id.clone(),
        };
        let member_message = member_wire::GetMemberRequest {
            email: participant_identity.to_owned(),
            ..Default::default()
        };
        let member_body = Bytes::from(Message::encode_to_vec(&member_message));
        let member_view = member_wire::GetMemberRequest::decode_view(&member_body)
            .map_err(|_| ConnectError::internal("SUPPORT_ACCESS_MEMBER_REQUEST_INVALID"))?;
        let member_request =
            ServiceRequest::<member_wire::GetMemberRequest>::from_parts(&member_view, &member_body);
        let member_response = member_wire::MemberService::get_member(
            &service,
            RequestContext::new(Default::default()),
            member_request,
        )
        .await?;
        let member = member_response
            .body
            .member
            .as_option()
            .ok_or_else(|| ConnectError::not_found("ACCESS_MEMBER_NOT_FOUND"))?;
        if !member.active && kind != "leave" {
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "SUPPORT_SWARM_PARTICIPANT_INACTIVE",
            ));
        }
        if kind == "join" {
            let team_message = member_wire::GetTeamRequest {
                team_id: team_id.to_owned(),
                ..Default::default()
            };
            let team_body = Bytes::from(Message::encode_to_vec(&team_message));
            let team_view = member_wire::GetTeamRequest::decode_view(&team_body)
                .map_err(|_| ConnectError::internal("SUPPORT_ACCESS_TEAM_REQUEST_INVALID"))?;
            let team_request =
                ServiceRequest::<member_wire::GetTeamRequest>::from_parts(&team_view, &team_body);
            let team_response = member_wire::MemberService::get_team(
                &service,
                RequestContext::new(Default::default()),
                team_request,
            )
            .await?;
            let team = team_response
                .body
                .team
                .as_option()
                .ok_or_else(|| ConnectError::not_found("ACCESS_TEAM_NOT_FOUND"))?;
            if !team.active
                || !team
                    .member_emails
                    .iter()
                    .any(|email| email == &member.email)
            {
                return Err(ConnectError::new(
                    connectrpc::error::ErrorCode::Aborted,
                    "SUPPORT_SWARM_TEAM_MEMBERSHIP_INVALID",
                ));
            }
        }
        Ok(member.email.clone())
    }
}

fn page_offset(cursor: &str) -> Checked<i64> {
    if cursor.is_empty() {
        return Ok(0);
    }
    cursor
        .parse::<i64>()
        .ok()
        .filter(|v| (0..=i64::MAX - 100).contains(v))
        .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_DEPTH_PAGE_INVALID"))
}

fn time(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        ..Default::default()
    }
}

fn outcome(value: &str) -> Checked<SuggestionOutcome> {
    match value {
        "suggested" => Ok(SuggestionOutcome::Suggested),
        "opened" => Ok(SuggestionOutcome::Opened),
        "helpful" => Ok(SuggestionOutcome::Helpful),
        "solved" => Ok(SuggestionOutcome::Solved),
        "case_needed" => Ok(SuggestionOutcome::CaseNeeded),
        _ => Err(ConnectError::invalid_argument("SUPPORT_OUTCOME_INVALID")),
    }
}

fn survey_kind(value: &str) -> Checked<SurveyKind> {
    match value {
        "csat" => Ok(SurveyKind::Csat),
        "nps" => Ok(SurveyKind::Nps),
        "ces" => Ok(SurveyKind::Ces),
        _ => Err(ConnectError::invalid_argument(
            "SUPPORT_SURVEY_KIND_INVALID",
        )),
    }
}

fn query_for(case: &support_cases::Case, raw: &str) -> Checked<String> {
    let query = if raw.trim().is_empty() {
        &case.subject
    } else {
        raw
    };
    crm_support::required_text(query, 240).map_err(|e| ConnectError::invalid_argument(e.code))
}

fn case_relationship_wire(row: owner::CaseRelationship) -> wire::CaseRelationship {
    wire::CaseRelationship {
        case_id: row.case_id,
        related_case_id: row.related_case_id,
        kind: row.kind,
        version: row.version,
        case_version: row.case_version,
        related_case_version: row.related_case_version,
        active: row.active == 1,
        reason: row.reason,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn case_swarm_event_wire(row: owner::CaseSwarmEvent) -> wire::CaseSwarmEvent {
    wire::CaseSwarmEvent {
        case_id: row.case_id,
        version: row.version,
        case_version: row.case_version,
        kind: row.kind,
        participant_identity: row.participant_identity,
        team_id: row.team_id,
        role: row.role,
        reason: row.reason,
        next_action: row.next_action,
        task_id: row.task_id,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn knowledge_suggestion_event_wire(
    row: owner::KnowledgeSuggestionEvent,
) -> wire::KnowledgeSuggestionEvent {
    wire::KnowledgeSuggestionEvent {
        case_id: row.case_id,
        suggestion_id: row.suggestion_id,
        version: row.version,
        case_version: row.case_version,
        article_id: row.article_id,
        revision_id: row.revision_id,
        locale: row.locale,
        title: row.title,
        outcome: row.outcome,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn feedback_survey_wire(row: owner::FeedbackSurvey) -> wire::FeedbackSurvey {
    wire::FeedbackSurvey {
        survey_id: row.survey_id,
        version: row.version,
        kind: row.kind,
        question: row.question,
        active: row.active == 1,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn case_feedback_wire(row: owner::CaseFeedback) -> wire::CaseFeedback {
    wire::CaseFeedback {
        survey_id: row.survey_id,
        survey_version: row.survey_version,
        case_id: row.case_id,
        case_version: row.case_version,
        respondent_key: row.respondent_key,
        score: row.score,
        comment: row.comment,
        consent_evidence: row.consent_evidence,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    }
}

fn feedback_measurement(kind: SurveyKind) -> wire::FeedbackMeasurement {
    use wire::FeedbackMeasurement as Measurement;
    match kind {
        SurveyKind::Csat => Measurement::FEEDBACK_MEASUREMENT_CSAT,
        SurveyKind::Nps => Measurement::FEEDBACK_MEASUREMENT_NPS,
        SurveyKind::Ces => Measurement::FEEDBACK_MEASUREMENT_CES,
    }
}

fn feedback_evidence_wire(
    row: crate::support_feedback::Evidence,
) -> Checked<wire::CaseFeedbackEvidence> {
    use wire::{FeedbackEvidenceOutcome as Outcome, FeedbackEvidenceSource as Source};
    let measurement = feedback_measurement(survey_kind(&row.kind)?);
    let source = match row.source.as_str() {
        "contact_note" => Source::FEEDBACK_EVIDENCE_SOURCE_CONTACT_NOTE,
        "document_reference" => Source::FEEDBACK_EVIDENCE_SOURCE_DOCUMENT_REFERENCE,
        "staff_attestation" => Source::FEEDBACK_EVIDENCE_SOURCE_STAFF_ATTESTATION,
        _ => return Err(ConnectError::internal("SUPPORT_FEEDBACK_SOURCE_INVALID")),
    };
    let outcome = match row.outcome.as_str() {
        "answer" => Outcome::FEEDBACK_EVIDENCE_OUTCOME_ANSWER,
        "no_response" => Outcome::FEEDBACK_EVIDENCE_OUTCOME_NO_RESPONSE,
        _ => return Err(ConnectError::internal("SUPPORT_FEEDBACK_OUTCOME_INVALID")),
    };
    Ok(wire::CaseFeedbackEvidence {
        case_id: row.case_id,
        survey_id: row.survey_id,
        reference: row.reference,
        version: row.version,
        case_version: row.case_version,
        survey_version: row.survey_version,
        measurement: measurement.into(),
        source: source.into(),
        outcome: outcome.into(),
        score: row.score,
        evidence: row.evidence,
        correction: row.correction,
        actor: row.actor,
        occurred_at: time(row.occurred_at).into(),
        request_id: row.request_id,
        ..Default::default()
    })
}

pub(super) fn feedback_summary(
    summary: crm_support::feedback::Summary,
) -> Vec<wire::FeedbackMeasurementSummary> {
    [
        (SurveyKind::Csat, summary.csat),
        (SurveyKind::Nps, summary.nps),
        (SurveyKind::Ces, summary.ces),
    ]
    .into_iter()
    .map(|(kind, sample)| wire::FeedbackMeasurementSummary {
        measurement: feedback_measurement(kind).into(),
        attempts: sample.attempts(),
        responses: sample.responses,
        no_response: sample.no_response,
        metric_milli: sample.metric_milli(kind),
        ..Default::default()
    })
    .collect()
}

impl wire::CaseDepthService for CaseDepthV2Service {
    #[worker::send]
    async fn record_case_feedback_evidence(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCaseFeedbackEvidenceRequest>,
    ) -> ServiceResult<wire::RecordCaseFeedbackEvidenceResponse> {
        use crm_support::feedback::Outcome;
        use wire::{FeedbackEvidenceOutcome as WireOutcome, FeedbackEvidenceSource as Source};
        let input = req.to_owned_message();
        let operation = "RecordCaseFeedbackEvidence";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<crate::support_feedback::Evidence>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::RecordCaseFeedbackEvidenceResponse {
                record: feedback_evidence_wire(record)?.into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        let case = self
            .check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        if case.status != crm_support::CaseStatus::Resolved {
            return Err(ConnectError::failed_precondition(
                "SUPPORT_FEEDBACK_CASE_NOT_RESOLVED",
            ));
        }
        checked_id(&input.survey_id)?;
        let source = match input.source {
            s if s == Source::FEEDBACK_EVIDENCE_SOURCE_CONTACT_NOTE => "contact_note",
            s if s == Source::FEEDBACK_EVIDENCE_SOURCE_DOCUMENT_REFERENCE => "document_reference",
            s if s == Source::FEEDBACK_EVIDENCE_SOURCE_STAFF_ATTESTATION => "staff_attestation",
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SUPPORT_FEEDBACK_SOURCE_INVALID",
                ));
            }
        };
        let outcome = match (input.outcome, input.score) {
            (o, Some(score)) if o == WireOutcome::FEEDBACK_EVIDENCE_OUTCOME_ANSWER => {
                Outcome::Answer(score)
            }
            (o, None) if o == WireOutcome::FEEDBACK_EVIDENCE_OUTCOME_NO_RESPONSE => {
                Outcome::NoResponse
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SUPPORT_FEEDBACK_OUTCOME_INVALID",
                ));
            }
        };
        let kind = if version == 1 {
            let survey = owner::current_survey(&db, &self.actor.tenant, &input.survey_id)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .ok_or_else(|| ConnectError::not_found("SUPPORT_SURVEY_NOT_FOUND"))?;
            if survey.version != input.survey_version || survey.active != 1 {
                return Err(ConnectError::failed_precondition(
                    "SUPPORT_SURVEY_NOT_CURRENT",
                ));
            }
            survey.kind
        } else {
            let prior = crate::support_feedback::current(
                &db,
                &self.actor.tenant,
                &input.case_id,
                &input.survey_id,
                &input.reference,
            )
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_FEEDBACK_EVIDENCE_NOT_FOUND"))?;
            if prior.version != version - 1 || prior.survey_version != input.survey_version {
                return Err(ConnectError::new(
                    connectrpc::error::ErrorCode::Aborted,
                    "SUPPORT_FEEDBACK_EVIDENCE_VERSION_CONFLICT",
                ));
            }
            prior.kind
        };
        crm_support::feedback::validate(
            survey_kind(&kind)?,
            outcome,
            &input.reference,
            &input.evidence,
            &input.correction,
            version,
        )
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let row = crate::support_feedback::Evidence {
            case_id: input.case_id,
            survey_id: input.survey_id,
            reference: input.reference,
            version,
            case_version: input.case_version,
            survey_version: input.survey_version,
            kind,
            source: source.to_owned(),
            outcome: match outcome {
                Outcome::Answer(_) => "answer",
                Outcome::NoResponse => "no_response",
            }
            .to_owned(),
            score: input.score,
            evidence: input.evidence,
            correction: input.correction,
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::RecordCaseFeedbackEvidenceResponse {
            record: feedback_evidence_wire(record)?.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_feedback_evidence(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseFeedbackEvidenceRequest>,
    ) -> ServiceResult<wire::ListCaseFeedbackEvidenceResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        self.case(&db, &input.case_id).await?;
        let (raw, size) = page(input.page.as_option())?;
        let cursor: crate::support_feedback::Cursor = if raw.is_empty() {
            (String::new(), String::new(), 0)
        } else {
            let cursor: crate::support_feedback::Cursor = serde_json::from_str(raw)
                .map_err(|_| ConnectError::invalid_argument("SUPPORT_FEEDBACK_CURSOR_INVALID"))?;
            checked_id(&cursor.0)?;
            if cursor.1.is_empty() || cursor.1.len() > 200 || cursor.2 <= 0 {
                return Err(ConnectError::invalid_argument(
                    "SUPPORT_FEEDBACK_CURSOR_INVALID",
                ));
            }
            cursor
        };
        let (rows, next) = crate::support_feedback::list(
            &db,
            &self.actor.tenant,
            &input.case_id,
            &cursor,
            size,
            input.include_history,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let summary = if input.include_history {
            Vec::new()
        } else {
            feedback_summary(
                crate::support_feedback::summarize(&rows)
                    .map_err(|e| diagnostics::read_error(&self.request_id, &e))?,
            )
        };
        let complete_scope = raw.is_empty() && next.is_none();
        RpcResponse::ok(wire::ListCaseFeedbackEvidenceResponse {
            records: rows
                .into_iter()
                .map(feedback_evidence_wire)
                .collect::<Checked<_>>()?,
            summary,
            complete_scope,
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_case_depth_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCaseDepthReceiptRequest>,
    ) -> ServiceResult<wire::GetCaseDepthReceiptResponse> {
        let input = req.to_owned_message();
        checked_id(&input.resource_id)?;
        let key = receipt_key(Some(&input.receipt_idempotency_key))?
            .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_RECEIPT_KEY_REQUIRED"))?;
        let evidence = owner::evidence(&self.d1()?, &self.actor.tenant, &input.resource_id, key)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .map(|row| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: row.version,
                original_request_id: row.original_request_id,
                ..Default::default()
            });
        RpcResponse::ok(wire::GetCaseDepthReceiptResponse {
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn set_case_relationship(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetCaseRelationshipRequest>,
    ) -> ServiceResult<wire::SetCaseRelationshipResponse> {
        let input = req.to_owned_message();
        let operation = "SetCaseRelationship";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::CaseRelationship>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::SetCaseRelationshipResponse {
                record: case_relationship_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        self.check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        self.check_case_version(&db, &input.related_case_id, input.related_case_version)
            .await?;
        crm_support::depth::validate_relationship(&input.case_id, &input.related_case_id)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        if !matches!(
            input.kind.as_str(),
            "parent" | "duplicate" | "major_incident"
        ) {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_RELATIONSHIP_KIND_INVALID",
            ));
        }
        crm_support::required_text(&input.reason, 4000)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let row = owner::CaseRelationship {
            case_id: input.case_id,
            related_case_id: input.related_case_id,
            kind: input.kind,
            version,
            case_version: input.case_version,
            related_case_version: input.related_case_version,
            active: i64::from(input.active),
            reason: input.reason,
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::SetCaseRelationshipResponse {
            record: case_relationship_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_relationships(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseRelationshipsRequest>,
    ) -> ServiceResult<wire::ListCaseRelationshipsResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        self.case(&db, &input.case_id).await?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = page_offset(cursor)?;
        let (records, next) = owner::list::<owner::CaseRelationship>(
            &db,
            &self.actor.tenant,
            &input.case_id,
            offset,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListCaseRelationshipsResponse {
            records: records.into_iter().map(case_relationship_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn change_case_swarm(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeCaseSwarmRequest>,
    ) -> ServiceResult<wire::ChangeCaseSwarmResponse> {
        let input = req.to_owned_message();
        let operation = "ChangeCaseSwarm";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::CaseSwarmEvent>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::ChangeCaseSwarmResponse {
                record: case_swarm_event_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        let case = self
            .check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        checked_id(&input.team_id)?;
        if !matches!(input.kind.as_str(), "join" | "leave" | "escalate")
            || !matches!(input.role.as_str(), "lead" | "expert" | "observer")
        {
            return Err(ConnectError::invalid_argument("SUPPORT_SWARM_KIND_INVALID"));
        }
        let participant_identity = self
            .check_swarm_access(&input.participant_identity, &input.team_id, &input.kind)
            .await?;
        if let Some(task_id) = input.task_id.as_deref() {
            self.check_task(task_id, &case).await?;
        }
        crm_support::required_text(&input.reason, 4000)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        if input.next_action.len() > 4000 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_NEXT_ACTION_INVALID",
            ));
        }
        if input.kind == "escalate" {
            crm_support::required_text(&input.next_action, 4000)
                .map_err(|e| ConnectError::invalid_argument(e.code))?;
        }
        let row = owner::CaseSwarmEvent {
            case_id: input.case_id,
            version,
            case_version: input.case_version,
            kind: input.kind,
            participant_identity,
            team_id: input.team_id,
            role: input.role,
            reason: input.reason,
            next_action: input.next_action,
            task_id: input.task_id,
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::ChangeCaseSwarmResponse {
            record: case_swarm_event_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_swarm_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseSwarmEventsRequest>,
    ) -> ServiceResult<wire::ListCaseSwarmEventsResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        self.case(&db, &input.case_id).await?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = page_offset(cursor)?;
        let (records, next) = owner::list::<owner::CaseSwarmEvent>(
            &db,
            &self.actor.tenant,
            &input.case_id,
            offset,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListCaseSwarmEventsResponse {
            records: records.into_iter().map(case_swarm_event_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_knowledge_suggestion(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordKnowledgeSuggestionRequest>,
    ) -> ServiceResult<wire::RecordKnowledgeSuggestionResponse> {
        let input = req.to_owned_message();
        let operation = "RecordKnowledgeSuggestion";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), true)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::KnowledgeSuggestionEvent>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::RecordKnowledgeSuggestionResponse {
                record: knowledge_suggestion_event_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        let case = self
            .check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        checked_id(&input.suggestion_id)?;
        let found = self
            .search(knowledge_wire::SearchArticlesRequest {
                query: query_for(&case, &input.query)?,
                locale: input.locale.clone(),
                page: core_v2::PageRequest {
                    page_size: 100,
                    page_token: input.search_page_token.clone(),
                    ..Default::default()
                }
                .into(),
                ..Default::default()
            })
            .await?;
        let revision = found
            .revisions
            .into_iter()
            .find(|r| {
                r.article_id == input.article_id
                    && r.revision_id == input.revision_id
                    && r.locale == input.locale
                    && r.status
                        == knowledge_wire::ArticleRevisionStatus::ARTICLE_REVISION_STATUS_PUBLISHED
            })
            .ok_or_else(|| ConnectError::not_found("SUPPORT_PUBLISHED_SUGGESTION_NOT_FOUND"))?;
        let title = revision
            .content
            .as_option()
            .ok_or_else(|| ConnectError::internal("SUPPORT_KNOWLEDGE_CONTENT_MISSING"))?
            .title
            .clone();
        let row = owner::KnowledgeSuggestionEvent {
            case_id: input.case_id,
            suggestion_id: input.suggestion_id,
            version,
            case_version: input.case_version,
            article_id: input.article_id,
            revision_id: input.revision_id,
            locale: input.locale,
            title,
            outcome: "suggested".to_owned(),
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::RecordKnowledgeSuggestionResponse {
            record: knowledge_suggestion_event_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_knowledge_suggestion_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListKnowledgeSuggestionEventsRequest>,
    ) -> ServiceResult<wire::ListKnowledgeSuggestionEventsResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        self.case(&db, &input.case_id).await?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = page_offset(cursor)?;
        let (records, next) = owner::list::<owner::KnowledgeSuggestionEvent>(
            &db,
            &self.actor.tenant,
            &input.case_id,
            offset,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListKnowledgeSuggestionEventsResponse {
            records: records
                .into_iter()
                .map(knowledge_suggestion_event_wire)
                .collect(),
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_feedback_survey(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveFeedbackSurveyRequest>,
    ) -> ServiceResult<wire::SaveFeedbackSurveyResponse> {
        let input = req.to_owned_message();
        let operation = "SaveFeedbackSurvey";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::FeedbackSurvey>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::SaveFeedbackSurveyResponse {
                record: feedback_survey_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        checked_id(&input.survey_id)?;
        survey_kind(&input.kind)?;
        crm_support::required_text(&input.question, 4000)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let row = owner::FeedbackSurvey {
            survey_id: input.survey_id,
            version,
            kind: input.kind,
            question: input.question,
            active: i64::from(input.active),
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::SaveFeedbackSurveyResponse {
            record: feedback_survey_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_feedback_surveys(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListFeedbackSurveysRequest>,
    ) -> ServiceResult<wire::ListFeedbackSurveysResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = page_offset(cursor)?;
        let (records, next) =
            owner::list::<owner::FeedbackSurvey>(&db, &self.actor.tenant, "", offset, size)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListFeedbackSurveysResponse {
            records: records.into_iter().map(feedback_survey_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn capture_case_feedback(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CaptureCaseFeedbackRequest>,
    ) -> ServiceResult<wire::CaptureCaseFeedbackResponse> {
        let input = req.to_owned_message();
        let operation = "CaptureCaseFeedback";
        let (key, _version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), true)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::CaseFeedback>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::CaptureCaseFeedbackResponse {
                record: case_feedback_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        self.check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        checked_id(&input.survey_id)?;
        let survey = owner::current_survey(&db, &self.actor.tenant, &input.survey_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_SURVEY_NOT_FOUND"))?;
        if survey.version != input.survey_version || survey.active != 1 {
            return Err(ConnectError::failed_precondition(
                "SUPPORT_SURVEY_NOT_CURRENT",
            ));
        }
        crm_support::depth::validate_score(survey_kind(&survey.kind)?, input.score)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        crm_support::required_text(&input.consent_evidence, 4000)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let respondent_key = crm_support::required_text(&input.respondent_key, 200)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        if respondent_key != input.respondent_key {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_RESPONDENT_KEY_INVALID",
            ));
        }
        if input.comment.len() > 4000 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_FEEDBACK_COMMENT_INVALID",
            ));
        }
        let row = owner::CaseFeedback {
            survey_id: input.survey_id,
            survey_version: input.survey_version,
            case_id: input.case_id,
            case_version: input.case_version,
            respondent_key: input.respondent_key,
            score: input.score,
            comment: input.comment,
            consent_evidence: input.consent_evidence,
            actor: String::new(),
            occurred_at: 0,
            request_id: String::new(),
        };
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::CaptureCaseFeedbackResponse {
            record: case_feedback_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_feedback(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseFeedbackRequest>,
    ) -> ServiceResult<wire::ListCaseFeedbackResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        self.case(&db, &input.case_id).await?;
        let (cursor, size) = page(input.page.as_option())?;
        let offset = page_offset(cursor)?;
        let (records, next) = owner::list::<owner::CaseFeedback>(
            &db,
            &self.actor.tenant,
            &input.case_id,
            offset,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListCaseFeedbackResponse {
            records: records.into_iter().map(case_feedback_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.admin(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_knowledge_outcome(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordKnowledgeOutcomeRequest>,
    ) -> ServiceResult<wire::RecordKnowledgeOutcomeResponse> {
        let input = req.to_owned_message();
        let operation = "RecordKnowledgeOutcome";
        let (key, version, fingerprint) =
            self.prepare(operation, &input, input.precondition.as_option(), false)?;
        let db = self.d1()?;
        let ctx = self.context(&db, &key);
        if let Some((record, receipt)) = self
            .replay::<owner::KnowledgeSuggestionEvent>(operation, &ctx, &fingerprint)
            .await?
        {
            return RpcResponse::ok(wire::RecordKnowledgeOutcomeResponse {
                record: knowledge_suggestion_event_wire(record).into(),
                receipt: receipt.into(),
                ..Default::default()
            });
        }
        if version <= 1 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_SUGGESTION_VERSION_REQUIRED",
            ));
        }
        self.check_case_version(&db, &input.case_id, input.case_version)
            .await?;
        checked_id(&input.suggestion_id)?;
        let mut row = owner::current_suggestion(
            &db,
            &self.actor.tenant,
            &input.case_id,
            &input.suggestion_id,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
        .ok_or_else(|| ConnectError::not_found("SUPPORT_SUGGESTION_NOT_FOUND"))?;
        if row.version != version - 1 {
            if let Some((record, receipt)) = self
                .replay::<owner::KnowledgeSuggestionEvent>(operation, &ctx, &fingerprint)
                .await?
            {
                return RpcResponse::ok(wire::RecordKnowledgeOutcomeResponse {
                    record: knowledge_suggestion_event_wire(record).into(),
                    receipt: receipt.into(),
                    ..Default::default()
                });
            }
            return Err(ConnectError::new(
                connectrpc::error::ErrorCode::Aborted,
                "SUPPORT_SUGGESTION_VERSION_CONFLICT",
            ));
        }
        crm_support::depth::validate_outcome(outcome(&row.outcome)?, outcome(&input.outcome)?)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        row.version = version;
        row.case_version = input.case_version;
        row.outcome = input.outcome;
        let (record, receipt) = self.write(operation, &ctx, &fingerprint, &row).await?;
        RpcResponse::ok(wire::RecordKnowledgeOutcomeResponse {
            record: knowledge_suggestion_event_wire(record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn search_case_knowledge(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SearchCaseKnowledgeRequest>,
    ) -> ServiceResult<wire::SearchCaseKnowledgeResponse> {
        let input = req.to_owned_message();
        let case = self.case(&self.d1()?, &input.case_id).await?;
        let result = self
            .search(knowledge_wire::SearchArticlesRequest {
                query: query_for(&case, &input.query)?,
                locale: input.locale,
                page: input.page,
                ..Default::default()
            })
            .await?;
        RpcResponse::ok(wire::SearchCaseKnowledgeResponse {
            revisions: result.revisions,
            page_info: result.page_info,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_deflection_metrics(
        &self,
        _ctx: RequestContext,
        _req: ServiceRequest<'_, wire::GetDeflectionMetricsRequest>,
    ) -> ServiceResult<wire::GetDeflectionMetricsResponse> {
        let result = owner::deflection(&self.d1()?, &self.actor.tenant)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::GetDeflectionMetricsResponse {
            suggested: result.suggested,
            solved: result.solved,
            case_needed: result.case_needed,
            ..Default::default()
        })
    }
}
