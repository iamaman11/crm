//! Typed wire conversion for the original Sales cadence owner.
use super::*;
use crate::sales_cadences as owner;
use crm_sales::cadence::{CadenceAction, CadenceCondition, CadenceDefinition, CadenceStep};
use proto::crm::sales::v2 as wire;

type Outcome<T> = std::result::Result<T, ConnectError>;
pub(super) struct CadenceV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for CadenceV2Service {
    const OWNER: &'static str = crm_sales::MODULE_ID;
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_CADENCE_STEP_INVALID")
}
fn domain_step(s: wire::CadenceStepInput) -> Outcome<CadenceStep> {
    use wire::{CadenceActionKind as A, CadenceConditionKind as C};
    let has_template = !s.template_id.is_empty() || s.template_version != 0;
    let action = if s.action == A::CADENCE_ACTION_KIND_EMAIL_INTENT && s.subject.is_empty() {
        CadenceAction::EmailIntent {
            template_id: s.template_id,
            template_version: s.template_version,
        }
    } else if has_template {
        return Err(invalid());
    } else if s.action == A::CADENCE_ACTION_KIND_TASK {
        CadenceAction::Task { subject: s.subject }
    } else if s.action == A::CADENCE_ACTION_KIND_CALL {
        CadenceAction::Call { subject: s.subject }
    } else if s.action == A::CADENCE_ACTION_KIND_MEETING {
        CadenceAction::Meeting { subject: s.subject }
    } else if s.action == A::CADENCE_ACTION_KIND_MANUAL {
        CadenceAction::Manual { subject: s.subject }
    } else if s.action == A::CADENCE_ACTION_KIND_WAIT && s.subject.is_empty() {
        CadenceAction::Wait
    } else {
        return Err(invalid());
    };
    if s.minimum_deal_probability_basis_points.is_some()
        && s.condition != C::CADENCE_CONDITION_KIND_DEAL_PROBABILITY_AT_LEAST
    {
        return Err(invalid());
    }
    let condition =
        if s.condition == C::CADENCE_CONDITION_KIND_STAGE_EQUALS && s.minimum_score.is_none() {
            CadenceCondition::StageEquals {
                stage_id: s.stage_id,
            }
        } else if !s.stage_id.is_empty() {
            return Err(invalid());
        } else if s.condition == C::CADENCE_CONDITION_KIND_SCORE_AT_LEAST {
            CadenceCondition::ScoreAtLeast {
                score: s.minimum_score.ok_or_else(invalid)?,
            }
        } else if s.minimum_score.is_some() {
            return Err(invalid());
        } else if s.condition == C::CADENCE_CONDITION_KIND_DEAL_PROBABILITY_AT_LEAST {
            CadenceCondition::DealProbabilityAtLeast {
                basis_points: s
                    .minimum_deal_probability_basis_points
                    .ok_or_else(invalid)?,
            }
        } else if s.condition == C::CADENCE_CONDITION_KIND_ALWAYS {
            CadenceCondition::Always
        } else if s.condition == C::CADENCE_CONDITION_KIND_ACTIVITY_COMPLETED {
            CadenceCondition::ActivityCompleted
        } else {
            return Err(invalid());
        };
    Ok(CadenceStep {
        delay_seconds: s.delay_seconds,
        condition,
        otherwise: s.otherwise_step,
        action,
    })
}
pub(super) fn project_step(s: CadenceStep) -> wire::CadenceStepInput {
    use wire::{CadenceActionKind as A, CadenceConditionKind as C};
    let mut out = wire::CadenceStepInput {
        delay_seconds: s.delay_seconds,
        otherwise_step: s.otherwise,
        ..Default::default()
    };
    out.action = match s.action {
        CadenceAction::Task { subject } => {
            out.subject = subject;
            A::CADENCE_ACTION_KIND_TASK
        }
        CadenceAction::Call { subject } => {
            out.subject = subject;
            A::CADENCE_ACTION_KIND_CALL
        }
        CadenceAction::Meeting { subject } => {
            out.subject = subject;
            A::CADENCE_ACTION_KIND_MEETING
        }
        CadenceAction::Manual { subject } => {
            out.subject = subject;
            A::CADENCE_ACTION_KIND_MANUAL
        }
        CadenceAction::EmailIntent {
            template_id,
            template_version,
        } => {
            out.template_id = template_id;
            out.template_version = template_version;
            A::CADENCE_ACTION_KIND_EMAIL_INTENT
        }
        CadenceAction::Wait => A::CADENCE_ACTION_KIND_WAIT,
    }
    .into();
    out.condition = match s.condition {
        CadenceCondition::Always => C::CADENCE_CONDITION_KIND_ALWAYS,
        CadenceCondition::ActivityCompleted => C::CADENCE_CONDITION_KIND_ACTIVITY_COMPLETED,
        CadenceCondition::StageEquals { stage_id } => {
            out.stage_id = stage_id;
            C::CADENCE_CONDITION_KIND_STAGE_EQUALS
        }
        CadenceCondition::ScoreAtLeast { score } => {
            out.minimum_score = Some(score);
            C::CADENCE_CONDITION_KIND_SCORE_AT_LEAST
        }
        CadenceCondition::DealProbabilityAtLeast { basis_points } => {
            out.minimum_deal_probability_basis_points = Some(basis_points);
            C::CADENCE_CONDITION_KIND_DEAL_PROBABILITY_AT_LEAST
        }
    }
    .into();
    out
}
fn projection(value: CadenceDefinition) -> wire::CadenceDefinitionVersion {
    let steps = value.steps.into_iter().map(project_step).collect();
    wire::CadenceDefinitionVersion {
        cadence_id: value.cadence_id,
        version: value.version,
        name: value.name,
        purpose: value.purpose,
        steps,
        ..Default::default()
    }
}
impl CadenceV2Service {
    fn db(&self) -> Outcome<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("SALES_CADENCE_STORAGE_UNAVAILABLE"))
    }
}
impl wire::SalesCadenceService for CadenceV2Service {
    #[worker::send]
    async fn publish_cadence_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishCadenceVersionRequest>,
    ) -> ServiceResult<wire::PublishCadenceVersionResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let steps = input
            .steps
            .into_iter()
            .map(domain_step)
            .collect::<Outcome<Vec<_>>>()?;
        let saved = owner::publish(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
                expected,
            },
            CadenceDefinition {
                cadence_id: input.cadence_id,
                version: 1,
                name: input.name,
                purpose: input.purpose,
                steps,
            },
        )
        .await?;
        RpcResponse::ok(wire::PublishCadenceVersionResponse {
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.resource_version()?,
                replayed: saved.request_id != self.request_id,
                original_request_id: Some(saved.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_cadence_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCadenceVersionRequest>,
    ) -> ServiceResult<wire::GetCadenceVersionResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let definition = owner::get(&db, &self.actor.tenant, &input.cadence_id, input.version)
            .await?
            .ok_or_else(|| ConnectError::not_found("SALES_CADENCE_NOT_FOUND"))?;
        let mut confirmed = None;
        if let Some(key) = input.receipt_idempotency_key
            && let Some(saved) = owner::receipt(&db, &self.actor.tenant, &key).await?
            && saved.cadence_id == input.cadence_id
        {
            confirmed = Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: saved.resource_version()?,
                original_request_id: saved.request_id,
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::GetCadenceVersionResponse {
            definition: Some(projection(definition)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_cadence_versions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCadenceVersionsRequest>,
    ) -> ServiceResult<wire::ListCadenceVersionsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 50), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 50 } else { p.page_size },
            )
        });
        let (items, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            input.cadence_id.as_deref(),
            cursor,
            size,
        )
        .await?;
        RpcResponse::ok(wire::ListCadenceVersionsResponse {
            definitions: items.into_iter().map(projection).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
