//! Generated Connect trait for the existing ConsentV2Service Rust domain owner.
//! Access, tenant, and the single native router are defined by the parent.
use super::*;

impl consent_wire::ConsentAuthorizationService for ConsentV2Service {
    #[worker::send]
    async fn evaluate_consent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::EvaluateConsentRequest>,
    ) -> ServiceResult<consent_wire::EvaluateConsentResponse> {
        let input = req.to_owned_message();
        let decision = consents::evaluate_typed(
            consents::ScopeInput {
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                purpose: input.purpose,
                channel: Self::channel(input.channel)?,
            },
            &self.d1()?,
            &self.actor.tenant,
        )
        .await
        .map_err(|_| ConnectError::internal("Original Consent evaluation failed"))?
        .map_err(|failure| failure.connect("EvaluateConsent", &self.request_id))?;
        let reason = match decision.reason {
            DomainConsentReason::ActiveGrant => {
                consent_wire::EvaluationReason::EVALUATION_REASON_ACTIVE_GRANT
            }
            DomainConsentReason::ActiveDeny => {
                consent_wire::EvaluationReason::EVALUATION_REASON_ACTIVE_DENY
            }
            DomainConsentReason::Withdrawn => {
                consent_wire::EvaluationReason::EVALUATION_REASON_WITHDRAWN
            }
            DomainConsentReason::NoApplicableGrant => {
                consent_wire::EvaluationReason::EVALUATION_REASON_NO_APPLICABLE_GRANT
            }
        };
        RpcResponse::ok(consent_wire::EvaluateConsentResponse {
            allowed: decision.allowed,
            reason: reason.into(),
            determining_authorization_ids: decision.determining_ids,
            blocking_restriction_id: decision.blocking_restriction_id,
            ..Default::default()
        })
    }
    #[worker::send]
    async fn suppress_communication(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::SuppressCommunicationRequest>,
    ) -> ServiceResult<consent_wire::SuppressCommunicationResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = consents::suppress_typed(
            consents::SuppressionInput {
                id: input.authorization_id,
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                purpose: input.purpose,
                channel: Self::channel(input.channel)?,
                jurisdiction: input.jurisdiction,
            },
            &key,
            &self.d1()?,
            &self.actor.tenant,
            &self.actor.identity,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Original Consent suppression failed"))?
        .map_err(|failure| failure.connect("SuppressCommunication", &self.request_id))?;
        RpcResponse::ok(consent_wire::SuppressCommunicationResponse {
            authorization: Some(Self::convert(&saved.item)).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.item.version(),
                replayed: saved.replayed,
                original_request_id: saved.original_request_id.clone(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn grant_verified_email_consent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::GrantVerifiedEmailConsentRequest>,
    ) -> ServiceResult<consent_wire::GrantVerifiedEmailConsentResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = consents::grant_verified_email_typed(
            consents::GrantInput {
                id: input.authorization_id,
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                purpose: input.purpose,
                jurisdiction: input.jurisdiction,
            },
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Original Consent Grant failed"))?
        .map_err(|failure| failure.connect("GrantVerifiedEmailConsent", &self.request_id))?;
        RpcResponse::ok(consent_wire::GrantVerifiedEmailConsentResponse {
            authorization: Some(Self::convert(&saved.item)).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.item.version(),
                replayed: saved.replayed,
                original_request_id: saved.original_request_id.clone(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn grant_verified_messaging_consent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::GrantVerifiedMessagingConsentRequest>,
    ) -> ServiceResult<consent_wire::GrantVerifiedMessagingConsentResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = consents::grant_verified_messaging_typed(
            consents::GrantInput {
                id: input.authorization_id,
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                purpose: input.purpose,
                jurisdiction: input.jurisdiction,
            },
            &input.identity_email_contact_point_id,
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Original Consent Grant failed"))?
        .map_err(|failure| failure.connect("GrantVerifiedMessagingConsent", &self.request_id))?;
        RpcResponse::ok(consent_wire::GrantVerifiedMessagingConsentResponse {
            authorization: Some(Self::convert(&saved.item)).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.item.version(),
                replayed: saved.replayed,
                original_request_id: saved.original_request_id.clone(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn withdraw_consent_authorization(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::WithdrawConsentAuthorizationRequest>,
    ) -> ServiceResult<consent_wire::WithdrawConsentAuthorizationResponse> {
        let input = req.to_owned_message();
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = consents::withdraw_typed(
            &input.authorization_id,
            version.unwrap_or_default(),
            &key,
            &self.d1()?,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Original Consent Withdrawal failed"))?
        .map_err(|failure| failure.connect("WithdrawConsentAuthorization", &self.request_id))?;
        RpcResponse::ok(consent_wire::WithdrawConsentAuthorizationResponse {
            authorization: Some(Self::convert(&saved.item)).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.item.version(),
                replayed: saved.replayed,
                original_request_id: saved.original_request_id.clone(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_consent_authorization(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::GetConsentAuthorizationRequest>,
    ) -> ServiceResult<consent_wire::GetConsentAuthorizationResponse> {
        let input = req.to_owned_message();
        if input.authorization_id != input.authorization_id.trim()
            || input.authorization_id.contains('/')
        {
            return Err(ConnectError::invalid_argument(
                "CONSENT_AUTHORIZATION_ID_INVALID",
            ));
        }
        let id = crm_consents::ConsentAuthorizationId::try_new(&input.authorization_id)
            .map_err(|_| ConnectError::invalid_argument("CONSENT_AUTHORIZATION_ID_INVALID"))?;
        let db = self.d1()?;
        let item = consents::stored(&db, &self.actor.tenant, id.as_str())
            .await
            .map_err(|_| ConnectError::internal("CONSENT_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("CONSENT_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.actor.tenant, key, CrudReceiptOwner::Consent)
                    .await
                    .map_err(|_| ConnectError::unavailable("CONSENT_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, id.as_str(), &self.request_id, |state| {
                    crm_consents::decode_consent_authorization_state(state.as_bytes())
                        .map(|saved| {
                            (
                                saved.authorization_id().as_str().to_owned(),
                                saved.version(),
                            )
                        })
                        .map_err(|error| worker::Error::RustError(error.code))
                })
                .map_err(|_| ConnectError::unavailable("CONSENT_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(consent_wire::GetConsentAuthorizationResponse {
            authorization: Some(Self::convert(&item)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_consent_authorizations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, consent_wire::ListConsentAuthorizationsRequest>,
    ) -> ServiceResult<consent_wire::ListConsentAuthorizationsResponse> {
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
            crm_consents::ConsentAuthorizationId::try_new(*after)
                .map_err(|_| ConnectError::invalid_argument("invalid page_token"))?;
        }
        let filter = req.party_id;
        if let Some(party) = filter {
            crm_consents::PartyReference::try_new(party)
                .map_err(|_| ConnectError::invalid_argument("invalid party_id filter"))?;
        }
        let (list, next) = consents::list_page_typed(
            &self.d1()?,
            &self.actor.tenant,
            after,
            size as usize,
            filter,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let authorizations = list.iter().map(Self::convert).collect();
        RpcResponse::ok(consent_wire::ListConsentAuthorizationsResponse {
            authorizations,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
