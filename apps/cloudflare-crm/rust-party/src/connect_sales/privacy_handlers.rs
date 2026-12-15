//! Typed Connect mapping to the existing PrivacyCase owner and its D1 operations.
use super::super::customer_privacy;
use super::*;
use crm_customer_privacy::{PrivacyCase, PrivacyCaseKind, PrivacyCaseStatus};

pub(super) struct PrivacyV2Service {
    pub(super) env: Arc<Env>,
    pub(super) actor: access::Actor,
    pub(super) request_id: String,
}

impl OwnedService for PrivacyV2Service {
    const OWNER: &'static str = crm_customer_privacy::MODULE_ID;
}
impl PrivacyV2Service {
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn id(raw: &str) -> std::result::Result<crm_module_sdk::RecordId, ConnectError> {
        if raw != raw.trim() || raw.contains('/') {
            return Err(ConnectError::invalid_argument("PRIVACY_CASE_ID_INVALID"));
        }
        crm_module_sdk::RecordId::try_new(raw.to_owned())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_ID_INVALID"))
    }
    fn disclosure_bundle_wire(
        review: &customer_privacy::ReviewedPlan,
        saved: &customer_privacy::ApprovedDisclosureBundle,
    ) -> std::result::Result<privacy_wire::PrivacyDisclosureBundle, ConnectError> {
        let count = |value: usize| {
            u32::try_from(value)
                .map_err(|_| ConnectError::internal("Privacy manifest count overflow"))
        };
        let unresolved_items = saved
            .unresolved
            .iter()
            .map(|item| {
                Ok(privacy_wire::PrivacyDisclosureUnresolvedItem {
                    sequence: item.sequence(),
                    owner_module_id: item.owner_module_id().as_str().to_owned(),
                    resource_type: item.resource_type().to_owned(),
                    resource_id: item.resource_id().as_str().to_owned(),
                    resource_version: i64::try_from(item.resource_version())
                        .map_err(|_| ConnectError::internal("Privacy version overflow"))?,
                    plan_item_digest: item.plan_item_digest().to_vec(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let approval = review
            .approved_retention
            .as_ref()
            .ok_or_else(|| ConnectError::internal("Privacy bundle approval missing"))?;
        let subject_id = saved.party.party_id().as_str();
        let account_associations = saved
            .accounts
            .iter()
            .map(|disclosure| {
                let wire = AccountV2Service::convert(&disclosure.account)?;
                let subject_fields = wire.fields.as_option().cloned().and_then(|mut fields| {
                    fields
                        .values
                        .retain(|entry| disclosure.subject_keys.contains(&entry.key));
                    (!fields.values.is_empty()).then_some(fields)
                });
                let association = wire
                    .parties
                    .into_iter()
                    .find(|association| association.party_id == subject_id)
                    .ok_or_else(|| ConnectError::internal("Privacy account association missing"))?;
                Ok(privacy_wire::PrivacyAccountAssociationDisclosure {
                    account_id: wire.account_id,
                    source_version: wire.version,
                    status: wire.status,
                    association: Some(association).into(),
                    subject_fields: subject_fields.into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let relationships = saved
            .relationships
            .iter()
            .map(|relationship| {
                let wire = RelationshipV2Service::convert(relationship)?;
                let subject_is_from = wire.from_party_id == subject_id;
                let kind = wire
                    .r#type
                    .as_option()
                    .ok_or_else(|| ConnectError::internal("Privacy relationship type missing"))?;
                Ok(privacy_wire::PrivacyRelationshipDisclosure {
                    relationship_id: wire.relationship_id,
                    source_version: wire.version,
                    subject_is_from,
                    subject_role: if subject_is_from {
                        kind.from_role.clone()
                    } else {
                        kind.to_role.clone()
                    },
                    relationship_type_code: kind.code.clone(),
                    directionality: kind.directionality,
                    status: wire.status,
                    valid_from_unix_nanos: relationship.valid_from_unix_nanos(),
                    valid_until_unix_nanos: relationship.valid_until_unix_nanos(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        use super::quality_stewardship_handlers::DataQualityStewardshipV3Service as Quality;
        use data_quality::PrivacyQualityDisclosure;
        let identity_merges = saved
            .identity_merges
            .iter()
            .map(|operation| privacy_wire::PrivacyIdentityMergeDisclosure {
                operation_id: operation.operation_id().as_str().to_owned(),
                source_version: operation.version(),
                subject_was_source: operation.source_party_ref().as_str() == subject_id,
                reason_code: operation.reason().as_str().to_owned(),
                unmerge_reason_code: operation
                    .unmerge_decision()
                    .map(|decision| decision.reason().as_str().to_owned()),
                created_at_unix_nanos: operation.created_at_unix_nanos(),
                updated_at_unix_nanos: operation.updated_at_unix_nanos(),
                ..Default::default()
            })
            .collect::<Vec<_>>();
        let mut quality_jobs = Vec::new();
        let mut quality_inputs = Vec::new();
        let mut quality_outcomes = Vec::new();
        let mut quality_results = Vec::new();
        let mut quality_findings = Vec::new();
        let mut quality_observations = Vec::new();
        for item in &saved.quality {
            match item {
                PrivacyQualityDisclosure::Job(value, version) => {
                    quality_jobs.push(Quality::job_wire(value, *version));
                }
                PrivacyQualityDisclosure::Input(value) => {
                    quality_inputs.push(privacy_wire::PrivacyQualityEvaluationInputDisclosure {
                        evaluation_job_id: value.job_id().as_str().to_owned(),
                        evaluated_party_resource_version: value.party_resource_version(),
                        display_name: value.display_name().to_owned(),
                        captured_at_unix_nanos: value.captured_at(),
                        source_version: 1,
                        ..Default::default()
                    });
                }
                PrivacyQualityDisclosure::MinimizedInput(value) => {
                    quality_inputs.push(privacy_wire::PrivacyQualityEvaluationInputDisclosure {
                        evaluation_job_id: value.job_id.clone(),
                        evaluated_party_resource_version: value.party_resource_version,
                        captured_at_unix_nanos: value.captured_at.parse::<i64>().map_err(|_| {
                            ConnectError::internal("Privacy quality input time invalid")
                        })?,
                        source_version: 2,
                        minimized: true,
                        ..Default::default()
                    });
                }
                PrivacyQualityDisclosure::Outcome(value) => {
                    quality_outcomes.push(privacy_wire::PrivacyQualityRuleOutcomeDisclosure {
                        outcome_id: value.outcome_id().to_owned(),
                        evaluation_job_id: value.job_id().as_str().to_owned(),
                        evaluated_party_resource_version: value.party_resource_version(),
                        rule_set_version_id: value.rule_set_version_id().to_owned(),
                        rule_key: value.rule_key().as_str().to_owned(),
                        passed: value.passed(),
                        reason_code: value.reason_code().to_owned(),
                        evaluated_at_unix_nanos: value.evaluated_at(),
                        ..Default::default()
                    });
                }
                PrivacyQualityDisclosure::Completeness(value) => {
                    quality_results.push(Quality::completeness_wire(value));
                }
                PrivacyQualityDisclosure::Finding(value, version) => {
                    let mut finding = Quality::finding_wire(value, *version);
                    // Do not export staff identities or unrestricted internal notes.
                    finding.assigned_actor_id = None;
                    finding.waiver_reason = None;
                    quality_findings.push(finding);
                }
                PrivacyQualityDisclosure::Observation(value) => {
                    quality_observations.push(Quality::observation_wire(value));
                }
            }
        }
        let enrichment_requests = saved
            .enrichment_requests
            .iter()
            .map(|(value, version)| EnrichmentV2Service::draft_wire(value, *version))
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let enrichment_request_history = saved
            .enrichment_request_history
            .iter()
            .map(|(reference, value, version)| {
                Ok(privacy_wire::PrivacyEnrichmentRequestHistory {
                    receipt_ref: reference.clone(),
                    request: Some(EnrichmentV2Service::draft_wire(value, *version)?).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let now = u64::try_from(approval.evaluated_at_unix_nanos())
            .map_err(|_| ConnectError::internal("Privacy approval time invalid"))?
            / 1_000_000;
        let enrichment_responses = saved
            .enrichment_evidence
            .responses
            .iter()
            .map(|(receipt, generation)| {
                Ok(privacy_wire::PrivacyEnrichmentResponseDisclosure {
                    request_id: receipt.request_id().as_str().to_owned(),
                    provider_receipt_id: receipt.receipt_id().as_str().to_owned(),
                    retry_generation: *generation,
                    response_class: EnrichmentV2Service::response_class_wire(receipt).into(),
                    retrieved_at: Some(EnrichmentV2Service::timestamp(
                        receipt.retrieved_at_unix_ms(),
                    )?)
                    .into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let enrichment_suggestions = saved
            .enrichment_evidence
            .suggestions
            .iter()
            .map(|suggestion| {
                Ok(privacy_wire::PrivacyEnrichmentSuggestionDisclosure {
                    request_id: suggestion.request_id().as_str().to_owned(),
                    provider_receipt_id: suggestion.response_receipt_id().as_str().to_owned(),
                    source_version: if suggestion.privacy_minimized() { 2 } else { 1 },
                    suggestion: Some(EnrichmentV2Service::suggestion_wire(suggestion, now)?).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let enrichment_reviews = saved
            .enrichment_evidence
            .reviews
            .iter()
            .map(|review| EnrichmentV2Service::review_wire(review, now))
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let enrichment_applications = saved
            .enrichment_evidence
            .applications
            .iter()
            .map(EnrichmentV2Service::application_wire)
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let import_rows = saved
            .import_rows
            .iter()
            .map(|value| {
                let mut row = CustomerDataOperationsJobsV2Service::import_row_view(&value.readback);
                // Subject payload and original result only; no raw source identifiers.
                row.external_row_key_sha256.clear();
                row.source_external_id_sha256.clear();
                privacy_wire::PrivacyImportRowDisclosure {
                    import_job_id: value.readback.row.job_id().as_str().to_owned(),
                    source_id: value.source_id.clone(),
                    row: Some(row).into(),
                    ..Default::default()
                }
            })
            .collect::<Vec<_>>();
        Ok(privacy_wire::PrivacyDisclosureBundle {
            case_id: review.case.case_id().as_str().to_owned(),
            case_version: i64::try_from(review.case.version())
                .map_err(|_| ConnectError::internal("Privacy case version overflow"))?,
            manifest_id: saved.manifest.manifest_id().as_str().to_owned(),
            manifest_digest: saved.manifest.digest().to_vec(),
            plan_digest: review.plan.digest().to_vec(),
            approval_retention_digest: approval.digest().to_vec(),
            party: Some(PartyV3Service::convert(&saved.party)?).into(),
            contact_points: saved
                .contacts
                .iter()
                .map(ContactPointV2Service::convert)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            authorizations: saved
                .authorizations
                .iter()
                .map(ConsentV2Service::convert)
                .collect(),
            manifest_item_count: count(saved.manifest.items().len())?,
            disclosed_item_count: count(
                1 + saved.contacts.len()
                    + saved.authorizations.len()
                    + account_associations.len()
                    + relationships.len()
                    + identity_merges.len()
                    + saved.quality.len()
                    + enrichment_requests.len()
                    + enrichment_request_history.len()
                    + saved.enrichment_evidence.len()
                    + import_rows.len(),
            )?,
            account_associations,
            relationships,
            identity_merges,
            quality_jobs,
            quality_inputs,
            quality_outcomes,
            quality_results,
            quality_findings,
            quality_observations,
            enrichment_requests,
            enrichment_request_history,
            enrichment_responses,
            enrichment_suggestions,
            enrichment_reviews,
            enrichment_applications,
            import_rows,
            manifest_payload_complete: unresolved_items.is_empty(),
            unresolved_items,
            ..Default::default()
        })
    }
    fn completion_wire(
        report: customer_privacy::PrivacyCompletionReport,
    ) -> privacy_wire::PrivacyCompletionReport {
        privacy_wire::PrivacyCompletionReport {
            total_count: report.total_count,
            settled_count: report.settled_count,
            proof_erased: report.proof_erased,
            party_minimized: report.party_minimized,
            effect_id: report.effect_id,
            unresolved: report
                .unresolved
                .into_iter()
                .map(|item| privacy_wire::PrivacyUnresolvedAction {
                    sequence: item.sequence,
                    owner_module_id: item.owner_module_id,
                    resource_type: item.resource_type,
                    resource_id: item.resource_id,
                    action: item.action,
                    reason: item.reason,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn convert(case: &PrivacyCase) -> std::result::Result<privacy_wire::PrivacyCase, ConnectError> {
        let kind = match case.kind() {
            PrivacyCaseKind::Access => privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_ACCESS,
            PrivacyCaseKind::PortabilityExport => {
                privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_PORTABILITY_EXPORT
            }
            PrivacyCaseKind::RestrictProcessing => {
                privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_RESTRICT_PROCESSING
            }
            PrivacyCaseKind::Erasure => privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_ERASURE,
        };
        let status = match case.status() {
            PrivacyCaseStatus::Draft => privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_DRAFT,
            PrivacyCaseStatus::Submitted => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_SUBMITTED
            }
            PrivacyCaseStatus::SubjectVerified => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_SUBJECT_VERIFIED
            }
            PrivacyCaseStatus::Scoping => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_SCOPING
            }
            PrivacyCaseStatus::Scoped => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_SCOPED
            }
            PrivacyCaseStatus::Planned => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_PLANNED
            }
            PrivacyCaseStatus::AwaitingApproval => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_AWAITING_APPROVAL
            }
            PrivacyCaseStatus::Executing => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_EXECUTING
            }
            PrivacyCaseStatus::Converging => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_CONVERGING
            }
            PrivacyCaseStatus::RescopeRequired => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_RESCOPE_REQUIRED
            }
            PrivacyCaseStatus::FailedRetryable(_) => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_FAILED_RETRYABLE
            }
            PrivacyCaseStatus::Completed => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_COMPLETED
            }
            PrivacyCaseStatus::PartiallyCompleted => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_PARTIALLY_COMPLETED
            }
            PrivacyCaseStatus::Denied => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_DENIED
            }
            PrivacyCaseStatus::Cancelled => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_CANCELLED
            }
            PrivacyCaseStatus::FailedTerminal => {
                privacy_wire::PrivacyCaseStatus::PRIVACY_CASE_STATUS_FAILED_TERMINAL
            }
        };
        Ok(privacy_wire::PrivacyCase {
            case_id: case.case_id().as_str().to_owned(),
            kind: kind.into(),
            status: status.into(),
            version: i64::try_from(case.version())
                .map_err(|_| ConnectError::internal("invalid PrivacyCase version"))?,
            subject_verified: case.subject_binding().is_some(),
            scope_snapshot_id: case.scope_snapshot_id().map(|id| id.as_str().to_owned()),
            action_plan_id: case.action_plan_id().map(|id| id.as_str().to_owned()),
            ..Default::default()
        })
    }
    fn receipt(
        &self,
        saved: &customer_privacy::Saved,
    ) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            replayed: saved.replayed,
            original_request_id: saved.original_request_id.clone(),
            resource_version: i64::try_from(saved.case.version())
                .map_err(|_| ConnectError::internal("invalid PrivacyCase version"))?,
            ..Default::default()
        })
    }
    fn scope_preview_wire(
        preview: customer_privacy::ScopePreview,
    ) -> std::result::Result<privacy_wire::PreviewOwnPrivacyScopeResponse, ConnectError> {
        let resources = preview
            .contributions
            .iter()
            .flat_map(|owner| {
                owner
                    .resources()
                    .iter()
                    .map(move |resource| (owner, resource))
            })
            .map(|(owner, resource)| {
                let matching_active_hold_count = u32::try_from(
                    preview
                        .active_holds
                        .iter()
                        .filter(|hold| {
                            crm_customer_privacy::legal_hold_scope_matches(
                                hold.scope(),
                                owner.contract().owner_module_id(),
                                resource.data_class(),
                            )
                        })
                        .count(),
                )
                .map_err(|_| ConnectError::internal("Privacy hold count overflow"))?;
                let (proposed, retained, plan_reason, retention_reason) =
                    match crm_customer_privacy::preview_resource_action(
                        preview.case.kind(),
                        owner.contract().owner_module_id(),
                        resource,
                    ) {
                        Ok((action, reason)) => {
                            let (final_action, final_reason) =
                                crm_customer_privacy::preview_retention_action(
                                    action,
                                    resource.evidence_class(),
                                    matching_active_hold_count > 0,
                                );
                            let retention_reason = match final_reason {
                                crm_customer_privacy::RetentionDecisionReason::ApprovedPrivacyAction => {
                                    "proposed_action_only"
                                }
                                other => other.label(),
                            };
                            (
                                Self::advisory_action(action),
                                Self::advisory_action(final_action),
                                reason.label(),
                                retention_reason,
                            )
                        }
                        Err(error) => {
                            let blocked = privacy_wire::PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_BLOCKED;
                            (blocked, blocked, error.code(), "planning_blocked")
                        }
                    };
                Ok(privacy_wire::PrivacyScopePreviewResource {
                    owner_module_id: owner.contract().owner_module_id().as_str().to_owned(),
                    resource_type: resource.resource_type().to_owned(),
                    resource_id: resource.resource_id().as_str().to_owned(),
                    resource_version: i64::try_from(resource.resource_version())
                        .map_err(|_| ConnectError::internal("Privacy scope version overflow"))?,
                    evidence_class: resource.evidence_class().label().to_owned(),
                    retention_policy_id: resource.retention_policy_id().as_str().to_owned(),
                    data_class: customer_privacy::hold_class_code(resource.data_class()).to_owned(),
                    matching_active_hold_count,
                    proposed_action: proposed.into(),
                    retention_action: retained.into(),
                    planning_reason_code: plan_reason.to_owned(),
                    retention_reason_code: retention_reason.to_owned(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let owners = preview
            .contributions
            .iter()
            .map(|owner| {
                Ok(privacy_wire::PrivacyScopePreviewOwner {
                    owner_module_id: owner.contract().owner_module_id().as_str().to_owned(),
                    resource_count: u32::try_from(owner.resources().len())
                        .map_err(|_| ConnectError::internal("Privacy scope owner size overflow"))?,
                    contribution_digest: owner.digest().to_vec(),
                    page_count: owner.completeness().page_count(),
                    partial: !owner.completeness().complete(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        Ok(privacy_wire::PreviewOwnPrivacyScopeResponse {
            case_id: preview.case.case_id().as_str().to_owned(),
            case_version: i64::try_from(preview.case.version())
                .map_err(|_| ConnectError::internal("Privacy scope case version overflow"))?,
            canonical_party_id: preview
                .case
                .subject_binding()
                .ok_or_else(|| ConnectError::internal("Privacy scope subject missing"))?
                .canonical_party_id
                .as_str()
                .to_owned(),
            registry_digest: preview.registry_digest.to_vec(),
            resources,
            owners,
            missing_owner_module_ids: preview.missing_owner_module_ids,
            complete: false,
            active_legal_hold: !preview.active_holds.is_empty(),
            active_hold_count: u32::try_from(preview.active_holds.len())
                .map_err(|_| ConnectError::internal("Privacy hold count overflow"))?,
            hold_evaluated_at_unix_nanos: preview.hold_evaluated_at,
            ..Default::default()
        })
    }

    fn advisory_action(
        action: crm_customer_privacy::PlannedPrivacyAction,
    ) -> privacy_wire::PrivacyScopeAdvisoryAction {
        use crm_customer_privacy::PlannedPrivacyAction;
        use privacy_wire::PrivacyScopeAdvisoryAction;
        match action {
            PlannedPrivacyAction::Retain => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_RETAIN
            }
            PlannedPrivacyAction::RestrictOnly => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_RESTRICT_ONLY
            }
            PlannedPrivacyAction::Anonymize => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_ANONYMIZE
            }
            PlannedPrivacyAction::Delete => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_DELETE
            }
            PlannedPrivacyAction::CryptoShred => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_CRYPTO_SHRED
            }
            PlannedPrivacyAction::NoOpAlreadyCompliant => {
                PrivacyScopeAdvisoryAction::PRIVACY_SCOPE_ADVISORY_ACTION_NO_OP_ALREADY_COMPLIANT
            }
        }
    }

    fn hold_scope(
        input: Option<&privacy_wire::LegalHoldScope>,
    ) -> std::result::Result<crm_customer_privacy::LegalHoldScope, ConnectError> {
        use crm_customer_privacy::LegalHoldScope;
        use privacy_wire::legal_hold_scope::Scope;
        let Some(input) = input else {
            return Ok(LegalHoldScope::AllCustomerData);
        };
        match input.scope.as_ref() {
            Some(Scope::AllCustomerData(true)) => Ok(LegalHoldScope::AllCustomerData),
            Some(Scope::DataClass(code)) => {
                serde_json::from_value::<crm_module_sdk::DataClass>(serde_json::json!(code))
                    .map(LegalHoldScope::DataClass)
                    .map_err(|_| ConnectError::invalid_argument("PRIVACY_HOLD_DATA_CLASS_INVALID"))
            }
            Some(Scope::OwnerModuleId(raw)) => {
                let owner = crm_module_sdk::ModuleId::try_new(raw.clone())
                    .map_err(|_| ConnectError::invalid_argument("PRIVACY_HOLD_OWNER_INVALID"))?;
                let registry = crm_customer_privacy::OwnerScopeRegistry::canonical_v2()
                    .map_err(|_| ConnectError::internal("PRIVACY_HOLD_REGISTRY_INVALID"))?;
                if !registry
                    .contracts()
                    .iter()
                    .any(|contract| contract.owner_module_id() == &owner)
                {
                    return Err(ConnectError::invalid_argument("PRIVACY_HOLD_OWNER_INVALID"));
                }
                Ok(LegalHoldScope::Owner(owner))
            }
            _ => Err(ConnectError::invalid_argument("PRIVACY_HOLD_SCOPE_INVALID")),
        }
    }

    fn hold_wire(
        hold: &crm_customer_privacy::CustomerDataLegalHold,
    ) -> privacy_wire::CustomerLegalHold {
        use crm_customer_privacy::LegalHoldScope;
        use privacy_wire::legal_hold_scope::Scope;
        let scope = match hold.scope() {
            LegalHoldScope::AllCustomerData => Scope::AllCustomerData(true),
            LegalHoldScope::DataClass(class) => {
                Scope::DataClass(customer_privacy::hold_class_code(*class).to_owned())
            }
            LegalHoldScope::Owner(owner) => Scope::OwnerModuleId(owner.as_str().to_owned()),
        };
        privacy_wire::CustomerLegalHold {
            hold_id: hold.hold_id().as_str().to_owned(),
            party_id: hold.canonical_party_id().as_str().to_owned(),
            authority_reference: hold.authority_reference().as_str().to_owned(),
            reason_code: hold.reason_code().to_owned(),
            status: hold.status().label().to_owned(),
            version: hold.version() as i64,
            effective_from_unix_nanos: hold.effective_from_unix_nanos(),
            released_at_unix_nanos: hold.released_at_unix_nanos(),
            scope: Some(privacy_wire::LegalHoldScope {
                scope: Some(scope),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        }
    }

    fn hold_receipt(&self, saved: &customer_privacy::HoldSaved) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            replayed: saved.replayed,
            original_request_id: saved.original_request_id.clone(),
            resource_version: saved.hold.version() as i64,
            ..Default::default()
        }
    }

    fn restriction_wire(
        restriction: &crm_customer_privacy::ProcessingRestriction,
    ) -> privacy_wire::CommunicationRestriction {
        privacy_wire::CommunicationRestriction {
            restriction_id: restriction.restriction_id().as_str().to_owned(),
            party_id: restriction.canonical_party_id().as_str().to_owned(),
            status: restriction.status().label().to_owned(),
            version: restriction.version() as i64,
            effective_from_unix_nanos: restriction.effective_from_unix_nanos(),
            released_at_unix_nanos: restriction.released_at_unix_nanos(),
            scope: match restriction.scope() {
                crm_customer_privacy::RestrictionScope::Communication => {
                    privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_COMMUNICATION
                }
                crm_customer_privacy::RestrictionScope::ProcessingAndCommunication => {
                    privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_PROCESSING_AND_COMMUNICATION
                }
                crm_customer_privacy::RestrictionScope::Processing => {
                    privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_UNSPECIFIED
                }
            }
            .into(),
            ..Default::default()
        }
    }

    fn restriction_receipt(
        &self,
        saved: &customer_privacy::RestrictionSaved,
    ) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            replayed: saved.replayed,
            original_request_id: saved.original_request_id.clone(),
            resource_version: saved.restriction.version() as i64,
            ..Default::default()
        }
    }

    async fn transition(
        &self,
        id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        action: customer_privacy::Transition,
    ) -> std::result::Result<customer_privacy::Saved, ConnectError> {
        let id = Self::id(id)?;
        let (key, version) = wire_precondition(pre, false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("invalid expected version"))?;
        customer_privacy::transition_typed(
            id.as_str(),
            action,
            version,
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("PrivacyCase D1 transition failed"))?
        .map_err(|failure| failure.connect("Transition", &self.request_id))
    }
}
impl privacy_wire::PrivacyCaseService for PrivacyV2Service {
    #[worker::send]
    async fn place_legal_hold(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::PlaceLegalHoldRequest>,
    ) -> ServiceResult<privacy_wire::PlaceLegalHoldResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = customer_privacy::place_hold(
            &self.d1()?,
            &self.actor,
            customer_privacy::PlaceHoldInput {
                id: Self::id(&input.hold_id)?,
                party_id: Self::id(&input.party_id)?,
                authority: Self::id(&input.authority_reference)?,
                reason: input.reason_code,
                scope: Self::hold_scope(input.scope.as_option())?,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("PRIVACY_HOLD_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("PlaceLegalHold", &self.request_id))?;
        RpcResponse::ok(privacy_wire::PlaceLegalHoldResponse {
            hold: Some(Self::hold_wire(&saved.hold)).into(),
            receipt: Some(self.hold_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn release_legal_hold(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ReleaseLegalHoldRequest>,
    ) -> ServiceResult<privacy_wire::ReleaseLegalHoldResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.hold_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("invalid expected version"))?;
        let saved = customer_privacy::release_hold(
            &self.d1()?,
            &self.actor,
            id.as_str(),
            version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("PRIVACY_HOLD_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ReleaseLegalHold", &self.request_id))?;
        RpcResponse::ok(privacy_wire::ReleaseLegalHoldResponse {
            hold: Some(Self::hold_wire(&saved.hold)).into(),
            receipt: Some(self.hold_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_legal_hold(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::GetLegalHoldRequest>,
    ) -> ServiceResult<privacy_wire::GetLegalHoldResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.hold_id)?;
        let db = self.d1()?;
        let hold = customer_privacy::stored_hold(&db, &self.actor.tenant, id.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("PRIVACY_HOLD_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = customer_privacy::hold_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("PRIVACY_HOLD_RECEIPT_READ_FAILED"))?;
                let row = row.map(|receipt| CrudReceiptRow {
                    state: receipt.state,
                    original_request_id: receipt.original_request_id,
                });
                crud_commit_evidence(row, id.as_str(), &self.request_id, |state| {
                    crm_customer_privacy::decode_legal_hold_state(state.as_bytes())
                        .map_err(|error| worker::Error::RustError(error.code))
                        .map(|hold| (hold.hold_id().as_str().to_owned(), hold.version() as i64))
                })
                .map_err(|_| ConnectError::unavailable("PRIVACY_HOLD_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(privacy_wire::GetLegalHoldResponse {
            hold: Some(Self::hold_wire(&hold)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_legal_holds(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ListLegalHoldsRequest>,
    ) -> ServiceResult<privacy_wire::ListLegalHoldsResponse> {
        let party = Self::id(req.party_id)?;
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = req.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let (holds, next) = customer_privacy::list_holds(
            &self.d1()?,
            &self.actor.tenant,
            party.as_str(),
            after,
            size as usize,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(privacy_wire::ListLegalHoldsResponse {
            holds: holds.iter().map(Self::hold_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn place_communication_restriction(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::PlaceCommunicationRestrictionRequest>,
    ) -> ServiceResult<privacy_wire::PlaceCommunicationRestrictionResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let target = match (
            input.privacy_case_id.as_deref(),
            input.expected_privacy_case_version,
            input.approved_plan_id.as_deref(),
            input.approved_plan_digest.as_slice(),
        ) {
            (None, None, None, []) => {
                customer_privacy::RestrictionTarget::Party(Self::id(&input.party_id)?)
            }
            (Some(case_id), Some(version), None, [])
                if input.party_id.is_empty() && version > 0 =>
            {
                customer_privacy::RestrictionTarget::VerifiedCase {
                    case_id: Self::id(case_id)?,
                    expected_version: version as u64,
                }
            }
            (Some(case_id), Some(version), Some(plan_id), digest)
                if input.party_id.is_empty() && version > 0 && digest.len() == 32 =>
            {
                customer_privacy::RestrictionTarget::ApprovedPlan {
                    case_id: Self::id(case_id)?,
                    expected_version: version as u64,
                    plan_id: Self::id(plan_id)?,
                    plan_digest: digest.try_into().map_err(|_| {
                        ConnectError::invalid_argument("PRIVACY_RESTRICTION_TARGET_INVALID")
                    })?,
                }
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "PRIVACY_RESTRICTION_TARGET_INVALID",
                ));
            }
        };
        let scope = match input.scope {
            x if x == privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_UNSPECIFIED
                || x == privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_COMMUNICATION =>
            {
                crm_customer_privacy::RestrictionScope::Communication
            }
            x if x == privacy_wire::PrivacyRestrictionScope::PRIVACY_RESTRICTION_SCOPE_PROCESSING_AND_COMMUNICATION =>
            {
                crm_customer_privacy::RestrictionScope::ProcessingAndCommunication
            }
            _ => return Err(ConnectError::invalid_argument("PRIVACY_RESTRICTION_SCOPE_INVALID")),
        };
        let saved = customer_privacy::place_restriction(
            &self.d1()?,
            &self.actor,
            customer_privacy::PlaceRestrictionInput {
                id: Self::id(&input.restriction_id)?,
                target,
                scope,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("PRIVACY_RESTRICTION_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("PlaceCommunicationRestriction", &self.request_id))?;
        RpcResponse::ok(privacy_wire::PlaceCommunicationRestrictionResponse {
            restriction: Some(Self::restriction_wire(&saved.restriction)).into(),
            receipt: Some(self.restriction_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn release_communication_restriction(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ReleaseCommunicationRestrictionRequest>,
    ) -> ServiceResult<privacy_wire::ReleaseCommunicationRestrictionResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.restriction_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("invalid expected version"))?;
        let saved = customer_privacy::release_restriction(
            &self.d1()?,
            &self.actor,
            id.as_str(),
            version,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("PRIVACY_RESTRICTION_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ReleaseCommunicationRestriction", &self.request_id))?;
        RpcResponse::ok(privacy_wire::ReleaseCommunicationRestrictionResponse {
            restriction: Some(Self::restriction_wire(&saved.restriction)).into(),
            receipt: Some(self.restriction_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_communication_restriction(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::GetCommunicationRestrictionRequest>,
    ) -> ServiceResult<privacy_wire::GetCommunicationRestrictionResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.restriction_id)?;
        let db = self.d1()?;
        let restriction =
            customer_privacy::stored_restriction(&db, &self.actor.tenant, id.as_str())
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| ConnectError::not_found("PRIVACY_RESTRICTION_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = customer_privacy::restriction_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| {
                        ConnectError::unavailable("PRIVACY_RESTRICTION_RECEIPT_READ_FAILED")
                    })?;
                let row = row.map(|receipt| CrudReceiptRow {
                    state: receipt.state,
                    original_request_id: receipt.original_request_id,
                });
                crud_commit_evidence(row, id.as_str(), &self.request_id, |state| {
                    crm_customer_privacy::decode_processing_restriction_state(state.as_bytes())
                        .map_err(|error| worker::Error::RustError(error.code))
                        .map(|restriction| {
                            (
                                restriction.restriction_id().as_str().to_owned(),
                                restriction.version() as i64,
                            )
                        })
                })
                .map_err(|_| {
                    ConnectError::unavailable("PRIVACY_RESTRICTION_RECEIPT_DECODE_FAILED")
                })?
            }
        };
        RpcResponse::ok(privacy_wire::GetCommunicationRestrictionResponse {
            restriction: Some(Self::restriction_wire(&restriction)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_communication_restrictions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ListCommunicationRestrictionsRequest>,
    ) -> ServiceResult<privacy_wire::ListCommunicationRestrictionsResponse> {
        let (target, by_case) = match req.privacy_case_id {
            Some(case_id) if req.party_id.is_empty() => (Self::id(case_id)?, true),
            None => (Self::id(req.party_id)?, false),
            _ => {
                return Err(ConnectError::invalid_argument(
                    "PRIVACY_RESTRICTION_TARGET_INVALID",
                ));
            }
        };
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = req.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let db = self.d1()?;
        if by_case
            && customer_privacy::stored(&db, &self.actor.tenant, target.as_str())
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .is_none()
        {
            return Err(ConnectError::not_found("PRIVACY_CASE_NOT_FOUND"));
        }
        let (restrictions, next) = customer_privacy::list_restrictions(
            &db,
            &self.actor.tenant,
            target.as_str(),
            by_case,
            after,
            size as usize,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(privacy_wire::ListCommunicationRestrictionsResponse {
            restrictions: restrictions.iter().map(Self::restriction_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_privacy_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::CreatePrivacyCaseRequest>,
    ) -> ServiceResult<privacy_wire::CreatePrivacyCaseResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let kind = match input.kind {
            x if x == privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_ACCESS => {
                PrivacyCaseKind::Access
            }
            x if x == privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_PORTABILITY_EXPORT => {
                PrivacyCaseKind::PortabilityExport
            }
            x if x == privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_RESTRICT_PROCESSING => {
                PrivacyCaseKind::RestrictProcessing
            }
            x if x == privacy_wire::PrivacyCaseKind::PRIVACY_CASE_KIND_ERASURE => {
                PrivacyCaseKind::Erasure
            }
            _ => return Err(ConnectError::invalid_argument("PRIVACY_CASE_KIND_INVALID")),
        };
        let saved = customer_privacy::create_typed(
            id,
            kind,
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("PrivacyCase D1 create failed"))?
        .map_err(|failure| failure.connect("CreatePrivacyCase", &self.request_id))?;
        RpcResponse::ok(privacy_wire::CreatePrivacyCaseResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn submit_privacy_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::SubmitPrivacyCaseRequest>,
    ) -> ServiceResult<privacy_wire::SubmitPrivacyCaseResponse> {
        let input = req.to_owned_message();
        let saved = self
            .transition(
                &input.case_id,
                input.precondition.as_option(),
                customer_privacy::Transition::Submit,
            )
            .await?;
        RpcResponse::ok(privacy_wire::SubmitPrivacyCaseResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn verify_own_privacy_case_subject(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::VerifyOwnPrivacyCaseSubjectRequest>,
    ) -> ServiceResult<privacy_wire::VerifyOwnPrivacyCaseSubjectResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let submitted_party_id = Self::id(&input.party_id)?;
        let contact_point_id = Self::id(&input.contact_point_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("invalid expected version"))?;
        let saved = customer_privacy::transition_typed(
            id.as_str(),
            customer_privacy::Transition::VerifyOwnSubject {
                submitted_party_id,
                contact_point_id,
            },
            version,
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("PrivacyCase D1 verification failed"))?
        .map_err(|failure| failure.connect("VerifyOwnPrivacyCaseSubject", &self.request_id))?;
        RpcResponse::ok(privacy_wire::VerifyOwnPrivacyCaseSubjectResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn cancel_privacy_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::CancelPrivacyCaseRequest>,
    ) -> ServiceResult<privacy_wire::CancelPrivacyCaseResponse> {
        let input = req.to_owned_message();
        let saved = self
            .transition(
                &input.case_id,
                input.precondition.as_option(),
                customer_privacy::Transition::Cancel,
            )
            .await?;
        RpcResponse::ok(privacy_wire::CancelPrivacyCaseResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn preview_own_privacy_scope(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::PreviewOwnPrivacyScopeRequest>,
    ) -> ServiceResult<privacy_wire::PreviewOwnPrivacyScopeResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let preview = customer_privacy::preview_own_scope(&self.d1()?, &self.actor, id.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("PreviewOwnPrivacyScope", &self.request_id))?;
        RpcResponse::ok(Self::scope_preview_wire(preview)?)
    }

    #[worker::send]
    async fn capture_own_privacy_scope(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::CaptureOwnPrivacyScopeRequest>,
    ) -> ServiceResult<privacy_wire::CaptureOwnPrivacyScopeResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.capture_id)?;
        let case_id = Self::id(&input.case_id)?;
        let source_capture_id = input
            .finalize_from_capture_id
            .as_deref()
            .map(Self::id)
            .transpose()?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let version = u64::try_from(input.expected_case_version)
            .ok()
            .filter(|version| *version > 0)
            .ok_or_else(|| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let saved = customer_privacy::capture_own_scope(
            &self.d1()?,
            &self.actor,
            id.as_str(),
            case_id.as_str(),
            version,
            source_capture_id.as_ref().map(|id| id.as_str()),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("CaptureOwnPrivacyScope", &self.request_id))?;
        let receipt = core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: 1,
            replayed: saved.replayed,
            original_request_id: Some(saved.original_request_id),
            ..Default::default()
        };
        RpcResponse::ok(privacy_wire::CaptureOwnPrivacyScopeResponse {
            capture: Some(privacy_wire::PrivacyScopeCapture {
                capture_id: saved.id,
                preview: Some(Self::scope_preview_wire(saved.preview)?).into(),
                discovery_snapshot_id: saved
                    .discovery
                    .as_ref()
                    .map(|snapshot| snapshot.snapshot_id().as_str().to_owned()),
                discovery_binding_digest: saved
                    .discovery
                    .as_ref()
                    .map(|snapshot| snapshot.binding_digest().to_vec())
                    .unwrap_or_default(),
                source_capture_id: saved.source_capture_id,
                effective_request_at_unix_ms: saved
                    .discovery
                    .as_ref()
                    .map(|snapshot| snapshot.lineage().effective_request_at_unix_ms())
                    .unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn submit_own_privacy_plan_for_approval(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::SubmitOwnPrivacyPlanForApprovalRequest>,
    ) -> ServiceResult<privacy_wire::SubmitOwnPrivacyPlanForApprovalResponse> {
        let input = req.to_owned_message();
        let case_id = Self::id(&input.case_id)?;
        let capture_id = Self::id(&input.discovery_capture_id)?;
        let authority = Self::id(&input.policy_authority_reference)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let saved = customer_privacy::submit_own_plan_for_approval(
            &self.d1()?,
            &self.actor,
            customer_privacy::SubmitPlanInput {
                case_id: case_id.as_str(),
                capture_id: capture_id.as_str(),
                expected_version: version,
                jurisdiction: &input.jurisdiction_code,
                authority: authority.as_str(),
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("SubmitOwnPrivacyPlanForApproval", &self.request_id))?;
        RpcResponse::ok(privacy_wire::SubmitOwnPrivacyPlanForApprovalResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_privacy_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::GetPrivacyPlanRequest>,
    ) -> ServiceResult<privacy_wire::GetPrivacyPlanResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let review = customer_privacy::reviewed_plan(&self.d1()?, &self.actor, id.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("GetPrivacyPlan", &self.request_id))?;
        let counts = |actions: Vec<crm_customer_privacy::PlannedPrivacyAction>| {
            let mut counts = std::collections::BTreeMap::new();
            for action in actions {
                let wire = Self::advisory_action(action);
                counts.entry(wire as i32).or_insert((wire, 0u32)).1 += 1;
            }
            counts
                .into_values()
                .map(
                    |(action, resource_count)| privacy_wire::PrivacyPlanActionCount {
                        action: action.into(),
                        resource_count,
                        ..Default::default()
                    },
                )
                .collect::<Vec<_>>()
        };
        let recovery_key = receipt_key(input.contact_erasure_receipt_idempotency_key.as_deref())?;
        let export_recovery_key =
            receipt_key(input.export_erasure_receipt_idempotency_key.as_deref())?;
        let selectors = usize::from(recovery_key.is_some())
            + usize::from(export_recovery_key.is_some())
            + usize::from(input.contact_disclosure.as_option().is_some())
            + usize::from(input.consent_disclosure.as_option().is_some())
            + usize::from(input.disclosure_bundle.as_option().is_some());
        if selectors > 1 {
            return Err(ConnectError::invalid_argument(
                "PRIVACY_PLAN_READ_SELECTOR_CONFLICT",
            ));
        }
        let mut confirmed_contact_erasure = None;
        let contact_erasure_targets = review
            .contact_erasure_targets(&self.d1()?, recovery_key)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .into_iter()
            .map(|target| {
                let evidence = target.evidence.as_ref();
                if target.recovery_match {
                    let saved = evidence.ok_or_else(|| {
                        ConnectError::internal("Privacy contact recovery evidence missing")
                    })?;
                    confirmed_contact_erasure = Some(core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        original_request_id: saved.original_request_id.clone(),
                        resource_version: saved.resource_version,
                        ..Default::default()
                    });
                }
                Ok(privacy_wire::PrivacyContactErasureTarget {
                    contact_point_id: target.contact_id,
                    source_version: i64::try_from(target.source_version)
                        .map_err(|_| ConnectError::internal("Privacy contact version overflow"))?,
                    completed: evidence.is_some(),
                    attempt_id: evidence
                        .map(|saved| saved.attempt.attempt_id().as_str().to_owned()),
                    outcome_id: evidence
                        .map(|saved| saved.outcome.outcome_id().as_str().to_owned()),
                    result_version: evidence.map(|saved| saved.resource_version),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let mut confirmed_export_erasure = None;
        let export_erasure_targets = review
            .export_erasure_targets(&self.d1()?, export_recovery_key)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .into_iter()
            .map(|target| {
                let evidence = target.evidence.as_ref();
                if target.recovery_match {
                    let saved = evidence.ok_or_else(|| {
                        ConnectError::internal("Privacy export recovery evidence missing")
                    })?;
                    confirmed_export_erasure = Some(core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        original_request_id: saved.request_id.clone(),
                        resource_version: 2,
                        ..Default::default()
                    });
                }
                Ok(privacy_wire::PrivacyExportErasureTarget {
                    file_id: target.file_id,
                    source_version: 1,
                    completed: evidence.is_some(),
                    outcome_id: evidence
                        .map(|saved| saved.outcome.outcome_id().as_str().to_owned()),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let manifest = review
            .contact_disclosure_manifest()
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let contact_disclosure_targets = manifest
            .iter()
            .flat_map(|manifest| manifest.items())
            .filter(|item| review.contact_disclosure_item(item))
            .map(|item| {
                Ok(privacy_wire::PrivacyContactDisclosureTarget {
                    contact_point_id: item.resource_id().as_str().to_owned(),
                    source_version: i64::try_from(item.resource_version())
                        .map_err(|_| ConnectError::internal("Privacy contact version overflow"))?,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let consent_disclosure_targets = manifest
            .iter()
            .flat_map(|manifest| manifest.items())
            .filter(|item| review.consent_disclosure_item(item))
            .map(|item| {
                Ok(privacy_wire::PrivacyConsentDisclosureTarget {
                    authorization_id: item.resource_id().as_str().to_owned(),
                    source_version: i64::try_from(item.resource_version())
                        .map_err(|_| ConnectError::internal("Privacy consent version overflow"))?,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let contact_disclosure = if let Some(selection) = input.contact_disclosure.as_option() {
            if recovery_key.is_some() || input.consent_disclosure.as_option().is_some() {
                return Err(ConnectError::invalid_argument(
                    "PRIVACY_CONTACT_DISCLOSURE_RECOVERY_CONFLICT",
                ));
            }
            let contact_id = Self::id(&selection.contact_point_id)?;
            let version = u64::try_from(selection.expected_case_version)
                .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
            let saved = customer_privacy::approved_contact_disclosure(
                &self.d1()?,
                &self.actor,
                &review,
                contact_id.as_str(),
                version,
                &selection.plan_digest,
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("GetPrivacyPlan", &self.request_id))?;
            Some(privacy_wire::PrivacyContactDisclosure {
                case_id: id.as_str().to_owned(),
                case_version: selection.expected_case_version,
                manifest_id: saved.manifest_id,
                manifest_digest: saved.manifest_digest.to_vec(),
                plan_item_digest: saved.plan_item_digest.to_vec(),
                contact_point: Some(ContactPointV2Service::convert(&saved.point)?).into(),
                ..Default::default()
            })
        } else {
            None
        };
        let consent_disclosure = if let Some(selection) = input.consent_disclosure.as_option() {
            if recovery_key.is_some() {
                return Err(ConnectError::invalid_argument(
                    "PRIVACY_CONSENT_DISCLOSURE_RECOVERY_CONFLICT",
                ));
            }
            let authorization_id = Self::id(&selection.authorization_id)?;
            let version = u64::try_from(selection.expected_case_version)
                .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
            let saved = customer_privacy::approved_consent_disclosure(
                &self.d1()?,
                &self.actor,
                &review,
                authorization_id.as_str(),
                version,
                &selection.plan_digest,
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("GetPrivacyPlan", &self.request_id))?;
            Some(privacy_wire::PrivacyConsentDisclosure {
                case_id: id.as_str().to_owned(),
                case_version: selection.expected_case_version,
                manifest_id: saved.manifest_id,
                manifest_digest: saved.manifest_digest.to_vec(),
                plan_item_digest: saved.plan_item_digest.to_vec(),
                authorization: Some(ConsentV2Service::convert(&saved.authorization)).into(),
                ..Default::default()
            })
        } else {
            None
        };
        let disclosure_bundle = if let Some(selection) = input.disclosure_bundle.as_option() {
            let version = u64::try_from(selection.expected_case_version)
                .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
            let saved = customer_privacy::approved_disclosure_bundle(
                &self.d1()?,
                &self.actor,
                &review,
                version,
                &selection.plan_digest,
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("GetPrivacyPlan", &self.request_id))?;
            Some(Self::disclosure_bundle_wire(&review, &saved)?)
        } else {
            None
        };
        RpcResponse::ok(privacy_wire::GetPrivacyPlanResponse {
            disclosure_bundle: disclosure_bundle.into(),
            consent_disclosure_targets,
            consent_disclosure: consent_disclosure.into(),
            privacy_case: Some(Self::convert(&review.case)?).into(),
            contact_disclosure_targets,
            contact_disclosure: contact_disclosure.into(),
            contact_erasure_targets,
            confirmed_contact_erasure: confirmed_contact_erasure.into(),
            export_erasure_targets,
            confirmed_export_erasure: confirmed_export_erasure.into(),
            plan_digest: review.plan.digest().to_vec(),
            retention_digest: review.retention.digest().to_vec(),
            approval_retention_digest: review
                .approved_retention
                .as_ref()
                .map(|decision| decision.digest().to_vec())
                .unwrap_or_default(),
            approved_at_unix_nanos: review
                .approved_retention
                .as_ref()
                .map(|decision| decision.evaluated_at_unix_nanos()),
            jurisdiction_code: review.plan.lineage().jurisdiction_code().to_owned(),
            policy_version: review.plan.lineage().policy_version().as_str().to_owned(),
            policy_authority_reference: review.authority,
            planned_actions: counts(
                review
                    .plan
                    .items()
                    .iter()
                    .map(|item| item.action())
                    .collect(),
            ),
            retention_actions: counts(
                review
                    .retention
                    .items()
                    .iter()
                    .map(|item| item.final_action())
                    .collect(),
            ),
            held_resource_count: u32::try_from(
                review
                    .retention
                    .items()
                    .iter()
                    .filter(|item| item.legal_hold().is_some())
                    .count(),
            )
            .map_err(|_| ConnectError::internal("Privacy hold count overflow"))?,
            execution_authorized: false,
            approval_required: review.plan.lineage().approval_required(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_privacy_export(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::SavePrivacyExportRequest>,
    ) -> ServiceResult<privacy_wire::SavePrivacyExportResponse> {
        use super::super::customer_data_operations_jobs as exports;
        use crm_customer_privacy::PrivacyAccessExportReference;
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        if version == 0 || input.plan_digest.len() != 32 {
            return Err(ConnectError::invalid_argument(
                "PRIVACY_EXPORT_INPUT_INVALID",
            ));
        }
        let db = self.d1()?;
        let review = customer_privacy::reviewed_plan(&db, &self.actor, id.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("SavePrivacyExport", &self.request_id))?;
        if review.case.version() != version || review.plan.digest().as_slice() != input.plan_digest
        {
            return Err(ConnectError::aborted(
                "PRIVACY_EXPORT_APPROVED_PLAN_CONFLICT",
            ));
        }
        let manifest = review
            .contact_disclosure_manifest()
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| {
                ConnectError::failed_precondition("PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED")
            })?;
        let approval = review.approved_retention.as_ref().ok_or_else(|| {
            ConnectError::failed_precondition("PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED")
        })?;
        let reference =
            PrivacyAccessExportReference::prepare(manifest, approval.evaluated_at_unix_nanos())
                .map_err(|_| ConnectError::internal("PRIVACY_EXPORT_REFERENCE_INVALID"))?;
        let existing = exports::saved_privacy_export(&db, &self.actor, version, &reference)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let (file, replayed) = if let Some(file) = existing {
            if file.idem_key != key {
                return Err(ConnectError::aborted("PRIVACY_EXPORT_KEY_CONFLICT"));
            }
            (file, true)
        } else {
            let saved = customer_privacy::approved_disclosure_bundle(
                &db,
                &self.actor,
                &review,
                version,
                &input.plan_digest,
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("SavePrivacyExport", &self.request_id))?;
            let bundle = Self::disclosure_bundle_wire(&review, &saved)?;
            let payload = serde_json::to_string(&bundle)
                .map_err(|_| ConnectError::internal("PRIVACY_EXPORT_JSON_INVALID"))?;
            exports::persist_privacy_export(
                &db,
                &self.actor,
                version,
                reference,
                &payload,
                &key,
                &self.request_id,
            )
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .map_err(|failure| failure.connect("SavePrivacyExport", &self.request_id))?
        };
        let bundle: privacy_wire::PrivacyDisclosureBundle = serde_json::from_str(&file.payload)
            .map_err(|_| ConnectError::internal("PRIVACY_EXPORT_JSON_INVALID"))?;
        if bundle.case_id != id.as_str()
            || u64::try_from(bundle.case_version).ok() != Some(version)
            || bundle.plan_digest != input.plan_digest
            || bundle.approval_retention_digest != approval.digest().as_slice()
            || bundle.manifest_digest != file.reference.manifest().digest().as_slice()
            || bundle.disclosed_item_count as usize + bundle.unresolved_items.len()
                != file.reference.manifest().items().len()
        {
            return Err(ConnectError::internal("PRIVACY_EXPORT_PAYLOAD_INVALID"));
        }
        let artifact = file
            .reference
            .artifact()
            .ok_or_else(|| ConnectError::internal("PRIVACY_EXPORT_ARTIFACT_MISSING"))?;
        RpcResponse::ok(privacy_wire::SavePrivacyExportResponse {
            export_job_id: file.reference.export_job_id().as_str().to_owned(),
            file_id: artifact.file_id().as_str().to_owned(),
            content_sha256: artifact.content_sha256().to_vec(),
            json_bytes: file.payload.into_bytes(),
            replayed,
            disclosed_item_count: bundle.disclosed_item_count,
            unresolved_item_count: u32::try_from(bundle.unresolved_items.len())
                .map_err(|_| ConnectError::internal("PRIVACY_EXPORT_COUNT_INVALID"))?,
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                replayed,
                original_request_id: Some(file.original_request_id),
                resource_version: 1,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn approve_privacy_plan(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ApprovePrivacyPlanRequest>,
    ) -> ServiceResult<privacy_wire::ApprovePrivacyPlanResponse> {
        let input = req.to_owned_message();
        let case_id = Self::id(&input.case_id)?;
        let plan_id = Self::id(&input.plan_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let saved = customer_privacy::approve_plan(
            &self.d1()?,
            &self.actor,
            customer_privacy::ApprovePlanInput {
                case_id: case_id.as_str(),
                plan_id: plan_id.as_str(),
                plan_digest: &input.plan_digest,
                expected_version: version,
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("ApprovePrivacyPlan", &self.request_id))?;
        RpcResponse::ok(privacy_wire::ApprovePrivacyPlanResponse {
            privacy_case: Some(Self::convert(&saved.case)?).into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn erase_approved_contact_point(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::EraseApprovedContactPointRequest>,
    ) -> ServiceResult<privacy_wire::EraseApprovedContactPointResponse> {
        let input = req.to_owned_message();
        let case_id = Self::id(&input.case_id)?;
        let contact_id = Self::id(&input.contact_point_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let saved = customer_privacy::erase_approved_contact(
            &self.d1()?,
            &self.actor,
            customer_privacy::ContactErasureInput {
                case_id: case_id.as_str(),
                contact_id: contact_id.as_str(),
                plan_digest: &input.plan_digest,
                expected_version: version,
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("EraseApprovedContactPoint", &self.request_id))?;
        RpcResponse::ok(privacy_wire::EraseApprovedContactPointResponse {
            attempt_id: saved.attempt.attempt_id().as_str().to_owned(),
            outcome_id: saved.outcome.outcome_id().as_str().to_owned(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                replayed: saved.replayed,
                original_request_id: Some(saved.original_request_id),
                resource_version: saved.resource_version,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn erase_approved_privacy_export(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::EraseApprovedPrivacyExportRequest>,
    ) -> ServiceResult<privacy_wire::EraseApprovedPrivacyExportResponse> {
        let input = req.to_owned_message();
        let case_id = Self::id(&input.case_id)?;
        let file_id = Self::id(&input.file_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let saved = customer_privacy::erase_approved_privacy_export(
            &self.d1()?,
            &self.actor,
            customer_privacy::ExportErasureInput {
                case_id: case_id.as_str(),
                file_id: file_id.as_str(),
                plan_digest: &input.plan_digest,
                expected_version: version,
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("EraseApprovedPrivacyExport", &self.request_id))?;
        RpcResponse::ok(privacy_wire::EraseApprovedPrivacyExportResponse {
            attempt_id: saved.attempt.attempt_id().as_str().to_owned(),
            outcome_id: saved.outcome.outcome_id().as_str().to_owned(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                replayed: saved.replayed,
                original_request_id: Some(saved.request_id),
                resource_version: 2,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn finish_privacy_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::FinishPrivacyCaseRequest>,
    ) -> ServiceResult<privacy_wire::FinishPrivacyCaseResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let version = u64::try_from(version.unwrap_or_default())
            .map_err(|_| ConnectError::invalid_argument("PRIVACY_CASE_VERSION_INVALID"))?;
        let result = customer_privacy::finish_privacy_case(
            &self.d1()?,
            &self.actor,
            customer_privacy::FinishPrivacyInput {
                case_id: id.as_str(),
                plan_digest: &input.plan_digest,
                expected_version: version,
                accept_partial: input.accept_partial,
                key: &key,
                trace: &self.request_id,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("FinishPrivacyCase", &self.request_id))?;
        RpcResponse::ok(privacy_wire::FinishPrivacyCaseResponse {
            privacy_case: Some(Self::convert(&result.saved.case)?).into(),
            receipt: Some(self.receipt(&result.saved)?).into(),
            completion: Some(Self::completion_wire(result.report)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_own_privacy_scope_capture(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::GetOwnPrivacyScopeCaptureRequest>,
    ) -> ServiceResult<privacy_wire::GetOwnPrivacyScopeCaptureResponse> {
        let input = req.to_owned_message();
        let capture_id = input.capture_id.as_deref().map(Self::id).transpose()?;
        let case_id = input.case_id.as_deref().map(Self::id).transpose()?;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let saved = customer_privacy::get_own_scope_capture(
            &self.d1()?,
            &self.actor,
            capture_id.as_ref().map(|id| id.as_str()),
            case_id.as_ref().map(|id| id.as_str()),
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("GetOwnPrivacyScopeCapture", &self.request_id))?;
        let comparison = if input.compare_current {
            if let Some(saved) = saved.as_ref() {
                let compared =
                    customer_privacy::compare_scope_capture(&self.d1()?, &self.actor, saved)
                        .await
                        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                        .map_err(|failure| {
                            failure.connect("GetOwnPrivacyScopeCapture", &self.request_id)
                        })?;
                Some(privacy_wire::PrivacyScopeComparison {
                    unchanged: compared.unchanged(),
                    added_resources: compared.added,
                    removed_resources: compared.removed,
                    changed_resources: compared.changed,
                    changed_owner_module_ids: compared.changed_owners,
                    legal_holds_changed: compared.holds_changed,
                    subject_proof_changed: compared.subject_proof_changed,
                    case_changed: compared.case_changed,
                    registry_changed: compared.registry_changed,
                    partial_owner_module_ids: compared.partial_owners,
                    missing_owner_module_ids: compared.missing_owners,
                    evaluated_at_unix_nanos: compared.evaluated_at,
                    execution_authorized: false,
                    scope_snapshot_candidate_id: compared
                        .snapshot
                        .as_ref()
                        .map(|snapshot| snapshot.snapshot_id().as_str().to_owned()),
                    scope_snapshot_completeness_digest: compared
                        .snapshot
                        .as_ref()
                        .map(|snapshot| snapshot.completeness_digest().to_vec())
                        .unwrap_or_default(),
                    ..Default::default()
                })
            } else {
                None
            }
        } else {
            None
        };
        let (capture, confirmed_mutation) = match saved {
            None => (None, None),
            Some(saved) => {
                let proof = key.filter(|key| *key == saved.idem_key).map(|_| {
                    core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        original_request_id: saved.original_request_id,
                        resource_version: 1,
                        ..Default::default()
                    }
                });
                (
                    Some(privacy_wire::PrivacyScopeCapture {
                        capture_id: saved.id,
                        preview: Some(Self::scope_preview_wire(saved.preview)?).into(),
                        discovery_snapshot_id: saved
                            .discovery
                            .as_ref()
                            .map(|snapshot| snapshot.snapshot_id().as_str().to_owned()),
                        discovery_binding_digest: saved
                            .discovery
                            .as_ref()
                            .map(|snapshot| snapshot.binding_digest().to_vec())
                            .unwrap_or_default(),
                        source_capture_id: saved.source_capture_id,
                        effective_request_at_unix_ms: saved
                            .discovery
                            .as_ref()
                            .map(|snapshot| snapshot.lineage().effective_request_at_unix_ms())
                            .unwrap_or_default(),
                        ..Default::default()
                    }),
                    proof,
                )
            }
        };
        RpcResponse::ok(privacy_wire::GetOwnPrivacyScopeCaptureResponse {
            comparison: comparison.into(),
            capture: capture.into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_privacy_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::GetPrivacyCaseRequest>,
    ) -> ServiceResult<privacy_wire::GetPrivacyCaseResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.case_id)?;
        let db = self.d1()?;
        let case = customer_privacy::stored(&db, &self.actor.tenant, id.as_str())
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("PRIVACY_CASE_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.actor.tenant, key, CrudReceiptOwner::Privacy)
                    .await
                    .map_err(|_| ConnectError::unavailable("PRIVACY_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, id.as_str(), &self.request_id, |state| {
                    crm_customer_privacy::decode_privacy_case_state(state.as_bytes())
                        .map_err(|e| worker::Error::RustError(e.code))
                        .and_then(|case| {
                            i64::try_from(case.version())
                                .map(|version| (case.case_id().as_str().to_owned(), version))
                                .map_err(|_| {
                                    worker::Error::RustError("PRIVACY_CASE_VERSION_INVALID".into())
                                })
                        })
                })
                .map_err(|_| ConnectError::unavailable("PRIVACY_RECEIPT_DECODE_FAILED"))?
            }
        };
        let completion = if self.actor.role == "admin"
            && contact_points::signed_human_email(&self.actor.identity).is_some()
        {
            customer_privacy::completion_report(&db, &case)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .map(Self::completion_wire)
        } else {
            None
        };
        RpcResponse::ok(privacy_wire::GetPrivacyCaseResponse {
            privacy_case: Some(Self::convert(&case)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            completion: completion.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_privacy_cases(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, privacy_wire::ListPrivacyCasesRequest>,
    ) -> ServiceResult<privacy_wire::ListPrivacyCasesResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = &req.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let verified_party = if req.verified_party_id.is_empty() {
            None
        } else {
            Some(Self::id(req.verified_party_id)?)
        };
        let (cases, next) = customer_privacy::list_page_typed(
            &self.d1()?,
            &self.actor.tenant,
            after,
            size as usize,
            verified_party.as_ref().map(|party| party.as_str()),
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let cases = cases
            .iter()
            .map(Self::convert)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(privacy_wire::ListPrivacyCasesResponse {
            cases,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
