//! Generated Connect projection of Sales partner registrations.
use super::*;
use crate::sales_deals::partner_registration as owner;
use crm_sales::partner_registration::{PartnerContribution, PartnerDecision, RegistrationInput};

pub(super) fn wire(
    value: &crm_sales::partner_registration::PartnerRegistration,
) -> sale_wire::PartnerRegistration {
    sale_wire::PartnerRegistration {
        registration_id: value.registration_id.clone(),
        deal_id: value.deal_id.clone(),
        deal_version: value.deal_version,
        partner_account_id: value.input.partner_account_id.clone(),
        partner_account_version: value.partner_account_version,
        version: value.version,
        contribution: match value.input.contribution {
            PartnerContribution::Source => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_SOURCE
            }
            PartnerContribution::Influence => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_INFLUENCE
            }
        }
        .into(),
        source_reference: value.input.source_reference.clone(),
        grant: value
            .input
            .grant
            .as_ref()
            .map(|g| sale_wire::PartnerGrantReference {
                grant_id: g.grant_id.clone(),
                version: g.version,
                ..Default::default()
            })
            .into(),
        program_version: value.program_version,
        decision_program_version: value.decision_program_version,
        registered_by: value.registered_by.clone(),
        registered_at: Some(ContactPointV2Service::timestamp(value.registered_at)).into(),
        decision: value
            .decision
            .as_ref()
            .map_or(
                sale_wire::PartnerDecision::PARTNER_DECISION_UNSPECIFIED,
                |d| match d.outcome {
                    PartnerDecision::Accept => sale_wire::PartnerDecision::PARTNER_DECISION_ACCEPT,
                    PartnerDecision::Reject => sale_wire::PartnerDecision::PARTNER_DECISION_REJECT,
                },
            )
            .into(),
        decision_reason: value.decision.as_ref().map(|d| d.reason.clone()),
        decided_by: value.decision.as_ref().map(|d| d.actor.clone()),
        decided_at: value
            .decision
            .as_ref()
            .map(|d| ContactPointV2Service::timestamp(d.at_unix_nanos))
            .into(),
        decision_deal_version: value.decision.as_ref().map(|d| d.deal_version),
        decision_partner_account_version: value
            .decision
            .as_ref()
            .map(|d| d.partner_account_version),
        ..Default::default()
    }
}

impl SalesV2Service {
    async fn partner_write(
        &self,
        deal_id: &str,
        id: &str,
        deal_version: i64,
        pre: Option<&core_v2::MutationPrecondition>,
        command: owner::Command,
    ) -> std::result::Result<(sale_wire::PartnerRegistration, core_v2::MutationReceipt), ConnectError>
    {
        Self::id(deal_id)?;
        Self::id(id)?;
        let (create, operation) = match &command {
            owner::Command::Register(_) => (true, "RegisterDealPartner"),
            owner::Command::Decide { .. } => (false, "DecideDealPartner"),
        };
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.d1()?;
        let saved = owner::mutate(
            &owner::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                admin: self.admin,
                key: &key,
                request_id: &self.request_id,
            },
            deal_id,
            id,
            expected.unwrap_or(0),
            deal_version,
            command,
        )
        .await
        .map_err(|failure| diagnostics::mutation_error(operation, &self.request_id, failure))?;
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            saved.original_request_id.as_deref(),
            saved.registration.version,
            saved.replayed,
            None,
        );
        Ok((wire(&saved.registration), receipt))
    }

    pub(super) async fn register_partner(
        &self,
        input: sale_wire::RegisterDealPartnerRequest,
    ) -> ServiceResult<sale_wire::RegisterDealPartnerResponse> {
        Self::id(&input.partner_account_id)?;
        if self.role == "partner"
            && input.grant.as_option().is_none_or(|grant| {
                self.scope_grant_id.as_deref() != Some(grant.grant_id.as_str())
            })
        {
            return Err(ConnectError::permission_denied(
                "SALES_PARTNER_GRANT_DENIED",
            ));
        }
        let contribution = match input.contribution {
            buffa::EnumValue::Known(
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_SOURCE,
            ) => PartnerContribution::Source,
            buffa::EnumValue::Known(
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_INFLUENCE,
            ) => PartnerContribution::Influence,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_PARTNER_CONTRIBUTION_INVALID",
                ));
            }
        };
        let (registration, receipt) = self
            .partner_write(
                &input.deal_id,
                &input.registration_id,
                input.expected_deal_version,
                input.precondition.as_option(),
                owner::Command::Register(RegistrationInput {
                    partner_account_id: input.partner_account_id,
                    contribution,
                    source_reference: input.source_reference,
                    grant: input.grant.as_option().map(|g| {
                        crm_sales::partner_registration::GrantReference {
                            grant_id: g.grant_id.clone(),
                            version: g.version,
                        }
                    }),
                }),
            )
            .await?;
        RpcResponse::ok(sale_wire::RegisterDealPartnerResponse {
            registration: Some(registration).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn decide_partner(
        &self,
        input: sale_wire::DecideDealPartnerRequest,
    ) -> ServiceResult<sale_wire::DecideDealPartnerResponse> {
        let outcome = match input.decision {
            buffa::EnumValue::Known(sale_wire::PartnerDecision::PARTNER_DECISION_ACCEPT) => {
                PartnerDecision::Accept
            }
            buffa::EnumValue::Known(sale_wire::PartnerDecision::PARTNER_DECISION_REJECT) => {
                PartnerDecision::Reject
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_PARTNER_DECISION_INVALID",
                ));
            }
        };
        let (registration, receipt) = self
            .partner_write(
                &input.deal_id,
                &input.registration_id,
                input.expected_deal_version,
                input.precondition.as_option(),
                owner::Command::Decide {
                    outcome,
                    reason: input.reason,
                },
            )
            .await?;
        RpcResponse::ok(sale_wire::DecideDealPartnerResponse {
            registration: Some(registration).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_partner_portal(
        &self,
        input: sale_wire::GetPartnerPortalRequest,
    ) -> ServiceResult<sale_wire::GetPartnerPortalResponse> {
        Self::id(&input.grant_id)?;
        if self.role != "partner"
            || self.scope_grant_id.as_deref() != Some(input.grant_id.as_str())
        {
            return Err(ConnectError::permission_denied(
                "SALES_PARTNER_GRANT_DENIED",
            ));
        }
        let db = self.d1()?;
        let actor = crate::access::Actor {
            tenant: self.tenant.clone(),
            role: self.role.clone(),
            identity: self.actor.clone(),
            scope_grant_id: self.scope_grant_id.clone(),
        };
        let portal = owner::portal(
            &db,
            &actor,
            &input.grant_id,
            input.expected_grant_version,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
        .ok_or_else(|| ConnectError::permission_denied("SALES_PARTNER_GRANT_DENIED"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => match portal.registration.as_ref() {
                Some(registration) => {
                    owner::evidence(&db, &self.tenant, &registration.registration_id, key)
                        .await
                        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
                }
                None => None,
            },
            None => None,
        };
        let contribution = match portal.grant.scope.contribution {
            PartnerContribution::Source => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_SOURCE
            }
            PartnerContribution::Influence => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_INFLUENCE
            }
        };
        let registration = portal.registration.map(|value| {
            let (decision, decided_at) = value.decision.as_ref().map_or(
                (
                    sale_wire::PartnerDecision::PARTNER_DECISION_UNSPECIFIED,
                    None,
                ),
                |decision| {
                    (
                        match decision.outcome {
                            PartnerDecision::Accept => {
                                sale_wire::PartnerDecision::PARTNER_DECISION_ACCEPT
                            }
                            PartnerDecision::Reject => {
                                sale_wire::PartnerDecision::PARTNER_DECISION_REJECT
                            }
                        },
                        Some(ContactPointV2Service::timestamp(decision.at_unix_nanos)),
                    )
                },
            );
            sale_wire::PartnerPortalRegistration {
                registration_id: value.registration_id,
                version: value.version,
                contribution: contribution.into(),
                source_reference: value.input.source_reference,
                decision: decision.into(),
                registered_at: Some(ContactPointV2Service::timestamp(value.registered_at)).into(),
                decided_at: decided_at.into(),
                ..Default::default()
            }
        });
        RpcResponse::ok(sale_wire::GetPartnerPortalResponse {
            portal: Some(sale_wire::PartnerPortal {
                grant_id: portal.grant.grant_id,
                grant_version: portal.grant.version,
                deal_id: portal.grant.scope.deal_id,
                deal_version: portal.grant.scope.deal_version,
                deal_name: portal.deal_name,
                stage_id: portal.stage_id,
                partner_account_id: portal.grant.scope.partner_account_id,
                partner_account_name: portal.partner_account_name,
                contribution: contribution.into(),
                expires_at: Some(ContactPointV2Service::timestamp(
                    portal.grant.scope.expires_at,
                ))
                .into(),
                can_register: portal.can_register,
                registration: registration.into(),
                ..Default::default()
            })
            .into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_partner(
        &self,
        input: sale_wire::GetDealPartnerRequest,
    ) -> ServiceResult<sale_wire::GetDealPartnerResponse> {
        Self::id(&input.registration_id)?;
        let db = self.d1()?;
        let value = owner::get(&db, &self.tenant, &input.registration_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SALES_PARTNER_REGISTRATION_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.tenant, &input.registration_id, key)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?,
            None => None,
        };
        RpcResponse::ok(sale_wire::GetDealPartnerResponse {
            registration: Some(wire(&value)).into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_partners(
        &self,
        input: sale_wire::ListDealPartnersRequest,
    ) -> ServiceResult<sale_wire::ListDealPartnersResponse> {
        Self::id(&input.deal_id)?;
        let size = input
            .page
            .as_option()
            .map(|p| p.page_size)
            .filter(|n| *n > 0)
            .unwrap_or(25);
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let cursor = input
            .page
            .as_option()
            .map(|p| p.page_token.as_str())
            .unwrap_or_default();
        if !cursor.is_empty() {
            Self::id(cursor)?;
        }
        let db = self.d1()?;
        sales_deals::load(&db, &self.tenant, &input.deal_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SALES_DEAL_NOT_FOUND"))?;
        let (items, next) = owner::list(&db, &self.tenant, &input.deal_id, cursor, size as usize)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(sale_wire::ListDealPartnersResponse {
            registrations: items.iter().map(wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
