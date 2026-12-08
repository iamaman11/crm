//! Existing Sales Connect boundary for partner registration grants.
use super::*;
use crate::sales_deals::partner_registration::{self as registration, grants as owner};
use crm_sales::partner_registration::{PartnerContribution, PartnerGrant};

fn grant_wire(value: &PartnerGrant) -> sale_wire::PartnerRegistrationGrant {
    let scope = &value.scope;
    sale_wire::PartnerRegistrationGrant {
        program_version: value.program_version,
        grant_id: value.grant_id.clone(),
        deal_id: scope.deal_id.clone(),
        deal_version: scope.deal_version,
        partner_account_id: scope.partner_account_id.clone(),
        partner_account_version: scope.partner_account_version,
        contribution: match scope.contribution {
            PartnerContribution::Source => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_SOURCE
            }
            PartnerContribution::Influence => {
                sale_wire::PartnerContribution::PARTNER_CONTRIBUTION_INFLUENCE
            }
        }
        .into(),
        subject: scope.subject.clone(),
        external_recipient: scope.external_recipient,
        member_version: scope.member_version,
        expires_at: Some(ContactPointV2Service::timestamp(scope.expires_at)).into(),
        version: value.version,
        issued_by: value.issued_by.clone(),
        issued_at: Some(ContactPointV2Service::timestamp(value.issued_at)).into(),
        revoked_by: value.revoked_by.clone(),
        revoked_at: value
            .revoked_at
            .map(ContactPointV2Service::timestamp)
            .into(),
        ..Default::default()
    }
}

impl SalesV2Service {
    fn partner_grant_context<'a>(
        &'a self,
        db: &'a D1Database,
        key: &'a str,
    ) -> registration::Context<'a> {
        registration::Context {
            db,
            tenant: &self.tenant,
            actor: &self.actor,
            admin: self.admin,
            key,
            request_id: &self.request_id,
        }
    }

    async fn write_partner_grant(
        &self,
        deal_id: &str,
        grant_id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        command: owner::GrantCommand,
    ) -> std::result::Result<
        (
            sale_wire::PartnerRegistrationGrant,
            core_v2::MutationReceipt,
        ),
        ConnectError,
    > {
        Self::id(deal_id)?;
        Self::id(grant_id)?;
        let (create, operation) = match &command {
            owner::GrantCommand::Issue { .. } => (true, "IssueDealPartnerGrant"),
            owner::GrantCommand::Revoke => (false, "RevokeDealPartnerGrant"),
        };
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.d1()?;
        let saved = owner::mutate(
            &self.partner_grant_context(&db, &key),
            deal_id,
            grant_id,
            expected.unwrap_or(0),
            command,
        )
        .await
        .map_err(|failure| diagnostics::mutation_error(operation, &self.request_id, failure))?;
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            saved.original_request_id.as_deref(),
            saved.grant.version,
            saved.replayed,
            None,
        );
        Ok((grant_wire(&saved.grant), receipt))
    }

    pub(super) async fn issue_partner_grant(
        &self,
        input: sale_wire::IssueDealPartnerGrantRequest,
    ) -> ServiceResult<sale_wire::IssueDealPartnerGrantResponse> {
        Self::id(&input.partner_account_id)?;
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
        let expires_at =
            ContactPointV2Service::nanos(input.expires_at.as_option().ok_or_else(|| {
                ConnectError::invalid_argument("SALES_PARTNER_GRANT_EXPIRY_REQUIRED")
            })?)?;
        let (grant, receipt) = self
            .write_partner_grant(
                &input.deal_id,
                &input.grant_id,
                input.precondition.as_option(),
                owner::GrantCommand::Issue {
                    deal_version: input.deal_version,
                    partner_account_id: input.partner_account_id,
                    contribution,
                    subject: input.subject,
                    external_recipient: input.external_recipient,
                    expires_at,
                },
            )
            .await?;
        RpcResponse::ok(sale_wire::IssueDealPartnerGrantResponse {
            grant: Some(grant).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn revoke_partner_grant(
        &self,
        input: sale_wire::RevokeDealPartnerGrantRequest,
    ) -> ServiceResult<sale_wire::RevokeDealPartnerGrantResponse> {
        let (grant, receipt) = self
            .write_partner_grant(
                &input.deal_id,
                &input.grant_id,
                input.precondition.as_option(),
                owner::GrantCommand::Revoke,
            )
            .await?;
        RpcResponse::ok(sale_wire::RevokeDealPartnerGrantResponse {
            grant: Some(grant).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_partner_grant(
        &self,
        input: sale_wire::GetDealPartnerGrantRequest,
    ) -> ServiceResult<sale_wire::GetDealPartnerGrantResponse> {
        Self::id(&input.grant_id)?;
        let db = self.d1()?;
        let (grant, effective) =
            owner::current(&db, &self.tenant, &input.grant_id, crate::now_nanos())
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .filter(|(grant, _)| self.admin || grant.scope.subject == self.actor)
                .ok_or_else(|| ConnectError::not_found("SALES_PARTNER_GRANT_NOT_FOUND"))?;
        let evidence = if self.admin {
            match receipt_key(input.receipt_idempotency_key.as_deref())? {
                Some(key) => owner::evidence(&db, &self.tenant, &input.grant_id, key)
                    .await
                    .map_err(|e| diagnostics::read_error(&self.request_id, &e))?,
                None => None,
            }
        } else {
            None
        };
        RpcResponse::ok(sale_wire::GetDealPartnerGrantResponse {
            grant: Some(sale_wire::PartnerRegistrationGrant {
                effective: Some(effective),
                ..grant_wire(&grant)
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

    pub(super) async fn list_partner_grants(
        &self,
        input: sale_wire::ListDealPartnerGrantsRequest,
    ) -> ServiceResult<sale_wire::ListDealPartnerGrantsResponse> {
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
        let (grants, next) = owner::list(
            &self.partner_grant_context(&db, ""),
            &input.deal_id,
            cursor,
            size as usize,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(sale_wire::ListDealPartnerGrantsResponse {
            grants: grants
                .iter()
                .map(|(grant, effective)| sale_wire::PartnerRegistrationGrant {
                    effective: Some(*effective),
                    ..grant_wire(grant)
                })
                .collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
