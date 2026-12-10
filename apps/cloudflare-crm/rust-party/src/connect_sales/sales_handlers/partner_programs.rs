//! Generated Sales partner program boundary.
use super::*;
use crate::sales_deals::partner_registration::{self, programs as owner};
use crm_sales::partner_registration::{PartnerProgram, PartnerProgramTerms};

fn wire(value: &PartnerProgram) -> sale_wire::PartnerProgram {
    let terms = &value.terms;
    sale_wire::PartnerProgram {
        account_id: value.account_id.clone(),
        account_version: value.account_version,
        version: value.version,
        terms: Some(sale_wire::PartnerProgramTerms {
            program: terms.program.clone(),
            tier: terms.tier.clone(),
            certification_reference: terms.certification_reference.clone(),
            certified_until: Some(ContactPointV2Service::timestamp(terms.certified_until)).into(),
            source: terms.source,
            influence: terms.influence,
            active: terms.active,
            referral_points: terms.referral_points,
            ..Default::default()
        })
        .into(),
        actor: value.actor.clone(),
        updated_at: Some(ContactPointV2Service::timestamp(value.updated_at)).into(),
        ..Default::default()
    }
}

impl SalesV2Service {
    pub(super) async fn record_partner_program(
        &self,
        input: sale_wire::SetPartnerProgramRequest,
    ) -> ServiceResult<sale_wire::SetPartnerProgramResponse> {
        Self::id(&input.account_id)?;
        let pre = input.precondition.as_option();
        let (key, expected) = wire_precondition(
            pre,
            pre.is_some_and(|value| value.expected_version.is_none()),
        )?;
        let terms = input.terms.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_PARTNER_PROGRAM_TERMS_REQUIRED")
        })?;
        let certified_until =
            ContactPointV2Service::nanos(terms.certified_until.as_option().ok_or_else(|| {
                ConnectError::invalid_argument("SALES_PARTNER_CERTIFICATION_EXPIRY_REQUIRED")
            })?)?;
        let db = self.d1()?;
        let saved = owner::record(
            &partner_registration::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                admin: self.admin,
                key: &key,
                request_id: &self.request_id,
            },
            &input.account_id,
            expected.unwrap_or(0),
            PartnerProgramTerms {
                program: terms.program.clone(),
                tier: terms.tier.clone(),
                certification_reference: terms.certification_reference.clone(),
                certified_until,
                source: terms.source,
                influence: terms.influence,
                active: terms.active,
                referral_points: terms.referral_points,
            },
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("SetPartnerProgram", &self.request_id, failure)
        })?;
        let receipt = diagnostics::receipt(
            "SetPartnerProgram",
            &self.request_id,
            saved.original_request_id.as_deref(),
            saved.value.version,
            saved.replayed,
            None,
        );
        RpcResponse::ok(sale_wire::SetPartnerProgramResponse {
            program: Some(wire(&saved.value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn read_partner_program(
        &self,
        input: sale_wire::GetPartnerProgramRequest,
    ) -> ServiceResult<sale_wire::GetPartnerProgramResponse> {
        Self::id(&input.account_id)?;
        let db = self.d1()?;
        crate::accounts::identity(&db, &self.tenant, &input.account_id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("SALES_PARTNER_ACCOUNT_NOT_FOUND"))?;
        let program = owner::get(&db, &self.tenant, &input.account_id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.tenant, &input.account_id, key)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?,
            None => None,
        };
        RpcResponse::ok(sale_wire::GetPartnerProgramResponse {
            program: program.as_ref().map(wire).into(),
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
}

impl SalesV2Service {
    pub(super) async fn write_referral_credit(
        &self,
        input: sale_wire::AwardReferralCreditRequest,
    ) -> ServiceResult<sale_wire::AwardReferralCreditResponse> {
        Self::id(&input.deal_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.d1()?;
        let saved = owner::award_referral(
            &partner_registration::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                admin: self.admin,
                key: &key,
                request_id: &self.request_id,
            },
            &input.deal_id,
            input.expected_deal_version,
        )
        .await
        .map_err(|failure| {
            diagnostics::mutation_error("AwardReferralCredit", &self.request_id, failure)
        })?;
        let receipt = diagnostics::receipt(
            "AwardReferralCredit",
            &self.request_id,
            Some(&saved.request_id),
            1,
            saved.request_id != self.request_id,
            None,
        );
        RpcResponse::ok(sale_wire::AwardReferralCreditResponse {
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    pub(super) async fn read_referral_credit(
        &self,
        input: sale_wire::GetReferralCreditRequest,
    ) -> ServiceResult<sale_wire::GetReferralCreditResponse> {
        Self::id(&input.deal_id)?;
        let db = self.d1()?;
        crate::sales_deals::load(&db, &self.tenant, &input.deal_id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("SALES_DEAL_NOT_FOUND"))?;
        let saved = owner::referral_credit(&db, &self.tenant, &input.deal_id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        let evidence = saved
            .as_ref()
            .filter(|s| key.as_deref() == Some(s.idem_key.as_str()))
            .map(|s| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: 1,
                original_request_id: s.request_id.clone(),
                ..Default::default()
            });
        let eligible_points = if saved.is_none() {
            owner::eligible_points(&db, &self.tenant, &input.deal_id)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
        } else {
            None
        };
        let credit = saved
            .map(|s| {
                let invalid = || ConnectError::internal("SALES_REFERRAL_STATE_INVALID");
                Ok::<_, ConnectError>(sale_wire::ReferralCredit {
                    deal_id: s.deal_id,
                    won_deal_version: s.won_deal_version.parse().map_err(|_| invalid())?,
                    won_request_id: s.won_request_id,
                    registration_id: s.registration_id,
                    registration_version: s.registration_version.parse().map_err(|_| invalid())?,
                    partner_account_id: s.partner_account_id,
                    program_version: s.program_version.parse().map_err(|_| invalid())?,
                    points: s.points,
                    request_id: s.request_id,
                    awarded_by: s.awarded_by,
                    ..Default::default()
                })
            })
            .transpose()?;
        RpcResponse::ok(sale_wire::GetReferralCreditResponse {
            credit: credit.into(),
            eligible_points,
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
}
