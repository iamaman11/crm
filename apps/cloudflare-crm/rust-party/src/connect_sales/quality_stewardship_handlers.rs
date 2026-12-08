//! Typed Data Quality governance RPCs over the original crm-data-quality owner.
//! Party master values and human membership remain owned by crm.parties/crm.access.
use super::proto::crm::data_quality::v3 as wire;
use super::*;
use crm_data_quality::{
    ComponentKey, PartyCompletenessComponent, PartyCompletenessProfileVersion,
    PartyCompletenessResult, PartyEvaluationJob, PartyFinding, PartyFindingObservation,
    PartyFindingStatus, PartyQualityEvaluator, PartyQualityRule, PartyRuleSetVersion,
    QualitySeverity, RuleKey,
};

pub(super) struct DataQualityStewardshipV3Service {
    env: Arc<Env>,
    actor: access::Actor,
    request_id: String,
}
impl OwnedService for DataQualityStewardshipV3Service {
    const OWNER: &'static str = crm_data_quality::MODULE_ID;
}
impl DataQualityStewardshipV3Service {
    pub(super) fn new(env: Arc<Env>, actor: access::Actor, request_id: String) -> Self {
        Self {
            env,
            actor,
            request_id,
        }
    }
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn admin(&self) -> std::result::Result<(), ConnectError> {
        if self.actor.role == "admin" {
            Ok(())
        } else {
            Err(ConnectError::permission_denied(
                "DATA_QUALITY_ADMIN_REQUIRED",
            ))
        }
    }
    fn receipt<T>(saved: &data_quality::Saved<T>) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: String::new(),
            resource_version: saved.version,
            replayed: saved.replayed,
            original_request_id: saved.original_request_id.clone(),
            ..Default::default()
        }
    }
    fn confirmed_mutation(
        proof: Option<data_quality::CommitEvidence>,
        operation: &str,
        resource_id: Option<&str>,
        request_id: &str,
    ) -> Option<core_v2::MutationCommitEvidence> {
        let proof = proof?;
        if proof.operation != operation
            || resource_id.is_some_and(|expected| expected != proof.resource_id)
        {
            return None;
        }
        Some(core_v2::MutationCommitEvidence {
            request_id: request_id.to_owned(),
            resource_version: proof.resource_version,
            original_request_id: proof.original_request_id,
            ..Default::default()
        })
    }
    fn quality_error(error: worker::Error) -> ConnectError {
        let diagnostic = format!("{error:?}");
        if diagnostic.contains("NOT_FOUND") || diagnostic.contains("PARTIES_NOT_FOUND") {
            return ConnectError::not_found("DATA_QUALITY_RECORD_NOT_FOUND");
        }
        if diagnostic.contains("ADMIN_REQUIRED")
            || diagnostic.contains("ASSIGNEE_NOT_ACTIVE_ADMIN")
            || diagnostic.contains("STEWARD_ACTOR_MISMATCH")
            || diagnostic.contains("IDEMPOTENCY_ACTOR_MISMATCH")
        {
            return ConnectError::permission_denied("DATA_QUALITY_PERMISSION_DENIED");
        }
        if diagnostic.contains("CONFLICT")
            || diagnostic.contains("STALE_OBSERVATION")
            || diagnostic.contains("SOURCE_STALE")
        {
            return ConnectError::aborted("DATA_QUALITY_VERSION_CONFLICT");
        }
        if diagnostic.contains("INVALID")
            || diagnostic.contains("REQUIRED")
            || diagnostic.contains("MISMATCH")
        {
            return ConnectError::invalid_argument("DATA_QUALITY_INPUT_INVALID");
        }
        ConnectError::internal("DATA_QUALITY_OWNER_FAILED")
    }
    fn rule_set_from_wire(
        value: &wire::PartyRuleSetDefinition,
    ) -> std::result::Result<PartyRuleSetVersion, ConnectError> {
        if value.evaluator_semantic_version != wire::PartyQualityEvaluatorSemanticVersion::PARTY_QUALITY_EVALUATOR_SEMANTIC_VERSION_V1 {
            return Err(ConnectError::invalid_argument("DATA_QUALITY_EVALUATOR_VERSION_UNSUPPORTED"));
        }
        let mut rules = Vec::with_capacity(value.rules.len());
        for item in &value.rules {
            let key = RuleKey::try_new(item.rule_key.clone())
                .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_RULE_KEY_INVALID"))?;
            let severity = match item.severity {
                x if x == wire::QualitySeverity::QUALITY_SEVERITY_INFO => QualitySeverity::Info,
                x if x == wire::QualitySeverity::QUALITY_SEVERITY_WARNING => {
                    QualitySeverity::Warning
                }
                x if x == wire::QualitySeverity::QUALITY_SEVERITY_ERROR => QualitySeverity::Error,
                x if x == wire::QualitySeverity::QUALITY_SEVERITY_CRITICAL => {
                    QualitySeverity::Critical
                }
                _ => {
                    return Err(ConnectError::invalid_argument(
                        "DATA_QUALITY_SEVERITY_INVALID",
                    ));
                }
            };
            let evaluator = match item.evaluator.as_ref() {
                Some(wire::party_quality_rule::Evaluator::DisplayNameMinUtf8Bytes(input)) => {
                    PartyQualityEvaluator::display_name_min_utf8_bytes(input.minimum_utf8_bytes)
                        .map_err(|_| {
                            ConnectError::invalid_argument("DATA_QUALITY_EVALUATOR_INVALID")
                        })?
                }
                Some(
                    wire::party_quality_rule::Evaluator::DisplayNamePlaceholderExactAsciiCasefold(
                        input,
                    ),
                ) => PartyQualityEvaluator::display_name_placeholder_exact_ascii_casefold(
                    input.placeholder_tokens.clone(),
                )
                .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_EVALUATOR_INVALID"))?,
                None => {
                    return Err(ConnectError::invalid_argument(
                        "DATA_QUALITY_EVALUATOR_REQUIRED",
                    ));
                }
            };
            rules.push(
                PartyQualityRule::try_new(
                    key,
                    severity,
                    evaluator,
                    item.title.clone(),
                    item.remediation_guidance.clone(),
                )
                .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_RULE_INVALID"))?,
            );
        }
        PartyRuleSetVersion::publish(rules)
            .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_RULE_SET_INVALID"))
    }
    fn rule_set_wire(value: &PartyRuleSetVersion) -> wire::PartyRuleSetVersion {
        let rules = value.rules().iter().map(|rule| {
            let evaluator = match rule.evaluator() {
                PartyQualityEvaluator::DisplayNameMinUtf8Bytes(input) =>
                    wire::party_quality_rule::Evaluator::DisplayNameMinUtf8Bytes(
                        Box::new(wire::PartyDisplayNameMinUtf8BytesEvaluator {
                            minimum_utf8_bytes: input.minimum_utf8_bytes(), ..Default::default()
                        })),
                PartyQualityEvaluator::DisplayNamePlaceholderExactAsciiCasefold(input) =>
                    wire::party_quality_rule::Evaluator::DisplayNamePlaceholderExactAsciiCasefold(
                        Box::new(wire::PartyDisplayNamePlaceholderExactAsciiCasefoldEvaluator {
                            placeholder_tokens: input.placeholder_tokens().to_vec(), ..Default::default()
                        })),
            };
            wire::PartyQualityRule {
                rule_key: rule.rule_key().as_str().to_owned(),
                severity: match rule.severity() {
                    QualitySeverity::Info => wire::QualitySeverity::QUALITY_SEVERITY_INFO,
                    QualitySeverity::Warning => wire::QualitySeverity::QUALITY_SEVERITY_WARNING,
                    QualitySeverity::Error => wire::QualitySeverity::QUALITY_SEVERITY_ERROR,
                    QualitySeverity::Critical => wire::QualitySeverity::QUALITY_SEVERITY_CRITICAL,
                }.into(),
                evaluator: Some(evaluator),
                title: rule.title().to_owned(),
                remediation_guidance: rule.remediation_guidance().to_owned(),
                ..Default::default()
            }
        }).collect();
        wire::PartyRuleSetVersion {
            rule_set_version_ref: Some(wire::PartyRuleSetVersionRef {
                rule_set_version_id: value.version_id().as_str().to_owned(), ..Default::default()
            }).into(),
            definition: Some(wire::PartyRuleSetDefinition {
                evaluator_semantic_version: wire::PartyQualityEvaluatorSemanticVersion::PARTY_QUALITY_EVALUATOR_SEMANTIC_VERSION_V1.into(),
                rules,
                ..Default::default()
            }).into(),
            ..Default::default()
        }
    }
    async fn profile_from_wire(
        &self,
        value: &wire::PartyCompletenessProfileDefinition,
    ) -> std::result::Result<PartyCompletenessProfileVersion, ConnectError> {
        if value.completeness_semantic_version
            != wire::PartyCompletenessSemanticVersion::PARTY_COMPLETENESS_SEMANTIC_VERSION_V1
        {
            return Err(ConnectError::invalid_argument(
                "DATA_QUALITY_COMPLETENESS_VERSION_UNSUPPORTED",
            ));
        }
        let rule_set_id = value
            .rule_set_version_ref
            .as_option()
            .map(|r| r.rule_set_version_id.clone())
            .filter(|id| !id.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_RULE_SET_REQUIRED"))?;
        let db = self.d1()?;
        let rule_set = data_quality::get_rule_set(&db, &self.actor.tenant, &rule_set_id)
            .await
            .map_err(Self::quality_error)?
            .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_RULE_SET_NOT_FOUND"))?;
        let components = value
            .components
            .iter()
            .map(|item| {
                PartyCompletenessComponent::try_new(
                    ComponentKey::try_new(item.component_key.clone()).map_err(|_| {
                        ConnectError::invalid_argument("DATA_QUALITY_COMPONENT_KEY_INVALID")
                    })?,
                    RuleKey::try_new(item.rule_key.clone()).map_err(|_| {
                        ConnectError::invalid_argument("DATA_QUALITY_RULE_KEY_INVALID")
                    })?,
                    item.weight_basis_points,
                )
                .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_COMPONENT_INVALID"))
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        PartyCompletenessProfileVersion::publish(&rule_set, components)
            .map_err(|_| ConnectError::invalid_argument("DATA_QUALITY_PROFILE_INVALID"))
    }
    fn profile_wire(
        value: &PartyCompletenessProfileVersion,
    ) -> wire::PartyCompletenessProfileVersion {
        wire::PartyCompletenessProfileVersion {
            completeness_profile_version_ref: Some(wire::PartyCompletenessProfileVersionRef {
                completeness_profile_version_id: value.version_id().as_str().to_owned(),
                ..Default::default()
            })
            .into(),
            definition: Some(wire::PartyCompletenessProfileDefinition {
                completeness_semantic_version:
                    wire::PartyCompletenessSemanticVersion::PARTY_COMPLETENESS_SEMANTIC_VERSION_V1
                        .into(),
                rule_set_version_ref: Some(wire::PartyRuleSetVersionRef {
                    rule_set_version_id: value.rule_set_version_id().as_str().to_owned(),
                    ..Default::default()
                })
                .into(),
                components: value
                    .components()
                    .iter()
                    .map(|component| wire::PartyCompletenessComponent {
                        component_key: component.component_key().as_str().to_owned(),
                        rule_key: component.rule_key().as_str().to_owned(),
                        weight_basis_points: component.weight_basis_points(),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        }
    }
    pub(super) fn job_wire(value: &PartyEvaluationJob, version: i64) -> wire::PartyEvaluationJob {
        wire::PartyEvaluationJob {
            evaluation_job_ref: Some(wire::PartyEvaluationJobRef {
                evaluation_job_id: value.job_id().as_str().to_owned(),
                ..Default::default()
            })
            .into(),
            party_id: value.party_id().as_str().to_owned(),
            rule_set_version_ref: Some(wire::PartyRuleSetVersionRef {
                rule_set_version_id: value.rule_set_version_id().to_owned(),
                ..Default::default()
            })
            .into(),
            completeness_profile_version_ref: Some(wire::PartyCompletenessProfileVersionRef {
                completeness_profile_version_id: value.profile_version_id().to_owned(),
                ..Default::default()
            })
            .into(),
            status: match value.status() {
                crm_data_quality::PartyEvaluationJobStatus::Created => {
                    wire::PartyEvaluationJobStatus::PARTY_EVALUATION_JOB_STATUS_CREATED
                }
                crm_data_quality::PartyEvaluationJobStatus::Staged => {
                    wire::PartyEvaluationJobStatus::PARTY_EVALUATION_JOB_STATUS_STAGED
                }
                crm_data_quality::PartyEvaluationJobStatus::Completed => {
                    wire::PartyEvaluationJobStatus::PARTY_EVALUATION_JOB_STATUS_COMPLETED
                }
            }
            .into(),
            evaluated_party_resource_version: value.party_resource_version().unwrap_or_default(),
            evaluated_rules: value.evaluated_rules(),
            failed_rules: value.failed_rules(),
            created_at: Some(ContactPointV2Service::timestamp(value.created_at())).into(),
            updated_at: Some(ContactPointV2Service::timestamp(value.updated_at())).into(),
            resource_version: version,
            ..Default::default()
        }
    }
    pub(super) fn completeness_wire(
        value: &PartyCompletenessResult,
    ) -> wire::PartyCompletenessResult {
        wire::PartyCompletenessResult {
            completeness_result_ref: Some(wire::PartyCompletenessResultRef {
                completeness_result_id: value.result_id().to_owned(),
                ..Default::default()
            })
            .into(),
            evaluation_job_ref: Some(wire::PartyEvaluationJobRef {
                evaluation_job_id: value.job_id().as_str().to_owned(),
                ..Default::default()
            })
            .into(),
            party_id: value.party_id().as_str().to_owned(),
            evaluated_party_resource_version: value.party_resource_version(),
            completeness_profile_version_ref: Some(wire::PartyCompletenessProfileVersionRef {
                completeness_profile_version_id: value.profile_version_id().to_owned(),
                ..Default::default()
            })
            .into(),
            score_basis_points: value.score_basis_points(),
            components: value
                .components()
                .iter()
                .map(|component| wire::PartyCompletenessComponentResult {
                    component_key: component.component_key().as_str().to_owned(),
                    rule_key: component.rule_key().as_str().to_owned(),
                    rule_outcome_id: component.rule_outcome_id().to_owned(),
                    awarded_basis_points: component.awarded_basis_points(),
                    ..Default::default()
                })
                .collect(),
            computed_at: Some(ContactPointV2Service::timestamp(value.computed_at())).into(),
            ..Default::default()
        }
    }
    pub(super) fn finding_wire(value: &PartyFinding, version: i64) -> wire::DataQualityFinding {
        wire::DataQualityFinding {
            finding_ref: Some(wire::DataQualityFindingRef {
                finding_id: value.finding_id().to_owned(),
                ..Default::default()
            })
            .into(),
            party_id: value.party_id().as_str().to_owned(),
            rule_set_version_ref: Some(wire::PartyRuleSetVersionRef {
                rule_set_version_id: value.rule_set_version_id().to_owned(),
                ..Default::default()
            })
            .into(),
            rule_key: value.rule_key().as_str().to_owned(),
            severity: match value.severity() {
                QualitySeverity::Info => wire::QualitySeverity::QUALITY_SEVERITY_INFO,
                QualitySeverity::Warning => wire::QualitySeverity::QUALITY_SEVERITY_WARNING,
                QualitySeverity::Error => wire::QualitySeverity::QUALITY_SEVERITY_ERROR,
                QualitySeverity::Critical => wire::QualitySeverity::QUALITY_SEVERITY_CRITICAL,
            }
            .into(),
            status: match value.status() {
                PartyFindingStatus::Open => {
                    wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_OPEN
                }
                PartyFindingStatus::Acknowledged => {
                    wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_ACKNOWLEDGED
                }
                PartyFindingStatus::Waived => {
                    wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_WAIVED
                }
                PartyFindingStatus::Remediated => {
                    wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_REMEDIATED
                }
            }
            .into(),
            current_observation_ref: Some(wire::DataQualityFindingObservationRef {
                finding_observation_id: value.current_observation_id().to_owned(),
                ..Default::default()
            })
            .into(),
            evaluated_party_resource_version: value.evaluated_party_resource_version(),
            assigned_actor_id: value.assigned_actor_id().map(|id| id.as_str().to_owned()),
            waiver_reason: value.waiver_reason().map(str::to_owned),
            created_at: Some(ContactPointV2Service::timestamp(value.created_at())).into(),
            updated_at: Some(ContactPointV2Service::timestamp(value.updated_at())).into(),
            resource_version: version,
            remediated_by_rule_outcome_id: value.remediated_by_rule_outcome_id().map(str::to_owned),
            ..Default::default()
        }
    }
    pub(super) fn observation_wire(
        value: &PartyFindingObservation,
    ) -> wire::DataQualityFindingObservation {
        wire::DataQualityFindingObservation {
            finding_observation_ref: Some(wire::DataQualityFindingObservationRef {
                finding_observation_id: value.observation_id().to_owned(),
                ..Default::default()
            })
            .into(),
            finding_ref: Some(wire::DataQualityFindingRef {
                finding_id: value.finding_id().to_owned(),
                ..Default::default()
            })
            .into(),
            party_id: value.party_id().as_str().to_owned(),
            rule_set_version_ref: Some(wire::PartyRuleSetVersionRef {
                rule_set_version_id: value.rule_set_version_id().to_owned(),
                ..Default::default()
            })
            .into(),
            rule_key: value.rule_key().as_str().to_owned(),
            evaluated_party_resource_version: value.party_resource_version(),
            reason_code: value.reason_code().to_owned(),
            observed_at: Some(ContactPointV2Service::timestamp(value.observed_at())).into(),
            ..Default::default()
        }
    }
    async fn finding_view(
        &self,
        value: data_quality::FindingRecord,
    ) -> std::result::Result<wire::DataQualityFindingView, ConnectError> {
        let rules = data_quality::get_rule_set(
            &self.d1()?,
            &self.actor.tenant,
            value.finding.rule_set_version_id(),
        )
        .await
        .map_err(Self::quality_error)?
        .ok_or_else(|| ConnectError::internal("Data Quality rule-set lineage is missing"))?;
        let rule = rules
            .rule(value.finding.rule_key())
            .ok_or_else(|| ConnectError::internal("Data Quality finding rule is missing"))?;
        Ok(wire::DataQualityFindingView {
            finding: Some(Self::finding_wire(&value.finding, value.version)).into(),
            current_observation: Some(Self::observation_wire(&value.observation)).into(),
            rule_title: rule.title().to_owned(),
            remediation_guidance: rule.remediation_guidance().to_owned(),
            ..Default::default()
        })
    }
    fn page_size(size: u32) -> std::result::Result<usize, ConnectError> {
        let size = if size == 0 { 25 } else { size };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        Ok(size as usize)
    }
    fn status_filter(
        value: Option<buffa::EnumValue<wire::DataQualityFindingStatus>>,
    ) -> std::result::Result<Option<&'static str>, ConnectError> {
        match value {
            None => Ok(None),
            Some(x) if x == wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_OPEN => {
                Ok(Some("open"))
            }
            Some(x)
                if x
                    == wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_ACKNOWLEDGED =>
            {
                Ok(Some("acknowledged"))
            }
            Some(x) if x == wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_WAIVED => {
                Ok(Some("waived"))
            }
            Some(x)
                if x == wire::DataQualityFindingStatus::DATA_QUALITY_FINDING_STATUS_REMEDIATED =>
            {
                Ok(Some("remediated"))
            }
            _ => Err(ConnectError::invalid_argument(
                "DATA_QUALITY_STATUS_FILTER_INVALID",
            )),
        }
    }
    fn severity_filter(
        value: Option<buffa::EnumValue<wire::QualitySeverity>>,
    ) -> std::result::Result<Option<&'static str>, ConnectError> {
        match value {
            None => Ok(None),
            Some(x) if x == wire::QualitySeverity::QUALITY_SEVERITY_INFO => Ok(Some("info")),
            Some(x) if x == wire::QualitySeverity::QUALITY_SEVERITY_WARNING => Ok(Some("warning")),
            Some(x) if x == wire::QualitySeverity::QUALITY_SEVERITY_ERROR => Ok(Some("error")),
            Some(x) if x == wire::QualitySeverity::QUALITY_SEVERITY_CRITICAL => {
                Ok(Some("critical"))
            }
            _ => Err(ConnectError::invalid_argument(
                "DATA_QUALITY_SEVERITY_FILTER_INVALID",
            )),
        }
    }
}

impl wire::DataQualityDefinitionService for DataQualityStewardshipV3Service {
    #[worker::send]
    async fn publish_party_rule_set_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishPartyRuleSetVersionRequest>,
    ) -> ServiceResult<wire::PublishPartyRuleSetVersionResponse> {
        self.admin()?;
        let input = req.to_owned_message();
        let definition = input
            .definition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_RULE_SET_REQUIRED"))?;
        let value = Self::rule_set_from_wire(definition)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = data_quality::publish_rule_set(
            &self.d1()?,
            &self.actor,
            &value,
            &key,
            &self.request_id,
        )
        .await
        .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::PublishPartyRuleSetVersionResponse {
            rule_set_version: Some(Self::rule_set_wire(&saved.value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_party_rule_set_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPartyRuleSetVersionRequest>,
    ) -> ServiceResult<wire::GetPartyRuleSetVersionResponse> {
        let id = req
            .rule_set_version_ref
            .as_option()
            .map(|r| r.rule_set_version_id)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_RULE_SET_REF_REQUIRED"))?;
        let value = data_quality::get_rule_set(&self.d1()?, &self.actor.tenant, id)
            .await
            .map_err(Self::quality_error)?
            .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_RULE_SET_NOT_FOUND"))?;
        RpcResponse::ok(wire::GetPartyRuleSetVersionResponse {
            rule_set_version: Some(Self::rule_set_wire(&value)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_latest_party_rule_set_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetLatestPartyRuleSetVersionRequest>,
    ) -> ServiceResult<wire::GetLatestPartyRuleSetVersionResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let proof = match key {
            Some(key) => data_quality::commit_evidence(&db, &self.actor.tenant, key)
                .await
                .map_err(Self::quality_error)?,
            None => None,
        };
        let confirmed = Self::confirmed_mutation(proof, "publish_rule_set", None, &self.request_id);
        let Some(value) = data_quality::latest_rule_set(&db, &self.actor.tenant)
            .await
            .map_err(Self::quality_error)?
        else {
            return RpcResponse::ok(wire::GetLatestPartyRuleSetVersionResponse::default());
        };
        RpcResponse::ok(wire::GetLatestPartyRuleSetVersionResponse {
            rule_set_version: Some(Self::rule_set_wire(&value)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn publish_party_completeness_profile_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishPartyCompletenessProfileVersionRequest>,
    ) -> ServiceResult<wire::PublishPartyCompletenessProfileVersionResponse> {
        self.admin()?;
        let input = req.to_owned_message();
        let definition = input
            .definition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_PROFILE_REQUIRED"))?;
        let value = self.profile_from_wire(definition).await?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved =
            data_quality::publish_profile(&self.d1()?, &self.actor, &value, &key, &self.request_id)
                .await
                .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::PublishPartyCompletenessProfileVersionResponse {
            completeness_profile_version: Some(Self::profile_wire(&saved.value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_party_completeness_profile_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPartyCompletenessProfileVersionRequest>,
    ) -> ServiceResult<wire::GetPartyCompletenessProfileVersionResponse> {
        let id = req
            .completeness_profile_version_ref
            .as_option()
            .map(|r| r.completeness_profile_version_id)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_PROFILE_REF_REQUIRED"))?;
        let value = data_quality::get_profile(&self.d1()?, &self.actor.tenant, id)
            .await
            .map_err(Self::quality_error)?
            .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_PROFILE_NOT_FOUND"))?;
        RpcResponse::ok(wire::GetPartyCompletenessProfileVersionResponse {
            completeness_profile_version: Some(Self::profile_wire(&value)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_latest_party_completeness_profile_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetLatestPartyCompletenessProfileVersionRequest>,
    ) -> ServiceResult<wire::GetLatestPartyCompletenessProfileVersionResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let proof = match key {
            Some(key) => data_quality::commit_evidence(&db, &self.actor.tenant, key)
                .await
                .map_err(Self::quality_error)?,
            None => None,
        };
        let confirmed = Self::confirmed_mutation(
            proof,
            "publish_completeness_profile",
            None,
            &self.request_id,
        );
        let Some(value) = data_quality::latest_profile(&db, &self.actor.tenant)
            .await
            .map_err(Self::quality_error)?
        else {
            return RpcResponse::ok(
                wire::GetLatestPartyCompletenessProfileVersionResponse::default(),
            );
        };
        RpcResponse::ok(wire::GetLatestPartyCompletenessProfileVersionResponse {
            completeness_profile_version: Some(Self::profile_wire(&value)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
}

impl wire::DataQualityEvaluationService for DataQualityStewardshipV3Service {
    #[worker::send]
    async fn request_party_evaluation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestPartyEvaluationRequest>,
    ) -> ServiceResult<wire::RequestPartyEvaluationResponse> {
        self.admin()?;
        let input = req.to_owned_message();
        let rules = input
            .rule_set_version_ref
            .as_option()
            .map(|r| r.rule_set_version_id.clone())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_RULE_SET_REF_REQUIRED"))?;
        let profile = input
            .completeness_profile_version_ref
            .as_option()
            .map(|r| r.completeness_profile_version_id.clone())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_PROFILE_REF_REQUIRED"))?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = data_quality::request_evaluation(
            &self.d1()?,
            &self.actor,
            data_quality::EvaluationRequest {
                party_id: &input.party_id,
                expected_party_version: input.expected_party_resource_version,
                rule_set_id: &rules,
                profile_id: &profile,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::RequestPartyEvaluationResponse {
            evaluation_job: Some(Self::job_wire(&saved.value, saved.version)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_party_evaluation_job(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPartyEvaluationJobRequest>,
    ) -> ServiceResult<wire::GetPartyEvaluationJobResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            let proof = data_quality::commit_evidence(&db, &self.actor.tenant, key)
                .await
                .map_err(Self::quality_error)?;
            let Some(proof) = proof.filter(|proof| proof.operation == "request_evaluation") else {
                return RpcResponse::ok(wire::GetPartyEvaluationJobResponse::default());
            };
            let value = data_quality::get_job(&db, &self.actor.tenant, &proof.resource_id)
                .await
                .map_err(Self::quality_error)?
                .ok_or_else(|| {
                    ConnectError::internal("Data Quality receipt references a missing job")
                })?;
            if input.party_id.is_empty()
                || input.party_id != value.party_id().as_str()
                || input
                    .evaluation_job_ref
                    .as_option()
                    .is_some_and(|reference| reference.evaluation_job_id != proof.resource_id)
            {
                return RpcResponse::ok(wire::GetPartyEvaluationJobResponse::default());
            }
            let confirmed =
                Self::confirmed_mutation(Some(proof), "request_evaluation", None, &self.request_id);
            return RpcResponse::ok(wire::GetPartyEvaluationJobResponse {
                evaluation_job: Some(Self::job_wire(&value, 1)).into(),
                confirmed_mutation: confirmed.into(),
                ..Default::default()
            });
        }
        let value = if let Some(reference) = input.evaluation_job_ref.as_option() {
            let id = reference.evaluation_job_id.clone();
            if id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "DATA_QUALITY_JOB_REF_REQUIRED",
                ));
            }
            data_quality::get_job(&db, &self.actor.tenant, &id)
                .await
                .map_err(Self::quality_error)?
                .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_EVALUATION_JOB_NOT_FOUND"))?
        } else if !input.party_id.is_empty() {
            let Some(value) =
                data_quality::latest_job_for_party(&db, &self.actor.tenant, &input.party_id)
                    .await
                    .map_err(Self::quality_error)?
            else {
                return RpcResponse::ok(wire::GetPartyEvaluationJobResponse::default());
            };
            value
        } else {
            return Err(ConnectError::invalid_argument(
                "DATA_QUALITY_JOB_REF_REQUIRED",
            ));
        };
        if !input.party_id.is_empty() && input.party_id != value.party_id().as_str() {
            return Err(ConnectError::not_found(
                "DATA_QUALITY_EVALUATION_JOB_NOT_FOUND",
            ));
        }
        RpcResponse::ok(wire::GetPartyEvaluationJobResponse {
            evaluation_job: Some(Self::job_wire(&value, 1)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_party_completeness_result(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPartyCompletenessResultRequest>,
    ) -> ServiceResult<wire::GetPartyCompletenessResultResponse> {
        let id = req
            .evaluation_job_ref
            .as_option()
            .map(|r| r.evaluation_job_id)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_JOB_REF_REQUIRED"))?;
        let value = data_quality::get_completeness(&self.d1()?, &self.actor.tenant, id)
            .await
            .map_err(Self::quality_error)?
            .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_COMPLETENESS_RESULT_NOT_FOUND"))?;
        RpcResponse::ok(wire::GetPartyCompletenessResultResponse {
            completeness_result: Some(Self::completeness_wire(&value)).into(),
            ..Default::default()
        })
    }
}

impl wire::DataQualityFindingService for DataQualityStewardshipV3Service {
    #[worker::send]
    async fn get_data_quality_finding(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetDataQualityFindingRequest>,
    ) -> ServiceResult<wire::GetDataQualityFindingResponse> {
        let input = req.to_owned_message();
        let id = input
            .finding_ref
            .as_option()
            .map(|r| r.finding_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_FINDING_REF_REQUIRED"))?;
        let db = self.d1()?;
        let value = data_quality::get_finding(&db, &self.actor.tenant, id)
            .await
            .map_err(Self::quality_error)?
            .ok_or_else(|| ConnectError::not_found("DATA_QUALITY_FINDING_NOT_FOUND"))?;
        let proof = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => data_quality::commit_evidence(&db, &self.actor.tenant, key)
                .await
                .map_err(Self::quality_error)?,
            None => None,
        };
        let operation = match proof.as_ref().map(|proof| proof.operation.as_str()) {
            Some("assign") => "assign",
            Some("acknowledge") => "acknowledge",
            Some("waive") => "waive",
            _ => "",
        };
        let confirmed = if operation.is_empty() {
            None
        } else {
            Self::confirmed_mutation(proof, operation, Some(id), &self.request_id)
        };
        RpcResponse::ok(wire::GetDataQualityFindingResponse {
            finding: Some(self.finding_view(value).await?).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_data_quality_findings_by_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListDataQualityFindingsByPartyRequest>,
    ) -> ServiceResult<wire::ListDataQualityFindingsByPartyResponse> {
        let input = req.to_owned_message();
        if parties::stored(&self.d1()?, &self.actor.tenant, &input.party_id)
            .await
            .map_err(|e| crate::diagnostics::read_error(&self.request_id, &e))?
            .is_none()
        {
            return Err(ConnectError::not_found("PARTIES_NOT_FOUND"));
        }
        let size = Self::page_size(input.page.page_size)?;
        let after = input.page.page_token.clone();
        let status = Self::status_filter(input.status)?;
        let severity = Self::severity_filter(input.severity)?;
        let page = data_quality::list_findings_by_party(
            &self.d1()?,
            &self.actor.tenant,
            &input.party_id,
            status,
            severity,
            &after,
            size,
        )
        .await
        .map_err(Self::quality_error)?;
        let mut findings = Vec::with_capacity(page.items.len());
        for item in page.items {
            findings.push(self.finding_view(item).await?);
        }
        RpcResponse::ok(wire::ListDataQualityFindingsByPartyResponse {
            findings,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_assigned_data_quality_findings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListAssignedDataQualityFindingsRequest>,
    ) -> ServiceResult<wire::ListAssignedDataQualityFindingsResponse> {
        let input = req.to_owned_message();
        let assigned = input
            .assigned_actor_id
            .unwrap_or_else(|| self.actor.identity.clone());
        if assigned != self.actor.identity && self.actor.role != "admin" {
            return Err(ConnectError::permission_denied(
                "DATA_QUALITY_ASSIGNED_QUEUE_FORBIDDEN",
            ));
        }
        let size = Self::page_size(input.page.page_size)?;
        let status = Self::status_filter(input.status)?;
        let severity = Self::severity_filter(input.severity)?;
        let page = data_quality::list_assigned_findings(
            &self.d1()?,
            &self.actor.tenant,
            &assigned,
            status,
            severity,
            &input.page.page_token,
            size,
        )
        .await
        .map_err(Self::quality_error)?;
        let mut findings = Vec::with_capacity(page.items.len());
        for item in page.items {
            findings.push(self.finding_view(item).await?);
        }
        RpcResponse::ok(wire::ListAssignedDataQualityFindingsResponse {
            findings,
            page_info: Some(core_v2::PageInfo {
                next_page_token: page.next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn assign_data_quality_finding(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AssignDataQualityFindingRequest>,
    ) -> ServiceResult<wire::AssignDataQualityFindingResponse> {
        self.admin()?;
        let input = req.to_owned_message();
        let id = input
            .finding_ref
            .as_option()
            .map(|r| r.finding_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_FINDING_REF_REQUIRED"))?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = data_quality::mutate_finding(
            &self.d1()?,
            &self.actor,
            data_quality::FindingMutationCommand {
                finding_id: id,
                expected_version: expected.unwrap_or_default(),
                action: "assign",
                assigned_actor: Some(&input.assigned_actor_id),
                expected_observation: None,
                waiver_reason: None,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::AssignDataQualityFindingResponse {
            finding: Some(Self::finding_wire(&saved.value, saved.version)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn acknowledge_data_quality_finding(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AcknowledgeDataQualityFindingRequest>,
    ) -> ServiceResult<wire::AcknowledgeDataQualityFindingResponse> {
        let input = req.to_owned_message();
        let id = input
            .finding_ref
            .as_option()
            .map(|r| r.finding_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_FINDING_REF_REQUIRED"))?;
        let observation = input
            .expected_current_observation_ref
            .as_option()
            .map(|r| r.finding_observation_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                ConnectError::invalid_argument("DATA_QUALITY_FINDING_OBSERVATION_REQUIRED")
            })?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = data_quality::mutate_finding(
            &self.d1()?,
            &self.actor,
            data_quality::FindingMutationCommand {
                finding_id: id,
                expected_version: expected.unwrap_or_default(),
                action: "acknowledge",
                assigned_actor: None,
                expected_observation: Some(observation),
                waiver_reason: None,
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::AcknowledgeDataQualityFindingResponse {
            finding: Some(Self::finding_wire(&saved.value, saved.version)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn waive_data_quality_finding(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::WaiveDataQualityFindingRequest>,
    ) -> ServiceResult<wire::WaiveDataQualityFindingResponse> {
        let input = req.to_owned_message();
        let id = input
            .finding_ref
            .as_option()
            .map(|r| r.finding_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| ConnectError::invalid_argument("DATA_QUALITY_FINDING_REF_REQUIRED"))?;
        let observation = input
            .expected_current_observation_ref
            .as_option()
            .map(|r| r.finding_observation_id.as_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                ConnectError::invalid_argument("DATA_QUALITY_FINDING_OBSERVATION_REQUIRED")
            })?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = data_quality::mutate_finding(
            &self.d1()?,
            &self.actor,
            data_quality::FindingMutationCommand {
                finding_id: id,
                expected_version: expected.unwrap_or_default(),
                action: "waive",
                assigned_actor: None,
                expected_observation: Some(observation),
                waiver_reason: Some(&input.reason),
                key: &key,
                request_id: &self.request_id,
            },
        )
        .await
        .map_err(Self::quality_error)?;
        let mut receipt = Self::receipt(&saved);
        receipt.request_id = self.request_id.clone();
        RpcResponse::ok(wire::WaiveDataQualityFindingResponse {
            finding: Some(Self::finding_wire(&saved.value, saved.version)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
}
