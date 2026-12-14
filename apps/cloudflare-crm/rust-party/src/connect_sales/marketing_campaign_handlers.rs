//! Typed Campaign definition and membership.
use super::*;
use crate::marketing_campaigns as owner;
use crm_sales::campaign::{
    AdCreative, AdDesiredStatus, AdPlan, Budget, CampaignCohort, CampaignDefinition,
    CampaignStatus, CampaignVersion, EditionRef,
};
use proto::crm::sales::v2 as wire;
type Outcome<T> = std::result::Result<T, ConnectError>;
pub(super) struct MarketingCampaignV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for MarketingCampaignV2Service {
    const OWNER: &'static str = crm_sales::MODULE_ID;
}
impl MarketingCampaignV2Service {
    fn db(&self) -> Outcome<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("SALES_CAMPAIGN_STORAGE_UNAVAILABLE"))
    }
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_CAMPAIGN_INPUT_INVALID")
}
fn edition(v: &wire::CampaignEditionRef) -> EditionRef {
    EditionRef {
        id: v.id.clone(),
        version: v.version,
    }
}
fn edition_wire(v: EditionRef) -> wire::CampaignEditionRef {
    wire::CampaignEditionRef {
        id: v.id,
        version: v.version,
        ..Default::default()
    }
}
fn ad_plan(v: &wire::CampaignAdPlan) -> Outcome<AdPlan> {
    use wire::CampaignAdDesiredStatus as S;
    let desired_status = if v.desired_status == S::CAMPAIGN_AD_DESIRED_STATUS_DRAFT {
        AdDesiredStatus::Draft
    } else if v.desired_status == S::CAMPAIGN_AD_DESIRED_STATUS_ACTIVE {
        AdDesiredStatus::Active
    } else if v.desired_status == S::CAMPAIGN_AD_DESIRED_STATUS_PAUSED {
        AdDesiredStatus::Paused
    } else {
        return Err(invalid());
    };
    Ok(AdPlan {
        account_ref: v.account_ref.clone(),
        starts_at: v.starts_at_unix_nanos,
        ends_at: v.ends_at_unix_nanos,
        daily_limit_minor: v.daily_limit_minor_units,
        desired_status,
        creatives: v
            .creatives
            .iter()
            .map(|c| AdCreative {
                id: c.creative_id.clone(),
                version: c.version,
                title: c.title.clone(),
                body: c.body.clone(),
            })
            .collect(),
    })
}
fn ad_wire(v: AdPlan) -> wire::CampaignAdPlan {
    use wire::CampaignAdDesiredStatus as S;
    wire::CampaignAdPlan {
        account_ref: v.account_ref,
        starts_at_unix_nanos: v.starts_at,
        ends_at_unix_nanos: v.ends_at,
        daily_limit_minor_units: v.daily_limit_minor,
        desired_status: match v.desired_status {
            AdDesiredStatus::Draft => S::CAMPAIGN_AD_DESIRED_STATUS_DRAFT,
            AdDesiredStatus::Active => S::CAMPAIGN_AD_DESIRED_STATUS_ACTIVE,
            AdDesiredStatus::Paused => S::CAMPAIGN_AD_DESIRED_STATUS_PAUSED,
        }
        .into(),
        creatives: v
            .creatives
            .into_iter()
            .map(|c| wire::CampaignAdCreative {
                creative_id: c.id,
                version: c.version,
                title: c.title,
                body: c.body,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}
fn definition(v: wire::CampaignDefinition) -> Outcome<CampaignDefinition> {
    use wire::CampaignStatus as S;
    let status = if v.status == S::CAMPAIGN_STATUS_DRAFT {
        CampaignStatus::Draft
    } else if v.status == S::CAMPAIGN_STATUS_ACTIVE {
        CampaignStatus::Active
    } else if v.status == S::CAMPAIGN_STATUS_PAUSED {
        CampaignStatus::Paused
    } else if v.status == S::CAMPAIGN_STATUS_COMPLETED {
        CampaignStatus::Completed
    } else {
        return Err(invalid());
    };
    let segment = edition(v.segment.as_option().ok_or_else(invalid)?);
    let journey = v.journey.as_option().map(edition);
    let money = v.own_budget.as_option().ok_or_else(invalid)?;
    let budget = Budget {
        currency: money.currency_code.clone(),
        minor_units: money.minor_units,
    };
    Ok(CampaignDefinition {
        campaign_id: v.campaign_id,
        name: v.name,
        goal: v.goal,
        parent_id: v.parent_id,
        segment,
        journey,
        control_journey: v.control_journey.as_option().map(edition),
        status,
        budget,
        control_bps: v.control_basis_points,
        variant_name: v.treatment_name,
        suppressed_party_ids: v.suppressed_party_ids,
        ad_plan: v.ad_plan.as_option().map(ad_plan).transpose()?,
    })
}
fn projection(v: CampaignVersion) -> wire::MarketingCampaignVersion {
    use wire::{CampaignCohort as C, CampaignStatus as S};
    let d = v.definition;
    let definition = wire::CampaignDefinition {
        campaign_id: d.campaign_id,
        name: d.name,
        goal: d.goal,
        parent_id: d.parent_id,
        segment: Some(edition_wire(d.segment)).into(),
        journey: d.journey.map(edition_wire).into(),
        control_journey: d.control_journey.map(edition_wire).into(),
        status: match d.status {
            CampaignStatus::Draft => S::CAMPAIGN_STATUS_DRAFT,
            CampaignStatus::Active => S::CAMPAIGN_STATUS_ACTIVE,
            CampaignStatus::Paused => S::CAMPAIGN_STATUS_PAUSED,
            CampaignStatus::Completed => S::CAMPAIGN_STATUS_COMPLETED,
        }
        .into(),
        own_budget: Some(core_v2::ExactMoney {
            currency_code: d.budget.currency,
            minor_units: d.budget.minor_units,
            ..Default::default()
        })
        .into(),
        control_basis_points: d.control_bps,
        treatment_name: d.variant_name,
        suppressed_party_ids: d.suppressed_party_ids,
        ad_plan: d.ad_plan.map(ad_wire).into(),
        ..Default::default()
    };
    wire::MarketingCampaignVersion {
        definition: Some(definition).into(),
        version: v.version,
        members: v
            .members
            .into_iter()
            .map(|m| wire::CampaignMember {
                account_id: m.source.account_id,
                account_version: m.source.account_version,
                party_id: m.source.party_id,
                creative: m.creative.map(edition_wire).into(),
                cohort: match m.cohort {
                    CampaignCohort::Control => C::CAMPAIGN_COHORT_CONTROL,
                    CampaignCohort::Treatment => C::CAMPAIGN_COHORT_TREATMENT,
                    CampaignCohort::Suppressed => C::CAMPAIGN_COHORT_SUPPRESSED,
                }
                .into(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}
fn cost_projection(v: owner::Cost) -> Outcome<wire::CampaignCostFact> {
    let amount = v.amount()?;
    let observed_at = v.observed_at()?;
    let campaign_version = v.campaign_version()?;
    let revision = v.revision()?;
    Ok(wire::CampaignCostFact {
        campaign_id: v.campaign_id,
        campaign_version,
        source_system: v.source_system,
        source_record_id: v.source_record_id,
        amount: Some(core_v2::ExactMoney {
            currency_code: v.currency,
            minor_units: amount,
            ..Default::default()
        })
        .into(),
        observed_at_unix_nanos: observed_at,
        recorded_by: v.actor_identity,
        request_id: v.request_id,
        revision,
        correction_reason: v.correction_reason,
        ..Default::default()
    })
}
fn buying_group_ref(
    id: Option<String>,
    version: Option<String>,
) -> Outcome<Option<wire::CampaignEditionRef>> {
    match (id, version) {
        (None, None) => Ok(None),
        (Some(id), Some(version)) => Ok(Some(wire::CampaignEditionRef {
            id,
            version: version.parse().map_err(|_| invalid())?,
            ..Default::default()
        })),
        _ => Err(invalid()),
    }
}
fn event_projection(v: owner::EventFact) -> Outcome<wire::CampaignEventFact> {
    let campaign_version = v.campaign_version()?;
    let occurred_at_unix_nanos = v.occurred_at()?;
    let kind = match v.kind.as_str() {
        "registered" => wire::CampaignEventKind::CAMPAIGN_EVENT_KIND_REGISTERED,
        "attended" => wire::CampaignEventKind::CAMPAIGN_EVENT_KIND_ATTENDED,
        _ => {
            return Err(ConnectError::unavailable(
                "SALES_CAMPAIGN_EVENT_STATE_INVALID",
            ));
        }
    };
    Ok(wire::CampaignEventFact {
        campaign_id: v.campaign_id,
        campaign_version,
        event_id: v.event_id,
        party_id: v.party_id,
        account_id: v.account_id,
        kind: kind.into(),
        source_system: v.source_system,
        source_record_id: v.source_record_id,
        occurred_at_unix_nanos,
        recorded_by: v.actor_identity,
        request_id: v.request_id,
        buying_group_relationship: buying_group_ref(v.buying_group_id, v.buying_group_version)?
            .into(),
        ..Default::default()
    })
}
fn lineage_projection(v: owner::Lineage) -> Outcome<wire::CampaignLineageFact> {
    use wire::CampaignLineageKind as K;
    let campaign_version = v.campaign_version()?;
    let occurred_at_unix_nanos = v.occurred_at()?;
    let won_deal_version = v.won_version()?;
    let won_close_amount = v.won_amount()?.map(|amount| core_v2::ExactMoney {
        currency_code: amount.currency,
        minor_units: amount.minor_units,
        ..Default::default()
    });
    let kind = match v.kind.as_str() {
        "registered" => K::CAMPAIGN_LINEAGE_KIND_REGISTERED,
        "attended" => K::CAMPAIGN_LINEAGE_KIND_ATTENDED,
        "enrolled" => K::CAMPAIGN_LINEAGE_KIND_ENROLLED,
        "task_prepared" => K::CAMPAIGN_LINEAGE_KIND_TASK_PREPARED,
        "deal_won" => K::CAMPAIGN_LINEAGE_KIND_DEAL_WON,
        _ => return Err(ConnectError::unavailable("SALES_CAMPAIGN_LINEAGE_INVALID")),
    };
    Ok(wire::CampaignLineageFact {
        fact_id: v.fact_id,
        campaign_id: v.campaign_id,
        campaign_version,
        party_id: v.party_id,
        account_id: v.account_id,
        kind: kind.into(),
        occurred_at_unix_nanos,
        source_system: v.source_system,
        source_record_id: v.source_record_id,
        original_request_id: v.request_id,
        enrollment_id: v.enrollment_id,
        task_id: v.task_id,
        deal_id: v.deal_id,
        won_deal_version,
        won_close_current: v.won_close_current.map(|value| value == 1),
        won_close_amount: won_close_amount.into(),
        buying_group_relationship: buying_group_ref(v.buying_group_id, v.buying_group_version)?
            .into(),
        ..Default::default()
    })
}
fn ad_observation_wire(v: owner::AdObservation) -> Outcome<wire::CampaignAdObservation> {
    use wire::CampaignAdEffectiveStatus as S;
    let effective_status = match v.effective_status.as_str() {
        "unknown" => S::CAMPAIGN_AD_EFFECTIVE_STATUS_UNKNOWN,
        "draft" => S::CAMPAIGN_AD_EFFECTIVE_STATUS_DRAFT,
        "active" => S::CAMPAIGN_AD_EFFECTIVE_STATUS_ACTIVE,
        "paused" => S::CAMPAIGN_AD_EFFECTIVE_STATUS_PAUSED,
        "rejected" => S::CAMPAIGN_AD_EFFECTIVE_STATUS_REJECTED,
        _ => return Err(invalid()),
    };
    let parse = |v: Option<String>| -> Outcome<Option<i64>> {
        v.map(|s| s.parse().map_err(|_| invalid())).transpose()
    };
    Ok(wire::CampaignAdObservation {
        campaign_id: v.campaign_id,
        campaign_version: v.campaign_version.parse().map_err(|_| invalid())?,
        account_ref: v.account_ref,
        provider_campaign_ref: v.provider_campaign_ref,
        source_system: v.source_system,
        source_record_id: v.source_record_id,
        observed_at_unix_nanos: v.observed_at.parse().map_err(|_| invalid())?,
        effective_status: effective_status.into(),
        daily_limit_minor_units: parse(v.daily_limit)?,
        total_limit_minor_units: parse(v.total_limit)?,
        currency_code: v.currency,
        recorded_by: v.actor_identity,
        request_id: v.request_id,
        status_matches: v.status_matches.map(|b| b == 1),
        daily_limit_matches: v.daily_limit_matches.map(|b| b == 1),
        total_limit_matches: v.total_limit_matches.map(|b| b == 1),
        ..Default::default()
    })
}
impl wire::MarketingCampaignService for MarketingCampaignV2Service {
    #[worker::send]
    async fn record_campaign_ad_observation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCampaignAdObservationRequest>,
    ) -> ServiceResult<wire::RecordCampaignAdObservationResponse> {
        use wire::CampaignAdEffectiveStatus as S;
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let effective_status = match input.effective_status {
            x if x == S::CAMPAIGN_AD_EFFECTIVE_STATUS_UNKNOWN => "unknown",
            x if x == S::CAMPAIGN_AD_EFFECTIVE_STATUS_DRAFT => "draft",
            x if x == S::CAMPAIGN_AD_EFFECTIVE_STATUS_ACTIVE => "active",
            x if x == S::CAMPAIGN_AD_EFFECTIVE_STATUS_PAUSED => "paused",
            x if x == S::CAMPAIGN_AD_EFFECTIVE_STATUS_REJECTED => "rejected",
            _ => return Err(invalid()),
        };
        let saved = owner::record_ad_observation(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
            },
            owner::AdObservationInput {
                campaign_id: input.campaign_id,
                campaign_version: input.campaign_version,
                account_ref: input.account_ref,
                provider_campaign_ref: input.provider_campaign_ref,
                source_system: input.source_system,
                source_record_id: input.source_record_id,
                observed_at: input.observed_at_unix_nanos,
                effective_status,
                daily_limit: input.daily_limit_minor_units,
                total_limit: input.total_limit_minor_units,
                currency: input.currency_code,
            },
        )
        .await?;
        RpcResponse::ok(wire::RecordCampaignAdObservationResponse {
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.request_id != self.request_id,
                original_request_id: Some(saved.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_campaign_ad_observations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCampaignAdObservationsRequest>,
    ) -> ServiceResult<wire::ListCampaignAdObservationsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        let db = self.db()?;
        let (values, next) = owner::list_ad_observations(
            &db,
            &self.actor.tenant,
            &input.campaign_id,
            input.campaign_version,
            cursor,
            size,
        )
        .await?;
        let evidence = if let Some(key) = input.receipt_idempotency_key.as_deref() {
            owner::ad_observation_receipt(&db, &self.actor.tenant, key)
                .await?
                .filter(|s| {
                    s.campaign_id == input.campaign_id
                        && s.campaign_version.parse::<i64>().ok() == Some(input.campaign_version)
                })
                .map(|s| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: 1,
                    original_request_id: s.request_id,
                    ..Default::default()
                })
        } else {
            None
        };
        RpcResponse::ok(wire::ListCampaignAdObservationsResponse {
            observations: values
                .into_iter()
                .map(ad_observation_wire)
                .collect::<Outcome<Vec<_>>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_campaign_cohort_summary(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCampaignCohortSummaryRequest>,
    ) -> ServiceResult<wire::GetCampaignCohortSummaryResponse> {
        use wire::CampaignCohort as C;
        let input = req.to_owned_message();
        let rows = owner::cohort_summary(
            &self.db()?,
            &self.actor.tenant,
            &input.campaign_id,
            input.campaign_version,
        )
        .await?;
        let cohorts = rows
            .into_iter()
            .map(|r| {
                let cohort = match r.cohort.as_str() {
                    "control" => C::CAMPAIGN_COHORT_CONTROL,
                    "treatment" => C::CAMPAIGN_COHORT_TREATMENT,
                    "suppressed" => C::CAMPAIGN_COHORT_SUPPRESSED,
                    _ => return Err(invalid()),
                };
                #[derive(serde::Deserialize)]
                struct CurrencyTotal {
                    currency_code: String,
                    minor_units: String,
                }
                let values: Vec<CurrencyTotal> =
                    serde_json::from_str(&r.current_linked_won_values_json)
                        .map_err(|_| ConnectError::unavailable("SALES_CAMPAIGN_MONEY_INVALID"))?;
                let current_linked_won_values = values
                    .into_iter()
                    .map(|value| {
                        Ok(core_v2::ExactMoney {
                            currency_code: value.currency_code,
                            minor_units: value.minor_units.parse().map_err(|_| {
                                ConnectError::unavailable("SALES_CAMPAIGN_MONEY_INVALID")
                            })?,
                            ..Default::default()
                        })
                    })
                    .collect::<Outcome<Vec<_>>>()?;
                Ok(wire::CampaignCohortSummary {
                    cohort: cohort.into(),
                    accounts: r.accounts,
                    registered_accounts: r.registered_accounts,
                    attended_accounts: r.attended_accounts,
                    enrolled_accounts: r.enrolled_accounts,
                    task_prepared_accounts: r.task_prepared_accounts,
                    linked_won_accounts: r.linked_won_accounts,
                    current_linked_won_deals: r.current_linked_won_deals,
                    current_linked_won_unknown_amount_deals: r
                        .current_linked_won_unknown_amount_deals,
                    current_linked_won_values,
                    ..Default::default()
                })
            })
            .collect::<Outcome<Vec<_>>>()?;
        RpcResponse::ok(wire::GetCampaignCohortSummaryResponse {
            cohorts,
            campaign_version: input.campaign_version,
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_campaign_deal_attribution(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCampaignDealAttributionRequest>,
    ) -> ServiceResult<wire::GetCampaignDealAttributionResponse> {
        let input = req.to_owned_message();
        let value = owner::deal_attribution(
            &self.db()?,
            &self.actor.tenant,
            &input.campaign_id,
            &input.won_fact_id,
        )
        .await?;
        RpcResponse::ok(wire::GetCampaignDealAttributionResponse {
            won: Some(lineage_projection(value.won)?).into(),
            first_observed_touch: value.first.map(lineage_projection).transpose()?.into(),
            last_observed_touch: value.last.map(lineage_projection).transpose()?.into(),
            observed_touch_count: value.count,
            ..Default::default()
        })
    }
    #[worker::send]
    async fn record_campaign_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCampaignEventRequest>,
    ) -> ServiceResult<wire::RecordCampaignEventResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let kind = if input.kind == wire::CampaignEventKind::CAMPAIGN_EVENT_KIND_REGISTERED {
            owner::EventKind::Registered
        } else if input.kind == wire::CampaignEventKind::CAMPAIGN_EVENT_KIND_ATTENDED {
            owner::EventKind::Attended
        } else {
            return Err(invalid());
        };
        let saved = owner::record_event(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
            },
            owner::EventInput {
                campaign_id: input.campaign_id,
                event_id: input.event_id,
                party_id: input.party_id,
                account_id: input.account_id,
                kind,
                source_system: input.source_system,
                source_record_id: input.source_record_id,
                occurred_at: input.occurred_at_unix_nanos,
                buying_group_relationship: input.buying_group_relationship.as_option().map(edition),
            },
        )
        .await?;
        RpcResponse::ok(wire::RecordCampaignEventResponse {
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: 1,
                replayed: saved.request_id != self.request_id,
                original_request_id: Some(saved.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_campaign_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCampaignEventRequest>,
    ) -> ServiceResult<wire::GetCampaignEventResponse> {
        let input = req.to_owned_message();
        let v = owner::get_event(
            &self.db()?,
            &self.actor.tenant,
            &input.source_system,
            &input.source_record_id,
        )
        .await?;
        let evidence = input
            .receipt_idempotency_key
            .as_deref()
            .filter(|key| v.confirms(key))
            .map(|_| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: 1,
                original_request_id: v.request_id.clone(),
                ..Default::default()
            });
        RpcResponse::ok(wire::GetCampaignEventResponse {
            fact: Some(event_projection(v)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_campaign_lineage(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCampaignLineageRequest>,
    ) -> ServiceResult<wire::ListCampaignLineageResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        use buffa::EnumValue::Known;
        use wire::{CampaignCohort as C, CampaignLineageKind as K};
        let cohort = match input.cohort {
            None => None,
            Some(Known(C::CAMPAIGN_COHORT_CONTROL)) => Some("control"),
            Some(Known(C::CAMPAIGN_COHORT_TREATMENT)) => Some("treatment"),
            Some(Known(C::CAMPAIGN_COHORT_SUPPRESSED)) => Some("suppressed"),
            _ => return Err(invalid()),
        };
        let kind = match input.kind {
            None => None,
            Some(Known(K::CAMPAIGN_LINEAGE_KIND_REGISTERED)) => Some("registered"),
            Some(Known(K::CAMPAIGN_LINEAGE_KIND_ATTENDED)) => Some("attended"),
            Some(Known(K::CAMPAIGN_LINEAGE_KIND_ENROLLED)) => Some("enrolled"),
            Some(Known(K::CAMPAIGN_LINEAGE_KIND_TASK_PREPARED)) => Some("task_prepared"),
            Some(Known(K::CAMPAIGN_LINEAGE_KIND_DEAL_WON)) => Some("deal_won"),
            _ => return Err(invalid()),
        };
        let current_won = match input.current_won.as_option() {
            None => None,
            Some(filter) => match (filter.currency_code.as_deref(), filter.unknown_amount_only) {
                (Some(_), true) => return Err(invalid()),
                (Some(currency), false) => Some(owner::CurrentWonFilter::Currency(currency)),
                (None, true) => Some(owner::CurrentWonFilter::UnknownAmount),
                (None, false) => Some(owner::CurrentWonFilter::All),
            },
        };
        let (v, next) = owner::lineage(
            &self.db()?,
            &self.actor.tenant,
            owner::LineageScope {
                campaign: &input.campaign_id,
                party: input.party_id.as_deref(),
                version: input.campaign_version,
                cohort,
                kind,
                current_won,
            },
            cursor,
            size,
        )
        .await?;
        let facts = v
            .into_iter()
            .map(lineage_projection)
            .collect::<Outcome<Vec<_>>>()?;
        RpcResponse::ok(wire::ListCampaignLineageResponse {
            facts,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_campaign_cost(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCampaignCostRequest>,
    ) -> ServiceResult<wire::RecordCampaignCostResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let amount = input.amount.as_option().ok_or_else(invalid)?;
        let saved = owner::record_cost(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
            },
            owner::CostInput {
                campaign_id: input.campaign_id,
                source_system: input.source_system,
                source_record_id: input.source_record_id,
                amount: Budget {
                    currency: amount.currency_code.clone(),
                    minor_units: amount.minor_units,
                },
                observed_at: input.observed_at_unix_nanos,
                expected,
                correction_reason: input.correction_reason,
            },
        )
        .await?;
        RpcResponse::ok(wire::RecordCampaignCostResponse {
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: saved.revision()?,
                replayed: saved.request_id != self.request_id,
                original_request_id: Some(saved.request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_campaign_cost(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCampaignCostRequest>,
    ) -> ServiceResult<wire::GetCampaignCostResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let v = owner::get_cost(
            &db,
            &self.actor.tenant,
            &input.source_system,
            &input.source_record_id,
            input.revision,
        )
        .await?;
        let evidence = if let Some(key) = input.receipt_idempotency_key.as_deref() {
            owner::cost_receipt(&db, &self.actor.tenant, key)
                .await?
                .filter(|r| {
                    r.source_system == input.source_system
                        && r.source_record_id == input.source_record_id
                })
                .map(|r| {
                    Ok::<_, ConnectError>(core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: r.revision()?,
                        original_request_id: r.request_id,
                        ..Default::default()
                    })
                })
                .transpose()?
        } else {
            None
        };
        RpcResponse::ok(wire::GetCampaignCostResponse {
            fact: Some(cost_projection(v)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_campaign_costs(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCampaignCostsRequest>,
    ) -> ServiceResult<wire::ListCampaignCostsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        let (v, next) = owner::list_costs(
            &self.db()?,
            &self.actor.tenant,
            owner::CostScope {
                campaign: &input.campaign_id,
                include_descendants: input.include_descendants,
                currency: input.currency_code.as_deref(),
            },
            cursor,
            size,
        )
        .await?;
        let facts = v
            .into_iter()
            .map(cost_projection)
            .collect::<Outcome<Vec<_>>>()?;
        RpcResponse::ok(wire::ListCampaignCostsResponse {
            facts,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_campaign_hierarchy_totals(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCampaignHierarchyTotalsRequest>,
    ) -> ServiceResult<wire::GetCampaignHierarchyTotalsResponse> {
        let input = req.to_owned_message();
        let rows = owner::totals(&self.db()?, &self.actor.tenant, &input.campaign_id).await?;
        let campaign_count = rows.first().map_or(0, |r| r.campaign_count);
        let totals = rows
            .into_iter()
            .map(|r| {
                Ok(wire::CampaignCurrencyTotal {
                    currency_code: r.currency_code,
                    planned_minor_units: r.planned_minor_units.parse().map_err(|_| invalid())?,
                    observed_minor_units: r
                        .observed_minor_units
                        .map(|v| v.parse().map_err(|_| invalid()))
                        .transpose()?,
                    campaigns_with_budget: r.campaigns_with_budget,
                    campaigns_with_observation: r.campaigns_with_observation,
                    ..Default::default()
                })
            })
            .collect::<Outcome<Vec<_>>>()?;
        RpcResponse::ok(wire::GetCampaignHierarchyTotalsResponse {
            totals,
            campaign_count,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_marketing_campaign(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishMarketingCampaignRequest>,
    ) -> ServiceResult<wire::PublishMarketingCampaignResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let d = definition(input.definition.as_option().cloned().ok_or_else(invalid)?)?;
        let saved = owner::publish(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
            },
            expected,
            d,
        )
        .await?;
        RpcResponse::ok(wire::PublishMarketingCampaignResponse {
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
    async fn get_marketing_campaign(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetMarketingCampaignRequest>,
    ) -> ServiceResult<wire::GetMarketingCampaignResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let v = owner::get(&db, &self.actor.tenant, &input.campaign_id, input.version)
            .await?
            .ok_or_else(|| ConnectError::not_found("SALES_CAMPAIGN_NOT_FOUND"))?;
        let mut evidence = None;
        if let Some(key) = input.receipt_idempotency_key
            && let Some(s) = owner::receipt(&db, &self.actor.tenant, &key).await?
            && s.campaign_id == input.campaign_id
        {
            evidence = Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: s.resource_version()?,
                original_request_id: s.request_id,
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::GetMarketingCampaignResponse {
            campaign: Some(projection(v)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_marketing_campaigns(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListMarketingCampaignsRequest>,
    ) -> ServiceResult<wire::ListMarketingCampaignsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        let (v, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            input.campaign_id.as_deref(),
            cursor,
            size,
        )
        .await?;
        RpcResponse::ok(wire::ListMarketingCampaignsResponse {
            campaigns: v.into_iter().map(projection).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
