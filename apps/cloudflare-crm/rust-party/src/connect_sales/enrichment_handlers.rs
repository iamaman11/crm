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
    fn timestamp(ms: u64) -> std::result::Result<Timestamp, ConnectError> {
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
            configuration_blockers: preview
                .blockers
                .into_iter()
                .map(str::to_owned)
                .collect(),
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
