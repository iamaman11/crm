use crate::{
    EnrichmentRequest, EnrichmentRequestStatus, MappingVersion, ProviderDispatchRequest,
    ProviderProfileVersion, ProviderResponseClass, ProviderResponseReceipt, SanitizedProviderResponse,
    Suggestion, SuggestionDraft, TargetSnapshot, record_dispatched_provider_response,
};
use crm_module_sdk::{ErrorCategory, SdkError};

/// One provider-neutral candidate after infrastructure has parsed and sanitized the raw response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuggestionCandidateDraft {
    pub target: TargetSnapshot,
    pub proposed_value: String,
    pub observed_at_unix_ms: Option<u64>,
    pub effective_at_unix_ms: u64,
    pub fresh_until_unix_ms: u64,
    pub expires_at_unix_ms: u64,
    pub confidence_basis_points: Option<u16>,
    pub license_id: String,
    pub permitted_use_class: String,
    pub residency_region: String,
    pub retention_days: u32,
    pub consent_evidence_reference: Option<String>,
    pub evidence_references: Vec<String>,
}

/// Prepare the exact receipt and proposals as one all-or-nothing domain change.
/// No transport or storage effect occurs here. The original owner must commit
/// the next request, receipt and suggestions together, then reconcile readback.
#[allow(clippy::too_many_arguments)]
pub fn record_and_materialize_provider_response(
    request: &mut EnrichmentRequest,
    dispatch: &ProviderDispatchRequest,
    profile: &ProviderProfileVersion,
    mapping: &MappingVersion,
    response: SanitizedProviderResponse,
    candidates: Vec<SuggestionCandidateDraft>,
    recorded_at_unix_ms: u64,
) -> Result<(ProviderResponseReceipt, Vec<Suggestion>), SdkError> {
    if mapping.version_id() != request.mapping_version_id()
        || mapping.provider_profile_version_id() != profile.version_id()
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_LINEAGE_CONFLICT",
            "the exact request mapping and provider profile are required",
        ));
    }
    let mut next = request.clone();
    let receipt = record_dispatched_provider_response(
        &mut next,
        dispatch,
        profile,
        response,
        recorded_at_unix_ms,
    )?;
    let suggestions = match receipt.response_class() {
        ProviderResponseClass::Success | ProviderResponseClass::NoMatch => {
            materialize_suggestions(
                &mut next,
                &receipt,
                profile,
                mapping,
                candidates,
                recorded_at_unix_ms,
            )?
        }
        ProviderResponseClass::RetryableFailure | ProviderResponseClass::TerminalFailure => {
            if !candidates.is_empty() {
                return Err(materialization_conflict(
                    "CUSTOMER_ENRICHMENT_FAILED_RESPONSE_NOT_MATERIALIZABLE",
                    "a failed response cannot contain suggestions",
                ));
            }
            Vec::new()
        }
    };
    *request = next;
    Ok((receipt, suggestions))
}

/// Validates exact immutable lineage and atomically advances a response-recorded request.
///
/// The response receipt, mapping and provider profile are immutable snapshots loaded by the worker.
/// The request is the only mutable aggregate. It is not changed until every candidate has been
/// validated and materialized successfully.
pub fn materialize_suggestions(
    request: &mut EnrichmentRequest,
    receipt: &ProviderResponseReceipt,
    profile: &ProviderProfileVersion,
    mapping: &MappingVersion,
    candidates: Vec<SuggestionCandidateDraft>,
    materialized_at_unix_ms: u64,
) -> Result<Vec<Suggestion>, SdkError> {
    validate_lineage(request, receipt, profile, mapping, materialized_at_unix_ms)?;
    validate_candidate_count(receipt.response_class(), mapping, candidates.len())?;

    let protected_reference = receipt.protected_evidence_reference();
    let mut suggestions = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        validate_candidate(request, profile, mapping, &candidate, protected_reference)?;
        suggestions.push(Suggestion::materialize(SuggestionDraft {
            request_id: request.request_id().clone(),
            response_receipt_id: receipt.receipt_id().clone(),
            provider_profile_version_id: request.provider_profile_version_id().clone(),
            mapping_version_id: request.mapping_version_id().clone(),
            target: candidate.target,
            proposed_value: candidate.proposed_value,
            observed_at_unix_ms: candidate.observed_at_unix_ms,
            retrieved_at_unix_ms: receipt.retrieved_at_unix_ms(),
            effective_at_unix_ms: candidate.effective_at_unix_ms,
            fresh_until_unix_ms: candidate.fresh_until_unix_ms,
            expires_at_unix_ms: candidate.expires_at_unix_ms,
            confidence_basis_points: candidate.confidence_basis_points,
            purpose_code: request.policy_evidence().purpose_code.clone(),
            legal_basis_code: request.policy_evidence().legal_basis_code.clone(),
            license_id: candidate.license_id,
            permitted_use_class: candidate.permitted_use_class,
            residency_region: candidate.residency_region,
            retention_days: candidate.retention_days,
            consent_evidence_reference: candidate.consent_evidence_reference,
            evidence_references: candidate.evidence_references,
        })?);
    }

    suggestions.sort_by(|left, right| left.suggestion_id().cmp(right.suggestion_id()));
    if suggestions
        .windows(2)
        .any(|pair| pair[0].suggestion_id() == pair[1].suggestion_id())
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_SUGGESTION_DUPLICATE",
            "the same deterministic suggestion was supplied more than once",
        ));
    }

    request.mark_suggestions_materialized(materialized_at_unix_ms)?;
    Ok(suggestions)
}

fn validate_lineage(
    request: &EnrichmentRequest,
    receipt: &ProviderResponseReceipt,
    profile: &ProviderProfileVersion,
    mapping: &MappingVersion,
    materialized_at_unix_ms: u64,
) -> Result<(), SdkError> {
    if request.status() != EnrichmentRequestStatus::ResponseRecorded {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_STATUS_CONFLICT",
            "only a response-recorded enrichment request can materialize suggestions",
        ));
    }
    if request.response_receipt_id() != Some(receipt.receipt_id())
        || receipt.request_id() != request.request_id()
        || receipt.provider_profile_version_id() != request.provider_profile_version_id()
        || receipt.mapping_version_id() != request.mapping_version_id()
        || profile.version_id() != request.provider_profile_version_id()
        || mapping.version_id() != request.mapping_version_id()
        || mapping.provider_profile_version_id() != profile.version_id()
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_LINEAGE_CONFLICT",
            "request, response receipt, mapping and provider profile do not share exact lineage",
        ));
    }
    if mapping.target_field() != request.target().target_field
        || !profile
            .supported_target_fields()
            .contains(&request.target().target_field)
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_TARGET_CONFLICT",
            "mapping or provider profile does not support the exact request target field",
        ));
    }
    if !profile
        .purpose_codes()
        .iter()
        .any(|purpose| purpose == &request.policy_evidence().purpose_code)
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_PURPOSE_CONFLICT",
            "request purpose is not allowed by the exact provider profile",
        ));
    }
    if !profile.is_effective_at(receipt.retrieved_at_unix_ms()) {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_MATERIALIZATION_PROFILE_WINDOW_CONFLICT",
            "provider profile was not effective at the exact response retrieval time",
        ));
    }
    if materialized_at_unix_ms < receipt.retrieved_at_unix_ms()
        || materialized_at_unix_ms < request.updated_at_unix_ms()
    {
        return Err(SdkError::invalid_argument(
            "customer_enrichment.materialized_at_unix_ms",
            "materialization time must not precede the response or request state",
        ));
    }
    Ok(())
}

fn validate_candidate_count(
    response_class: ProviderResponseClass,
    mapping: &MappingVersion,
    count: usize,
) -> Result<(), SdkError> {
    match response_class {
        ProviderResponseClass::Success if count == 0 => Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_SUCCESS_RESPONSE_EMPTY",
            "a successful provider response must materialize at least one suggestion",
        )),
        ProviderResponseClass::NoMatch if count != 0 => Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_NO_MATCH_HAS_SUGGESTIONS",
            "a no-match provider response cannot materialize suggestions",
        )),
        ProviderResponseClass::RetryableFailure | ProviderResponseClass::TerminalFailure => {
            Err(materialization_conflict(
                "CUSTOMER_ENRICHMENT_FAILED_RESPONSE_NOT_MATERIALIZABLE",
                "a failed provider response cannot materialize suggestions",
            ))
        }
        _ if count > mapping.maximum_suggestions_per_response() as usize => {
            Err(SdkError::invalid_argument(
                "customer_enrichment.candidates",
                "candidate count exceeds the exact mapping limit",
            ))
        }
        _ => Ok(()),
    }
}

fn validate_candidate(
    request: &EnrichmentRequest,
    profile: &ProviderProfileVersion,
    mapping: &MappingVersion,
    candidate: &SuggestionCandidateDraft,
    protected_reference: Option<&str>,
) -> Result<(), SdkError> {
    if &candidate.target != request.target()
        || candidate.target.target_field != mapping.target_field()
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_CANDIDATE_TARGET_CONFLICT",
            "candidate target does not match the exact request snapshot and mapping field",
        ));
    }
    if mapping.confidence_required() && candidate.confidence_basis_points.is_none() {
        return Err(SdkError::invalid_argument(
            "customer_enrichment.candidates.confidence_basis_points",
            "confidence is required by the exact mapping version",
        ));
    }
    if candidate.license_id != profile.license_id()
        || candidate.permitted_use_class != profile.permitted_use_class()
        || candidate.residency_region != profile.residency_region()
        || candidate.retention_days != profile.retention_days()
        || candidate.consent_evidence_reference
            != request.policy_evidence().consent_evidence_reference
    {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_CANDIDATE_POLICY_CONFLICT",
            "candidate policy evidence does not match exact request and provider-profile evidence",
        ));
    }
    if protected_reference.is_some_and(|reference| {
        !candidate
            .evidence_references
            .iter()
            .any(|candidate_reference| candidate_reference == reference)
    }) {
        return Err(materialization_conflict(
            "CUSTOMER_ENRICHMENT_PROTECTED_EVIDENCE_MISSING",
            "candidate does not reference the governed protected provider evidence",
        ));
    }
    Ok(())
}

fn materialization_conflict(code: &'static str, message: &'static str) -> SdkError {
    SdkError::new(code, ErrorCategory::Conflict, false, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        EnrichmentRequestDraft, MappingDraft, MappingNormalization, ProviderProfileDraft,
        ProviderResponseReceiptDraft, RawPayloadPolicy, RequestPolicyEvidence, TargetField,
    };
    use crm_module_sdk::{ActorId, IdempotencyKey, TenantId};

    #[test]
    fn success_materializes_deterministically_and_advances_request_once() {
        let (mut request, receipt, profile, mapping) =
            fixture(ProviderResponseClass::Success, true);
        let second = candidate(&request, "Zeta Company", Some(8_000));
        let first = candidate(&request, "Alpha Company", Some(9_000));

        let suggestions = materialize_suggestions(
            &mut request,
            &receipt,
            &profile,
            &mapping,
            vec![second, first],
            40,
        )
        .unwrap();

        assert_eq!(
            request.status(),
            EnrichmentRequestStatus::SuggestionsMaterialized
        );
        assert_eq!(suggestions.len(), 2);
        assert!(suggestions[0].suggestion_id() < suggestions[1].suggestion_id());
    }

    #[test]
    fn no_match_advances_with_no_suggestion_records() {
        let (mut request, receipt, profile, mapping) =
            fixture(ProviderResponseClass::NoMatch, false);
        let suggestions =
            materialize_suggestions(&mut request, &receipt, &profile, &mapping, Vec::new(), 40)
                .unwrap();
        assert!(suggestions.is_empty());
        assert_eq!(
            request.status(),
            EnrichmentRequestStatus::SuggestionsMaterialized
        );
    }

    #[test]
    fn invalid_candidate_leaves_request_unchanged() {
        let (mut request, receipt, profile, mapping) =
            fixture(ProviderResponseClass::Success, true);
        let before = request.clone();
        let mut invalid = candidate(&request, "Example Company", None);
        invalid.target.resource_version += 1;

        let error = materialize_suggestions(
            &mut request,
            &receipt,
            &profile,
            &mapping,
            vec![invalid],
            40,
        )
        .unwrap_err();

        assert_eq!(error.code, "CUSTOMER_ENRICHMENT_CANDIDATE_TARGET_CONFLICT");
        assert_eq!(request, before);
    }

    #[test]
    fn duplicate_normalized_candidates_are_rejected_without_mutation() {
        let (mut request, receipt, profile, mapping) =
            fixture(ProviderResponseClass::Success, true);
        let before = request.clone();
        let first = candidate(&request, "Example   Company", Some(9_000));
        let second = candidate(&request, "Example Company", Some(9_000));

        let error = materialize_suggestions(
            &mut request,
            &receipt,
            &profile,
            &mapping,
            vec![first, second],
            40,
        )
        .unwrap_err();

        assert_eq!(error.code, "CUSTOMER_ENRICHMENT_SUGGESTION_DUPLICATE");
        assert_eq!(request, before);
    }

    fn dispatched_fixture(
        confidence_required: bool,
    ) -> (
        EnrichmentRequest,
        ProviderDispatchRequest,
        ProviderProfileVersion,
        MappingVersion,
    ) {
        let profile = ProviderProfileVersion::publish(ProviderProfileDraft {
            provider_key: "provider".to_owned(),
            adapter_kind: "adapter".to_owned(),
            adapter_contract_version: "1.0.0".to_owned(),
            supported_target_fields: vec![TargetField::PartyDisplayName],
            purpose_codes: vec!["customer_profile_enrichment".to_owned()],
            license_id: "provider-license".to_owned(),
            permitted_use_class: "customer_master_review".to_owned(),
            residency_region: "eu".to_owned(),
            retention_days: 30,
            raw_payload_policy: RawPayloadPolicy::DigestOnly,
            credential_handle_aliases: vec!["provider_primary".to_owned()],
            effective_at_unix_ms: 1,
            expires_at_unix_ms: Some(1_000),
        })
        .unwrap();
        let mapping = MappingVersion::publish(MappingDraft {
            mapping_key: "party_display_name".to_owned(),
            provider_profile_version_id: profile.version_id().clone(),
            provider_response_field_path: "organization.legal_name".to_owned(),
            target_field: TargetField::PartyDisplayName,
            normalization: MappingNormalization::CanonicalPartyDisplayNameV1,
            maximum_suggestions_per_response: 2,
            confidence_required,
        })
        .unwrap();
        let mut request = EnrichmentRequest::create(EnrichmentRequestDraft {
            tenant_id: TenantId::try_new("tenant-a").unwrap(),
            requested_by: ActorId::try_new("worker-a").unwrap(),
            idempotency_key: IdempotencyKey::try_new("request-a").unwrap(),
            target: TargetSnapshot::try_new("party-a", 7, TargetField::PartyDisplayName).unwrap(),
            provider_profile_version_id: profile.version_id().clone(),
            mapping_version_id: mapping.version_id().clone(),
            requested_fields: vec![TargetField::PartyDisplayName],
            policy_evidence: RequestPolicyEvidence::try_new(
                "customer_profile_enrichment",
                "legitimate_interest",
                Some("consent-a".to_owned()),
                "policy-v1",
            )
            .unwrap(),
            created_at_unix_ms: 1,
            deadline_at_unix_ms: 100,
            expires_at_unix_ms: 200,
        })
        .unwrap();
        request.queue(10).unwrap();
        let dispatch = crate::prepare_provider_dispatch_attempt(
            &mut request,
            crate::ProviderDispatchExpectation {
                status: EnrichmentRequestStatus::Queued,
                retry_generation: 0,
            },
            &profile,
            &crate::PartySnapshot {
                party_id: crm_module_sdk::RecordId::try_new("party-a").unwrap(),
                display_name: "Original Name".to_owned(),
                resource_version: 7,
                observed_at_unix_ms: 10,
            },
            ActorId::try_new("worker-a").unwrap(),
            10,
        )
        .unwrap();
        (request, dispatch, profile, mapping)
    }

    fn fixture(
        response_class: ProviderResponseClass,
        confidence_required: bool,
    ) -> (
        EnrichmentRequest,
        ProviderResponseReceipt,
        ProviderProfileVersion,
        MappingVersion,
    ) {
        let (mut request, _, profile, mapping) = dispatched_fixture(confidence_required);
        let receipt = ProviderResponseReceipt::record(ProviderResponseReceiptDraft {
            request_id: request.request_id().clone(),
            provider_profile_version_id: profile.version_id().clone(),
            mapping_version_id: mapping.version_id().clone(),
            replay_key: "provider-replay-a".to_owned(),
            provider_correlation_id: None,
            response_class,
            canonical_response_digest: [7; 32],
            provider_observed_at_unix_ms: Some(20),
            retrieved_at_unix_ms: 30,
            metered_units: 1,
            protected_evidence_reference: None,
        })
        .unwrap();
        request
            .record_response(receipt.receipt_id().clone(), 30)
            .unwrap();
        (request, receipt, profile, mapping)
    }

    fn response(response_class: ProviderResponseClass) -> SanitizedProviderResponse {
        SanitizedProviderResponse {
            replay_key: "provider-replay-a".to_owned(),
            provider_correlation_id: None,
            response_class,
            canonical_response_digest: [7; 32],
            provider_observed_at_unix_ms: Some(20),
            retrieved_at_unix_ms: 30,
            metered_units: 1,
            protected_evidence_reference: None,
            safe_provider_code: None,
        }
    }

    #[test]
    fn exact_adapter_response_materializes_with_canonical_receipt_and_proposals() {
        let (mut request, dispatch, profile, mapping) = dispatched_fixture(true);
        let proposal = candidate(&request, "Verified Company", Some(9_000));
        let (receipt, suggestions) = record_and_materialize_provider_response(
            &mut request,
            &dispatch,
            &profile,
            &mapping,
            response(ProviderResponseClass::Success),
            vec![proposal],
            40,
        )
        .unwrap();
        assert_eq!(
            request.status(),
            EnrichmentRequestStatus::SuggestionsMaterialized
        );
        assert_eq!(request.response_receipt_id(), Some(receipt.receipt_id()));
        assert_eq!(suggestions.len(), 1);
        assert_eq!(suggestions[0].response_receipt_id(), receipt.receipt_id());
        assert_eq!(suggestions[0].proposed_value(), "Verified Company");
        let bytes = crate::encode_enrichment_request_state(&request).unwrap();
        assert_eq!(
            crate::decode_enrichment_request_state(&bytes).unwrap(),
            request
        );
    }

    #[test]
    fn invalid_response_or_candidate_never_partially_advances_request() {
        let (mut request, dispatch, profile, mapping) = dispatched_fixture(true);
        let before = request.clone();
        let proposal = candidate(&request, "Verified Company", None);
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &dispatch,
                &profile,
                &mapping,
                response(ProviderResponseClass::Success),
                vec![proposal],
                40,
            )
            .is_err()
        );
        assert_eq!(request, before);
        let mut obsolete_dispatch = dispatch.clone();
        obsolete_dispatch.retry_generation += 1;
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &obsolete_dispatch,
                &profile,
                &mapping,
                response(ProviderResponseClass::NoMatch),
                vec![],
                40,
            )
            .is_err()
        );
        assert_eq!(request, before);
        let mut foreign_dispatch = dispatch.clone();
        foreign_dispatch.tenant_id = TenantId::try_new("tenant-b").unwrap();
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &foreign_dispatch,
                &profile,
                &mapping,
                response(ProviderResponseClass::NoMatch),
                vec![],
                40,
            )
            .is_err()
        );
        assert_eq!(request, before);
        let mut late = response(ProviderResponseClass::NoMatch);
        late.retrieved_at_unix_ms = 100;
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &dispatch,
                &profile,
                &mapping,
                late,
                vec![],
                100,
            )
            .is_err()
        );
        assert_eq!(request, before);
        let mut forbidden = response(ProviderResponseClass::NoMatch);
        forbidden.protected_evidence_reference = Some("protected-a".to_owned());
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &dispatch,
                &profile,
                &mapping,
                forbidden,
                vec![],
                40,
            )
            .is_err()
        );
        assert_eq!(request, before);
    }

    #[test]
    fn no_match_and_failure_are_distinct_and_retry_preserves_request_codec() {
        let (mut request, dispatch, profile, mapping) = dispatched_fixture(false);
        let (receipt, suggestions) = record_and_materialize_provider_response(
            &mut request,
            &dispatch,
            &profile,
            &mapping,
            response(ProviderResponseClass::NoMatch),
            vec![],
            40,
        )
        .unwrap();
        assert_eq!(receipt.response_class(), ProviderResponseClass::NoMatch);
        assert!(suggestions.is_empty());
        assert_eq!(
            request.status(),
            EnrichmentRequestStatus::SuggestionsMaterialized
        );

        let (mut request, dispatch, profile, mapping) = dispatched_fixture(false);
        let before = request.clone();
        let proposal = candidate(&request, "Not a valid failure proposal", None);
        assert!(
            record_and_materialize_provider_response(
                &mut request,
                &dispatch,
                &profile,
                &mapping,
                response(ProviderResponseClass::RetryableFailure),
                vec![proposal],
                40,
            )
            .is_err()
        );
        assert_eq!(request, before);
        let (receipt, suggestions) = record_and_materialize_provider_response(
            &mut request,
            &dispatch,
            &profile,
            &mapping,
            response(ProviderResponseClass::RetryableFailure),
            vec![],
            40,
        )
        .unwrap();
        assert_eq!(
            receipt.response_class(),
            ProviderResponseClass::RetryableFailure
        );
        assert!(suggestions.is_empty());
        assert_eq!(request.status(), EnrichmentRequestStatus::FailedRetryable);
        assert!(request.response_receipt_id().is_none());
        request.queue(50).unwrap();
        assert_eq!(request.retry_generation(), 1);
        let bytes = crate::encode_enrichment_request_state(&request).unwrap();
        assert_eq!(
            crate::decode_enrichment_request_state(&bytes).unwrap(),
            request
        );
    }

    #[test]
    fn exact_suggestion_review_builds_original_owner_command_and_records_only_exact_result() {
        let (mut request, dispatch, profile, mapping) = dispatched_fixture(true);
        let proposal = candidate(&request, "Verified Company", Some(9_000));
        let (_, suggestions) = record_and_materialize_provider_response(
            &mut request,
            &dispatch,
            &profile,
            &mapping,
            response(ProviderResponseClass::Success),
            vec![proposal],
            40,
        )
        .unwrap();
        let suggestion = &suggestions[0];
        let decision = crate::ReviewDecision::decide(
            suggestion,
            ActorId::try_new("reviewer-a").unwrap(),
            crate::ReviewDecisionKind::Accepted,
            "1.0.0",
            "accepted",
            crate::ApprovalRequirement::NotRequired,
            None,
            45,
            Some(90),
        )
        .unwrap();
        let mut attempt = crate::ApplicationAttempt::plan(
            request.tenant_id().clone(),
            suggestion,
            &decision,
            0,
            50,
        )
        .unwrap();
        let party = crate::PartySnapshot {
            party_id: dispatch.party_id.clone(),
            display_name: dispatch.current_display_name.clone(),
            resource_version: 7,
            observed_at_unix_ms: 50,
        };
        let actor = ActorId::try_new("worker-a").unwrap();
        let allowed = crate::EnrichmentPolicyDecision::Allowed {
            decision_id: "final-policy-a".to_owned(),
            policy_version: "1.0.0".to_owned(),
        };
        let denied = crate::EnrichmentPolicyDecision::Denied {
            decision_id: "final-policy-denied".to_owned(),
            policy_version: "1.0.0".to_owned(),
            safe_reason_code: "denied".to_owned(),
        };
        assert!(
            attempt
                .party_display_name_command(
                    &request,
                    suggestion,
                    &decision,
                    &party,
                    actor.clone(),
                    &denied,
                    50,
                )
                .is_err()
        );
        let mut stale_party = party.clone();
        stale_party.resource_version += 1;
        assert!(
            attempt
                .party_display_name_command(
                    &request,
                    suggestion,
                    &decision,
                    &stale_party,
                    actor.clone(),
                    &allowed,
                    50,
                )
                .is_err()
        );
        let command = attempt
            .party_display_name_command(
                &request,
                suggestion,
                &decision,
                &party,
                actor.clone(),
                &allowed,
                50,
            )
            .unwrap();
        assert_eq!(command.reviewed_display_name, "Verified Company");
        assert_eq!(command.expected_party_resource_version, 7);
        assert_eq!(
            command.target_idempotency_key,
            attempt.target_idempotency_key().as_str()
        );
        assert_eq!(
            attempt
                .party_display_name_command(
                    &request,
                    suggestion,
                    &decision,
                    &party,
                    actor,
                    &allowed,
                    51,
                )
                .unwrap(),
            command,
        );
        assert!(
            attempt
                .record_party_display_name_result(
                    crate::PartyDisplayNameApplicationResult::Applied {
                        business_transaction_id: "owner-tx-a".to_owned(),
                        resulting_party_resource_version: 9,
                    },
                    55,
                )
                .is_err()
        );
        assert!(attempt.recorded_outcome().is_none());
        let outcome = crate::PartyDisplayNameApplicationResult::Applied {
            business_transaction_id: "owner-tx-a".to_owned(),
            resulting_party_resource_version: 8,
        };
        assert_eq!(
            attempt
                .record_party_display_name_result(outcome.clone(), 55)
                .unwrap(),
            crate::ReplayDisposition::New,
        );
        assert_eq!(
            attempt.record_party_display_name_result(outcome, 55).unwrap(),
            crate::ReplayDisposition::Duplicate,
        );
        assert_eq!(
            crate::derive_suggestion_status(suggestion, Some(&decision), Some(&attempt), None, 60),
            crate::SuggestionLifecycleStatus::Applied,
        );
    }

    fn candidate(
        request: &EnrichmentRequest,
        proposed_value: &str,
        confidence_basis_points: Option<u16>,
    ) -> SuggestionCandidateDraft {
        SuggestionCandidateDraft {
            target: request.target().clone(),
            proposed_value: proposed_value.to_owned(),
            observed_at_unix_ms: Some(20),
            effective_at_unix_ms: 20,
            fresh_until_unix_ms: 100,
            expires_at_unix_ms: 150,
            confidence_basis_points,
            license_id: "provider-license".to_owned(),
            permitted_use_class: "customer_master_review".to_owned(),
            residency_region: "eu".to_owned(),
            retention_days: 30,
            consent_evidence_reference: Some("consent-a".to_owned()),
            evidence_references: Vec::new(),
        }
    }
}
