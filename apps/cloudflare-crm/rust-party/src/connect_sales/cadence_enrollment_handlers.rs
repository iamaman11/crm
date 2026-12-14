//! Generated Sales participation service and explicit typed commands.
use super::*;
use crate::cadence_enrollments as owner;
use crm_sales::cadence::CadenceState;
use proto::crm::sales::v2 as wire;

type Outcome<T> = std::result::Result<T, ConnectError>;
pub(super) struct CadenceEnrollmentV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for CadenceEnrollmentV2Service {
    const OWNER: &'static str = crm_sales::MODULE_ID;
}
impl CadenceEnrollmentV2Service {
    fn db(&self) -> Outcome<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("SALES_CADENCE_STORAGE_UNAVAILABLE"))
    }
    fn op<'a>(&'a self, key: &'a str) -> owner::Mutation<'a> {
        owner::Mutation {
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }
    fn receipt(&self, s: &owner::Saved) -> Outcome<core_v2::MutationReceipt> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: s.resource_version()?,
            replayed: s.request_id != self.request_id,
            original_request_id: Some(s.request_id.clone()),
            ..Default::default()
        })
    }
}
impl CadenceEnrollmentV2Service {
    async fn enroll_one(
        &self,
        db: &D1Database,
        input: wire::EnrollCadenceRequest,
    ) -> Outcome<core_v2::MutationReceipt> {
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let followup_source = input
            .followup_source
            .as_option()
            .map(parse_followup_source)
            .transpose()?;
        let saved = owner::enroll(
            db,
            self.op(&key),
            owner::Input {
                enrollment_id: input.enrollment_id,
                cadence_id: input.cadence_id,
                cadence_version: input.cadence_version,
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                account_id: input.account_id,
                deal_id: input.deal_id,
                campaign_id: input.campaign_id,
                campaign_version: input.campaign_version,
                segment_id: input.segment_id,
                segment_version: input.segment_version,
                assignee_identity: input.assignee_identity,
                timezone: input.timezone,
                followup_source,
            },
        )
        .await?;
        self.receipt(&saved)
    }
    async fn change_one(
        &self,
        db: &D1Database,
        input: wire::ChangeCadenceEnrollmentRequest,
    ) -> Outcome<core_v2::MutationReceipt> {
        use wire::CadenceEnrollmentCommand as C;
        let invalid = || ConnectError::invalid_argument("SALES_CADENCE_COMMAND_INVALID");
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let command = if input.command == C::CADENCE_ENROLLMENT_COMMAND_ASSESS {
            if input.assignee_identity.is_some() {
                return Err(invalid());
            }
            owner::Command::Assess {
                score: input.assessment_score.ok_or_else(invalid)?,
                reason: input.assessment_reason.ok_or_else(invalid)?,
            }
        } else if input.assessment_score.is_some() || input.assessment_reason.is_some() {
            return Err(invalid());
        } else if input.command == C::CADENCE_ENROLLMENT_COMMAND_REASSIGN {
            owner::Command::Reassign(input.assignee_identity.ok_or_else(invalid)?)
        } else if input.assignee_identity.is_some() {
            return Err(invalid());
        } else if input.command == C::CADENCE_ENROLLMENT_COMMAND_PAUSE {
            owner::Command::Pause
        } else if input.command == C::CADENCE_ENROLLMENT_COMMAND_RESUME {
            owner::Command::Resume
        } else if input.command == C::CADENCE_ENROLLMENT_COMMAND_CANCEL {
            owner::Command::Cancel
        } else {
            return Err(invalid());
        };
        let saved = owner::change(
            db,
            self.op(&key),
            &input.enrollment_id,
            expected.ok_or_else(invalid)?,
            command,
        )
        .await?;
        self.receipt(&saved)
    }
}

fn parse_followup_source(value: &wire::CadenceFollowupSource) -> Outcome<owner::FollowupSource> {
    use wire::cadence_followup_source::Source;
    match value.source.as_ref() {
        Some(Source::SupportCase(case)) => Ok(owner::FollowupSource::SupportCase {
            case_id: case.case_id.clone(),
            case_version: case.case_version,
        }),
        Some(Source::RiskEvaluation(risk)) => Ok(owner::FollowupSource::RiskEvaluation {
            playbook_id: risk.playbook_id.clone(),
            playbook_version: risk.playbook_version,
            snapshot_id: risk.snapshot_id.clone(),
        }),
        None => Err(ConnectError::invalid_argument(
            "SALES_CADENCE_SOURCE_REQUIRED",
        )),
    }
}

fn followup_wire(raw: &str) -> Outcome<wire::CadenceFollowupEvidence> {
    use wire::cadence_followup_source::Source;
    let value: owner::FollowupEvidence = serde_json::from_str(raw)
        .map_err(|_| ConnectError::internal("SALES_CADENCE_SOURCE_DECODE_FAILED"))?;
    let source = match value.source {
        owner::FollowupSource::SupportCase {
            case_id,
            case_version,
        } => Source::SupportCase(Box::new(wire::CadenceCaseSource {
            case_id,
            case_version,
            ..Default::default()
        })),
        owner::FollowupSource::RiskEvaluation {
            playbook_id,
            playbook_version,
            snapshot_id,
        } => Source::RiskEvaluation(Box::new(wire::CadenceRiskSource {
            playbook_id,
            playbook_version,
            snapshot_id,
            ..Default::default()
        })),
    };
    Ok(wire::CadenceFollowupEvidence {
        source: Some(wire::CadenceFollowupSource {
            source: Some(source),
            ..Default::default()
        })
        .into(),
        original_request_id: value.original_request_id,
        task_id: value.task_id,
        task_version: value.task_version,
        task_request_id: value.task_request_id,
        ..Default::default()
    })
}

fn projection(row: owner::Row) -> Outcome<wire::CadenceParticipation> {
    use wire::CadenceEnrollmentStatus as S;
    let value = row.value()?;
    let started_at_unix_nanos = row.started()?;
    let status = match value.state {
        CadenceState::Active => S::CADENCE_ENROLLMENT_STATUS_ACTIVE,
        CadenceState::Paused => S::CADENCE_ENROLLMENT_STATUS_PAUSED,
        CadenceState::Claimed { .. } => S::CADENCE_ENROLLMENT_STATUS_CLAIMED,
        CadenceState::Unknown { .. } => S::CADENCE_ENROLLMENT_STATUS_UNKNOWN,
        CadenceState::Completed => S::CADENCE_ENROLLMENT_STATUS_COMPLETED,
        CadenceState::Stopped { .. } => S::CADENCE_ENROLLMENT_STATUS_STOPPED,
    };
    let due_at_unix_nanos = if matches!(
        value.state,
        CadenceState::Completed | CadenceState::Stopped { .. }
    ) {
        None
    } else {
        Some(
            value
                .due_at()
                .map_err(|_| ConnectError::unavailable("SALES_CADENCE_STATE_INVALID"))?,
        )
    };
    let planned_step = if due_at_unix_nanos.is_some() {
        Some(super::cadence_handlers::project_step(
            value
                .definition
                .steps
                .get(value.step as usize)
                .ok_or_else(|| ConnectError::unavailable("SALES_CADENCE_STATE_INVALID"))?
                .clone(),
        ))
    } else {
        None
    };
    let total_steps = value.definition.steps.len() as u32;
    let campaign_version = row
        .campaign_version
        .as_ref()
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| ConnectError::unavailable("SALES_CADENCE_STATE_INVALID"))
        })
        .transpose()?;
    let segment_version = row
        .segment_version
        .as_ref()
        .map(|v| {
            v.parse::<i64>()
                .map_err(|_| ConnectError::unavailable("SALES_CADENCE_STATE_INVALID"))
        })
        .transpose()?;
    Ok(wire::CadenceParticipation {
        enrollment_id: row.id,
        cadence_id: value.definition.cadence_id,
        cadence_version: value.definition.version,
        cadence_name: value.definition.name,
        party_id: value.party_id,
        contact_point_id: value.contact_point_id,
        account_id: row.account_id,
        deal_id: row.deal_id,
        campaign_id: row.campaign_id,
        campaign_version,
        segment_id: row.segment_id,
        segment_version,
        assessment_score: value.assessment.as_ref().map(|a| a.score),
        assessment_reason: value.assessment.map(|a| a.reason),
        assignee_identity: row.assignee_identity,
        timezone: row.timezone,
        status: status.into(),
        version: value.version,
        step: value.step,
        total_steps,
        started_at_unix_nanos,
        due_at_unix_nanos,
        planned_step: planned_step.into(),
        last_task_id: row.last_task_id,
        last_task_request_id: row.last_task_request_id,
        outcome_code: row.outcome_code,
        followup_evidence: row
            .followup_evidence
            .as_deref()
            .map(followup_wire)
            .transpose()?
            .into(),
        ..Default::default()
    })
}
impl wire::CadenceEnrollmentService for CadenceEnrollmentV2Service {
    #[worker::send]
    async fn enroll_cadence(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::EnrollCadenceRequest>,
    ) -> ServiceResult<wire::EnrollCadenceResponse> {
        let input = req.to_owned_message();
        let receipt = self.enroll_one(&self.db()?, input).await?;
        RpcResponse::ok(wire::EnrollCadenceResponse {
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn change_cadence_enrollment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeCadenceEnrollmentRequest>,
    ) -> ServiceResult<wire::ChangeCadenceEnrollmentResponse> {
        let input = req.to_owned_message();
        let receipt = self.change_one(&self.db()?, input).await?;
        RpcResponse::ok(wire::ChangeCadenceEnrollmentResponse {
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_cadence_enrollment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCadenceEnrollmentRequest>,
    ) -> ServiceResult<wire::GetCadenceEnrollmentResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let row = owner::get(&db, &self.actor.tenant, &input.enrollment_id, input.version).await?;
        let mut confirmed = None;
        if let Some(key) = input.receipt_idempotency_key
            && let Some(s) = owner::receipt(&db, &self.actor.tenant, &key).await?
            && s.enrollment_id == input.enrollment_id
        {
            confirmed = Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: s.resource_version()?,
                original_request_id: s.request_id,
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::GetCadenceEnrollmentResponse {
            enrollment: Some(projection(row)?).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_cadence_enrollments(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCadenceEnrollmentsRequest>,
    ) -> ServiceResult<wire::ListCadenceEnrollmentsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        use wire::CadenceEnrollmentStatus as S;
        let status = match input.status {
            None => None,
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_ACTIVE => Some("active"),
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_PAUSED => Some("paused"),
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_CLAIMED => Some("claimed"),
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_UNKNOWN => Some("unknown"),
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_COMPLETED => Some("completed"),
            Some(s) if s == S::CADENCE_ENROLLMENT_STATUS_STOPPED => Some("stopped"),
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_CADENCE_STATUS_INVALID",
                ));
            }
        };
        let (rows, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            owner::ListFilter {
                cadence: input.cadence_id.as_deref(),
                enrollment: input.enrollment_id.as_deref(),
                campaign: input.campaign_id.as_deref(),
                status,
                assignee: input.assignee_identity.as_deref(),
                team: input.team_id.as_deref(),
                deal: input.deal_id.as_deref(),
                order_by_due: input.order_by_due,
            },
            cursor,
            size,
        )
        .await?;
        let enrollments = rows
            .into_iter()
            .map(projection)
            .collect::<Outcome<Vec<_>>>()?;
        RpcResponse::ok(wire::ListCadenceEnrollmentsResponse {
            enrollments,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
