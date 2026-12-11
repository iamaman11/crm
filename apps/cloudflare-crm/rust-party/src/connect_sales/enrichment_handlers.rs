//! Generated Connect traits mapped to the original immutable definition owner.
use super::super::customer_enrichment as owner;
use super::*;
use crm_customer_enrichment::{MappingVersion, ProviderProfileVersion, RawPayloadPolicy};

pub(super) struct EnrichmentV2Service {
    pub(super) env: Arc<Env>,
    pub(super) actor: access::Actor,
    pub(super) request_id: String,
}

impl OwnedService for EnrichmentV2Service {
    const OWNER: &'static str = crm_customer_enrichment::MODULE_ID;
}
impl EnrichmentV2Service {
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn id(raw: &str) -> std::result::Result<(), ConnectError> {
        if raw.is_empty() || raw.len() > 180 || raw != raw.trim() || raw.contains('/') {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_VERSION_ID_INVALID",
            ));
        }
        Ok(())
    }
    fn millis(value: &Timestamp) -> std::result::Result<u64, ConnectError> {
        // The owner uses Unix milliseconds. Reject lost precision and invalid WKT.
        if !(0..=253402300799).contains(&value.seconds)
            || !(0..1_000_000_000).contains(&value.nanos)
            || value.nanos % 1_000_000 != 0
        {
            return Err(ConnectError::invalid_argument(
                "timestamp must be valid nonnegative Unix milliseconds",
            ));
        }
        Ok(value.seconds as u64 * 1000 + value.nanos as u64 / 1_000_000)
    }
    pub(super) fn timestamp(ms: u64) -> std::result::Result<Timestamp, ConnectError> {
        let seconds = i64::try_from(ms / 1000)
            .map_err(|_| ConnectError::internal("invalid stored timestamp"))?;
        if seconds > 253402300799 {
            return Err(ConnectError::internal("invalid stored timestamp"));
        }
        Ok(Timestamp {
            seconds,
            nanos: ((ms % 1000) * 1_000_000) as i32,
            ..Default::default()
        })
    }
    fn profile(
        p: &ProviderProfileVersion,
    ) -> std::result::Result<enrichment_wire::ProviderProfileVersion, ConnectError> {
        let policy = match p.raw_payload_policy() {
            RawPayloadPolicy::DigestOnly => {
                enrichment_wire::RawPayloadPolicy::RAW_PAYLOAD_POLICY_DIGEST_ONLY
            }
            RawPayloadPolicy::GovernedProtectedEvidence => {
                enrichment_wire::RawPayloadPolicy::RAW_PAYLOAD_POLICY_GOVERNED_PROTECTED_EVIDENCE
            }
        };
        Ok(enrichment_wire::ProviderProfileVersion {
            profile_version_id: p.version_id().as_str().to_owned(),
            provider_key: p.provider_key().to_owned(),
            adapter_kind: p.adapter_kind().to_owned(),
            adapter_contract_version: p.adapter_contract_version().to_owned(),
            purpose_codes: p.purpose_codes().to_vec(),
            license_id: p.license_id().to_owned(),
            permitted_use_class: p.permitted_use_class().to_owned(),
            residency_region: p.residency_region().to_owned(),
            retention_days: p.retention_days(),
            raw_payload_policy: policy.into(),
            credential_handle_aliases: p.credential_handle_aliases().to_vec(),
            effective_at: Some(Self::timestamp(p.effective_at_unix_ms())?).into(),
            expires_at: p
                .expires_at_unix_ms()
                .map(Self::timestamp)
                .transpose()?
                .into(),
            ..Default::default()
        })
    }
    fn mapping(m: &MappingVersion) -> enrichment_wire::MappingVersion {
        enrichment_wire::MappingVersion {
            mapping_version_id: m.version_id().as_str().to_owned(),
            mapping_key: m.mapping_key().to_owned(),
            provider_profile_version_id: m.provider_profile_version_id().as_str().to_owned(),
            provider_response_field_path: m.provider_response_field_path().to_owned(),
            maximum_suggestions_per_response: m.maximum_suggestions_per_response(),
            confidence_required: m.confidence_required(),
            ..Default::default()
        }
    }
    fn receipt<T>(&self, saved: &owner::Saved<T>) -> core_v2::MutationReceipt {
        // Each content-addressed definition is immutable: its resource version is one.
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: 1,
            replayed: saved.replayed,
            original_request_id: saved.original_request_id.clone(),
            ..Default::default()
        }
    }
    pub(super) fn draft_wire(
        value: &crm_customer_enrichment::EnrichmentRequest,
        version: i64,
    ) -> std::result::Result<enrichment_wire::EnrichmentRequestDraft, ConnectError> {
        let status = value.status().as_str();
        Ok(enrichment_wire::EnrichmentRequestDraft {
            request_id: value.request_id().as_str().to_owned(),
            party_id: value.target().resource_id.clone(),
            party_version: value.target().resource_version,
            provider_profile_version_id: value.provider_profile_version_id().as_str().to_owned(),
            mapping_version_id: value.mapping_version_id().as_str().to_owned(),
            purpose_code: value.policy_evidence().purpose_code.clone(),
            status: status.to_owned(),
            version,
            expires_at: Some(Self::timestamp(value.expires_at_unix_ms())?).into(),
            policy_approved: false,
            own_authorization_recorded: value.policy_evidence().legal_basis_code
                == "consent.affirmative",
            provider_execution_available: false,
            retry_generation: value.retry_generation(),
            ..Default::default()
        })
    }
    pub(super) fn application_wire(
        saved: &owner::ApplicationSaved,
    ) -> std::result::Result<enrichment_wire::EnrichmentApplicationEvidence, ConnectError> {
        let recorded = saved
            .attempt
            .recorded_outcome()
            .ok_or_else(|| ConnectError::internal("ENRICHMENT_APPLICATION_OUTCOME_MISSING"))?;
        Ok(enrichment_wire::EnrichmentApplicationEvidence {
            attempt_id: saved.attempt.attempt_id().as_str().to_owned(),
            suggestion_id: saved.attempt.suggestion_id().as_str().to_owned(),
            decision_id: saved.attempt.review_decision_id().as_str().to_owned(),
            resulting_party_version: saved.resulting_party_version,
            applied_at: Some(Self::timestamp(recorded.recorded_at_unix_ms)?).into(),
            ..Default::default()
        })
    }

    pub(super) fn review_wire(
        saved: &owner::ReviewSaved,
        now: u64,
    ) -> std::result::Result<enrichment_wire::EnrichmentReviewEvidence, ConnectError> {
        use crm_customer_enrichment::ReviewDecisionKind;
        use enrichment_wire::EnrichmentReviewKind as WireKind;
        let kind = match saved.decision.kind() {
            ReviewDecisionKind::Accepted => WireKind::ENRICHMENT_REVIEW_KIND_ACCEPTED,
            ReviewDecisionKind::Rejected => WireKind::ENRICHMENT_REVIEW_KIND_REJECTED,
        };
        Ok(enrichment_wire::EnrichmentReviewEvidence {
            decision_id: saved.decision.decision_id().as_str().to_owned(),
            suggestion_id: saved.decision.suggestion_id().as_str().to_owned(),
            version: saved.version,
            kind: kind.into(),
            safe_reason_code: saved.decision.safe_reason_code().to_owned(),
            decided_at: Some(Self::timestamp(saved.decision.decided_at_unix_ms())?).into(),
            effective: saved.decision.is_effective_at(now),
            ..Default::default()
        })
    }

    pub(super) fn suggestion_wire(
        suggestion: &crm_customer_enrichment::Suggestion,
        now: u64,
    ) -> std::result::Result<enrichment_wire::EnrichmentSuggestionComparison, ConnectError> {
        Ok(enrichment_wire::EnrichmentSuggestionComparison {
            suggestion_id: suggestion.suggestion_id().as_str().to_owned(),
            proposed_display_name: suggestion.proposed_value().to_owned(),
            privacy_minimized: suggestion.privacy_minimized(),
            provider_profile_version_id: suggestion
                .provider_profile_version_id()
                .as_str()
                .to_owned(),
            observed_at: suggestion
                .observed_at_unix_ms()
                .map(Self::timestamp)
                .transpose()?
                .into(),
            purpose_code: suggestion.purpose_code().to_owned(),
            legal_basis_code: suggestion.legal_basis_code().to_owned(),
            permitted_use_class: suggestion.permitted_use_class().to_owned(),
            license_id: suggestion.license_id().to_owned(),
            confidence_basis_points: suggestion.confidence_basis_points().map(u32::from),
            fresh_until: Some(Self::timestamp(suggestion.fresh_until_unix_ms())?).into(),
            expires_at: Some(Self::timestamp(suggestion.expires_at_unix_ms())?).into(),
            fresh: suggestion.is_fresh_at(now),
            ..Default::default()
        })
    }

    pub(super) fn response_class_wire(
        receipt: &crm_customer_enrichment::ProviderResponseReceipt,
    ) -> enrichment_wire::EnrichmentResponseClass {
        use crm_customer_enrichment::ProviderResponseClass;
        use enrichment_wire::EnrichmentResponseClass as WireClass;
        match receipt.response_class() {
            ProviderResponseClass::Success => WireClass::ENRICHMENT_RESPONSE_CLASS_SUCCESS,
            ProviderResponseClass::NoMatch => WireClass::ENRICHMENT_RESPONSE_CLASS_NO_MATCH,
            ProviderResponseClass::RetryableFailure => {
                WireClass::ENRICHMENT_RESPONSE_CLASS_RETRYABLE_FAILURE
            }
            ProviderResponseClass::TerminalFailure => {
                WireClass::ENRICHMENT_RESPONSE_CLASS_TERMINAL_FAILURE
            }
        }
    }

    fn draft_receipt(&self, saved: &owner::RequestSaved) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.version,
            replayed: saved.replayed,
            original_request_id: Some(saved.original_request_id.clone()),
            ..Default::default()
        }
    }
    fn page(page_size: u32, page_token: &str) -> std::result::Result<usize, ConnectError> {
        let size = if page_size == 0 { 25 } else { page_size };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if !page_token.is_empty() {
            Self::id(page_token)?;
        }
        Ok(size as usize)
    }
}
impl enrichment_wire::EnrichmentConfigurationService for EnrichmentV2Service {
    #[worker::send]
    async fn execute_enrichment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ExecuteEnrichmentRequest>,
    ) -> ServiceResult<enrichment_wire::ExecuteEnrichmentResponse> {
        let input = req.to_owned_message();
        Self::id(&input.enrichment_request_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if input.expected_request_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_RUNTIME_VERSION_INVALID",
            ));
        }
        let saved = owner::execute_request(
            &self.d1()?,
            &self.actor,
            owner::RuntimeInput {
                request_id: &input.enrichment_request_id,
                expected_request_version: input.expected_request_version,
                expected_generation: input.expected_retry_generation,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_RUNTIME_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ExecuteEnrichment", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::ExecuteEnrichmentResponse {
            draft: Some(Self::draft_wire(&saved.value, saved.version)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: Some(saved.original_request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn apply_enrichment_suggestion(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ApplyEnrichmentSuggestionRequest>,
    ) -> ServiceResult<enrichment_wire::ApplyEnrichmentSuggestionResponse> {
        let input = req.to_owned_message();
        Self::id(&input.enrichment_request_id)?;
        Self::id(&input.suggestion_id)?;
        Self::id(&input.decision_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        if input.expected_request_version <= 0 || input.expected_review_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_APPLICATION_VERSION_INVALID",
            ));
        }
        let saved = owner::apply_suggestion(
            &self.d1()?,
            &self.actor,
            owner::ApplicationInput {
                request_id: &input.enrichment_request_id,
                suggestion_id: &input.suggestion_id,
                decision_id: &input.decision_id,
                request_version: input.expected_request_version,
                review_version: input.expected_review_version,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_APPLICATION_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ApplyEnrichmentSuggestion", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::ApplyEnrichmentSuggestionResponse {
            application: Some(Self::application_wire(&saved)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.replayed,
                original_request_id: Some(saved.original_request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn review_enrichment_suggestion(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ReviewEnrichmentSuggestionRequest>,
    ) -> ServiceResult<enrichment_wire::ReviewEnrichmentSuggestionResponse> {
        let input = req.to_owned_message();
        Self::id(&input.enrichment_request_id)?;
        Self::id(&input.suggestion_id)?;
        let precondition = input.precondition.as_option();
        let create = precondition.is_some_and(|pre| pre.expected_version.is_none());
        let (key, expected) = wire_precondition(precondition, create)?;
        if input.expected_request_version <= 0 || expected.is_some_and(|v| v >= i64::MAX - 1) {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_REVIEW_VERSION_INVALID",
            ));
        }
        use crm_customer_enrichment::ReviewDecisionKind;
        use enrichment_wire::EnrichmentReviewKind as WireKind;
        let kind = match input.kind {
            buffa::EnumValue::Known(WireKind::ENRICHMENT_REVIEW_KIND_ACCEPTED) => {
                ReviewDecisionKind::Accepted
            }
            buffa::EnumValue::Known(WireKind::ENRICHMENT_REVIEW_KIND_REJECTED) => {
                ReviewDecisionKind::Rejected
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ENRICHMENT_REVIEW_KIND_INVALID",
                ));
            }
        };
        let saved = owner::review_suggestion(
            &self.d1()?,
            &self.actor,
            owner::ReviewInput {
                request_id: &input.enrichment_request_id,
                suggestion_id: &input.suggestion_id,
                request_version: input.expected_request_version,
                expected_review_version: expected.unwrap_or(0),
                kind,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_REVIEW_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ReviewEnrichmentSuggestion", &self.request_id))?;
        let now = super::super::now_nanos() as u64 / 1_000_000;
        RpcResponse::ok(enrichment_wire::ReviewEnrichmentSuggestionResponse {
            review: Some(Self::review_wire(&saved, now)?).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.version,
                replayed: saved.replayed,
                original_request_id: Some(saved.original_request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_enrichment_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::CreateEnrichmentDraftRequest>,
    ) -> ServiceResult<enrichment_wire::CreateEnrichmentDraftResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let target = input
            .target
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ENRICHMENT_TARGET_REQUIRED"))?;
        let party = PartyV3Service::valid_id(&target.party_id)?;
        Self::id(&target.provider_profile_version_id)?;
        Self::id(&target.mapping_version_id)?;
        if target.expected_party_version <= 0
            || target.purpose_code.is_empty()
            || target.purpose_code.len() > 128
            || target.purpose_code.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_DRAFT_INPUT_INVALID",
            ));
        }
        let saved = owner::create_request(
            &self.d1()?,
            &self.actor,
            owner::RequestPreflightInput {
                party_id: party.as_str(),
                party_version: target.expected_party_version,
                profile_id: &target.provider_profile_version_id,
                mapping_id: &target.mapping_version_id,
                purpose: &target.purpose_code,
            },
            owner::RequestAuthorization::Unassessed,
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_DRAFT_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("CreateEnrichmentDraft", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::CreateEnrichmentDraftResponse {
            draft: Some(Self::draft_wire(&saved.value, saved.version)?).into(),
            receipt: Some(self.draft_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_own_enrichment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::CreateOwnEnrichmentRequest>,
    ) -> ServiceResult<enrichment_wire::CreateOwnEnrichmentResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let target = input
            .target
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ENRICHMENT_TARGET_REQUIRED"))?;
        let party = PartyV3Service::valid_id(&target.party_id)?;
        let contact = PartyV3Service::valid_id(&input.verified_contact_point_id)?;
        Self::id(&target.provider_profile_version_id)?;
        Self::id(&target.mapping_version_id)?;
        if !input.affirmative_authorization
            || target.expected_party_version <= 0
            || target.purpose_code.is_empty()
            || target.purpose_code.len() > 128
            || target.purpose_code.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_OWN_AUTHORIZATION_REQUIRED",
            ));
        }
        let saved = owner::create_request(
            &self.d1()?,
            &self.actor,
            owner::RequestPreflightInput {
                party_id: party.as_str(),
                party_version: target.expected_party_version,
                profile_id: &target.provider_profile_version_id,
                mapping_id: &target.mapping_version_id,
                purpose: &target.purpose_code,
            },
            owner::RequestAuthorization::OwnSubject {
                contact_point_id: contact.as_str(),
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_REQUEST_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("CreateOwnEnrichment", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::CreateOwnEnrichmentResponse {
            draft: Some(Self::draft_wire(&saved.value, saved.version)?).into(),
            receipt: Some(self.draft_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn cancel_enrichment_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::CancelEnrichmentDraftRequest>,
    ) -> ServiceResult<enrichment_wire::CancelEnrichmentDraftResponse> {
        let input = req.to_owned_message();
        Self::id(&input.enrichment_request_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::finish_request_draft(
            &self.d1()?,
            &self.actor,
            &input.enrichment_request_id,
            expected.expect("validated version"),
            &key,
            &self.request_id,
            owner::DraftCompletion::Cancel,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_DRAFT_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("CancelEnrichmentDraft", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::CancelEnrichmentDraftResponse {
            draft: Some(Self::draft_wire(&saved.value, saved.version)?).into(),
            receipt: Some(self.draft_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn expire_enrichment_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ExpireEnrichmentDraftRequest>,
    ) -> ServiceResult<enrichment_wire::ExpireEnrichmentDraftResponse> {
        let input = req.to_owned_message();
        Self::id(&input.enrichment_request_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::finish_request_draft(
            &self.d1()?,
            &self.actor,
            &input.enrichment_request_id,
            expected.expect("validated version"),
            &key,
            &self.request_id,
            owner::DraftCompletion::Expire,
        )
        .await
        .map_err(|_| ConnectError::unavailable("ENRICHMENT_DRAFT_WRITE_UNAVAILABLE"))?
        .map_err(|failure| failure.connect("ExpireEnrichmentDraft", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::ExpireEnrichmentDraftResponse {
            draft: Some(Self::draft_wire(&saved.value, saved.version)?).into(),
            receipt: Some(self.draft_receipt(&saved)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_enrichment_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::GetEnrichmentDraftRequest>,
    ) -> ServiceResult<enrichment_wire::GetEnrichmentDraftResponse> {
        let input = req.to_owned_message();
        let db = self.d1()?;
        let tenant = &self.actor.tenant;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let saved = if let Some(key) = key {
            owner::request_by_receipt(&db, tenant, key)
                .await
                .map_err(|_| ConnectError::unavailable("ENRICHMENT_RECEIPT_READ_FAILED"))?
                .filter(|saved| {
                    input.enrichment_request_id.is_empty()
                        || saved.value.request_id().as_str() == input.enrichment_request_id
                })
        } else {
            None
        };
        let review_key = receipt_key(input.review_receipt_idempotency_key.as_deref())?;
        let confirmed_review = if let Some(key) = review_key {
            if input.enrichment_request_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "ENRICHMENT_REVIEW_REQUEST_REQUIRED",
                ));
            }
            owner::review_by_receipt(&db, tenant, key)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .filter(|review| review.request_id == input.enrichment_request_id)
        } else {
            None
        };
        let now = super::super::now_nanos() as u64 / 1_000_000;
        let confirmed_review_wire = confirmed_review
            .as_ref()
            .map(|saved| Self::review_wire(saved, now))
            .transpose()?;
        let application_key = receipt_key(input.application_receipt_idempotency_key.as_deref())?;
        let confirmed_application = if let Some(key) = application_key {
            if input.enrichment_request_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "ENRICHMENT_APPLICATION_REQUEST_REQUIRED",
                ));
            }
            owner::application_by_receipt(&db, tenant, key)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .filter(|saved| saved.request_id == input.enrichment_request_id)
        } else {
            None
        };
        let confirmed_application_wire = confirmed_application
            .as_ref()
            .map(Self::application_wire)
            .transpose()?;
        let execution_key = receipt_key(input.execution_receipt_idempotency_key.as_deref())?;
        let confirmed_execution = if let Some(key) = execution_key {
            if input.enrichment_request_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "ENRICHMENT_RUNTIME_REQUEST_REQUIRED",
                ));
            }
            owner::execution_by_receipt(&db, tenant, key)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .filter(|saved| saved.value.request_id().as_str() == input.enrichment_request_id)
        } else {
            None
        };
        let mut authorization_check = None;
        let mut response_evidence = None;
        let draft = if input.enrichment_request_id.is_empty() {
            let saved = saved
                .as_ref()
                .ok_or_else(|| ConnectError::not_found("ENRICHMENT_REQUEST_NOT_FOUND"))?;
            Self::draft_wire(&saved.value, saved.version)?
        } else {
            Self::id(&input.enrichment_request_id)?;
            let row = owner::stored_request(&db, tenant, &input.enrichment_request_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| ConnectError::not_found("ENRICHMENT_REQUEST_NOT_FOUND"))?;
            let value = row
                .value()
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
            let check = owner::check_request_authorization(&db, tenant, &row, &value)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
            use enrichment_wire::EnrichmentAuthorizationStatus as WireStatus;
            let status = match check.status {
                owner::AuthorizationStatus::NotRecorded => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_NOT_RECORDED
                }
                owner::AuthorizationStatus::Current => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_CURRENT
                }
                owner::AuthorizationStatus::RequestClosed => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_REQUEST_CLOSED
                }
                owner::AuthorizationStatus::WindowElapsed => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_WINDOW_ELAPSED
                }
                owner::AuthorizationStatus::ContactChanged => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_CONTACT_CHANGED
                }
                owner::AuthorizationStatus::SubjectProofInvalid => {
                    WireStatus::ENRICHMENT_AUTHORIZATION_STATUS_SUBJECT_PROOF_INVALID
                }
            };
            authorization_check = Some(enrichment_wire::EnrichmentAuthorizationCheck {
                status: status.into(),
                configuration_blockers: check
                    .configuration_blockers
                    .into_iter()
                    .map(str::to_owned)
                    .collect(),
                evaluated_at: Some(Self::timestamp(check.evaluated_at_unix_ms)?).into(),
                ..Default::default()
            });
            if let Some(evidence) =
                owner::latest_response_evidence(&db, tenant, &value, row.version)
                    .await
                    .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            {
                let response_class = Self::response_class_wire(&evidence.receipt);
                let party = super::super::parties::stored(&db, tenant, &value.target().resource_id)
                    .await
                    .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                    .ok_or_else(|| ConnectError::internal("ENRICHMENT_PARTY_NOT_FOUND"))?;
                let now = super::super::now_nanos() as u64 / 1_000_000;
                let reviews = owner::reviews_for_response(&db, tenant, &value, &evidence)
                    .await
                    .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
                let applications =
                    owner::applications_for_response(&db, tenant, &value, &evidence, &reviews)
                        .await
                        .map_err(|error| {
                            crate::diagnostics::read_error(&self.request_id, &error)
                        })?;
                let mut suggestions = Vec::with_capacity(evidence.suggestions.len());
                for suggestion in evidence.suggestions {
                    let review = reviews
                        .get(suggestion.suggestion_id().as_str())
                        .map(|saved| Self::review_wire(saved, now))
                        .transpose()?;
                    let application = applications
                        .get(suggestion.suggestion_id().as_str())
                        .map(Self::application_wire)
                        .transpose()?;
                    let mut wire = Self::suggestion_wire(&suggestion, now)?;
                    wire.application = application.into();
                    wire.review = review.into();
                    suggestions.push(wire);
                }
                response_evidence = Some(enrichment_wire::EnrichmentResponseEvidence {
                    provider_receipt_id: evidence.receipt.receipt_id().as_str().to_owned(),
                    retry_generation: evidence.generation,
                    response_class: response_class.into(),
                    retrieved_at: Some(Self::timestamp(evidence.receipt.retrieved_at_unix_ms())?)
                        .into(),
                    current_display_name: party.display_name().to_owned(),
                    current_party_version: party.version(),
                    target_version_matches: u64::try_from(party.version()).ok()
                        == Some(value.target().resource_version),
                    suggestions,
                    ..Default::default()
                });
            }
            let mut draft = Self::draft_wire(&value, row.version)?;
            draft.provider_execution_available = owner::runtime_available(&db, tenant, &value)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
            draft
        };
        RpcResponse::ok(enrichment_wire::GetEnrichmentDraftResponse {
            draft: Some(draft).into(),
            authorization_check: authorization_check.into(),
            response_evidence: response_evidence.into(),
            confirmed_execution_mutation: confirmed_execution
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.original_request_id,
                    resource_version: 1,
                    ..Default::default()
                })
                .into(),
            confirmed_application: confirmed_application_wire.into(),
            confirmed_application_mutation: confirmed_application
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.original_request_id,
                    resource_version: 1,
                    ..Default::default()
                })
                .into(),
            confirmed_review: confirmed_review_wire.into(),
            confirmed_review_mutation: confirmed_review
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.original_request_id,
                    resource_version: saved.version,
                    ..Default::default()
                })
                .into(),
            confirmed_mutation: saved
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.original_request_id,
                    resource_version: saved.version,
                    ..Default::default()
                })
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_enrichment_drafts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ListEnrichmentDraftsRequest>,
    ) -> ServiceResult<enrichment_wire::ListEnrichmentDraftsResponse> {
        let size = Self::page(req.page.page_size, req.page.page_token)?;
        use enrichment_wire::EnrichmentDraftStatusFilter as Status;
        let status = match req.status {
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_UNSPECIFIED) => None,
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_CREATED) => {
                Some("created")
            }
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_CANCELLED) => {
                Some("cancelled")
            }
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_EXPIRED) => {
                Some("expired")
            }
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_QUEUED) => {
                Some("queued")
            }
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_DISPATCHED) => {
                Some("dispatched")
            }
            buffa::EnumValue::Known(
                Status::ENRICHMENT_DRAFT_STATUS_FILTER_SUGGESTIONS_MATERIALIZED,
            ) => Some("suggestions_materialized"),
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_FAILED_RETRYABLE) => {
                Some("failed_retryable")
            }
            buffa::EnumValue::Known(Status::ENRICHMENT_DRAFT_STATUS_FILTER_FAILED_TERMINAL) => {
                Some("failed_terminal")
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ENRICHMENT_DRAFT_STATUS_FILTER_INVALID",
                ));
            }
        };
        if !req.party_id.is_empty() {
            PartyV3Service::valid_id(req.party_id)?;
        }
        let (rows, next) = owner::list_request_drafts(
            &self.d1()?,
            &self.actor.tenant,
            req.party_id,
            status,
            req.page.page_token,
            size,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let mut drafts = Vec::with_capacity(rows.len());
        for row in rows {
            let value = row
                .value()
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
            drafts.push(Self::draft_wire(&value, row.version)?);
        }
        RpcResponse::ok(enrichment_wire::ListEnrichmentDraftsResponse {
            drafts,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn preview_enrichment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::PreviewEnrichmentRequest>,
    ) -> ServiceResult<enrichment_wire::PreviewEnrichmentResponse> {
        let input = req.to_owned_message();
        let party = PartyV3Service::valid_id(&input.party_id)?;
        Self::id(&input.provider_profile_version_id)?;
        Self::id(&input.mapping_version_id)?;
        if input.expected_party_version <= 0
            || input.purpose_code.is_empty()
            || input.purpose_code.len() > 128
            || input.purpose_code.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "ENRICHMENT_PREVIEW_INPUT_INVALID",
            ));
        }
        let preview = owner::request_preflight(
            &self.d1()?,
            &self.actor.tenant,
            owner::RequestPreflightInput {
                party_id: party.as_str(),
                party_version: input.expected_party_version,
                profile_id: &input.provider_profile_version_id,
                mapping_id: &input.mapping_version_id,
                purpose: &input.purpose_code,
            },
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        .map_err(|failure| failure.connect("PreviewEnrichment", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::PreviewEnrichmentResponse {
            party_id: preview.target.resource_id,
            current_party_version: preview.target.resource_version,
            target_field: preview.target.target_field.field_name().to_owned(),
            provider_profile_version_id: preview.profile.version_id().as_str().to_owned(),
            mapping_version_id: preview.mapping.version_id().as_str().to_owned(),
            purpose_code: input.purpose_code,
            configuration_ready: preview.blockers.is_empty(),
            configuration_blockers: preview.blockers.into_iter().map(str::to_owned).collect(),
            policy_approved: false,
            provider_execution_available: false,
            evaluated_at: Some(Self::timestamp(preview.evaluated_at_unix_ms)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_provider_profile(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::PublishProviderProfileRequest>,
    ) -> ServiceResult<enrichment_wire::PublishProviderProfileResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let policy=match input.raw_payload_policy {
            x if x==enrichment_wire::RawPayloadPolicy::RAW_PAYLOAD_POLICY_DIGEST_ONLY=>RawPayloadPolicy::DigestOnly,
            x if x==enrichment_wire::RawPayloadPolicy::RAW_PAYLOAD_POLICY_GOVERNED_PROTECTED_EVIDENCE=>RawPayloadPolicy::GovernedProtectedEvidence,
            _=>return Err(ConnectError::invalid_argument("RAW_PAYLOAD_POLICY_INVALID")),
        };
        let effective = input
            .effective_at
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("effective_at required"))?;
        let draft = owner::ProfileInput {
            provider_key: input.provider_key,
            adapter_kind: input.adapter_kind,
            adapter_contract_version: input.adapter_contract_version,
            purpose_codes: input.purpose_codes,
            license_id: input.license_id,
            permitted_use_class: input.permitted_use_class,
            residency_region: input.residency_region,
            retention_days: input.retention_days,
            raw_payload_policy: policy,
            credential_handle_aliases: input.credential_handle_aliases,
            effective_at_unix_ms: Self::millis(effective)?,
            expires_at_unix_ms: input.expires_at.as_option().map(Self::millis).transpose()?,
        };
        let saved = owner::publish_profile(draft, &key, &self.d1()?, &self.actor, &self.request_id)
            .await
            .map_err(|_| ConnectError::internal("profile D1 publish failed"))?
            .map_err(|failure| failure.connect("PublishProviderProfile", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::PublishProviderProfileResponse {
            profile: Some(Self::profile(&saved.value)?).into(),
            receipt: Some(self.receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn publish_mapping(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::PublishMappingRequest>,
    ) -> ServiceResult<enrichment_wire::PublishMappingResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        Self::id(&input.provider_profile_version_id)?;
        let draft = owner::MappingInput {
            mapping_key: input.mapping_key,
            provider_profile_version_id: input.provider_profile_version_id,
            provider_response_field_path: input.provider_response_field_path,
            maximum_suggestions_per_response: input.maximum_suggestions_per_response,
            confidence_required: input.confidence_required,
        };
        let saved = owner::publish_mapping(draft, &key, &self.d1()?, &self.actor, &self.request_id)
            .await
            .map_err(|_| ConnectError::internal("mapping D1 publish failed"))?
            .map_err(|failure| failure.connect("PublishMapping", &self.request_id))?;
        RpcResponse::ok(enrichment_wire::PublishMappingResponse {
            mapping: Some(Self::mapping(&saved.value)).into(),
            receipt: Some(self.receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_provider_profile(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::GetProviderProfileRequest>,
    ) -> ServiceResult<enrichment_wire::GetProviderProfileResponse> {
        let input = req.to_owned_message();
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let db = self.d1()?;
        let (value, original_request_id) = if input.profile_version_id.is_empty() {
            let key = key.ok_or_else(|| {
                ConnectError::invalid_argument("ENRICHMENT_PROFILE_ID_OR_RECEIPT_REQUIRED")
            })?;
            let (value, original_request_id) =
                owner::profile_by_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("ENRICHMENT_RECEIPT_READ_FAILED"))?
                    .ok_or_else(|| {
                        ConnectError::not_found("ENRICHMENT_PROVIDER_PROFILE_NOT_FOUND")
                    })?;
            (value, Some(original_request_id))
        } else {
            Self::id(&input.profile_version_id)?;
            let value = owner::profile(&db, &self.actor.tenant, &input.profile_version_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| ConnectError::not_found("ENRICHMENT_PROVIDER_PROFILE_NOT_FOUND"))?;
            let original_request_id = if let Some(key) = key {
                owner::profile_by_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("ENRICHMENT_RECEIPT_READ_FAILED"))?
                    .filter(|(saved, _)| {
                        saved.version_id().as_str() == input.profile_version_id.as_str()
                    })
                    .map(|(_, request_id)| request_id)
            } else {
                None
            };
            (value, original_request_id)
        };
        let confirmed_mutation =
            original_request_id.map(|original_request_id| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                original_request_id,
                resource_version: 1,
                ..Default::default()
            });
        RpcResponse::ok(enrichment_wire::GetProviderProfileResponse {
            profile: Some(Self::profile(&value)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_mapping(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::GetMappingRequest>,
    ) -> ServiceResult<enrichment_wire::GetMappingResponse> {
        let input = req.to_owned_message();
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let db = self.d1()?;
        let (value, original_request_id) = if input.mapping_version_id.is_empty() {
            let key = key.ok_or_else(|| {
                ConnectError::invalid_argument("ENRICHMENT_MAPPING_ID_OR_RECEIPT_REQUIRED")
            })?;
            let (value, original_request_id) =
                owner::mapping_by_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("ENRICHMENT_RECEIPT_READ_FAILED"))?
                    .ok_or_else(|| ConnectError::not_found("ENRICHMENT_MAPPING_NOT_FOUND"))?;
            (value, Some(original_request_id))
        } else {
            Self::id(&input.mapping_version_id)?;
            let value = owner::mapping(&db, &self.actor.tenant, &input.mapping_version_id)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| ConnectError::not_found("ENRICHMENT_MAPPING_NOT_FOUND"))?;
            let original_request_id = if let Some(key) = key {
                owner::mapping_by_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("ENRICHMENT_RECEIPT_READ_FAILED"))?
                    .filter(|(saved, _)| {
                        saved.version_id().as_str() == input.mapping_version_id.as_str()
                    })
                    .map(|(_, request_id)| request_id)
            } else {
                None
            };
            (value, original_request_id)
        };
        let confirmed_mutation =
            original_request_id.map(|original_request_id| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                original_request_id,
                resource_version: 1,
                ..Default::default()
            });
        RpcResponse::ok(enrichment_wire::GetMappingResponse {
            mapping: Some(Self::mapping(&value)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_provider_profiles(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ListProviderProfilesRequest>,
    ) -> ServiceResult<enrichment_wire::ListProviderProfilesResponse> {
        let size = Self::page(req.page.page_size, req.page.page_token)?;
        let (items, next) =
            owner::profiles(&self.d1()?, &self.actor.tenant, req.page.page_token, size)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(enrichment_wire::ListProviderProfilesResponse {
            profiles: items
                .iter()
                .map(Self::profile)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_mappings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, enrichment_wire::ListMappingsRequest>,
    ) -> ServiceResult<enrichment_wire::ListMappingsResponse> {
        let size = Self::page(req.page.page_size, req.page.page_token)?;
        let (items, next) =
            owner::mappings(&self.d1()?, &self.actor.tenant, req.page.page_token, size)
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(enrichment_wire::ListMappingsResponse {
            mappings: items.iter().map(Self::mapping).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
