//! Generated Connect trait for the existing SalesV2Service Rust domain owner.
//! Access, tenant, and the single native router are defined by the parent.
use super::*;
use crate::diagnostics;

fn metric_field_domain(
    field: &buffa::EnumValue<sale_wire::SalesReportMetricField>,
) -> std::result::Result<crm_sales::ReportMetricField, ConnectError> {
    use crm_sales::ReportMetricField as D;
    use sale_wire::SalesReportMetricField as W;
    match field {
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_TARGET) => Ok(D::Target),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_NET) => Ok(D::Net),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_REMAINING) => Ok(D::Remaining),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_ATTAINMENT) => Ok(D::Attainment),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_WON_COUNT) => Ok(D::WonCount),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_LOST_COUNT) => Ok(D::LostCount),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_OPEN_FORECAST) => Ok(D::OpenForecast),
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_WEIGHTED_FORECAST) => {
            Ok(D::WeightedForecast)
        }
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_WEIGHTED_COVERAGE) => {
            Ok(D::WeightedCoverage)
        }
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_UNKNOWN_HISTORY_COUNT) => {
            Ok(D::UnknownHistoryCount)
        }
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_OTHER_CURRENCY_COUNT) => {
            Ok(D::OtherCurrencyCount)
        }
        buffa::EnumValue::Known(W::SALES_REPORT_METRIC_FIELD_RECIPIENT_COUNT) => {
            Ok(D::RecipientCount)
        }
        _ => Err(ConnectError::invalid_argument(
            "SALES_REPORT_METRIC_FIELD_INVALID",
        )),
    }
}

fn metric_field_wire(field: crm_sales::ReportMetricField) -> sale_wire::SalesReportMetricField {
    use crm_sales::ReportMetricField as D;
    use sale_wire::SalesReportMetricField as W;
    match field {
        D::Target => W::SALES_REPORT_METRIC_FIELD_TARGET,
        D::Net => W::SALES_REPORT_METRIC_FIELD_NET,
        D::Remaining => W::SALES_REPORT_METRIC_FIELD_REMAINING,
        D::Attainment => W::SALES_REPORT_METRIC_FIELD_ATTAINMENT,
        D::WonCount => W::SALES_REPORT_METRIC_FIELD_WON_COUNT,
        D::LostCount => W::SALES_REPORT_METRIC_FIELD_LOST_COUNT,
        D::OpenForecast => W::SALES_REPORT_METRIC_FIELD_OPEN_FORECAST,
        D::WeightedForecast => W::SALES_REPORT_METRIC_FIELD_WEIGHTED_FORECAST,
        D::WeightedCoverage => W::SALES_REPORT_METRIC_FIELD_WEIGHTED_COVERAGE,
        D::UnknownHistoryCount => W::SALES_REPORT_METRIC_FIELD_UNKNOWN_HISTORY_COUNT,
        D::OtherCurrencyCount => W::SALES_REPORT_METRIC_FIELD_OTHER_CURRENCY_COUNT,
        D::RecipientCount => W::SALES_REPORT_METRIC_FIELD_RECIPIENT_COUNT,
    }
}

fn metric_projection(
    report: &crm_sales::PerformanceReport,
    admin: bool,
) -> Vec<sale_wire::SalesReportMetric> {
    use crm_sales::ReportMetricUnit as D;
    use sale_wire::SalesReportMetricUnit as W;
    report
        .metric_projection(admin)
        .into_iter()
        .map(|(field, exact_value)| {
            let unit = field.unit();
            sale_wire::SalesReportMetric {
                field: metric_field_wire(field).into(),
                unit: match unit {
                    D::Money => W::SALES_REPORT_METRIC_UNIT_MINOR_UNITS,
                    D::WeightedMoney => W::SALES_REPORT_METRIC_UNIT_WEIGHTED_MINOR_UNITS,
                    D::BasisPoints => W::SALES_REPORT_METRIC_UNIT_BASIS_POINTS,
                    D::Count => W::SALES_REPORT_METRIC_UNIT_COUNT,
                }
                .into(),
                exact_value,
                currency_code: matches!(unit, D::Money | D::WeightedMoney)
                    .then(|| report.quota.currency_code.clone()),
                ..Default::default()
            }
        })
        .collect()
}

fn delivery_wire(
    row: crate::sales_report_delivery::Delivery,
) -> std::result::Result<sale_wire::SalesReportDelivery, ConnectError> {
    let invalid = |_| ConnectError::internal("SALES_REPORT_DELIVERY_STATE_INVALID");
    use sale_wire::SalesReportDeliveryOutcome as Outcome;
    let outcome = match row.outcome.as_str() {
        "pending" => Outcome::SALES_REPORT_DELIVERY_OUTCOME_PENDING,
        "released" => Outcome::SALES_REPORT_DELIVERY_OUTCOME_RELEASED,
        "excluded" => Outcome::SALES_REPORT_DELIVERY_OUTCOME_EXCLUDED,
        _ => {
            return Err(ConnectError::internal(
                "SALES_REPORT_DELIVERY_STATE_INVALID",
            ));
        }
    };
    use sale_wire::SalesReportDeliveryExclusionReason as Reason;
    let exclusion_reason = match (row.outcome.as_str(), row.exclusion_reason.as_str()) {
        ("pending" | "released", "none") => {
            Reason::SALES_REPORT_DELIVERY_EXCLUSION_REASON_UNSPECIFIED
        }
        ("excluded", "revoked") => Reason::SALES_REPORT_DELIVERY_EXCLUSION_REASON_REVOKED,
        ("excluded", "membership_inactive") => {
            Reason::SALES_REPORT_DELIVERY_EXCLUSION_REASON_MEMBERSHIP_INACTIVE
        }
        ("excluded", "membership_changed") => {
            Reason::SALES_REPORT_DELIVERY_EXCLUSION_REASON_MEMBERSHIP_CHANGED
        }
        ("excluded", "report_scope") => Reason::SALES_REPORT_DELIVERY_EXCLUSION_REASON_REPORT_SCOPE,
        _ => {
            return Err(ConnectError::internal(
                "SALES_REPORT_DELIVERY_STATE_INVALID",
            ));
        }
    };
    Ok(sale_wire::SalesReportDelivery {
        delivery_id: row.id,
        report_id: row.report_id,
        recipient_email: row.recipient_email,
        recipient_member_version: row.member_version.parse().map_err(invalid)?,
        due_at_unix_nanos: row.due_at.parse().map_err(invalid)?,
        outcome: outcome.into(),
        exclusion_reason: exclusion_reason.into(),
        processed_at_unix_nanos: row
            .processed_at
            .map(|value| value.parse())
            .transpose()
            .map_err(invalid)?,
        original_request_id: row.request_id,
        ..Default::default()
    })
}

#[derive(serde::Deserialize)]
struct GroupRow {
    #[serde(default)]
    bucket: usize,
    action: String,
    outcome: Option<String>,
    currency: Option<String>,
    dimension_id: Option<String>,
    fact_known: i64,
    amount_present: i64,
    count: String,
    invalid_amount: i64,
    limb0: String,
    limb1: String,
    limb2: String,
    limb3: String,
    limb4: String,
}

fn commercial_group_sql(candidates: &str, filter: &str, by_period: bool) -> String {
    let limbs = (0..5)
        .map(|i| {
            format!(
                "CAST(SUM(CAST(substr('000000000000000000000000000000000000000000000'||COALESCE(minor_units,'0'),-{},9) AS INTEGER)) AS TEXT) limb{i}",
                (i + 1) * 9
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let bucket = if by_period { "bucket," } else { "" };
    format!(
        "{candidates} SELECT {bucket}action,outcome,currency,dimension_id,commercial_close_fact IS NOT NULL fact_known,\
             minor_units IS NOT NULL amount_present,CAST(COUNT(*) AS TEXT) count,\
             MAX(CASE WHEN minor_units IS NULL THEN 0 WHEN typeof(minor_units)<>'text' \
             OR length(minor_units) NOT BETWEEN 1 AND 39 OR minor_units GLOB '*[^0-9]*' \
             OR (length(minor_units)>1 AND substr(minor_units,1,1)='0') \
             OR (length(minor_units)=39 AND minor_units>'170141183460469231731687303715884105727') \
             THEN 1 ELSE 0 END) invalid_amount,{limbs} FROM candidates{filter} \
         GROUP BY {bucket}action,outcome,currency,dimension_id,fact_known,amount_present"
    )
}

impl GroupRow {
    fn fact(
        &self,
        in_scope: bool,
    ) -> std::result::Result<crm_sales::QuotaFactGroup<'_>, ConnectError> {
        let invalid = || ConnectError::internal("SALES_COMMERCIAL_EVENT_INVALID");
        if self.invalid_amount != 0 || (self.amount_present == 1 && self.currency.is_none()) {
            return Err(invalid());
        }
        let outcome = match (self.fact_known, self.outcome.as_deref()) {
            (0, None) => None,
            (1, Some("won")) => Some(crm_sales::DealStatus::Won),
            (1, Some("lost")) => Some(crm_sales::DealStatus::Lost),
            _ => return Err(invalid()),
        };
        let booked = if in_scope
            && self.amount_present == 1
            && outcome == Some(crm_sales::DealStatus::Won)
        {
            Some(
                crm_sales::quota_sum_limbs([
                    &self.limb4,
                    &self.limb3,
                    &self.limb2,
                    &self.limb1,
                    &self.limb0,
                ])
                .map_err(|_| ConnectError::internal("SALES_QUOTA_TOTAL_OVERFLOW"))?,
            )
        } else {
            None
        };
        Ok(crm_sales::QuotaFactGroup {
            outcome,
            dimension: self.dimension_id.as_deref(),
            currency: self.currency.as_deref(),
            reversal: self.action == "reopened",
            booked_minor_units: booked,
            count: self.count.parse().map_err(|_| invalid())?,
        })
    }
}

mod partner_grants;
mod partner_performance;
mod partner_programs;
mod partner_registration;

mod business_report;
mod business_report_definition;
mod sales_export;
mod sales_history;

impl SalesV2Service {
    fn stage_timing_wire(timing: sales_deals::DealTiming) -> sale_wire::DealStageTiming {
        sale_wire::DealStageTiming {
            catalog_version: timing.catalog_version,
            target_duration_seconds: timing.target_duration_seconds,
            sla_duration_seconds: timing.sla_duration_seconds,
            entered_at: timing
                .entered_at
                .map(ContactPointV2Service::timestamp)
                .into(),
            evaluated_at: Some(ContactPointV2Service::timestamp(timing.evaluated_at)).into(),
            elapsed_seconds: timing.value.elapsed_seconds,
            target_due_at: timing
                .value
                .target_due_at
                .map(ContactPointV2Service::timestamp)
                .into(),
            sla_due_at: timing
                .value
                .sla_due_at
                .map(ContactPointV2Service::timestamp)
                .into(),
            target_exceeded: timing.value.target_exceeded,
            sla_breached: timing.value.sla_breached,
            recommendation: match timing.value.recommendation() {
                Some(crm_sales::StageRecommendation::ReviewTargetDelay) => {
                    sale_wire::DealStageRecommendation::DEAL_STAGE_RECOMMENDATION_REVIEW_TARGET_DELAY
                }
                Some(crm_sales::StageRecommendation::ReviewSlaBreach) => {
                    sale_wire::DealStageRecommendation::DEAL_STAGE_RECOMMENDATION_REVIEW_SLA_BREACH
                }
                None => sale_wire::DealStageRecommendation::DEAL_STAGE_RECOMMENDATION_UNSPECIFIED,
            }
            .into(),
            ..Default::default()
        }
    }

    async fn write_forecast(
        &self,
        quota: &str,
        key: &str,
        expected: Option<i64>,
        command: crate::sales_forecast::Command,
        operation: &'static str,
    ) -> std::result::Result<
        (sale_wire::SalesForecastRevision, core_v2::MutationReceipt),
        ConnectError,
    > {
        let db = self.d1()?;
        let saved = crate::sales_forecast::mutate(
            &crate::sales_forecast::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                admin: self.admin,
                request_id: &self.request_id,
                key,
            },
            quota,
            expected,
            command,
        )
        .await
        .map_err(|error| diagnostics::mutation_error(operation, &self.request_id, error))?;
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            Some(&saved.original_request_id),
            saved.revision.version,
            saved.replayed,
            None,
        );
        Ok((Self::forecast_revision_wire(saved.revision)?, receipt))
    }

    fn forecast_revision_wire(
        value: crm_sales::ForecastRevision,
    ) -> std::result::Result<sale_wire::SalesForecastRevision, ConnectError> {
        use crm_sales::ForecastDecision as D;
        use sale_wire::SalesForecastDecision as W;
        let invalid = || ConnectError::internal("SALES_FORECAST_REVISION_INVALID");
        Ok(sale_wire::SalesForecastRevision {
            version: value.version,
            submission_version: value.submission_version,
            source: Some(Self::report_wire(value.source)?).into(),
            scenarios: value
                .scenarios
                .into_iter()
                .map(|s| sale_wire::SalesForecastScenario {
                    adjustment: Some(sale_wire::SalesForecastAdjustment {
                        name: s.adjustment.name,
                        adjustment_minor_units: s.adjustment.adjustment_minor_units,
                        reason: s.adjustment.reason,
                        ..Default::default()
                    })
                    .into(),
                    total_minor_units_times_basis_points: s.total_minor_units_times_basis_points,
                    ..Default::default()
                })
                .collect(),
            status: match value.status {
                D::Submitted => W::SALES_FORECAST_DECISION_SUBMITTED,
                D::InReview => W::SALES_FORECAST_DECISION_IN_REVIEW,
                D::Approved => W::SALES_FORECAST_DECISION_APPROVED,
                D::Rejected => W::SALES_FORECAST_DECISION_REJECTED,
                D::Superseded => W::SALES_FORECAST_DECISION_SUPERSEDED,
            }
            .into(),
            submitted_by: value.submitted_by,
            submitted_at_unix_nanos: value.submitted_at.parse().map_err(|_| invalid())?,
            reviewer: value.reviewer,
            actor: value.actor,
            changed_at_unix_nanos: value.changed_at.parse().map_err(|_| invalid())?,
            decision_reason: value.decision_reason,
            ..Default::default()
        })
    }

    async fn capability_member_version(
        &self,
        db: &worker::D1Database,
        deals: &[crm_sales::Deal],
    ) -> std::result::Result<Option<i64>, ConnectError> {
        if self.admin
            || !deals
                .iter()
                .any(|deal| deal.opportunity_participant(&self.actor).is_some())
        {
            return Ok(None);
        }
        crate::access_members::member_version(db, &self.tenant, &self.actor)
            .await
            .map_err(|_| ConnectError::internal("SALES_DELEGATION_READ_FAILED"))
    }

    fn deal_capabilities(
        &self,
        deal: &crm_sales::Deal,
        version: Option<i64>,
    ) -> sale_wire::DealCapabilities {
        let grant = sales_deals::participant_at_version(deal, &self.actor, version);
        let open = deal.status() == DomainDealStatus::Open;
        let permits = |permission| self.admin || grant.is_some_and(|g| g.role.permits(permission));
        sale_wire::DealCapabilities {
            edit: open && permits(crm_sales::OpportunityPermission::Edit),
            edit_commercial: open && permits(crm_sales::OpportunityPermission::Commercial),
            advance: open && permits(crm_sales::OpportunityPermission::Advance),
            assign_owner: open && self.admin,
            close: open && permits(crm_sales::OpportunityPermission::Close),
            reopen: !open && self.admin,
            manage_opportunity_team: self.admin,
            manage_close_credit: open && self.admin,
            ..Default::default()
        }
    }

    async fn capability_page(
        &self,
        db: &worker::D1Database,
        deals: &[crm_sales::Deal],
    ) -> std::result::Result<Vec<sale_wire::DealCapabilityProjection>, ConnectError> {
        let version = self.capability_member_version(db, deals).await?;
        Ok(deals
            .iter()
            .map(|deal| sale_wire::DealCapabilityProjection {
                deal_id: deal.deal_id().as_str().to_owned(),
                capabilities: Some(self.deal_capabilities(deal, version)).into(),
                ..Default::default()
            })
            .collect())
    }

    async fn account_page_names(
        &self,
        db: &worker::D1Database,
        deals: &[sale_wire::Deal],
    ) -> std::result::Result<Vec<(String, String)>, ConnectError> {
        let ids: Vec<_> = deals.iter().map(|deal| deal.account_id.as_str()).collect();
        accounts::page_names(db, &self.tenant, &ids)
            .await
            .map_err(|_| ConnectError::internal("Sales Account page names read failed"))
    }

    async fn read_scorecard(
        &self,
        input: sale_wire::GetSalesScorecardRequest,
    ) -> std::result::Result<sale_wire::GetSalesScorecardResponse, ConnectError> {
        use crm_sales::{QuotaCadence, QuotaDate, Scorecard, ScorecardAxis};
        use sale_wire::SalesScorecardAxis as Axis;
        use wasm_bindgen::JsValue;
        let (axis, dimension) = match input.axis {
            v if v == Axis::SALES_SCORECARD_AXIS_ORGANIZATION => {
                (ScorecardAxis::Organization, "NULL")
            }
            v if v == Axis::SALES_SCORECARD_AXIS_ACTOR => (
                ScorecardAxis::Actor,
                "json_extract(e.commercial_close_fact,'$.credited_actor')",
            ),
            v if v == Axis::SALES_SCORECARD_AXIS_TEAM => (
                ScorecardAxis::Team,
                "json_extract(e.commercial_close_fact,'$.credited_team.id')",
            ),
            v if v == Axis::SALES_SCORECARD_AXIS_TERRITORY => (
                ScorecardAxis::Territory,
                "json_extract(e.commercial_close_fact,'$.credited_territory.id')",
            ),
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_SCORECARD_AXIS_INVALID",
                ));
            }
        };
        let (cadence, cadence_key) = match input.cadence {
            v if v == sale_wire::SalesQuotaCadence::SALES_QUOTA_CADENCE_MONTHLY => {
                (QuotaCadence::Monthly, "monthly")
            }
            v if v == sale_wire::SalesQuotaCadence::SALES_QUOTA_CADENCE_QUARTERLY => {
                (QuotaCadence::Quarterly, "quarterly")
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_SCORECARD_CADENCE_INVALID",
                ));
            }
        };
        let date = input
            .first_date
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("SALES_SCORECARD_DATE_REQUIRED"))?;
        let invalid_date = || ConnectError::invalid_argument("SALES_SCORECARD_DATE_INVALID");
        let mut card = Scorecard::new(
            axis,
            input.currency_code.clone(),
            input.pipeline_id.clone(),
            QuotaDate {
                year: date.year,
                month: u8::try_from(date.month).map_err(|_| invalid_date())?,
                day: u8::try_from(date.day).map_err(|_| invalid_date())?,
            },
            input.time_zone.clone(),
            cadence,
            input.period_count as usize,
        )
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
        if let Some(detail) = input.detail.as_option() {
            return self
                .scorecard_detail(&card, &input, detail, dimension)
                .await;
        }
        let failure = || ConnectError::internal("SALES_SCORECARD_READ_FAILED");
        let capacity = || ConnectError::resource_exhausted("SALES_SCORECARD_CAPACITY");
        let domain_failure = |e: crm_module_sdk::SdkError| {
            if e.code == "SALES_SCORECARD_CAPACITY" {
                capacity()
            } else {
                ConnectError::internal(e.code)
            }
        };
        let db = self.d1()?;
        let as_of = crate::now_nanos();
        let ranges = card
            .buckets()
            .iter()
            .map(|b| {
                [
                    &b.period.start_unix_nanos,
                    &b.period.end_exclusive_unix_nanos,
                ]
            })
            .collect::<Vec<_>>();
        let ranges = serde_json::to_string(&ranges).map_err(|_| failure())?;
        let pipeline = input
            .pipeline_id
            .as_deref()
            .map_or(JsValue::NULL, JsValue::from_str);
        // D1 executes this read batch transactionally. Calendar instants come
        // from the original Sales owner, never from SQL date calculations.
        let candidates = format!(
            "WITH periods AS (SELECT CAST(key AS INTEGER) bucket,CAST(json_extract(value,'$[0]') AS INTEGER) lo,CAST(json_extract(value,'$[1]') AS INTEGER) hi FROM json_each(?1)), candidates AS (SELECT p.bucket,e.action,e.commercial_close_fact,\
             json_extract(e.commercial_close_fact,'$.outcome') outcome,\
             json_extract(e.commercial_close_fact,'$.amount.currency_code') currency,\
             json_extract(e.commercial_close_fact,'$.amount.minor_units') minor_units,{dimension} dimension_id \
             FROM periods p JOIN crm_sales_deal_events e ON e.occurred_at_unix_nanos>=p.lo AND e.occurred_at_unix_nanos<p.hi \
             JOIN crm_sales_commercial_event_order o ON o.tenant=e.tenant AND o.deal_id=e.deal_id AND o.deal_version=e.deal_version \
             WHERE e.tenant=?2 AND e.action IN ('closed','reopened') AND e.occurred_at_unix_nanos<=CAST(?3 AS INTEGER) AND (?4 IS NULL OR e.pipeline_id=?4))"
        );
        let aggregate = format!(
            "{} LIMIT 8193",
            commercial_group_sql(
                &candidates,
                " WHERE (currency IS NULL OR currency=?5)",
                true
            )
        );
        let quota_sql = "SELECT state FROM crm_sales_quota_records WHERE tenant=?1 AND json_extract(state,'$.published')=1 AND json_extract(state,'$.currency_code')=?2 AND json_extract(state,'$.pipeline_id') IS ?3 AND json_extract(state,'$.period.time_zone')=?4 AND CAST(json_extract(state,'$.period.start_unix_nanos') AS INTEGER)>=CAST(?5 AS INTEGER) AND CAST(json_extract(state,'$.period.start_unix_nanos') AS INTEGER)<CAST(?6 AS INTEGER) AND json_extract(state,'$.period.cadence')=?7 LIMIT 2049";
        let first = card.buckets().first().ok_or_else(failure)?;
        let last = card.buckets().last().ok_or_else(failure)?;
        let statements = vec![
            crate::bind(
                &db,
                "SELECT CAST(COALESCE(MAX(sequence),0) AS TEXT) sequence FROM crm_sales_commercial_event_order WHERE tenant=?",
                &[JsValue::from_str(&self.tenant)],
            )
            .map_err(|_| failure())?,
            crate::bind(
                &db,
                &aggregate,
                &[
                    JsValue::from_str(&ranges),
                    JsValue::from_str(&self.tenant),
                    JsValue::from_str(&as_of.to_string()),
                    pipeline.clone(),
                    JsValue::from_str(&input.currency_code),
                ],
            )
            .map_err(|_| failure())?,
            crate::bind(
                &db,
                quota_sql,
                &[
                    JsValue::from_str(&self.tenant),
                    JsValue::from_str(&input.currency_code),
                    pipeline,
                    JsValue::from_str(&input.time_zone),
                    JsValue::from_str(&first.period.start_unix_nanos),
                    JsValue::from_str(&last.period.end_exclusive_unix_nanos),
                    JsValue::from_str(cadence_key),
                ],
            )
            .map_err(|_| failure())?,
        ];
        let results = db.batch(statements).await.map_err(|_| failure())?;
        if results.len() != 3 || !results.iter().all(worker::d1::D1Result::success) {
            return Err(failure());
        }
        #[derive(serde::Deserialize)]
        struct Watermark {
            sequence: String,
        }
        #[derive(serde::Deserialize)]
        struct QuotaRow {
            state: String,
        }
        let event_sequence = results[0]
            .results::<Watermark>()
            .map_err(|_| failure())?
            .first()
            .ok_or_else(failure)?
            .sequence
            .parse::<i64>()
            .map_err(|_| failure())?;
        let groups = results[1].results::<GroupRow>().map_err(|_| failure())?;
        let quotas = results[2].results::<QuotaRow>().map_err(|_| failure())?;
        if groups.len() > 8192 || quotas.len() > crm_sales::MAX_SCORECARD_CELLS {
            return Err(capacity());
        }
        for row in groups {
            card.observe_group(row.bucket, row.fact(true)?)
                .map_err(domain_failure)?;
        }
        for row in quotas {
            let quota = crm_sales::SalesQuota::decode(&row.state).map_err(domain_failure)?;
            card.attach_quota(quota).map_err(domain_failure)?;
        }
        // Current catalogs only add zero-activity rows. They never determine
        // the credited owner of a historical event.
        let limit = crm_sales::MAX_SCORECARD_CELLS / card.buckets().len();
        let active_ids = match axis {
            ScorecardAxis::Organization => Vec::new(),
            ScorecardAxis::Actor => {
                let (members, next) = access_members::list(&db, &self.tenant, "", limit, false)
                    .await
                    .map_err(|_| failure())?;
                if next.is_some() {
                    return Err(capacity());
                }
                members
                    .into_iter()
                    .filter(|m| !m.email.starts_with("service:"))
                    .map(|m| m.email)
                    .collect()
            }
            ScorecardAxis::Team => {
                let (teams, next) = access_teams::list(&db, &self.tenant, "", limit, false)
                    .await
                    .map_err(|_| failure())?;
                if next.is_some() {
                    return Err(capacity());
                }
                teams.into_iter().map(|t| t.team.team_id).collect()
            }
            ScorecardAxis::Territory => {
                let (territories, next) = sales_territories::list(
                    &db,
                    &self.tenant,
                    sales_territories::Kind::Territory,
                    sales_territories::Filter {
                        after: "",
                        limit,
                        include_archived: false,
                        territory_id: None,
                        primary_owner: None,
                    },
                )
                .await
                .map_err(|_| failure())?;
                if next.is_some() {
                    return Err(capacity());
                }
                territories.into_iter().map(|t| t.id().to_owned()).collect()
            }
        };
        card.complete_dimensions(active_ids)
            .map_err(domain_failure)?;
        let cell_wire = |cell: crm_sales::ScorecardCell|
         -> std::result::Result<sale_wire::SalesScorecardCell, ConnectError> {
            let progress = cell.target_progress().map_err(domain_failure)?;
            let win_rate = cell.win_rate_basis_points();
            let a = cell.actual;
            let net = a.net().map_err(domain_failure)?;
            Ok(sale_wire::SalesScorecardCell {
                gross_minor_units: a.gross.to_string(),
                reversal_minor_units: a.reversals.to_string(),
                net_minor_units: net.to_string(),
                won_count: a.won_count,
                lost_count: a.lost_count,
                reversal_count: a.reversal_count,
                missing_amount_count: a.missing_amount_count,
                unknown_history_count: a.unknown_history_count,
                unallocated_count: a.unallocated_count,
                win_rate_basis_points: win_rate,
                source_event_count: cell.source_event_count,
                quota: cell
                    .quota
                    .map(|q| Self::quota_wire(sales_territories::Record::Quota(q)))
                    .transpose()?
                    .into(),
                remaining_minor_units: progress.map(|(remaining, _)| remaining.to_string()),
                attainment_basis_points: progress.map(|(_, attainment)| attainment.to_string()),
                ..Default::default()
            })
        };
        let date_wire = |d: QuotaDate| core_v2::CalendarDate {
            year: d.year,
            month: u32::from(d.month),
            day: u32::from(d.day),
            ..Default::default()
        };
        let buckets = card
            .into_buckets()
            .into_iter()
            .map(|b| {
                let (start, end) = b.period.bounds().map_err(domain_failure)?;
                Ok(sale_wire::SalesScorecardBucket {
                    period: Some(sale_wire::SalesQuotaPeriod {
                        start_date: Some(date_wire(b.period.start_date)).into(),
                        end_date: Some(date_wire(b.period.end_date)).into(),
                        time_zone: b.period.time_zone,
                        cadence: input.cadence,
                        ..Default::default()
                    })
                    .into(),
                    start_unix_nanos: start,
                    end_exclusive_unix_nanos: end,
                    organization: Some(cell_wire(b.organization)?).into(),
                    dimensions: b
                        .dimensions
                        .into_iter()
                        .map(|(dimension_id, cell)| {
                            Ok(sale_wire::SalesScorecardDimension {
                                dimension_id,
                                cell: Some(cell_wire(cell)?).into(),
                                ..Default::default()
                            })
                        })
                        .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        Ok(sale_wire::GetSalesScorecardResponse {
            as_of_unix_nanos: as_of,
            event_sequence,
            currency_code: input.currency_code,
            axis: input.axis,
            buckets,
            ..Default::default()
        })
    }

    async fn read_performance_report(
        &self,
        input: sale_wire::GetSalesPerformanceReportRequest,
    ) -> std::result::Result<sale_wire::GetSalesPerformanceReportResponse, ConnectError> {
        let id = Self::id(&input.report_id)?;
        let size = Self::performance_page_size(input.page_size)?;
        if !input.forecast_after.is_empty() {
            Self::id(&input.forecast_after)?;
        }
        if let Some(after) = input.actual_after.as_option() {
            Self::id(&after.deal_id)?;
            if after.deal_version <= 0 {
                return Err(ConnectError::invalid_argument("SALES_QUOTA_CURSOR_INVALID"));
            }
        }
        let db = self.d1()?;
        let report =
            sales_performance::get_visible(&db, &self.tenant, &id, self.admin, &self.actor)
                .await
                .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_REPORT_READ_FAILED"))?
                .ok_or_else(|| ConnectError::not_found("SALES_PERFORMANCE_REPORT_NOT_FOUND"))?;
        let comparison = if let Some(baseline_id) = input.baseline_report_id.as_deref() {
            let baseline_id = Self::id(baseline_id)?;
            let baseline = sales_performance::get_visible(
                &db,
                &self.tenant,
                &baseline_id,
                self.admin,
                &self.actor,
            )
            .await
            .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_REPORT_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("SALES_PERFORMANCE_REPORT_NOT_FOUND"))?;
            let (status, delta) = report
                .compare(&baseline)
                .map_err(|e| ConnectError::internal(e.code))?;
            use crm_sales::ComparisonStatus as Domain;
            use sale_wire::SalesPerformanceComparisonStatus as Wire;
            let forecast_bridge = if status == Domain::Comparable {
                let (pairs, next_deal_id) = sales_performance::bridge_page(
                    &db,
                    &self.tenant,
                    &baseline,
                    &report,
                    &input.forecast_after,
                    size,
                )
                .await
                .map_err(|_| ConnectError::internal("SALES_FORECAST_BRIDGE_READ_FAILED"))?;
                let rows = pairs
                    .into_iter()
                    .map(|pair| {
                        let delta = crm_sales::forecast_bridge_delta(
                            pair.baseline.as_ref(),
                            pair.selected.as_ref(),
                            &report.quota.currency_code,
                        )
                        .map_err(|e| ConnectError::internal(e.code))?;
                        Ok(sale_wire::SalesForecastBridgeRow {
                            deal_id: pair.deal_id,
                            baseline: pair
                                .baseline
                                .map(Self::forecast_source_wire)
                                .transpose()?
                                .into(),
                            selected: pair
                                .selected
                                .map(Self::forecast_source_wire)
                                .transpose()?
                                .into(),
                            open_delta_minor_units: delta.open,
                            weighted_delta_minor_units_times_basis_points: delta.weighted,
                            amount_effect_minor_units_times_basis_points: delta.amount_effect,
                            probability_effect_minor_units_times_basis_points: delta
                                .probability_effect,
                            ..Default::default()
                        })
                    })
                    .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
                Some(sale_wire::SalesForecastBridgePage {
                    rows,
                    next_deal_id,
                    ..Default::default()
                })
            } else {
                None
            };
            Some(sale_wire::SalesPerformanceComparison {
                status: match status {
                    Domain::Comparable => Wire::SALES_PERFORMANCE_COMPARISON_STATUS_COMPARABLE,
                    Domain::DifferentSeries => {
                        Wire::SALES_PERFORMANCE_COMPARISON_STATUS_DIFFERENT_SERIES
                    }
                    Domain::DifferentFormula => {
                        Wire::SALES_PERFORMANCE_COMPARISON_STATUS_DIFFERENT_FORMULA
                    }
                }
                .into(),
                baseline: Some(self.visible_report_wire(baseline)?).into(),
                forecast_bridge: forecast_bridge.into(),
                delta: delta
                    .map(|d| sale_wire::SalesPerformanceDelta {
                        target_minor_units: d.target,
                        gross_minor_units: d.gross,
                        reversal_minor_units: d.reversals,
                        net_minor_units: d.net,
                        remaining_minor_units: d.remaining,
                        attainment_basis_points: d.attainment,
                        open_minor_units: d.open,
                        weighted_minor_units_times_basis_points: d.weighted,
                        open_coverage_basis_points: d.open_coverage,
                        weighted_coverage_basis_points: d.weighted_coverage,
                        won_count: d.won_count,
                        lost_count: d.lost_count,
                        reversal_count: d.reversal_count,
                        missing_amount_count: d.missing_amount_count,
                        unknown_history_count: d.unknown_history_count,
                        unallocated_count: d.unallocated_count,
                        ..Default::default()
                    })
                    .into(),
                ..Default::default()
            })
        } else {
            None
        };
        let revocations = if self.admin {
            sales_performance::recipient_revocations(&db, &self.tenant, &id, None)
                .await
                .map_err(|_| ConnectError::unavailable("SALES_REPORT_RECIPIENT_READ_FAILED"))?
        } else {
            Vec::new()
        };
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let revoked = if self.admin {
                    sales_performance::recipient_revocations(&db, &self.tenant, &id, Some(key))
                        .await
                        .map_err(|_| {
                            ConnectError::unavailable("SALES_REPORT_RECIPIENT_READ_FAILED")
                        })?
                        .into_iter()
                        .next()
                } else {
                    None
                };
                if let Some(row) = revoked {
                    Some(core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        original_request_id: row.request_id,
                        resource_version: 2,
                        ..Default::default()
                    })
                } else {
                    let row =
                        crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::PerformanceReport)
                            .await
                            .map_err(|_| {
                                ConnectError::unavailable("SALES_PERFORMANCE_RECEIPT_READ_FAILED")
                            })?;
                    crud_commit_evidence(row, &id, &self.request_id, |state| {
                        Ok((sales_performance::decode(state)?.report_id, 1))
                    })
                    .map_err(|_| {
                        ConnectError::unavailable("SALES_PERFORMANCE_RECEIPT_DECODE_FAILED")
                    })?
                }
            }
        };
        let count = sales_performance::membership_count(
            &db,
            &self.tenant,
            &report.quota,
            &report.captured_at,
            &report.event_sequence,
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_MEMBERSHIP_READ_FAILED"))?;
        let mut actual_history_available = false;
        let mut actual_facts = Vec::new();
        let mut actual_next = Default::default();
        // The stored totals are never replaced by a fresh calculation.
        // Missing history (e.g. governed retention) disables drilldown.
        if count == report.actual_candidate_count {
            let cutoff = report
                .captured_at
                .parse()
                .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_REPORT_INVALID"))?;
            let sequence = report
                .event_sequence
                .parse()
                .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_REPORT_INVALID"))?;
            if let Ok((live, totals)) = self
                .quota_performance(sale_wire::GetSalesQuotaPerformanceRequest {
                    quota_id: report.quota.quota_id.clone(),
                    quota_version: Some(report.quota.version),
                    as_of_unix_nanos: Some(cutoff),
                    event_sequence: Some(sequence),
                    after: input.actual_after,
                    page_size: size as u32,
                    ..Default::default()
                })
                .await
            {
                let after_count = sales_performance::membership_count(
                    &db,
                    &self.tenant,
                    &report.quota,
                    &report.captured_at,
                    &report.event_sequence,
                )
                .await
                .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_MEMBERSHIP_READ_FAILED"))?;
                if totals == report.actuals && after_count == count {
                    actual_history_available = true;
                    actual_facts = live.facts;
                    actual_next = live.next;
                }
            }
        }
        let (sources, next) = sales_performance::forecast_page(
            &db,
            &self.tenant,
            &report,
            &input.forecast_after,
            size,
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_FORECAST_READ_FAILED"))?;
        let metrics = metric_projection(&report, self.admin);
        Ok(sale_wire::GetSalesPerformanceReportResponse {
            metrics,
            report: Some(self.visible_report_wire(report)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            actual_history_available,
            actual_facts,
            actual_next,
            forecast_sources: sources
                .into_iter()
                .map(Self::forecast_source_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            forecast_next: next,
            comparison: comparison.into(),
            recipient_revocation: revocations
                .first()
                .map(|r| sale_wire::SalesReportRecipientRevocation {
                    report_id: r.report_id.clone(),
                    recipient_email: r.recipient_email.clone(),
                    reason: r.reason.clone(),
                    actor: r.actor.clone(),
                    original_request_id: r.request_id.clone(),
                    ..Default::default()
                })
                .into(),
            recipient_revocations: revocations
                .into_iter()
                .map(Self::recipient_revocation_wire)
                .collect(),
            ..Default::default()
        })
    }

    fn recipient_revocation_wire(
        value: sales_performance::RecipientRevocation,
    ) -> sale_wire::SalesReportRecipientRevocation {
        sale_wire::SalesReportRecipientRevocation {
            report_id: value.report_id,
            recipient_email: value.recipient_email,
            reason: value.reason,
            actor: value.actor,
            original_request_id: value.request_id,
            ..Default::default()
        }
    }

    async fn scorecard_detail(
        &self,
        card: &crm_sales::Scorecard,
        input: &sale_wire::GetSalesScorecardRequest,
        detail: &sale_wire::SalesScorecardDetailRequest,
        dimension: &str,
    ) -> std::result::Result<sale_wire::GetSalesScorecardResponse, ConnectError> {
        use wasm_bindgen::JsValue;
        let invalid = || ConnectError::invalid_argument("SALES_SCORECARD_DETAIL_INVALID");
        let failure = || ConnectError::internal("SALES_SCORECARD_DETAIL_READ_FAILED");
        let now = crate::now_nanos();
        if detail.as_of_unix_nanos <= 0
            || detail.as_of_unix_nanos > now
            || detail.event_sequence < 0
            || (detail.organization && detail.dimension_id.is_some())
            || (!detail.organization && dimension == "NULL")
        {
            return Err(invalid());
        }
        if detail
            .dimension_id
            .as_deref()
            .is_some_and(|id| id.is_empty() || id.len() > 254)
        {
            return Err(invalid());
        }
        let bucket = card
            .buckets()
            .get(detail.bucket_index as usize)
            .ok_or_else(invalid)?;
        let size = Self::performance_page_size(detail.page_size)?;
        let (start, end) = bucket.period.bounds().map_err(|_| invalid())?;
        let db = self.d1()?;
        let pipeline = input
            .pipeline_id
            .as_deref()
            .map_or(JsValue::NULL, JsValue::from_str);
        let mut values = vec![
            JsValue::from_str(&self.tenant),
            JsValue::from_str(&start.to_string()),
            JsValue::from_str(&end.to_string()),
            JsValue::from_str(&detail.as_of_unix_nanos.to_string()),
            JsValue::from_str(&detail.event_sequence.to_string()),
            pipeline,
            JsValue::from_str(&input.currency_code),
        ];
        let mut candidates = String::from(
            " FROM crm_sales_deal_events e JOIN crm_sales_commercial_event_order o ON o.tenant=e.tenant AND o.deal_id=e.deal_id AND o.deal_version=e.deal_version WHERE e.tenant=?1 AND e.action IN ('closed','reopened') AND e.occurred_at_unix_nanos>=CAST(?2 AS INTEGER) AND e.occurred_at_unix_nanos<CAST(?3 AS INTEGER) AND e.occurred_at_unix_nanos<=CAST(?4 AS INTEGER) AND o.sequence<=CAST(?5 AS INTEGER) AND (?6 IS NULL OR e.pipeline_id=?6) AND (json_extract(e.commercial_close_fact,'$.amount.currency_code') IS NULL OR json_extract(e.commercial_close_fact,'$.amount.currency_code')=?7)",
        );
        if !detail.organization {
            candidates.push_str(&format!(
                " AND e.commercial_close_fact IS NOT NULL AND {dimension} IS ?8"
            ));
            values.push(
                detail
                    .dimension_id
                    .as_deref()
                    .map_or(JsValue::NULL, JsValue::from_str),
            );
        }
        let count = crate::bind(
            &db,
            &format!("SELECT CAST(COUNT(*) AS TEXT) count,(SELECT CAST(COALESCE(MAX(sequence),0) AS TEXT) FROM crm_sales_commercial_event_order WHERE tenant=?1) watermark{candidates}"),
            &values,
        )
        .map_err(|_| failure())?;
        let mut page_sql = format!(
            "SELECT e.deal_id,e.deal_version,e.action,CAST(e.occurred_at_unix_nanos AS TEXT) event_at,e.commercial_close_fact{candidates}"
        );
        if let Some(after) = detail.after.as_option() {
            Self::id(&after.deal_id)?;
            if after.deal_version <= 0 {
                return Err(invalid());
            }
            page_sql.push_str(" AND (e.deal_id,e.deal_version)>(?,CAST(? AS INTEGER))");
            values.push(JsValue::from_str(&after.deal_id));
            values.push(JsValue::from_str(&after.deal_version.to_string()));
        }
        page_sql.push_str(" ORDER BY e.deal_id,e.deal_version LIMIT ?");
        values.push(JsValue::from_f64((size + 1) as f64));
        let page = crate::bind(&db, &page_sql, &values).map_err(|_| failure())?;
        let results = db.batch(vec![count, page]).await.map_err(|_| failure())?;
        if results.len() != 2 || !results.iter().all(worker::d1::D1Result::success) {
            return Err(failure());
        }
        #[derive(serde::Deserialize)]
        struct CountRow {
            count: String,
            watermark: String,
        }
        #[derive(serde::Deserialize)]
        struct FactRow {
            deal_id: String,
            deal_version: i64,
            action: String,
            event_at: String,
            commercial_close_fact: Option<String>,
        }
        let counts = results[0].results::<CountRow>().map_err(|_| failure())?;
        let row = counts.first().ok_or_else(failure)?;
        let count = row.count.parse::<u64>().map_err(|_| failure())?;
        let watermark = row.watermark.parse::<i64>().map_err(|_| failure())?;
        if count != detail.expected_event_count || detail.event_sequence > watermark {
            return Err(ConnectError::aborted("SALES_SCORECARD_HISTORY_CHANGED"));
        }
        let rows = results[1].results::<FactRow>().map_err(|_| failure())?;
        let more = rows.len() > size;
        let facts = rows
            .into_iter()
            .take(size)
            .map(|row| {
                let reversal = row.action == "reopened";
                let fact = row
                    .commercial_close_fact
                    .as_deref()
                    .map(serde_json::from_str::<crm_sales::CommercialCloseFact>)
                    .transpose()
                    .map_err(|_| failure())?;
                let amount = fact
                    .as_ref()
                    .map(|f| f.booked_minor_units(reversal))
                    .transpose()
                    .map_err(|_| failure())?
                    .flatten();
                Ok(sale_wire::SalesQuotaFact {
                    deal_id: row.deal_id,
                    deal_version: row.deal_version,
                    event_at_unix_nanos: row.event_at.parse().map_err(|_| failure())?,
                    reversal,
                    close_fact: fact
                        .as_ref()
                        .map(Self::commercial_fact_wire)
                        .transpose()?
                        .into(),
                    signed_minor_units: amount.map(|n| n.to_string()),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let next = if more {
            facts.last().map(|fact| sale_wire::SalesQuotaFactCursor {
                deal_id: fact.deal_id.clone(),
                deal_version: fact.deal_version,
                ..Default::default()
            })
        } else {
            None
        };
        Ok(sale_wire::GetSalesScorecardResponse {
            as_of_unix_nanos: detail.as_of_unix_nanos,
            event_sequence: detail.event_sequence,
            currency_code: input.currency_code.clone(),
            axis: input.axis,
            detail: Some(sale_wire::SalesScorecardDetail {
                facts,
                next: next.into(),
                source_event_count: count,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    async fn capture_performance(
        &self,
        quota_id: &str,
        quota_version: i64,
        report_id: String,
        name: String,
        keep: Option<usize>,
    ) -> std::result::Result<
        (
            crm_sales::PerformanceReport,
            Vec<crm_sales::ForecastSource>,
            Vec<crm_sales::ForecastSource>,
        ),
        ConnectError,
    > {
        if quota_version <= 0 {
            return Err(ConnectError::invalid_argument(
                "SALES_QUOTA_VERSION_INVALID",
            ));
        }
        crm_sales::PerformanceReport::validate_name(&name)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let db = self.d1()?;
        let record = sales_territories::quota_revision(&db, &self.tenant, quota_id, quota_version)
            .await
            .map_err(|_| ConnectError::internal("SALES_QUOTA_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("SALES_QUOTA_NOT_FOUND"))?;
        let sales_territories::Record::Quota(quota) = record else {
            return Err(ConnectError::internal("SALES_QUOTA_STATE_INVALID"));
        };
        if !quota.published {
            return Err(ConnectError::invalid_argument(
                "SALES_PERFORMANCE_PUBLISHED_QUOTA_REQUIRED",
            ));
        }
        let snapshot = sales_performance::snapshot(&db, &self.tenant, &quota, keep)
            .await
            .map_err(sales_performance::CaptureFailure::connect)?;
        let (_, actuals) = self
            .quota_performance(sale_wire::GetSalesQuotaPerformanceRequest {
                quota_id: quota_id.to_owned(),
                quota_version: Some(quota_version),
                as_of_unix_nanos: Some(snapshot.captured_at),
                event_sequence: Some(snapshot.event_sequence),
                page_size: 1,
                ..Default::default()
            })
            .await?;
        let captured_at = snapshot.captured_at.to_string();
        let event_sequence = snapshot.event_sequence.to_string();
        let count = sales_performance::membership_count(
            &db,
            &self.tenant,
            &quota,
            &captured_at,
            &event_sequence,
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_MEMBERSHIP_READ_FAILED"))?;
        if count != snapshot.actual_candidate_count {
            return Err(ConnectError::aborted("SALES_PERFORMANCE_HISTORY_CHANGED"));
        }
        let forecast = snapshot
            .forecast
            .finish(&actuals)
            .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_TOTAL_OVERFLOW"))?;
        Ok((
            crm_sales::PerformanceReport {
                report_id,
                name,
                quota,
                captured_at,
                captured_by: self.actor.clone(),
                event_sequence,
                formula_version: 1,
                actuals,
                forecast,
                actual_candidate_count: count,
                admin_only: false,
                recipient_email: None,
                recipient_member_version: None,
                recipients: Vec::new(),
                metric_fields: Vec::new(),
            },
            snapshot.sources,
            snapshot.bridge_context,
        ))
    }

    fn visible_report_wire(
        &self,
        mut value: crm_sales::PerformanceReport,
    ) -> std::result::Result<sale_wire::SalesPerformanceReport, ConnectError> {
        if !self.admin {
            value.recipients.retain(|r| r.email == self.actor);
        }
        Self::report_wire(value)
    }

    fn report_wire(
        value: crm_sales::PerformanceReport,
    ) -> std::result::Result<sale_wire::SalesPerformanceReport, ConnectError> {
        let invalid = || ConnectError::internal("SALES_PERFORMANCE_REPORT_INVALID");
        let a = value.actuals;
        let f = value.forecast;
        Ok(sale_wire::SalesPerformanceReport {
            report_id: value.report_id,
            name: value.name,
            quota: Some(Self::quota_wire(sales_territories::Record::Quota(
                value.quota,
            ))?)
            .into(),
            captured_at_unix_nanos: value.captured_at.parse().map_err(|_| invalid())?,
            event_sequence: value.event_sequence.parse().map_err(|_| invalid())?,
            captured_by: value.captured_by,
            formula_version: value.formula_version,
            actual_candidate_count: value.actual_candidate_count,
            admin_only: value.admin_only,
            recipient_email: value.recipient_email,
            recipient_member_version: value.recipient_member_version,
            metric_fields: value
                .metric_fields
                .into_iter()
                .map(|field| metric_field_wire(field).into())
                .collect(),
            recipients: value
                .recipients
                .into_iter()
                .map(|r| sale_wire::SalesReportRecipient {
                    email: r.email,
                    member_version: r.member_version,
                    ..Default::default()
                })
                .collect(),
            actuals: Some(sale_wire::SalesPerformanceActuals {
                gross_minor_units: a.gross,
                reversal_minor_units: a.reversals,
                net_minor_units: a.net,
                remaining_minor_units: a.remaining,
                attainment_basis_points: a.attainment,
                won_count: a.won_count,
                lost_count: a.lost_count,
                reversal_count: a.reversal_count,
                missing_amount_count: a.missing_amount_count,
                unknown_history_count: a.unknown_history_count,
                unallocated_count: a.unallocated_count,
                ..Default::default()
            })
            .into(),
            forecast: Some(sale_wire::SalesForecastCoverage {
                open_minor_units: f.open,
                weighted_minor_units_times_basis_points: f.weighted,
                open_coverage_basis_points: f.open_coverage,
                weighted_coverage_basis_points: f.weighted_coverage,
                included_count: f.included_count,
                unallocated_count: f.unallocated_count,
                undated_count: f.undated_count,
                omitted_count: f.omitted_count,
                missing_amount_count: f.missing_amount_count,
                other_currency_count: f.other_currency_count,
                buckets: f
                    .buckets
                    .into_iter()
                    .map(|b| sale_wire::SalesForecastBucket {
                        category: Self::forecast_wire(b.category).into(),
                        deal_count: b.count,
                        open_minor_units: b.open,
                        weighted_minor_units_times_basis_points: b.weighted,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    fn forecast_source_wire(
        value: crm_sales::ForecastSource,
    ) -> std::result::Result<sale_wire::SalesForecastSource, ConnectError> {
        use crm_sales::ForecastDisposition as Domain;
        use sale_wire::SalesForecastDisposition as Wire;
        let dimension = |v: crm_sales::CommercialDimension| sale_wire::CommercialDimension {
            id: v.id,
            name: v.name,
            version: v.version,
            ..Default::default()
        };
        let amount = value
            .amount
            .map(|a| {
                Ok::<_, ConnectError>(core_v2::ExactMoney {
                    minor_units: a
                        .minor_units
                        .parse()
                        .map_err(|_| ConnectError::internal("SALES_FORECAST_AMOUNT_INVALID"))?,
                    currency_code: a.currency_code,
                    ..Default::default()
                })
            })
            .transpose()?;
        Ok(sale_wire::SalesForecastSource {
            deal_id: value.deal_id,
            deal_version: value.deal_version,
            pipeline_id: value.pipeline_id,
            stage_id: value.stage_id,
            expected_close_date: value
                .expected_close_date
                .map(|d| core_v2::CalendarDate {
                    year: d.year,
                    month: u32::from(d.month),
                    day: u32::from(d.day),
                    ..Default::default()
                })
                .into(),
            amount: amount.into(),
            probability_basis_points: u32::from(value.probability_basis_points),
            probability_source: match value.probability_source {
                crm_sales::ProbabilitySource::Manual => {
                    sale_wire::ProbabilitySource::PROBABILITY_SOURCE_MANUAL
                }
                crm_sales::ProbabilitySource::StageDefault => {
                    sale_wire::ProbabilitySource::PROBABILITY_SOURCE_STAGE_DEFAULT
                }
            }
            .into(),
            category: Self::forecast_wire(value.category).into(),
            credited_actor: value.credited_actor,
            credited_team: value.credited_team.map(dimension).into(),
            credited_territory: value.credited_territory.map(dimension).into(),
            disposition: match value.disposition {
                Domain::Included => Wire::SALES_FORECAST_DISPOSITION_INCLUDED,
                Domain::Unallocated => Wire::SALES_FORECAST_DISPOSITION_UNALLOCATED,
                Domain::Undated => Wire::SALES_FORECAST_DISPOSITION_UNDATED,
                Domain::Omitted => Wire::SALES_FORECAST_DISPOSITION_OMITTED,
                Domain::MissingAmount => Wire::SALES_FORECAST_DISPOSITION_MISSING_AMOUNT,
                Domain::OtherCurrency => Wire::SALES_FORECAST_DISPOSITION_OTHER_CURRENCY,
                Domain::OutsidePeriod => Wire::SALES_FORECAST_DISPOSITION_OUTSIDE_PERIOD,
                Domain::OutsideScope => Wire::SALES_FORECAST_DISPOSITION_OUTSIDE_SCOPE,
            }
            .into(),
            ..Default::default()
        })
    }

    fn performance_page_size(raw: u32) -> std::result::Result<usize, ConnectError> {
        match raw {
            0 => Ok(25),
            1..=100 => Ok(raw as usize),
            _ => Err(ConnectError::invalid_argument("page_size exceeds 100")),
        }
    }

    async fn quota_performance(
        &self,
        input: sale_wire::GetSalesQuotaPerformanceRequest,
    ) -> std::result::Result<
        (
            sale_wire::GetSalesQuotaPerformanceResponse,
            crm_sales::PerformanceActuals,
        ),
        ConnectError,
    > {
        let id = Self::id(&input.quota_id)?;
        let now = crate::now_nanos();
        let as_of = input.as_of_unix_nanos.unwrap_or(now);
        if as_of < 0 || as_of > now || input.quota_version.is_some_and(|version| version <= 0) {
            return Err(ConnectError::invalid_argument("SALES_QUOTA_AS_OF_INVALID"));
        }
        let size = if input.page_size == 0 {
            25
        } else {
            input.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if let Some(after) = input.after.as_option() {
            Self::id(&after.deal_id)?;
            if after.deal_version <= 0
                || input.as_of_unix_nanos.is_none()
                || input.quota_version.is_none()
                || input.event_sequence.is_none()
            {
                return Err(ConnectError::invalid_argument("SALES_QUOTA_CURSOR_INVALID"));
            }
        }
        let db = self.d1()?;
        let record = if let Some(version) = input.quota_version {
            sales_territories::quota_revision(&db, &self.tenant, &id, version).await
        } else {
            sales_territories::get(&db, &self.tenant, sales_territories::Kind::Quota, &id).await
        }
        .map_err(|_| ConnectError::internal("SALES_QUOTA_READ_FAILED"))?
        .ok_or_else(|| ConnectError::not_found("SALES_QUOTA_NOT_FOUND"))?;
        let sales_territories::Record::Quota(quota) = &record else {
            return Err(ConnectError::internal("SALES_QUOTA_STATE_INVALID"));
        };
        let (start, end) = quota
            .period
            .bounds()
            .map_err(|_| ConnectError::internal("SALES_QUOTA_PERIOD_INVALID"))?;
        // The append-only committed event order freezes membership independently
        // of business event time, including events committed late with an older
        // timestamp. Quota revisions and facts are immutable business records.
        use wasm_bindgen::JsValue;
        #[derive(serde::Deserialize)]
        struct Watermark {
            sequence: String,
        }
        let failure = || ConnectError::internal("SALES_QUOTA_FACTS_READ_FAILED");
        let maximum = crate::bind(
            &db,
            "SELECT CAST(COALESCE(MAX(sequence),0) AS TEXT) sequence FROM crm_sales_commercial_event_order WHERE tenant=?",
            &[JsValue::from_str(&self.tenant)],
        )
        .map_err(|_| failure())?
        .first::<Watermark>(None)
        .await
        .map_err(|_| failure())?
        .ok_or_else(failure)?
        .sequence
        .parse::<i64>()
        .map_err(|_| failure())?;
        let event_sequence = input.event_sequence.unwrap_or(maximum);
        if event_sequence < 0
            || event_sequence > maximum
            || (input.event_sequence.is_some()
                && (input.as_of_unix_nanos.is_none() || input.quota_version.is_none()))
        {
            return Err(ConnectError::invalid_argument(
                "SALES_QUOTA_SNAPSHOT_INVALID",
            ));
        }
        // SQL projects stored attributes, filters indexed candidate events and
        // sums unsigned base-10^9 limbs. Each limb sum fits SQLite INTEGER for
        // the physical D1 database capacity; all results cross JS as TEXT.
        // The original Sales owner alone assigns scope, outcomes and signs.
        let dimension = match &quota.scope {
            crm_sales::SalesQuotaScope::Tenant => "NULL",
            crm_sales::SalesQuotaScope::Owner(crm_sales::SalesOwnerScope::Actor(_)) => {
                "json_extract(e.commercial_close_fact,'$.credited_actor')"
            }
            crm_sales::SalesQuotaScope::Owner(crm_sales::SalesOwnerScope::Team(_)) => {
                "json_extract(e.commercial_close_fact,'$.credited_team.id')"
            }
            crm_sales::SalesQuotaScope::Territory(_) => {
                "json_extract(e.commercial_close_fact,'$.credited_territory.id')"
            }
        };
        let mut candidates = format!(
            "WITH candidates AS (SELECT e.deal_id,e.deal_version,e.action,e.occurred_at_unix_nanos,e.commercial_close_fact,\
             json_extract(e.commercial_close_fact,'$.outcome') outcome,\
             json_extract(e.commercial_close_fact,'$.amount.currency_code') currency,\
             json_extract(e.commercial_close_fact,'$.amount.minor_units') minor_units,{dimension} dimension_id \
             FROM crm_sales_deal_events e JOIN crm_sales_commercial_event_order o \
             ON o.tenant=e.tenant AND o.deal_id=e.deal_id AND o.deal_version=e.deal_version \
             WHERE e.tenant=? AND e.action IN ('closed','reopened') \
             AND e.occurred_at_unix_nanos>=CAST(? AS INTEGER) AND e.occurred_at_unix_nanos<CAST(? AS INTEGER) \
             AND e.occurred_at_unix_nanos<=CAST(? AS INTEGER) AND o.sequence<=CAST(? AS INTEGER)"
        );
        let mut values = vec![
            JsValue::from_str(&self.tenant),
            JsValue::from_str(&start.to_string()),
            JsValue::from_str(&end.to_string()),
            JsValue::from_str(&as_of.to_string()),
            JsValue::from_str(&event_sequence.to_string()),
        ];
        if let Some(pipeline) = &quota.pipeline_id {
            candidates.push_str(" AND e.pipeline_id=?");
            values.push(JsValue::from_str(pipeline));
        }
        candidates.push(')');
        values.push(JsValue::from_str(&quota.currency_code));
        let mut aggregate_filter = String::from(" WHERE (currency IS NULL OR currency=?)");
        let mut page_filter = String::from(
            " WHERE commercial_close_fact IS NOT NULL AND (currency IS NULL OR currency=?)",
        );
        if let Some(id) = quota.scope.dimension_id() {
            aggregate_filter.push_str(" AND (dimension_id IS NULL OR dimension_id=?)");
            page_filter.push_str(" AND dimension_id=?");
            values.push(JsValue::from_str(id));
        }
        let aggregate_sql = commercial_group_sql(&candidates, &aggregate_filter, false);
        let groups = crate::bind(&db, &aggregate_sql, &values)
            .map_err(|_| failure())?
            .all()
            .await
            .map_err(|_| failure())?
            .results::<GroupRow>()
            .map_err(|_| failure())?;
        let mut actual = crm_sales::QuotaActuals::default();
        let invalid = || ConnectError::internal("SALES_COMMERCIAL_EVENT_INVALID");
        for row in groups {
            let in_scope = quota.scope.dimension_id().is_none()
                || quota.scope.dimension_id() == row.dimension_id.as_deref();
            actual
                .observe_group(quota, row.fact(in_scope)?)
                .map_err(|_| ConnectError::internal("SALES_QUOTA_TOTAL_INVALID"))?;
        }

        // Independent keyset read: only the requested facts enter WASM.
        // The same frozen membership and filters apply to the full aggregate.
        #[derive(serde::Deserialize)]
        struct FactRow {
            deal_id: String,
            deal_version: i64,
            action: String,
            event_at: String,
            commercial_close_fact: String,
        }
        let mut page_sql = format!(
            "{candidates} SELECT deal_id,deal_version,action,CAST(occurred_at_unix_nanos AS TEXT) event_at,commercial_close_fact FROM candidates{page_filter}"
        );
        if let Some(after) = input.after.as_option() {
            page_sql.push_str(" AND (deal_id,deal_version)>(?,CAST(? AS INTEGER))");
            values.push(JsValue::from_str(&after.deal_id));
            values.push(JsValue::from_str(&after.deal_version.to_string()));
        }
        page_sql.push_str(" ORDER BY deal_id,deal_version LIMIT ?");
        values.push(JsValue::from_f64(f64::from(size + 1)));
        let rows = crate::bind(&db, &page_sql, &values)
            .map_err(|_| failure())?
            .all()
            .await
            .map_err(|_| failure())?
            .results::<FactRow>()
            .map_err(|_| failure())?;
        let mut facts = Vec::with_capacity(rows.len());
        let mut page_actual = crm_sales::QuotaActuals::default();
        for row in rows {
            let fact =
                serde_json::from_str::<crm_sales::CommercialCloseFact>(&row.commercial_close_fact)
                    .map_err(|_| invalid())?;
            let reversal = row.action == "reopened";
            let amount = page_actual
                .observe(quota, Some(&fact), reversal)
                .map_err(|_| invalid())?
                .ok_or_else(invalid)?;
            facts.push(sale_wire::SalesQuotaFact {
                deal_id: row.deal_id,
                deal_version: row.deal_version,
                event_at_unix_nanos: row
                    .event_at
                    .parse()
                    .map_err(|_| ConnectError::internal("SALES_QUOTA_EVENT_TIME_INVALID"))?,
                reversal,
                close_fact: Some(Self::commercial_fact_wire(&fact)?).into(),
                signed_minor_units: amount.map(|value| value.to_string()),
                ..Default::default()
            });
        }
        let next = if facts.len() > size as usize {
            facts.truncate(size as usize);
            facts.last().map(|fact| sale_wire::SalesQuotaFactCursor {
                deal_id: fact.deal_id.clone(),
                deal_version: fact.deal_version,
                ..Default::default()
            })
        } else {
            None
        };
        let overflow = || ConnectError::internal("SALES_QUOTA_TOTAL_OVERFLOW");
        let totals = crm_sales::PerformanceActuals::new(quota, &actual).map_err(|_| overflow())?;
        Ok((
            sale_wire::GetSalesQuotaPerformanceResponse {
                quota: Some(Self::quota_wire(record)?).into(),
                as_of_unix_nanos: as_of,
                event_sequence,
                gross_minor_units: totals.gross.clone(),
                reversal_minor_units: totals.reversals.clone(),
                net_minor_units: totals.net.clone(),
                remaining_minor_units: totals.remaining.clone(),
                attainment_basis_points: totals.attainment.clone(),
                won_count: actual.won_count,
                lost_count: actual.lost_count,
                reversal_count: actual.reversal_count,
                missing_amount_count: actual.missing_amount_count,
                unknown_history_count: actual.unknown_history_count,
                unallocated_count: actual.unallocated_count,
                facts,
                next: next.into(),
                ..Default::default()
            },
            totals,
        ))
    }
}

fn history_status(value: DomainDealStatus) -> sale_wire::DealStatus {
    match value {
        DomainDealStatus::Open => sale_wire::DealStatus::DEAL_STATUS_OPEN,
        DomainDealStatus::Won => sale_wire::DealStatus::DEAL_STATUS_WON,
        DomainDealStatus::Lost => sale_wire::DealStatus::DEAL_STATUS_LOST,
    }
}

fn history_duration(value: crm_sales::HistoryDuration) -> sale_wire::SalesHistoryDuration {
    sale_wire::SalesHistoryDuration {
        count: value.count,
        mean_seconds: value.mean_seconds,
        median_seconds: value.median_seconds,
        p90_seconds: value.p90_seconds,
        ..Default::default()
    }
}

fn history_outcomes(value: crm_sales::HistoryOutcomes) -> sale_wire::SalesHistoryOutcomes {
    sale_wire::SalesHistoryOutcomes {
        open_count: value.open,
        won_count: value.won,
        lost_count: value.lost,
        denominator: value.denominator(),
        win_rate_basis_points: value.win_rate_basis_points(),
        total_count: value.total(),
        cohort_conversion_basis_points: value.cohort_conversion_basis_points(),
        ..Default::default()
    }
}

fn history_window(value: crm_sales::HistoryWindow) -> sale_wire::SalesHistoryWindow {
    sale_wire::SalesHistoryWindow {
        start_unix_nanos: value.lo,
        end_exclusive_unix_nanos: value.hi,
        observed_until_exclusive_unix_nanos: value.cutoff,
        complete_period: value.complete,
        future_period: value.future,
        state_at_cutoff: Some(history_outcomes(value.state)).into(),
        final_closes: Some(history_outcomes(value.final_closes)).into(),
        creation_cohort: Some(history_outcomes(value.cohort)).into(),
        unknown_history_count: value.unknown_history,
        close_event_count: value.close_events,
        reopen_event_count: value.reopen_events,
        cycle: Some(history_duration(value.cycle)).into(),
        close_episode: Some(history_duration(value.episode)).into(),
        reasons: value
            .reasons
            .into_iter()
            .map(|reason| sale_wire::SalesHistoryReason {
                outcome: history_status(if reason.won {
                    DomainDealStatus::Won
                } else {
                    DomainDealStatus::Lost
                })
                .into(),
                reason_code: reason.code,
                deal_count: reason.count,
                ..Default::default()
            })
            .collect(),
        stages: value
            .stages
            .into_iter()
            .map(|stage| sale_wire::SalesHistoryStage {
                pipeline_id: stage.pipeline_id,
                stage_id: stage.stage_id,
                catalog_version: stage.catalog_version,
                duration: Some(history_duration(stage.duration)).into(),
                entered_count: stage.entered,
                moved_out_count: stage.moved_out,
                advanced_count: stage.advanced,
                returned_count: stage.returned,
                won_count: stage.won,
                lost_count: stage.lost,
                open_at_cutoff_count: stage.open_at_cutoff,
                conversion_numerator: stage.conversion_numerator,
                conversion_denominator: stage.conversion_denominator,
                conversion_basis_points: stage.conversion_basis_points,
                loss_basis_points: stage.loss_basis_points,
                retention_basis_points: stage.retention_basis_points,
                ..Default::default()
            })
            .collect(),
        deals: value.deals.into_iter().map(history_deal).collect(),
        total_deal_count: value.total_deals,
        next_deal_id: value.next_deal_id,
        ..Default::default()
    }
}

fn history_deal(deal: crm_sales::HistoricalDeal) -> sale_wire::SalesHistoricalDeal {
    sale_wire::SalesHistoricalDeal {
        deal_id: deal.id,
        pipeline_id: deal.pipeline_id,
        status: deal.status.map(|value| history_status(value).into()),
        created_at_unix_nanos: deal.created_at,
        last_event_version: deal.last_version,
        creation_cohort: deal.cohort,
        final_close_in_period: deal.final_close_in_period,
        final_close_version: deal.final_close_version,
        final_close_at_unix_nanos: deal.final_close_at,
        reason_code: deal.reason,
        cycle_seconds: deal.cycle_seconds,
        episode_seconds: deal.episode_seconds,
        close_versions: deal.close_versions,
        reopen_versions: deal.reopen_versions,
        visits: deal
            .visits
            .into_iter()
            .map(|visit| sale_wire::SalesHistoryVisit {
                duration_seconds: visit.seconds(),
                stage_id: visit.stage_id,
                catalog_version: visit.catalog_version,
                entry_version: visit.entry_version,
                exit_version: visit.exit_version,
                entry_at_unix_nanos: visit.entry_at,
                exit_at_unix_nanos: visit.exit_at,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

fn sales_analysis_period(
    period: Option<&sale_wire::SalesAnalysisPeriod>,
) -> std::result::Result<Option<sales_deals::AnalysisPeriod>, ConnectError> {
    period
        .map(|period| {
            let date = |value: &core_v2::CalendarDate| sales_deals::DateInput {
                year: value.year,
                month: value.month,
                day: value.day,
            };
            let start = period.start_date.as_option().ok_or_else(|| {
                ConnectError::invalid_argument("SALES_ANALYSIS_PERIOD_START_REQUIRED")
            })?;
            let end = period.end_date.as_option().ok_or_else(|| {
                ConnectError::invalid_argument("SALES_ANALYSIS_PERIOD_END_REQUIRED")
            })?;
            sales_deals::AnalysisPeriod::new(date(start), date(end))
                .map_err(ConnectError::invalid_argument)
        })
        .transpose()
}

fn portfolio_period(period: sales_deals::AnalysisPeriod) -> sale_wire::SalesAnalysisPeriod {
    let date = |value: crm_core_contracts::CalendarDate| core_v2::CalendarDate {
        year: value.year(),
        month: u32::from(value.month()),
        day: u32::from(value.day()),
        ..Default::default()
    };
    let (start, end) = period.dates();
    sale_wire::SalesAnalysisPeriod {
        start_date: Some(date(start)).into(),
        end_date: Some(date(end)).into(),
        ..Default::default()
    }
}

fn portfolio_counts(value: sales_deals::PortfolioCounts) -> sale_wire::SalesPortfolioCounts {
    sale_wire::SalesPortfolioCounts {
        pipeline_count: value.pipeline_count,
        total_deal_count: value.total_deal_count,
        open_count: value.open_count,
        won_count: value.won_count,
        lost_count: value.lost_count,
        overdue_expected_close_count: value.overdue_expected_close_count,
        due_next_30_days_count: value.due_next_30_days_count,
        no_expected_close_count: value.no_expected_close_count,
        overdue_linked_task_count: value.overdue_linked_task_count,
        ..Default::default()
    }
}

fn portfolio_currency_totals(
    value: sales_deals::PortfolioCurrencyTotals,
) -> Vec<sale_wire::SalesPortfolioCurrencyTotal> {
    value
        .into_iter()
        .map(|(currency_code, (total, weighted, amount_deal_count))| {
            sale_wire::SalesPortfolioCurrencyTotal {
                currency_code,
                total_minor_units: total.to_string(),
                weighted_minor_units_times_basis_points: weighted.to_string(),
                amount_deal_count,
                ..Default::default()
            }
        })
        .collect()
}

fn closed_outcome_metric(
    value: sales_deals::ClosedOutcomeMetric,
) -> sale_wire::SalesClosedOutcomeMetric {
    sale_wire::SalesClosedOutcomeMetric {
        won_count: value.won_count,
        lost_count: value.lost_count,
        unknown_close_count: value.unknown_close_count,
        denominator: value.denominator(),
        win_rate_basis_points: value.win_rate_basis_points(),
        ..Default::default()
    }
}

pub(super) fn deal_create_input(
    input: sale_wire::CreateDealRequest,
) -> std::result::Result<sales_deals::CreateInput, ConnectError> {
    let id = SalesV2Service::id(&input.deal_id)?;
    let stage = input
        .stage
        .as_option()
        .ok_or_else(|| ConnectError::invalid_argument("stage required"))?;
    let (pipeline_id, stage_id) = SalesV2Service::stage(stage);
    let probability_bps = input
        .probability_basis_points
        .map(|value| {
            u16::try_from(value)
                .map_err(|_| ConnectError::invalid_argument("invalid probability basis points"))
        })
        .transpose()?;
    let forecast_category =
        SalesV2Service::forecast_category(input.forecast_category)?.unwrap_or_default();
    let (amount_minor_units, currency) = match input.amount.as_option() {
        Some(money) => (Some(money.minor_units), Some(money.currency_code.clone())),
        None => (None, None),
    };
    Ok(sales_deals::CreateInput {
        id,
        name: input.name,
        account_id: input.account_id,
        owner: SalesV2Service::owner_scope(input.owner.as_option())?,
        automatic_routing: input.automatic_routing.as_option().map(|routing| {
            sales_routing::AutomaticRouting {
                territory_id: routing.territory_id.clone(),
                expected_decision: routing.expected_decision.clone(),
            }
        }),
        pipeline_id,
        stage_id,
        probability_bps,
        forecast_category,
        amount_minor_units,
        currency,
        primary_contact_id: input.primary_contact_id,
        expected_close_date: input.expected_close_date.as_option().map(|d| {
            sales_deals::DateInput {
                year: d.year,
                month: d.month,
                day: d.day,
            }
        }),
    })
}

impl sale_wire::DealService for SalesV2Service {
    #[worker::send]
    async fn award_referral_credit(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::AwardReferralCreditRequest>,
    ) -> ServiceResult<sale_wire::AwardReferralCreditResponse> {
        self.write_referral_credit(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_referral_credit(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetReferralCreditRequest>,
    ) -> ServiceResult<sale_wire::GetReferralCreditResponse> {
        self.read_referral_credit(req.to_owned_message()).await
    }

    #[worker::send]
    async fn set_partner_program(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::SetPartnerProgramRequest>,
    ) -> ServiceResult<sale_wire::SetPartnerProgramResponse> {
        self.record_partner_program(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_partner_program(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetPartnerProgramRequest>,
    ) -> ServiceResult<sale_wire::GetPartnerProgramResponse> {
        self.read_partner_program(req.to_owned_message()).await
    }

    #[worker::send]
    async fn issue_deal_partner_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::IssueDealPartnerGrantRequest>,
    ) -> ServiceResult<sale_wire::IssueDealPartnerGrantResponse> {
        self.issue_partner_grant(req.to_owned_message()).await
    }

    #[worker::send]
    async fn revoke_deal_partner_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::RevokeDealPartnerGrantRequest>,
    ) -> ServiceResult<sale_wire::RevokeDealPartnerGrantResponse> {
        self.revoke_partner_grant(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_deal_partner_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetDealPartnerGrantRequest>,
    ) -> ServiceResult<sale_wire::GetDealPartnerGrantResponse> {
        self.get_partner_grant(req.to_owned_message()).await
    }

    #[worker::send]
    async fn list_deal_partner_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListDealPartnerGrantsRequest>,
    ) -> ServiceResult<sale_wire::ListDealPartnerGrantsResponse> {
        self.list_partner_grants(req.to_owned_message()).await
    }

    #[worker::send]
    async fn register_deal_partner(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::RegisterDealPartnerRequest>,
    ) -> ServiceResult<sale_wire::RegisterDealPartnerResponse> {
        self.register_partner(req.to_owned_message()).await
    }

    #[worker::send]
    async fn decide_deal_partner(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::DecideDealPartnerRequest>,
    ) -> ServiceResult<sale_wire::DecideDealPartnerResponse> {
        self.decide_partner(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_deal_partner(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetDealPartnerRequest>,
    ) -> ServiceResult<sale_wire::GetDealPartnerResponse> {
        self.get_partner(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_partner_portal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetPartnerPortalRequest>,
    ) -> ServiceResult<sale_wire::GetPartnerPortalResponse> {
        self.get_partner_portal(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_partner_performance(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetPartnerPerformanceRequest>,
    ) -> ServiceResult<sale_wire::GetPartnerPerformanceResponse> {
        RpcResponse::ok(self.partner_performance(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn list_deal_partners(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListDealPartnersRequest>,
    ) -> ServiceResult<sale_wire::ListDealPartnersResponse> {
        self.list_partners(req.to_owned_message()).await
    }

    #[worker::send]
    async fn get_sales_portfolio(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesPortfolioRequest>,
    ) -> ServiceResult<sale_wire::GetSalesPortfolioResponse> {
        let input = req.to_owned_message();
        if let Some(id) = input.pipeline_id.as_deref() {
            Self::pipeline_id(id)?;
        }
        let period = sales_analysis_period(input.analysis_period.as_option())?;
        let previous = if input.compare_previous {
            Some(
                period
                    .ok_or_else(|| {
                        ConnectError::invalid_argument("SALES_ANALYSIS_PERIOD_REQUIRED")
                    })?
                    .previous()
                    .map_err(ConnectError::invalid_argument)?,
            )
        } else {
            None
        };
        let owner = Self::owner_scope(input.owner_filter.as_option())?;
        let portfolio = sales_deals::portfolio_metrics(
            &self.d1()?,
            &self.tenant,
            input.pipeline_id.as_deref(),
            input.include_archived,
            period,
            previous,
            owner.as_ref(),
        )
        .await
        .map_err(|error| {
            diagnostics::read_failure(&self.request_id, diagnostics::Phase::SalesPortfolio, error);
            ConnectError::internal("Sales D1 portfolio read failed")
        })?
        .ok_or_else(|| ConnectError::not_found("SALES_PIPELINE_NOT_FOUND"))?;
        RpcResponse::ok(sale_wire::GetSalesPortfolioResponse {
            as_of_unix_seconds: portfolio.as_of_unix_seconds,
            counts: Some(portfolio_counts(portfolio.counts)).into(),
            pipelines: portfolio
                .pipelines
                .into_iter()
                .map(|slice| sale_wire::SalesPortfolioPipeline {
                    pipeline: Some(Self::pipeline(&slice.pipeline)).into(),
                    counts: Some(portfolio_counts(slice.counts)).into(),
                    stages: slice
                        .stages
                        .into_iter()
                        .map(|row| sale_wire::SalesPortfolioStage {
                            stage_id: row.stage_id,
                            stage_name: row.stage_name,
                            stage_archived: row.stage_archived,
                            status: history_status(row.status).into(),
                            deal_count: row.deal_count,
                            overdue_expected_close_count: row.overdue_expected_close_count,
                            due_next_30_days_count: row.due_next_30_days_count,
                            average_stage_age_days: row.average_stage_age_days,
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                })
                .collect(),
            forecast_categories: portfolio
                .forecast_categories
                .into_iter()
                .map(|(category, (deal_count, undated_deal_count))| {
                    sale_wire::SalesPortfolioForecastCategory {
                        category: Self::forecast_wire(category).into(),
                        deal_count,
                        undated_deal_count,
                        ..Default::default()
                    }
                })
                .collect(),
            forecast_currencies: portfolio_currency_totals(portfolio.forecast_currencies),
            undated_forecast_currencies: portfolio_currency_totals(
                portfolio.undated_forecast_currencies,
            ),
            closed_outcomes: Some(closed_outcome_metric(portfolio.closed_outcomes)).into(),
            previous_period: previous.map(portfolio_period).into(),
            previous_closed_outcomes: portfolio
                .previous_closed_outcomes
                .map(closed_outcome_metric)
                .into(),
            currencies: crm_core_contracts::CurrencyCode::catalog()
                .into_iter()
                .map(|currency| core_v2::CurrencyDefinition {
                    currency_code: currency.as_str().to_owned(),
                    minor_unit_exponent: Some(u32::from(currency.exponent())),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sales_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesHistoryRequest>,
    ) -> ServiceResult<sale_wire::GetSalesHistoryResponse> {
        RpcResponse::ok(self.read_history(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn export_sales_analytics(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ExportSalesAnalyticsRequest>,
    ) -> ServiceResult<sale_wire::ExportSalesAnalyticsResponse> {
        RpcResponse::ok(self.export_analytics(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn create_sales_quota(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateSalesQuotaRequest>,
    ) -> ServiceResult<sale_wire::CreateSalesQuotaResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.quota_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        let cfg = input
            .configuration
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTA_CONFIGURATION_REQUIRED"))?;
        let record = Self::quota_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "CreateSalesQuota",
                &self.request_id,
                "SALES_QUOTA_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("CreateSalesQuota", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::CreateSalesQuotaResponse {
            quota: Some(Self::quota_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_sales_quota(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateSalesQuotaRequest>,
    ) -> ServiceResult<sale_wire::UpdateSalesQuotaResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.quota_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let cfg = input
            .configuration
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("SALES_QUOTA_CONFIGURATION_REQUIRED"))?;
        let record = Self::quota_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateSalesQuota",
                &self.request_id,
                "SALES_QUOTA_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("UpdateSalesQuota", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::UpdateSalesQuotaResponse {
            quota: Some(Self::quota_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sales_quota(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesQuotaRequest>,
    ) -> ServiceResult<sale_wire::GetSalesQuotaResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.quota_id)?;
        let db = self.d1()?;
        let kind = sales_territories::Kind::Quota;
        let record = if let Some(version) = input.version {
            if version <= 0 {
                return Err(ConnectError::invalid_argument(
                    "SALES_QUOTA_VERSION_INVALID",
                ));
            }
            sales_territories::quota_revision(&db, &self.tenant, &id, version).await
        } else {
            sales_territories::get(&db, &self.tenant, kind, &id).await
        }
        .map_err(|_| ConnectError::internal("SALES_QUOTA_READ_FAILED"))?
        .ok_or_else(|| ConnectError::not_found("SALES_QUOTA_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::Quota)
                    .await
                    .map_err(|_| ConnectError::unavailable("SALES_QUOTA_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, &id, &self.request_id, |state| {
                    let record = kind.decode(state)?;
                    Ok((record.id().to_owned(), record.version()))
                })
                .map_err(|_| ConnectError::unavailable("SALES_QUOTA_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(sale_wire::GetSalesQuotaResponse {
            quota: Some(Self::quota_wire(record)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_sales_quotas(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesQuotasRequest>,
    ) -> ServiceResult<sale_wire::ListSalesQuotasResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if !req.page.page_token.is_empty() {
            Self::id(req.page.page_token)?;
        }
        let (items, next) = sales_territories::list(
            &self.d1()?,
            &self.tenant,
            sales_territories::Kind::Quota,
            sales_territories::Filter {
                after: req.page.page_token,
                limit: size as usize,
                include_archived: req.include_archived,
                territory_id: None,
                primary_owner: None,
            },
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_QUOTA_LIST_FAILED"))?;
        RpcResponse::ok(sale_wire::ListSalesQuotasResponse {
            quotas: items
                .into_iter()
                .map(Self::quota_wire)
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
    async fn get_sales_scorecard(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesScorecardRequest>,
    ) -> ServiceResult<sale_wire::GetSalesScorecardResponse> {
        RpcResponse::ok(self.read_scorecard(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn get_sales_quota_performance(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesQuotaPerformanceRequest>,
    ) -> ServiceResult<sale_wire::GetSalesQuotaPerformanceResponse> {
        let (result, _) = self.quota_performance(req.to_owned_message()).await?;
        RpcResponse::ok(result)
    }

    #[worker::send]
    async fn submit_sales_forecast(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::SubmitSalesForecastRequest>,
    ) -> ServiceResult<sale_wire::SubmitSalesForecastResponse> {
        let input = req.to_owned_message();
        let quota = Self::id(&input.quota_id)?;
        let report = Self::id(&input.report_id)?;
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.is_some_and(|p| p.expected_version.is_none()))?;
        let command = crate::sales_forecast::Command::Submit {
            report_id: report,
            quota_version: input.quota_version,
            currency_code: input.currency_code,
            adjustments: input
                .adjustments
                .into_iter()
                .map(|a| crm_sales::ForecastAdjustment {
                    name: a.name,
                    adjustment_minor_units: a.adjustment_minor_units,
                    reason: a.reason,
                })
                .collect(),
        };
        let (forecast, receipt) = self
            .write_forecast(&quota, &key, expected, command, "SubmitSalesForecast")
            .await?;
        RpcResponse::ok(sale_wire::SubmitSalesForecastResponse {
            forecast: Some(forecast).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn decide_sales_forecast(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::DecideSalesForecastRequest>,
    ) -> ServiceResult<sale_wire::DecideSalesForecastResponse> {
        let input = req.to_owned_message();
        let quota = Self::id(&input.quota_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        use crm_sales::ForecastAction as D;
        use sale_wire::SalesForecastAction as W;
        let action = match input.action {
            v if v == W::SALES_FORECAST_ACTION_REVIEW => D::Review,
            v if v == W::SALES_FORECAST_ACTION_APPROVE => D::Approve,
            v if v == W::SALES_FORECAST_ACTION_REJECT => D::Reject,
            v if v == W::SALES_FORECAST_ACTION_SUPERSEDE => D::Supersede,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_FORECAST_ACTION_INVALID",
                ));
            }
        };
        let (forecast, receipt) = self
            .write_forecast(
                &quota,
                &key,
                expected,
                crate::sales_forecast::Command::Decide {
                    action,
                    reason: input.reason,
                },
                "DecideSalesForecast",
            )
            .await?;
        RpcResponse::ok(sale_wire::DecideSalesForecastResponse {
            forecast: Some(forecast).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sales_forecast(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesForecastRequest>,
    ) -> ServiceResult<sale_wire::GetSalesForecastResponse> {
        let input = req.to_owned_message();
        let quota = Self::id(&input.quota_id)?;
        let size = Self::performance_page_size(input.page_size)?;
        if input.after_version < 0
            || input.version.is_some_and(|v| v < 1)
            || input.baseline_version.is_some_and(|v| v < 1)
            || (input.baseline_version.is_some() && input.receipt_idempotency_key.is_some())
        {
            return Err(ConnectError::invalid_argument(
                "SALES_FORECAST_VERSION_INVALID",
            ));
        }
        let db = self.d1()?;
        let fail = |_| ConnectError::internal("SALES_FORECAST_READ_FAILED");
        if sales_territories::get(&db, &self.tenant, sales_territories::Kind::Quota, &quota)
            .await
            .map_err(fail)?
            .is_none()
        {
            return Err(ConnectError::not_found("SALES_QUOTA_NOT_FOUND"));
        }
        let mut confirmed = None;
        let forecast = if let Some(key) = receipt_key(input.receipt_idempotency_key.as_deref())? {
            let event = crate::sales_forecast::receipt(&db, &self.tenant, key)
                .await
                .map_err(fail)?;
            if let Some(event) = event {
                let revision = event.revision().map_err(fail)?;
                if revision.source.quota.quota_id == quota && !event.original_request_id.is_empty()
                {
                    confirmed = Some(core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        original_request_id: event.original_request_id,
                        resource_version: revision.version,
                        ..Default::default()
                    });
                    Some(revision)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            crate::sales_forecast::get(&db, &self.tenant, &quota, input.version)
                .await
                .map_err(fail)?
        };
        let comparison = if let Some(version) = input.baseline_version {
            let selected = forecast
                .as_ref()
                .ok_or_else(|| ConnectError::not_found("SALES_FORECAST_NOT_FOUND"))?;
            let baseline = crate::sales_forecast::get(&db, &self.tenant, &quota, Some(version))
                .await
                .map_err(fail)?
                .ok_or_else(|| ConnectError::not_found("SALES_FORECAST_NOT_FOUND"))?;
            let result = selected
                .compare_scenarios(&baseline)
                .map_err(|e| ConnectError::internal(e.code))?;
            use crm_sales::ComparisonStatus as D;
            use sale_wire::SalesPerformanceComparisonStatus as W;
            let scenario_wire = |s: crm_sales::ForecastScenario| sale_wire::SalesForecastScenario {
                adjustment: Some(sale_wire::SalesForecastAdjustment {
                    name: s.adjustment.name,
                    adjustment_minor_units: s.adjustment.adjustment_minor_units,
                    reason: s.adjustment.reason,
                    ..Default::default()
                })
                .into(),
                total_minor_units_times_basis_points: s.total_minor_units_times_basis_points,
                ..Default::default()
            };
            Some(sale_wire::SalesForecastRevisionComparison {
                status: match result.status {
                    D::Comparable => W::SALES_PERFORMANCE_COMPARISON_STATUS_COMPARABLE,
                    D::DifferentSeries => W::SALES_PERFORMANCE_COMPARISON_STATUS_DIFFERENT_SERIES,
                    D::DifferentFormula => W::SALES_PERFORMANCE_COMPARISON_STATUS_DIFFERENT_FORMULA,
                }
                .into(),
                baseline: Some(Self::forecast_revision_wire(baseline)?).into(),
                factual_weighted_delta_minor_units_times_basis_points: result
                    .factual_weighted_delta,
                scenarios: result
                    .scenarios
                    .into_iter()
                    .map(|s| sale_wire::SalesForecastScenarioDelta {
                        name: s.name,
                        baseline: s.baseline.map(scenario_wire).into(),
                        selected: s.selected.map(scenario_wire).into(),
                        adjustment_delta_minor_units_times_basis_points: s.adjustment_delta,
                        total_delta_minor_units_times_basis_points: s.total_delta,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
        } else {
            None
        };
        let current_projection = input.version.is_none() && input.receipt_idempotency_key.is_none();
        let can_submit = current_projection
            && self.admin
            && !self.actor.starts_with("service:")
            && forecast.as_ref().is_none_or(|f| {
                matches!(
                    f.status,
                    crm_sales::ForecastDecision::Rejected | crm_sales::ForecastDecision::Superseded
                )
            });
        let mut allowed_actions = Vec::new();
        if current_projection && self.admin && !self.actor.starts_with("service:") {
            use crm_sales::ForecastDecision as D;
            use sale_wire::SalesForecastAction as W;
            if let Some(f) = &forecast {
                if f.status == D::Submitted && f.submitted_by != self.actor {
                    allowed_actions.push(W::SALES_FORECAST_ACTION_REVIEW.into());
                }
                if f.status == D::InReview && f.reviewer.as_deref() == Some(self.actor.as_str()) {
                    allowed_actions.push(W::SALES_FORECAST_ACTION_APPROVE.into());
                    allowed_actions.push(W::SALES_FORECAST_ACTION_REJECT.into());
                }
                if matches!(f.status, D::Submitted | D::InReview | D::Approved) {
                    allowed_actions.push(W::SALES_FORECAST_ACTION_SUPERSEDE.into());
                }
            }
        }
        let (history, next) =
            crate::sales_forecast::history(&db, &self.tenant, &quota, input.after_version, size)
                .await
                .map_err(fail)?;
        RpcResponse::ok(sale_wire::GetSalesForecastResponse {
            forecast: forecast
                .map(Self::forecast_revision_wire)
                .transpose()?
                .into(),
            history: history
                .into_iter()
                .map(Self::forecast_revision_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            next_after_version: next,
            confirmed_mutation: confirmed.into(),
            can_submit,
            allowed_actions,
            comparison: comparison.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn preview_sales_performance_report(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::PreviewSalesPerformanceReportRequest>,
    ) -> ServiceResult<sale_wire::PreviewSalesPerformanceReportResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.quota_id)?;
        let size = Self::performance_page_size(input.page_size)?;
        let (report, sources, _) = self
            .capture_performance(
                &id,
                input.quota_version,
                String::new(),
                "Live forecast".into(),
                Some(size + 1),
            )
            .await?;
        let more = sources.len() > size;
        RpcResponse::ok(sale_wire::PreviewSalesPerformanceReportResponse {
            report: Some(Self::report_wire(report)?).into(),
            more_forecast_sources: more,
            forecast_sources: sources
                .into_iter()
                .take(size)
                .map(Self::forecast_source_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_sales_performance_report(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::SaveSalesPerformanceReportRequest>,
    ) -> ServiceResult<sale_wire::SaveSalesPerformanceReportResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.report_id)?;
        let quota_id = Self::id(&input.quota_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let recipient = match (
            input.recipient_email.as_deref(),
            input.recipient_member_version,
        ) {
            (None, None) => None,
            (Some(email), Some(version))
                if !input.admin_only
                    && version > 0
                    && access_members::email(email).ok().as_deref() == Some(email) =>
            {
                Some((email, version))
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_REPORT_RECIPIENT_INVALID",
                ));
            }
        };
        let mut recipients = input
            .recipients
            .iter()
            .map(|r| crm_sales::ReportRecipient {
                email: r.email.clone(),
                member_version: r.member_version,
            })
            .collect::<Vec<_>>();
        recipients.sort_by(|a, b| a.email.cmp(&b.email));
        if !recipients.is_empty()
            && (input.admin_only
                || recipient.is_some()
                || recipients.len() > 20
                || recipients.windows(2).any(|p| p[0].email == p[1].email)
                || recipients.iter().any(|r| {
                    !r.valid()
                        || access_members::email(&r.email).ok().as_deref() != Some(r.email.as_str())
                }))
        {
            return Err(ConnectError::invalid_argument(
                "SALES_REPORT_RECIPIENT_INVALID",
            ));
        }
        let metric_fields = input
            .metric_fields
            .iter()
            .map(metric_field_domain)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if !crm_sales::ReportMetricField::valid_selection(&metric_fields) {
            return Err(ConnectError::invalid_argument(
                "SALES_REPORT_METRIC_SELECTION_INVALID",
            ));
        }
        let digest = sales_performance::digest(
            &id,
            &input.name,
            &quota_id,
            input.quota_version,
            input.admin_only,
            recipient,
            &recipients,
        );
        let digest = sales_performance::metric_digest(digest, &metric_fields);
        let db = self.d1()?;
        let preparation = || {
            diagnostics::mutation_preparation_failure(
                "SaveSalesPerformanceReport",
                &self.request_id,
            )
        };
        let actor_version =
            sales_performance::current_admin_version(&db, &self.tenant, &self.actor)
                .await
                .map_err(|_| preparation())?
                .ok_or_else(|| {
                    ConnectError::new(
                        connectrpc::ErrorCode::PermissionDenied,
                        "SALES_PERFORMANCE_REPORT_AUTHOR_DENIED",
                    )
                })?;
        let ctx = sales_performance::SaveContext {
            db: &db,
            tenant: &self.tenant,
            actor: &self.actor,
            actor_version: Some(actor_version),
            request_id: &self.request_id,
            key: &key,
            digest: &digest,
        };
        let prior = sales_performance::replay(&ctx)
            .await
            .map_err(|_| preparation())?;
        let saved = if let Some(saved) = prior {
            saved
        } else {
            if let Some((email, version)) = recipient
                && access_members::member_version(&db, &self.tenant, email)
                    .await
                    .map_err(|_| preparation())?
                    != Some(version)
            {
                return Err(ConnectError::aborted(
                    "SALES_REPORT_RECIPIENT_VERSION_CONFLICT",
                ));
            }
            for r in &recipients {
                if access_members::member_version(&db, &self.tenant, &r.email)
                    .await
                    .map_err(|_| preparation())?
                    != Some(r.member_version)
                {
                    return Err(ConnectError::aborted(
                        "SALES_REPORT_RECIPIENT_VERSION_CONFLICT",
                    ));
                }
            }
            let (mut report, sources, bridge_context) = self
                .capture_performance(&quota_id, input.quota_version, id, input.name, None)
                .await?;
            report.admin_only = input.admin_only;
            report.recipient_email = recipient.map(|(email, _)| email.to_owned());
            report.recipient_member_version = recipient.map(|(_, version)| version);
            report.recipients = recipients;
            report.metric_fields = metric_fields;
            sales_performance::save(&ctx, report, &sources, &bridge_context)
                .await
                .map_err(|_| preparation())?
        }
        .map_err(|failure| failure.connect("SaveSalesPerformanceReport", &self.request_id))?;
        let receipt = diagnostics::receipt(
            "SaveSalesPerformanceReport",
            &self.request_id,
            Some(&saved.original_request_id),
            1,
            saved.replayed,
            None,
        );
        RpcResponse::ok(sale_wire::SaveSalesPerformanceReportResponse {
            report: Some(Self::report_wire(saved.report)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn revoke_sales_report_recipient(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::RevokeSalesReportRecipientRequest>,
    ) -> ServiceResult<sale_wire::RevokeSalesReportRecipientResponse> {
        if !self.admin || self.actor.starts_with("service:") {
            return Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "SALES_REPORT_RECIPIENT_REVOKE_DENIED",
            ));
        }
        let input = req.to_owned_message();
        let id = Self::id(&input.report_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        if expected != Some(1) {
            return Err(ConnectError::aborted(
                "SALES_REPORT_RECIPIENT_REVOKE_CONFLICT",
            ));
        }
        if input.reason.is_empty()
            || input.reason.trim() != input.reason
            || input.reason.len() > 500
            || input.reason.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "SALES_REPORT_RECIPIENT_REASON_INVALID",
            ));
        }
        let db = self.d1()?;
        let digest = sales_performance::revocation_digest(
            &id,
            input.recipient_email.as_deref(),
            &input.reason,
            &self.actor,
        );
        let ctx = sales_performance::SaveContext {
            db: &db,
            tenant: &self.tenant,
            actor: &self.actor,
            actor_version: None,
            request_id: &self.request_id,
            key: &key,
            digest: &digest,
        };
        let (saved, replayed) = sales_performance::revoke_recipient(
            &ctx,
            &id,
            input.recipient_email.as_deref(),
            &input.reason,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_preparation_failure(
                "RevokeSalesReportRecipient",
                &self.request_id,
            )
        })?
        .map_err(|failure| failure.connect("RevokeSalesReportRecipient", &self.request_id))?;
        let receipt = diagnostics::receipt(
            "RevokeSalesReportRecipient",
            &self.request_id,
            Some(&saved.request_id),
            2,
            replayed,
            None,
        );
        RpcResponse::ok(sale_wire::RevokeSalesReportRecipientResponse {
            revocation: Some(Self::recipient_revocation_wire(saved)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn schedule_sales_report_delivery(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ScheduleSalesReportDeliveryRequest>,
    ) -> ServiceResult<sale_wire::ScheduleSalesReportDeliveryResponse> {
        if !self.admin || self.actor.starts_with("service:") {
            return Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "SALES_REPORT_DELIVERY_DENIED",
            ));
        }
        let input = req.to_owned_message();
        let id = Self::id(&input.delivery_id)?;
        let report_id = Self::id(&input.report_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let recipient = input
            .recipient
            .as_option()
            .map(|recipient| crm_sales::ReportRecipient {
                email: recipient.email.clone(),
                member_version: recipient.member_version,
            })
            .filter(crm_sales::ReportRecipient::valid)
            .ok_or_else(|| ConnectError::invalid_argument("SALES_REPORT_RECIPIENT_INVALID"))?;
        let db = self.d1()?;
        let (row, replayed) = crate::sales_report_delivery::schedule(
            &db,
            &crate::sales_report_delivery::Intent {
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
                id: &id,
                report_id: &report_id,
                recipient: &recipient,
                due_at: input.due_at_unix_nanos,
                key: &key,
            },
            crate::now_nanos(),
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_preparation_failure(
                "ScheduleSalesReportDelivery",
                &self.request_id,
            )
        })?
        .map_err(|failure| failure.connect("ScheduleSalesReportDelivery", &self.request_id))?;
        let receipt = diagnostics::receipt(
            "ScheduleSalesReportDelivery",
            &self.request_id,
            Some(&row.request_id),
            1,
            replayed,
            None,
        );
        RpcResponse::ok(sale_wire::ScheduleSalesReportDeliveryResponse {
            delivery: Some(delivery_wire(row)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_sales_report_deliveries(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesReportDeliveriesRequest>,
    ) -> ServiceResult<sale_wire::ListSalesReportDeliveriesResponse> {
        let input = req.to_owned_message();
        let report_id = if input.report_id.is_empty() {
            None
        } else {
            Some(Self::id(&input.report_id)?)
        };
        let size = Self::performance_page_size(input.page.page_size)?;
        let after = &input.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let db = self.d1()?;
        if let Some(report_id) = &report_id {
            sales_performance::get_visible(&db, &self.tenant, report_id, self.admin, &self.actor)
                .await
                .map_err(|_| ConnectError::internal("SALES_REPORT_DELIVERY_READ_FAILED"))?
                .ok_or_else(|| ConnectError::not_found("SALES_PERFORMANCE_REPORT_NOT_FOUND"))?;
        }
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        if key.is_some() && (!self.admin || !after.is_empty() || report_id.is_none()) {
            return Err(ConnectError::invalid_argument(
                "SALES_REPORT_DELIVERY_RECEIPT_INVALID",
            ));
        }
        let mut rows = crate::sales_report_delivery::list(
            &db,
            &crate::sales_report_delivery::ListScope {
                tenant: &self.tenant,
                actor: &self.actor,
                admin: self.admin,
                report_id: report_id.as_deref(),
                after,
                size,
                receipt_key: key,
            },
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_REPORT_DELIVERY_READ_FAILED"))?;
        let next = if rows.len() > size {
            rows.pop();
            rows.last().map(|row| row.id.clone()).unwrap_or_default()
        } else {
            String::new()
        };
        let confirmed = key
            .and(rows.first())
            .map(|row| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                original_request_id: row.request_id.clone(),
                resource_version: 1,
                ..Default::default()
            });
        RpcResponse::ok(sale_wire::ListSalesReportDeliveriesResponse {
            deliveries: rows
                .into_iter()
                .map(delivery_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_business_report_definition(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::SaveBusinessReportDefinitionRequest>,
    ) -> ServiceResult<sale_wire::SaveBusinessReportDefinitionResponse> {
        RpcResponse::ok(
            self.save_business_definition(req.to_owned_message())
                .await?,
        )
    }

    #[worker::send]
    async fn get_business_report_definition(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetBusinessReportDefinitionRequest>,
    ) -> ServiceResult<sale_wire::GetBusinessReportDefinitionResponse> {
        RpcResponse::ok(self.get_business_definition(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn list_business_report_definitions(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListBusinessReportDefinitionsRequest>,
    ) -> ServiceResult<sale_wire::ListBusinessReportDefinitionsResponse> {
        RpcResponse::ok(
            self.list_business_definition(req.to_owned_message())
                .await?,
        )
    }

    #[worker::send]
    async fn get_business_report(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetBusinessReportRequest>,
    ) -> ServiceResult<sale_wire::GetBusinessReportResponse> {
        RpcResponse::ok(self.business_report(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn get_sales_performance_report(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesPerformanceReportRequest>,
    ) -> ServiceResult<sale_wire::GetSalesPerformanceReportResponse> {
        RpcResponse::ok(self.read_performance_report(req.to_owned_message()).await?)
    }

    #[worker::send]
    async fn list_sales_performance_reports(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesPerformanceReportsRequest>,
    ) -> ServiceResult<sale_wire::ListSalesPerformanceReportsResponse> {
        let input = req.to_owned_message();
        let size = Self::performance_page_size(input.page.page_size)?;
        if !input.page.page_token.is_empty() {
            Self::id(&input.page.page_token)?;
        }
        if let Some(id) = &input.quota_id {
            Self::id(id)?;
        }
        let (reports, next) = sales_performance::list(
            &self.d1()?,
            &self.tenant,
            input.quota_id.as_deref(),
            &input.page.page_token,
            size,
            self.admin,
            &self.actor,
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_PERFORMANCE_REPORT_LIST_FAILED"))?;
        RpcResponse::ok(sale_wire::ListSalesPerformanceReportsResponse {
            reports: reports
                .into_iter()
                .map(|report| self.visible_report_wire(report))
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_sales_routing_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateSalesRoutingRuleRequest>,
    ) -> ServiceResult<sale_wire::CreateSalesRoutingRuleResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.rule_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_ROUTING_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::routing_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "CreateSalesRoutingRule",
                &self.request_id,
                "SALES_ROUTING_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("CreateSalesRoutingRule", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::CreateSalesRoutingRuleResponse {
            rule: Some(Self::routing_rule_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_sales_routing_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateSalesRoutingRuleRequest>,
    ) -> ServiceResult<sale_wire::UpdateSalesRoutingRuleResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.rule_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_ROUTING_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::routing_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateSalesRoutingRule",
                &self.request_id,
                "SALES_ROUTING_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("UpdateSalesRoutingRule", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::UpdateSalesRoutingRuleResponse {
            rule: Some(Self::routing_rule_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sales_routing_rule(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesRoutingRuleRequest>,
    ) -> ServiceResult<sale_wire::GetSalesRoutingRuleResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.rule_id)?;
        let db = self.d1()?;
        let kind = sales_territories::Kind::RoutingRule;
        let record = sales_territories::get(&db, &self.tenant, kind, &id)
            .await
            .map_err(|_| ConnectError::internal("SALES_ROUTING_READ_FAILED"))?
            .ok_or_else(|| ConnectError::not_found("SALES_ROUTING_RULE_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::RoutingRule)
                    .await
                    .map_err(|_| ConnectError::unavailable("SALES_ROUTING_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, &id, &self.request_id, |state| {
                    let record = kind.decode(state)?;
                    Ok((record.id().to_owned(), record.version()))
                })
                .map_err(|_| ConnectError::unavailable("SALES_ROUTING_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(sale_wire::GetSalesRoutingRuleResponse {
            rule: Some(Self::routing_rule_wire(record)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_sales_routing_rules(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesRoutingRulesRequest>,
    ) -> ServiceResult<sale_wire::ListSalesRoutingRulesResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if !req.page.page_token.is_empty() {
            Self::id(req.page.page_token)?;
        }
        let (items, next) = sales_territories::list(
            &self.d1()?,
            &self.tenant,
            sales_territories::Kind::RoutingRule,
            sales_territories::Filter {
                after: req.page.page_token,
                limit: size as usize,
                include_archived: req.include_archived,
                territory_id: None,
                primary_owner: None,
            },
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_ROUTING_LIST_FAILED"))?;
        RpcResponse::ok(sale_wire::ListSalesRoutingRulesResponse {
            rules: items
                .into_iter()
                .map(Self::routing_rule_wire)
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
    async fn preview_sales_routing(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::PreviewSalesRoutingRequest>,
    ) -> ServiceResult<sale_wire::PreviewSalesRoutingResponse> {
        let input = req.to_owned_message();
        let stage = input
            .stage
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("stage required"))?;
        let (pipeline_id, stage_id) = Self::stage(stage);
        let facts = crm_sales::SalesRoutingFacts {
            account_id: Self::id(&input.account_id)?,
            pipeline_id,
            stage_id,
            territory_id: input.territory_id.clone(),
            currency_code: input.amount.as_option().map(|m| m.currency_code.clone()),
            amount_minor_units: input.amount.as_option().map(|m| m.minor_units),
        };
        let result = sales_routing::resolve(&self.d1()?, &self.tenant, &facts)
            .await
            .map_err(|_| ConnectError::internal("SALES_ROUTING_PREVIEW_FAILED"))?
            .map_err(|e| {
                if e.category == crm_module_sdk::ErrorCategory::Conflict {
                    ConnectError::new(connectrpc::ErrorCode::Aborted, e.code)
                } else {
                    ConnectError::invalid_argument(e.code)
                }
            })?;
        RpcResponse::ok(sale_wire::PreviewSalesRoutingResponse {
            decision: Some(Self::routing_decision_wire(&result.decision)).into(),
            expected_decision: result.fingerprint,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_territory(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateTerritoryRequest>,
    ) -> ServiceResult<sale_wire::CreateTerritoryResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.territory_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_COVERAGE_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::territory_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "CreateTerritory",
                &self.request_id,
                "SALES_COVERAGE_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("CreateTerritory", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::CreateTerritoryResponse {
            territory: Some(Self::territory_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_territory(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateTerritoryRequest>,
    ) -> ServiceResult<sale_wire::UpdateTerritoryResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.territory_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_COVERAGE_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::territory_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateTerritory",
                &self.request_id,
                "SALES_COVERAGE_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("UpdateTerritory", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::UpdateTerritoryResponse {
            territory: Some(Self::territory_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_territory(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetTerritoryRequest>,
    ) -> ServiceResult<sale_wire::GetTerritoryResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.territory_id)?;
        let db = self.d1()?;
        let kind = sales_territories::Kind::Territory;
        let record = sales_territories::get(&db, &self.tenant, kind, &id)
            .await
            .map_err(|_| ConnectError::internal("Sales coverage read failed"))?;
        let record = record.ok_or_else(|| ConnectError::not_found("SALES_TERRITORY_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::Territory)
                    .await
                    .map_err(|_| ConnectError::unavailable("SALES_COVERAGE_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, &id, &self.request_id, |state| {
                    let record = kind.decode(state)?;
                    Ok((record.id().to_owned(), record.version()))
                })
                .map_err(|_| ConnectError::unavailable("SALES_COVERAGE_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(sale_wire::GetTerritoryResponse {
            territory: Some(Self::territory_wire(record)?).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_territories(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListTerritoriesRequest>,
    ) -> ServiceResult<sale_wire::ListTerritoriesResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if !req.page.page_token.is_empty() {
            Self::id(req.page.page_token)?;
        }
        let (items, next) = sales_territories::list(
            &self.d1()?,
            &self.tenant,
            sales_territories::Kind::Territory,
            sales_territories::Filter {
                after: req.page.page_token,
                limit: size as usize,
                include_archived: req.include_archived,
                territory_id: None,
                primary_owner: None,
            },
        )
        .await
        .map_err(|_| ConnectError::internal("Sales coverage list failed"))?;
        RpcResponse::ok(sale_wire::ListTerritoriesResponse {
            territories: items
                .into_iter()
                .map(Self::territory_wire)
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
    async fn create_sales_account_assignment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateSalesAccountAssignmentRequest>,
    ) -> ServiceResult<sale_wire::CreateSalesAccountAssignmentResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.account_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), true)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_COVERAGE_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::assignment_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "CreateSalesAccountAssignment",
                &self.request_id,
                "SALES_COVERAGE_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("CreateSalesAccountAssignment", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::CreateSalesAccountAssignmentResponse {
            assignment: Some(Self::assignment_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_sales_account_assignment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateSalesAccountAssignmentRequest>,
    ) -> ServiceResult<sale_wire::UpdateSalesAccountAssignmentResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.account_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let cfg = input.configuration.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("SALES_COVERAGE_CONFIGURATION_REQUIRED")
        })?;
        let record = Self::assignment_draft(id, cfg)?;
        let db = self.d1()?;
        let saved = sales_territories::mutate(
            &sales_territories::Context {
                db: &db,
                tenant: &self.tenant,
                actor: &self.actor,
                request_id: &self.request_id,
            },
            record,
            &key,
            expected,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateSalesAccountAssignment",
                &self.request_id,
                "SALES_COVERAGE_WRITE_FAILED",
            )
        })?
        .map_err(|failure| failure.connect("UpdateSalesAccountAssignment", &self.request_id))?;
        let receipt = self.coverage_receipt(&saved);
        RpcResponse::ok(sale_wire::UpdateSalesAccountAssignmentResponse {
            assignment: Some(Self::assignment_wire(saved.record)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sales_account_assignment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesAccountAssignmentRequest>,
    ) -> ServiceResult<sale_wire::GetSalesAccountAssignmentResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.account_id)?;
        let db = self.d1()?;
        let kind = sales_territories::Kind::Assignment;
        if accounts::load(&db, &self.tenant, &id)
            .await
            .map_err(|_| ConnectError::internal("Account read failed"))?
            .is_none()
        {
            return Err(ConnectError::not_found("CUSTOMER_ACCOUNTS_NOT_FOUND"));
        }
        let record = sales_territories::get(&db, &self.tenant, kind, &id)
            .await
            .map_err(|_| ConnectError::internal("Sales coverage read failed"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::AccountAssignment)
                    .await
                    .map_err(|_| ConnectError::unavailable("SALES_COVERAGE_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, &id, &self.request_id, |state| {
                    let record = kind.decode(state)?;
                    Ok((record.id().to_owned(), record.version()))
                })
                .map_err(|_| ConnectError::unavailable("SALES_COVERAGE_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(sale_wire::GetSalesAccountAssignmentResponse {
            assignment: record.map(Self::assignment_wire).transpose()?.into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_sales_account_assignments(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesAccountAssignmentsRequest>,
    ) -> ServiceResult<sale_wire::ListSalesAccountAssignmentsResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if !req.page.page_token.is_empty() {
            Self::id(req.page.page_token)?;
        }
        let after = req.page.page_token.to_owned();
        let include_archived = req.include_archived;
        let input = req.to_owned_message();
        let owner = Self::owner_scope(input.primary_owner_filter.as_option())?;
        if let Some(id) = &input.territory_id {
            Self::id(id)?;
        }
        let (items, next) = sales_territories::list(
            &self.d1()?,
            &self.tenant,
            sales_territories::Kind::Assignment,
            sales_territories::Filter {
                after: &after,
                limit: size as usize,
                include_archived,
                territory_id: input.territory_id.as_deref(),
                primary_owner: owner.as_ref(),
            },
        )
        .await
        .map_err(|_| ConnectError::internal("Sales coverage list failed"))?;
        RpcResponse::ok(sale_wire::ListSalesAccountAssignmentsResponse {
            assignments: items
                .into_iter()
                .map(Self::assignment_wire)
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
    async fn create_sales_view(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateSalesViewRequest>,
    ) -> ServiceResult<sale_wire::CreateSalesViewResponse> {
        let input = req.to_owned_message();
        Self::id(&input.view_id)?;
        let status = Self::view_status(input.status)?;
        if let Some(id) = &input.account_id {
            AccountV2Service::valid_id(id)?;
        }
        if let Some(id) = &input.pipeline_id {
            Self::pipeline_id(id)?;
        }
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = sales_views::create(
            sales_views::CreateInput {
                view_id: input.view_id,
                name: input.name,
                pipeline_id: input.pipeline_id,
                status,
                account_id: input.account_id,
                owner_filter: Self::owner_scope(input.owner_filter.as_option())?,
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Sales view D1 create failed"))?
        .map_err(|failure| failure.connect("CreateSalesView", &self.request_id))?;
        RpcResponse::ok(sale_wire::CreateSalesViewResponse {
            view: Some(Self::view(&saved.value)).into(),
            receipt: Some(self.view_receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn update_sales_view(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateSalesViewRequest>,
    ) -> ServiceResult<sale_wire::UpdateSalesViewResponse> {
        let input = req.to_owned_message();
        Self::id(&input.view_id)?;
        let status = Self::view_status(input.status)?;
        if let Some(id) = &input.account_id {
            AccountV2Service::valid_id(id)?;
        }
        if let Some(id) = &input.pipeline_id {
            Self::pipeline_id(id)?;
        }
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = sales_views::update(
            sales_views::UpdateInput {
                view_id: input.view_id,
                expected_version: version.unwrap_or_default(),
                name: input.name,
                pipeline_id: input.pipeline_id,
                status,
                account_id: input.account_id,
                owner_filter: Self::owner_scope(input.owner_filter.as_option())?,
                archived: input.archived,
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Sales view D1 update failed"))?
        .map_err(|failure| failure.connect("UpdateSalesView", &self.request_id))?;
        RpcResponse::ok(sale_wire::UpdateSalesViewResponse {
            view: Some(Self::view(&saved.value)).into(),
            receipt: Some(self.view_receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_sales_view(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetSalesViewRequest>,
    ) -> ServiceResult<sale_wire::GetSalesViewResponse> {
        let input = req.to_owned_message();
        Self::id(&input.view_id)?;
        let db = self.d1()?;
        let value = match input.version {
            Some(version) => {
                if version <= 0 || input.receipt_idempotency_key.is_some() {
                    return Err(ConnectError::invalid_argument(
                        "SALES_VIEW_REVISION_SELECTOR_INVALID",
                    ));
                }
                sales_views::get_revision(&db, &self.tenant, &input.view_id, version).await
            }
            None => sales_views::get(&db, &self.tenant, &input.view_id).await,
        }
        .map_err(|_| {
            diagnostics::read_failure(
                &self.request_id,
                diagnostics::Phase::SalesViewRead,
                diagnostics::ReadFailureReason::InternalReadError,
            );
            ConnectError::internal("Sales view D1 read failed")
        })?
        .ok_or_else(|| ConnectError::not_found("SALES_VIEW_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::SalesView)
                    .await
                    .map_err(|_| {
                        diagnostics::read_failure(
                            &self.request_id,
                            diagnostics::Phase::SalesViewReceiptLookup,
                            diagnostics::ReadFailureReason::InternalReadError,
                        );
                        ConnectError::unavailable("SALES_VIEW_RECEIPT_READ_FAILED")
                    })?;
                crud_commit_evidence(row, &input.view_id, &self.request_id, |state| {
                    let view = crm_sales::SalesDealView::decode(state.as_bytes())
                        .map_err(|error| worker::Error::RustError(error.code))?;
                    Ok((view.view_id, view.version))
                })
                .map_err(|_| {
                    diagnostics::read_failure(
                        &self.request_id,
                        diagnostics::Phase::SalesViewReceiptDecode,
                        diagnostics::ReadFailureReason::SalesStateDecodeFailed,
                    );
                    ConnectError::unavailable("SALES_VIEW_RECEIPT_READ_FAILED")
                })?
            }
        };
        RpcResponse::ok(sale_wire::GetSalesViewResponse {
            view: Some(Self::view(&value)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_sales_views(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListSalesViewsRequest>,
    ) -> ServiceResult<sale_wire::ListSalesViewsResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let cursor = &req.page.page_token;
        if !cursor.is_empty() {
            Self::id(cursor)?;
        }
        let (views, next) = sales_views::list(
            &self.d1()?,
            &self.tenant,
            cursor,
            size as usize,
            req.include_archived,
        )
        .await
        .map_err(|_| ConnectError::internal("Sales view D1 list failed"))?;
        RpcResponse::ok(sale_wire::ListSalesViewsResponse {
            views: views.iter().map(Self::view).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn create_pipeline(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreatePipelineRequest>,
    ) -> ServiceResult<sale_wire::CreatePipelineResponse> {
        let input = req.to_owned_message();
        Self::pipeline_id(&input.pipeline_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = sales_pipelines::create(
            sales_pipelines::CreateInput {
                pipeline_id: input.pipeline_id,
                name: input.name,
                stages: Self::stage_inputs(&input.stages)?,
                clone_from: input.clone_from.as_option().map(|origin| {
                    crm_sales::PipelineRevision {
                        pipeline_id: origin.pipeline_id.clone(),
                        version: origin.version,
                    }
                }),
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Pipeline D1 create failed"))?
        .map_err(|failure| failure.connect("CreatePipeline", &self.request_id))?;
        RpcResponse::ok(sale_wire::CreatePipelineResponse {
            pipeline: Some(Self::pipeline(&saved.value)).into(),
            receipt: Some(self.pipeline_receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn update_pipeline(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdatePipelineRequest>,
    ) -> ServiceResult<sale_wire::UpdatePipelineResponse> {
        let input = req.to_owned_message();
        Self::pipeline_id(&input.pipeline_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = sales_pipelines::update(
            sales_pipelines::UpdateInput {
                pipeline_id: input.pipeline_id,
                expected_version: version.unwrap_or_default(),
                name: input.name,
                stages: Self::stage_inputs(&input.stages)?,
                archived: input.archived,
                migration: input
                    .migration
                    .iter()
                    .map(|mapping| crm_sales::StageMigrationMapping {
                        source_stage_id: mapping.source_stage_id.clone(),
                        target_stage_id: mapping.target_stage_id.clone(),
                        reason_code: mapping.reason_code.clone(),
                    })
                    .collect(),
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| ConnectError::internal("Pipeline D1 update failed"))?
        .map_err(|failure| failure.connect("UpdatePipeline", &self.request_id))?;
        RpcResponse::ok(sale_wire::UpdatePipelineResponse {
            pipeline: Some(Self::pipeline(&saved.value)).into(),
            receipt: Some(self.pipeline_receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_pipeline(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetPipelineRequest>,
    ) -> ServiceResult<sale_wire::GetPipelineResponse> {
        let input = req.to_owned_message();
        Self::pipeline_id(&input.pipeline_id)?;
        let db = self.d1()?;
        let history = input.history.as_option();
        if let Some(page) = history
            && (input.version.is_some()
                || input.receipt_idempotency_key.is_some()
                || page.page_size > 25
                || page.before_version.is_some_and(|version| version <= 0))
        {
            return Err(ConnectError::invalid_argument(
                "SALES_PIPELINE_HISTORY_SELECTOR_INVALID",
            ));
        }
        let pipeline = match input.version {
            Some(version) => {
                if version <= 0 || input.receipt_idempotency_key.is_some() {
                    return Err(ConnectError::invalid_argument(
                        "SALES_PIPELINE_REVISION_SELECTOR_INVALID",
                    ));
                }
                sales_pipelines::get_revision(&db, &self.tenant, &input.pipeline_id, version).await
            }
            None => sales_pipelines::get(&db, &self.tenant, &input.pipeline_id).await,
        }
        .map_err(|_| {
            diagnostics::read_failure(
                &self.request_id,
                diagnostics::Phase::SalesPipelineRead,
                diagnostics::ReadFailureReason::InternalReadError,
            );
            ConnectError::internal("Pipeline D1 get failed")
        })?
        .ok_or_else(|| ConnectError::not_found("SALES_PIPELINE_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.tenant, key, CrudReceiptOwner::Pipeline)
                    .await
                    .map_err(|_| {
                        diagnostics::read_failure(
                            &self.request_id,
                            diagnostics::Phase::SalesPipelineReceiptLookup,
                            diagnostics::ReadFailureReason::InternalReadError,
                        );
                        ConnectError::unavailable("SALES_PIPELINE_RECEIPT_READ_FAILED")
                    })?;
                crud_commit_evidence(row, &input.pipeline_id, &self.request_id, |state| {
                    let pipeline = crm_sales::SalesPipeline::decode(state.as_bytes())
                        .map_err(|error| worker::Error::RustError(error.code))?;
                    Ok((pipeline.pipeline_id, pipeline.version))
                })
                .map_err(|_| {
                    diagnostics::read_failure(
                        &self.request_id,
                        diagnostics::Phase::SalesPipelineReceiptDecode,
                        diagnostics::ReadFailureReason::SalesStateDecodeFailed,
                    );
                    ConnectError::unavailable("SALES_PIPELINE_RECEIPT_READ_FAILED")
                })?
            }
        };
        let history = if let Some(page) = history {
            let size = if page.page_size == 0 {
                10
            } else {
                page.page_size
            };
            let (publications, next) = sales_pipelines::publication_page(
                &db,
                &self.tenant,
                &pipeline,
                page.before_version,
                size as usize,
            )
            .await
            .map_err(|_| {
                diagnostics::read_failure(
                    &self.request_id,
                    diagnostics::Phase::SalesPipelineRead,
                    diagnostics::ReadFailureReason::InternalReadError,
                );
                ConnectError::unavailable("SALES_PIPELINE_HISTORY_READ_FAILED")
            })?;
            Some(sale_wire::PipelinePublicationPage {
                publications: publications
                    .into_iter()
                    .map(|value| sale_wire::PipelinePublication {
                        version: value.version,
                        name: value.name,
                        archived: value.archived,
                        ..Default::default()
                    })
                    .collect(),
                next_before_version: next,
                ..Default::default()
            })
        } else {
            None
        };
        RpcResponse::ok(sale_wire::GetPipelineResponse {
            pipeline: Some(Self::pipeline(&pipeline)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            history: history.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_pipelines(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListPipelinesRequest>,
    ) -> ServiceResult<sale_wire::ListPipelinesResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let cursor = &req.page.page_token;
        if !cursor.is_empty() {
            Self::pipeline_id(cursor)?;
        }
        let (pipelines, next) = sales_pipelines::list(
            &self.d1()?,
            &self.tenant,
            cursor,
            size as usize,
            req.include_archived,
        )
        .await
        .map_err(|_| ConnectError::internal("Pipeline D1 list failed"))?;
        RpcResponse::ok(sale_wire::ListPipelinesResponse {
            pipelines: pipelines.iter().map(Self::pipeline).collect(),
            currencies: if cursor.is_empty() {
                crm_core_contracts::CurrencyCode::catalog()
                    .into_iter()
                    .map(|currency| core_v2::CurrencyDefinition {
                        currency_code: currency.as_str().to_owned(),
                        minor_unit_exponent: Some(u32::from(currency.exponent())),
                        ..Default::default()
                    })
                    .collect()
            } else {
                Vec::new()
            },
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_stage_deals(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListStageDealsRequest>,
    ) -> ServiceResult<sale_wire::ListStageDealsResponse> {
        Self::pipeline_id(req.pipeline_id)?;
        crm_sales::StageId::try_new(req.stage_id.to_owned())
            .map_err(|_| ConnectError::invalid_argument("SALES_STAGE_ID_INVALID"))?;
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let cursor = &req.page.page_token;
        if !cursor.is_empty() {
            Self::id(cursor)?;
        }
        let status = match req.status {
            None => None,
            Some(raw) => Some(match raw {
                x if x == sale_wire::DealStatus::DEAL_STATUS_OPEN => DomainDealStatus::Open,
                x if x == sale_wire::DealStatus::DEAL_STATUS_WON => DomainDealStatus::Won,
                x if x == sale_wire::DealStatus::DEAL_STATUS_LOST => DomainDealStatus::Lost,
                _ => return Err(ConnectError::invalid_argument("invalid DealStatus filter")),
            }),
        };
        if let Some(id) = req.account_id {
            AccountV2Service::valid_id(id)?;
        }
        let db = self.d1()?;
        let pipeline = sales_pipelines::get(&db, &self.tenant, req.pipeline_id)
            .await
            .map_err(|_| ConnectError::internal("Pipeline D1 read failed"))?
            .ok_or_else(|| ConnectError::not_found("SALES_PIPELINE_NOT_FOUND"))?;
        if pipeline.stage(req.stage_id).is_none() {
            return Err(ConnectError::not_found("SALES_PIPELINE_STAGE_NOT_FOUND"));
        }
        let input = req.to_owned_message();
        let owner_filter = Self::owner_scope(input.owner_filter.as_option())?;
        let (list, next, total_count, currency_totals) = sales_deals::list_stage_page(
            &db,
            &self.tenant,
            sales_deals::StageListQuery {
                pipeline_id: req.pipeline_id,
                stage_id: req.stage_id,
                after: cursor,
                limit: size as usize,
                status,
                account: req.account_id,
                owner_filter: owner_filter.as_ref(),
            },
        )
        .await
        .map_err(|error| {
            diagnostics::read_failure(&self.request_id, diagnostics::Phase::SalesStageList, error);
            ConnectError::internal("Sales D1 stage list failed")
        })?;
        let deals = list
            .iter()
            .map(Self::convert)
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        let stage_timings =
            sales_deals::stage_page_timing(&db, &self.tenant, &pipeline, req.stage_id, &list)
                .await
                .map_err(|_| {
                    diagnostics::read_failure(
                        &self.request_id,
                        diagnostics::Phase::SalesStageList,
                        diagnostics::ReadFailureReason::InternalReadError,
                    );
                    ConnectError::unavailable("SALES_STAGE_TIMING_READ_FAILED")
                })?;
        RpcResponse::ok(sale_wire::ListStageDealsResponse {
            stage_timings: stage_timings
                .into_iter()
                .map(|(deal_id, timing)| sale_wire::DealStageTimingProjection {
                    deal_id,
                    timing: Some(Self::stage_timing_wire(timing)).into(),
                    ..Default::default()
                })
                .collect(),
            account_names: self
                .account_page_names(&db, &deals)
                .await?
                .into_iter()
                .collect(),
            deal_capabilities: self.capability_page(&db, &list).await?,
            deals,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            total_count,
            currency_totals: currency_totals
                .into_iter()
                .map(|total| sale_wire::StageCurrencyTotal {
                    currency_code: total.currency_code,
                    total_minor_units: total.total_minor_units.to_string(),
                    amount_deal_count: total.amount_deal_count,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_pipeline_metrics(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetPipelineMetricsRequest>,
    ) -> ServiceResult<sale_wire::GetPipelineMetricsResponse> {
        Self::pipeline_id(req.pipeline_id)?;
        let status = match req.status {
            None => None,
            Some(raw) => Some(match raw {
                x if x == sale_wire::DealStatus::DEAL_STATUS_OPEN => DomainDealStatus::Open,
                x if x == sale_wire::DealStatus::DEAL_STATUS_WON => DomainDealStatus::Won,
                x if x == sale_wire::DealStatus::DEAL_STATUS_LOST => DomainDealStatus::Lost,
                _ => return Err(ConnectError::invalid_argument("invalid DealStatus filter")),
            }),
        };
        if let Some(id) = req.account_id {
            AccountV2Service::valid_id(id)?;
        }
        let db = self.d1()?;
        if sales_pipelines::get(&db, &self.tenant, req.pipeline_id)
            .await
            .map_err(|_| ConnectError::internal("Pipeline D1 read failed"))?
            .is_none()
        {
            return Err(ConnectError::not_found("SALES_PIPELINE_NOT_FOUND"));
        }
        let input = req.to_owned_message();
        let period = sales_analysis_period(input.analysis_period.as_option())?;
        let owner_filter = Self::owner_scope(input.owner_filter.as_option())?;
        let metrics = sales_deals::pipeline_metrics(
            &db,
            &self.tenant,
            req.pipeline_id,
            status,
            req.account_id,
            period,
            owner_filter.as_ref(),
        )
        .await
        .map_err(|error| {
            diagnostics::read_failure(&self.request_id, diagnostics::Phase::SalesMetrics, error);
            ConnectError::internal("Sales D1 metrics read failed")
        })?;
        let as_status = |value: DomainDealStatus| match value {
            DomainDealStatus::Open => sale_wire::DealStatus::DEAL_STATUS_OPEN,
            DomainDealStatus::Won => sale_wire::DealStatus::DEAL_STATUS_WON,
            DomainDealStatus::Lost => sale_wire::DealStatus::DEAL_STATUS_LOST,
        };
        let forecast_category_metric =
            |row: sales_deals::ForecastCategoryMetric| sale_wire::ForecastCategoryMetric {
                category: Self::forecast_wire(row.category).into(),
                deal_count: row.deal_count,
                stage_default_count: row.stage_default_count,
                manual_count: row.manual_count,
                ..Default::default()
            };
        let forecast_currency_metric =
            |row: sales_deals::ForecastCurrencyMetric| sale_wire::ForecastCurrencyMetric {
                category: Self::forecast_wire(row.category).into(),
                currency_code: row.currency_code,
                total_minor_units: row.total_minor_units.to_string(),
                weighted_minor_units_times_basis_points: row
                    .weighted_minor_units_times_basis_points
                    .to_string(),
                amount_deal_count: row.amount_deal_count,
                ..Default::default()
            };
        RpcResponse::ok(sale_wire::GetPipelineMetricsResponse {
            pipeline_id: req.pipeline_id.to_owned(),
            total_deal_count: metrics.total_deal_count,
            statuses: metrics
                .statuses
                .into_iter()
                .map(|row| sale_wire::PipelineStatusMetric {
                    stage_id: row.stage_id,
                    status: as_status(row.status).into(),
                    deal_count: row.deal_count,
                    ..Default::default()
                })
                .collect(),
            currencies: metrics
                .currencies
                .into_iter()
                .map(|row| sale_wire::PipelineCurrencyMetric {
                    stage_id: row.stage_id,
                    status: as_status(row.status).into(),
                    currency_code: row.currency_code,
                    total_minor_units: row.total_minor_units.to_string(),
                    weighted_minor_units_times_basis_points: row
                        .weighted_minor_units_times_basis_points
                        .to_string(),
                    amount_deal_count: row.amount_deal_count,
                    ..Default::default()
                })
                .collect(),
            operational: metrics
                .operational
                .into_iter()
                .map(|row| sale_wire::PipelineOperationalMetric {
                    stage_id: row.stage_id,
                    status: as_status(row.status).into(),
                    overdue_expected_close_count: row.overdue_expected_close_count,
                    due_next_30_days_count: row.due_next_30_days_count,
                    due_later_count: row.due_later_count,
                    no_expected_close_count: row.no_expected_close_count,
                    known_stage_age_count: row.known_stage_age_count,
                    total_stage_age_seconds: row.total_stage_age_seconds.to_string(),
                    overdue_linked_task_count: row.overdue_linked_task_count,
                    ..Default::default()
                })
                .collect(),
            forecast_categories: metrics
                .forecast_categories
                .into_iter()
                .map(forecast_category_metric)
                .collect(),
            forecast_currencies: metrics
                .forecast_currencies
                .into_iter()
                .map(forecast_currency_metric)
                .collect(),
            undated_forecast_categories: metrics
                .undated_forecast_categories
                .into_iter()
                .map(forecast_category_metric)
                .collect(),
            undated_forecast_currencies: metrics
                .undated_forecast_currencies
                .into_iter()
                .map(forecast_currency_metric)
                .collect(),
            closed_outcomes: metrics.closed_outcomes.map(closed_outcome_metric).into(),
            analysis_period: input.analysis_period,
            as_of_unix_seconds: metrics.as_of_unix_seconds,
            ..Default::default()
        })
    }
    #[worker::send]
    async fn create_deal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CreateDealRequest>,
    ) -> ServiceResult<sale_wire::CreateDealResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.d1()?;
        let saved = sales_deals::create_typed(
            deal_create_input(input)?,
            &key,
            &db,
            &self.tenant,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| diagnostics::mutation_preparation_failure("CreateDeal", &self.request_id))?
        .map_err(|failure| diagnostics::mutation_error("CreateDeal", &self.request_id, failure))?;
        RpcResponse::ok(sale_wire::CreateDealResponse {
            deal: Some(Self::convert(&saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "CreateDeal",
                &self.request_id,
                saved.original_request_id.as_deref(),
                saved.deal.version(),
                saved.replayed,
                saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_opportunity_participant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::SetOpportunityParticipantRequest>,
    ) -> ServiceResult<sale_wire::SetOpportunityParticipantResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        use crm_sales::OpportunityTeamRole as Domain;
        use sale_wire::OpportunityTeamRole as Wire;
        let role = match input.role {
            None => None,
            Some(value) if value == Wire::OPPORTUNITY_TEAM_ROLE_OBSERVER => Some(Domain::Observer),
            Some(value) if value == Wire::OPPORTUNITY_TEAM_ROLE_CONTRIBUTOR => {
                Some(Domain::Contributor)
            }
            Some(value) if value == Wire::OPPORTUNITY_TEAM_ROLE_LEAD => Some(Domain::Lead),
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SALES_OPPORTUNITY_ROLE_INVALID",
                ));
            }
        };
        let saved = sales_deals::set_participant(
            sales_deals::ParticipantInput {
                expected_version: version.unwrap_or_default(),
                email: input.email,
                role,
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &id,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_preparation_failure("SetOpportunityParticipant", &self.request_id)
        })?
        .map_err(|failure| {
            diagnostics::mutation_error("SetOpportunityParticipant", &self.request_id, failure)
        })?;
        RpcResponse::ok(sale_wire::SetOpportunityParticipantResponse {
            deal: Some(Self::convert(&saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "SetOpportunityParticipant",
                &self.request_id,
                saved.original_request_id.as_deref(),
                saved.deal.version(),
                saved.replayed,
                saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn update_deal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::UpdateDealRequest>,
    ) -> ServiceResult<sale_wire::UpdateDealResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        if let Some(change) = input.buyer_change.as_option() {
            if input.name.as_option().is_some()
                || input.amount.as_option().is_some()
                || input.probability_basis_points.is_some()
                || input.primary_contact_id.as_option().is_some()
                || input.expected_close_date.as_option().is_some()
                || input.use_stage_probability
                || input.forecast_category.is_some()
                || input.owner.as_option().is_some()
                || input.team_distribution.as_option().is_some()
            {
                return Err(ConnectError::invalid_argument(
                    "buyer change must be standalone",
                ));
            }
            use crm_sales::DealBuyerRole as Domain;
            use sale_wire::DealBuyerRole as Wire;
            let role = match change.role {
                None => None,
                Some(value) if value == Wire::DEAL_BUYER_ROLE_CONTACT => Some(Domain::Contact),
                Some(value) if value == Wire::DEAL_BUYER_ROLE_DECISION_MAKER => {
                    Some(Domain::DecisionMaker)
                }
                Some(value) if value == Wire::DEAL_BUYER_ROLE_INFLUENCER => {
                    Some(Domain::Influencer)
                }
                Some(value) if value == Wire::DEAL_BUYER_ROLE_CHAMPION => Some(Domain::Champion),
                Some(value) if value == Wire::DEAL_BUYER_ROLE_PROCUREMENT => {
                    Some(Domain::Procurement)
                }
                _ => return Err(ConnectError::invalid_argument("invalid buyer role")),
            };
            let saved = sales_deals::set_buyer(
                sales_deals::BuyerInput {
                    expected_version: version.unwrap_or_default(),
                    party_id: Self::id(&change.party_id)?,
                    role,
                    relationship_id: change.relationship_id.clone(),
                    relationship_version: change.relationship_version,
                },
                &key,
                &self.d1()?,
                &self.tenant,
                &id,
                sales_deals::DealMutationContext {
                    actor: &self.actor,
                    trace: &self.request_id,
                    admin: self.admin,
                },
            )
            .await
            .map_err(|_| diagnostics::mutation_preparation_failure("UpdateDeal", &self.request_id))?
            .map_err(|failure| {
                diagnostics::mutation_error("UpdateDeal", &self.request_id, failure)
            })?;
            return RpcResponse::ok(sale_wire::UpdateDealResponse {
                deal: Some(Self::convert(&saved.deal)?).into(),
                receipt: Some(diagnostics::receipt(
                    "UpdateDeal",
                    &self.request_id,
                    saved.original_request_id.as_deref(),
                    saved.deal.version(),
                    saved.replayed,
                    saved.d1_statement_changes,
                ))
                .into(),
                ..Default::default()
            });
        }
        let (name, clear_name) = match input.name.as_option() {
            None => (None, None),
            Some(patch) => match patch.operation.as_ref() {
                Some(core_v2::string_patch::Operation::Set(name)) => (Some(name.clone()), None),
                Some(core_v2::string_patch::Operation::Clear(true)) => (None, Some(true)),
                _ => return Err(ConnectError::invalid_argument("invalid StringPatch")),
            },
        };
        let (amount_minor_units, currency, clear_amount) = match input.amount.as_option() {
            None => (None, None, None),
            Some(patch) => match patch.operation.as_ref() {
                Some(core_v2::money_patch::Operation::Set(money)) => (
                    Some(money.minor_units),
                    Some(money.currency_code.clone()),
                    None,
                ),
                Some(core_v2::money_patch::Operation::Clear(true)) => (None, None, Some(true)),
                _ => return Err(ConnectError::invalid_argument("invalid MoneyPatch")),
            },
        };
        let probability_bps = input
            .probability_basis_points
            .map(|v| {
                u16::try_from(v)
                    .map_err(|_| ConnectError::invalid_argument("invalid probability basis points"))
            })
            .transpose()?;
        let primary_contact = match input.primary_contact_id.as_option() {
            None => sales_deals::FieldChange::Keep,
            Some(p) => match p.operation.as_ref() {
                Some(core_v2::string_patch::Operation::Set(value)) => {
                    sales_deals::FieldChange::Set(value.clone())
                }
                Some(core_v2::string_patch::Operation::Clear(true)) => {
                    sales_deals::FieldChange::Clear
                }
                _ => {
                    return Err(ConnectError::invalid_argument(
                        "invalid primary contact patch",
                    ));
                }
            },
        };
        let expected_close_date = match input.expected_close_date.as_option() {
            None => sales_deals::FieldChange::Keep,
            Some(p) => match p.operation.as_ref() {
                Some(core_v2::calendar_date_patch::Operation::Set(d)) => {
                    sales_deals::FieldChange::Set(sales_deals::DateInput {
                        year: d.year,
                        month: d.month,
                        day: d.day,
                    })
                }
                Some(core_v2::calendar_date_patch::Operation::Clear(true)) => {
                    sales_deals::FieldChange::Clear
                }
                _ => {
                    return Err(ConnectError::invalid_argument(
                        "invalid expected date patch",
                    ));
                }
            },
        };
        let saved = sales_deals::update_typed(
            sales_deals::UpdateInput {
                expected_version: version.unwrap_or_default(),
                name,
                clear_name,
                amount_minor_units,
                currency,
                clear_amount,
                probability_bps,
                use_stage_probability: input.use_stage_probability,
                forecast_category: Self::forecast_category(input.forecast_category)?,
                primary_contact,
                expected_close_date,
                owner: Self::owner_scope(input.owner.as_option())?,
                team_distribution: input.team_distribution.as_option().map(|scope| {
                    access_teams::DistributionScope {
                        team_id: scope.team_id.clone(),
                        team_version: scope.team_version,
                    }
                }),
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &id,
            sales_deals::DealMutationContext {
                actor: &self.actor,
                trace: &self.request_id,
                admin: self.admin,
            },
        )
        .await
        .map_err(|_| diagnostics::mutation_preparation_failure("UpdateDeal", &self.request_id))?
        .map_err(|failure| diagnostics::mutation_error("UpdateDeal", &self.request_id, failure))?;
        RpcResponse::ok(sale_wire::UpdateDealResponse {
            deal: Some(Self::convert(&saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "UpdateDeal",
                &self.request_id,
                saved.original_request_id.as_deref(),
                saved.deal.version(),
                saved.replayed,
                saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn advance_stage(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::AdvanceStageRequest>,
    ) -> ServiceResult<sale_wire::AdvanceStageResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let stage = input
            .target_stage
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("target_stage required"))?;
        let (pipeline_id, stage_id) = Self::stage(stage);
        let status = Self::deal_status(input.target_status)?;
        if !matches!(status, sales_deals::StatusInput::Open) {
            return Err(ConnectError::invalid_argument(
                "SALES_CLOSE_SEPARATE_ACTION_REQUIRED",
            ));
        }
        let advanced = sales_deals::advance_typed(
            sales_deals::StageInput {
                expected_version: version.unwrap_or_default(),
                pipeline_id,
                stage_id,
                status,
                close_reason_code: input.close_reason_code,
                transition_reason_code: input.transition_reason_code,
                transfer: input
                    .transfer
                    .as_option()
                    .map(|value| sales_deals::TransferInput {
                        source_catalog_version: value.source_catalog_version,
                        target_catalog_version: value.target_catalog_version,
                    }),
                exit_checklist: input
                    .exit_checklist
                    .as_option()
                    .map(Self::checklist_completion),
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &id,
            sales_deals::DealMutationContext {
                actor: &self.actor,
                trace: &self.request_id,
                admin: self.admin,
            },
        )
        .await
        .map_err(|_| diagnostics::mutation_preparation_failure("AdvanceStage", &self.request_id))?
        .map_err(|failure| {
            diagnostics::mutation_error("AdvanceStage", &self.request_id, failure)
        })?;
        RpcResponse::ok(sale_wire::AdvanceStageResponse {
            deal: Some(Self::convert(&advanced.saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "AdvanceStage",
                &self.request_id,
                advanced.saved.original_request_id.as_deref(),
                advanced.saved.deal.version(),
                advanced.saved.replayed,
                advanced.saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn preview_deal_close_credit(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::PreviewDealCloseCreditRequest>,
    ) -> ServiceResult<sale_wire::PreviewDealCloseCreditResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let selection = input
            .selection
            .as_option()
            .map(|value| crm_sales::CloseCreditSelection {
                team_id: value.team_id.clone(),
                leave_team_unallocated: value.leave_team_unallocated,
                territory_id: value.territory_id.clone(),
            })
            .unwrap_or_default();
        let preview = sales_deals::preview_close_credit(
            &self.d1()?,
            &self.tenant,
            &id,
            input.expected_version,
            &selection,
        )
        .await
        .map_err(|_| ConnectError::internal("SALES_CLOSE_CREDIT_READ_FAILED"))?
        .map_err(|error| match error.category {
            crm_module_sdk::ErrorCategory::NotFound => ConnectError::not_found(error.code),
            crm_module_sdk::ErrorCategory::Conflict => ConnectError::aborted(error.code),
            _ => ConnectError::invalid_argument(error.code),
        })?;
        let dimension = |value: &crm_sales::CommercialDimension| sale_wire::CommercialDimension {
            id: value.id.clone(),
            name: value.name.clone(),
            version: value.version,
            ..Default::default()
        };
        RpcResponse::ok(sale_wire::PreviewDealCloseCreditResponse {
            deal_version: preview.deal_version,
            owner: Some(Self::owner_wire(&preview.fact.owner)).into(),
            credited_actor: preview.fact.credited_actor,
            eligible_teams: preview.teams.iter().map(dimension).collect(),
            credited_team: preview.fact.credited_team.as_ref().map(dimension).into(),
            credited_territory: preview
                .fact
                .credited_territory
                .as_ref()
                .map(dimension)
                .into(),
            territory_assigned: preview.territory_assigned,
            expected_decision: preview.fingerprint,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn close_deal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::CloseDealRequest>,
    ) -> ServiceResult<sale_wire::CloseDealResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        let status = Self::deal_status(input.outcome)?;
        if matches!(status, sales_deals::StatusInput::Open) {
            return Err(ConnectError::invalid_argument(
                "SALES_CLOSE_OUTCOME_REQUIRED",
            ));
        }
        if input.reason_code.is_empty() {
            return Err(ConnectError::invalid_argument(
                "SALES_CLOSE_REASON_REQUIRED",
            ));
        }
        let saved = sales_deals::close_typed(
            sales_deals::CloseInput {
                expected_version: version.unwrap_or_default(),
                outcome: status,
                reason_code: input.reason_code,
                classification: match input.close_classification {
                    x if x == sale_wire::DealCloseClassification::DEAL_CLOSE_CLASSIFICATION_UNSPECIFIED => None,
                    x if x == sale_wire::DealCloseClassification::DEAL_CLOSE_CLASSIFICATION_CANCELLED => Some(crm_sales::DealCloseClassification::Cancelled),
                    _ => return Err(ConnectError::invalid_argument("SALES_CLOSE_CLASSIFICATION_INVALID")),
                },
                credit_selection: input.credit_selection.as_option().map(|value| {
                    crm_sales::CloseCreditSelection {
                        team_id: value.team_id.clone(),
                        leave_team_unallocated: value.leave_team_unallocated,
                        territory_id: value.territory_id.clone(),
                    }
                }),
                expected_credit_decision: input.expected_credit_decision,
                exit_checklist: input
                    .exit_checklist
                    .as_option()
                    .map(Self::checklist_completion),
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &id,
            sales_deals::DealMutationContext {
                actor: &self.actor,
                trace: &self.request_id,
                admin: self.admin,
            },
        )
        .await
        .map_err(|_| diagnostics::mutation_preparation_failure("CloseDeal", &self.request_id))?
        .map_err(|failure| diagnostics::mutation_error("CloseDeal", &self.request_id, failure))?;
        RpcResponse::ok(sale_wire::CloseDealResponse {
            deal: Some(Self::convert(&saved.saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "CloseDeal",
                &self.request_id,
                saved.saved.original_request_id.as_deref(),
                saved.saved.deal.version(),
                saved.saved.replayed,
                saved.saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn reopen_deal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ReopenDealRequest>,
    ) -> ServiceResult<sale_wire::ReopenDealResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let (key, version) = wire_precondition(input.precondition.as_option(), false)?;
        if input.reason_code.is_empty() {
            return Err(ConnectError::invalid_argument(
                "SALES_REOPEN_REASON_REQUIRED",
            ));
        }
        let saved = sales_deals::reopen_typed(
            sales_deals::ReopenInput {
                expected_version: version.unwrap_or_default(),
                reason_code: input.reason_code,
                owner: Self::owner_scope(input.owner.as_option())?,
            },
            &key,
            &self.d1()?,
            &self.tenant,
            &id,
            &self.actor,
            &self.request_id,
        )
        .await
        .map_err(|_| diagnostics::mutation_preparation_failure("ReopenDeal", &self.request_id))?
        .map_err(|failure| diagnostics::mutation_error("ReopenDeal", &self.request_id, failure))?;
        RpcResponse::ok(sale_wire::ReopenDealResponse {
            deal: Some(Self::convert(&saved.deal)?).into(),
            receipt: Some(diagnostics::receipt(
                "ReopenDeal",
                &self.request_id,
                saved.original_request_id.as_deref(),
                saved.deal.version(),
                saved.replayed,
                saved.d1_statement_changes,
            ))
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_deal_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListDealEventsRequest>,
    ) -> ServiceResult<sale_wire::ListDealEventsResponse> {
        let id = Self::id(req.deal_id)?;
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let before = if req.page.page_token.is_empty() {
            i64::MAX
        } else {
            let parsed = req
                .page
                .page_token
                .parse::<i64>()
                .map_err(|_| ConnectError::invalid_argument("SALES_HISTORY_CURSOR_INVALID"))?;
            if parsed <= 0 {
                return Err(ConnectError::invalid_argument(
                    "SALES_HISTORY_CURSOR_INVALID",
                ));
            }
            parsed
        };
        let db = self.d1()?;
        if sales_deals::load(&db, &self.tenant, &id)
            .await
            .map_err(|_| {
                diagnostics::read_failure(
                    &self.request_id,
                    diagnostics::Phase::SalesHistoryOwner,
                    diagnostics::ReadFailureReason::InternalReadError,
                );
                ConnectError::internal("Sales history owner lookup failed")
            })?
            .is_none()
        {
            return Err(ConnectError::not_found("SALES_DEAL_NOT_FOUND"));
        }
        let (rows, next) = sales_deals::list_events(&db, &self.tenant, &id, before, size as usize)
            .await
            .map_err(|_| {
                diagnostics::read_failure(
                    &self.request_id,
                    diagnostics::Phase::SalesHistoryRead,
                    diagnostics::ReadFailureReason::InternalReadError,
                );
                ConnectError::internal("Sales D1 history read failed")
            })?;
        let events = rows
            .into_iter()
            .map(|row| {
                let kind = match row.action.as_str() {
                    "created" => sale_wire::DealEventKind::DEAL_EVENT_KIND_CREATED,
                    "updated" => sale_wire::DealEventKind::DEAL_EVENT_KIND_UPDATED,
                    "moved" => sale_wire::DealEventKind::DEAL_EVENT_KIND_MOVED,
                    "closed" => sale_wire::DealEventKind::DEAL_EVENT_KIND_CLOSED,
                    "reopened" => sale_wire::DealEventKind::DEAL_EVENT_KIND_REOPENED,
                    _ => {
                        return Err(ConnectError::internal(
                            "invalid persisted Sales event action",
                        ));
                    }
                };
                let status = |value: &str| match value {
                    "open" => Ok(sale_wire::DealStatus::DEAL_STATUS_OPEN),
                    "won" => Ok(sale_wire::DealStatus::DEAL_STATUS_WON),
                    "lost" => Ok(sale_wire::DealStatus::DEAL_STATUS_LOST),
                    _ => Err(ConnectError::internal(
                        "invalid persisted Sales event status",
                    )),
                };
                let previous_status = match row.previous_status {
                    Some(previous) => status(&previous)?,
                    None => sale_wire::DealStatus::DEAL_STATUS_UNSPECIFIED,
                };
                Ok(sale_wire::DealEvent {
                    deal_version: row.deal_version,
                    kind: kind.into(),
                    pipeline_id: row.pipeline_id,
                    previous_stage_id: row.previous_stage_id.unwrap_or_default(),
                    previous_pipeline_id: row.previous_pipeline_id,
                    previous_catalog_version: row.previous_catalog_version,
                    completed_exit_checklist: row
                        .completed_exit_checklist
                        .as_deref()
                        .map(|raw| {
                            let evidence: crm_sales::StageChecklistEvidence =
                                serde_json::from_str(raw).map_err(|_| {
                                    ConnectError::internal("SALES_CHECKLIST_EVENT_INVALID")
                                })?;
                            Ok::<_, ConnectError>(sale_wire::StageChecklistEvidence {
                                catalog_version: evidence.catalog_version,
                                items: evidence
                                    .items
                                    .iter()
                                    .map(Self::checklist_item_wire)
                                    .collect(),
                                ..Default::default()
                            })
                        })
                        .transpose()?
                        .into(),
                    stage_id: row.stage_id,
                    previous_status: previous_status.into(),
                    status: status(&row.status)?.into(),
                    reason_code: row.reason_code.unwrap_or_default(),
                    close_classification: match row.close_classification.as_deref() {
                        None => sale_wire::DealCloseClassification::DEAL_CLOSE_CLASSIFICATION_UNSPECIFIED,
                        Some("cancelled") => sale_wire::DealCloseClassification::DEAL_CLOSE_CLASSIFICATION_CANCELLED,
                        Some(_) => return Err(ConnectError::internal("SALES_CLOSE_CLASSIFICATION_INVALID")),
                    }
                    .into(),
                    actor: row.actor,
                    request_id: row.request_id,
                    occurred_at: Some(ContactPointV2Service::timestamp(
                        row.occurred_at_unix_nanos.parse::<i64>().map_err(|_| {
                            ConnectError::internal("invalid persisted Sales event timestamp")
                        })?,
                    ))
                    .into(),
                    catalog_version: row.catalog_version.unwrap_or_default(),
                    linked_task_id: row.linked_task_id.unwrap_or_default(),
                    opportunity_team_after: row
                        .opportunity_team_after
                        .as_deref()
                        .map(|raw| {
                            let team: Vec<crm_sales::OpportunityParticipant> =
                                serde_json::from_str(raw).map_err(|_| {
                                    ConnectError::internal("SALES_OPPORTUNITY_EVENT_INVALID")
                                })?;
                            crm_sales::validate_opportunity_team(&team).map_err(|_| {
                                ConnectError::internal("SALES_OPPORTUNITY_EVENT_INVALID")
                            })?;
                            Ok::<_, ConnectError>(sale_wire::OpportunityTeamSnapshot {
                                participants: team
                                    .iter()
                                    .map(Self::opportunity_participant_wire)
                                    .collect(),
                                ..Default::default()
                            })
                        })
                        .transpose()?
                        .into(),
                    commercial_close_fact: row
                        .commercial_close_fact
                        .as_deref()
                        .map(|raw| {
                            let value: crm_sales::CommercialCloseFact = serde_json::from_str(raw)
                                .map_err(|_| {
                                ConnectError::internal("SALES_COMMERCIAL_EVENT_INVALID")
                            })?;
                            Self::commercial_fact_wire(&value)
                        })
                        .transpose()?
                        .into(),
                    initial_routing: row
                        .initial_routing
                        .as_deref()
                        .map(|raw| {
                            let value: crm_sales::SalesRoutingDecision = serde_json::from_str(raw)
                                .map_err(|_| {
                                    ConnectError::internal("SALES_ROUTING_EVENT_INVALID")
                                })?;
                            value.validate().map_err(|_| {
                                ConnectError::internal("SALES_ROUTING_EVENT_INVALID")
                            })?;
                            Ok::<_, ConnectError>(Self::routing_decision_wire(&value))
                        })
                        .transpose()?
                        .into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(sale_wire::ListDealEventsResponse {
            events,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_deal(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::GetDealRequest>,
    ) -> ServiceResult<sale_wire::GetDealResponse> {
        let input = req.to_owned_message();
        let id = Self::id(&input.deal_id)?;
        let db = self.d1()?;
        let deal = sales_deals::load(&db, &self.tenant, &id)
            .await
            .map_err(|_| {
                diagnostics::read_failure(
                    &self.request_id,
                    diagnostics::Phase::SalesDealRead,
                    diagnostics::ReadFailureReason::InternalReadError,
                );
                ConnectError::internal("Sales original D1 read failed")
            })?
            .ok_or_else(|| ConnectError::not_found("SALES_DEAL_NOT_FOUND"))?;
        let confirmed_mutation = match input.receipt_idempotency_key.as_deref() {
            None => None,
            Some(key) if (8..=120).contains(&key.len()) => {
                sales_deals::confirmed_receipt(&db, &self.tenant, &id, key)
                    .await
                    .map_err(|error| {
                        diagnostics::read_failure(
                            &self.request_id,
                            diagnostics::Phase::SalesReceiptLookup,
                            error,
                        );
                        ConnectError::unavailable("SALES_RECEIPT_READ_FAILED")
                    })?
                    .map(|(original, version)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id: original,
                        ..Default::default()
                    })
            }
            Some(_) => return Err(ConnectError::invalid_argument("IDEMPOTENCY_KEY_REQUIRED")),
        };
        let version = self
            .capability_member_version(&db, std::slice::from_ref(&deal))
            .await?;
        let open = deal.status() == DomainDealStatus::Open;
        let distribution = match deal.owner() {
            crm_sales::DealOwner::Team(team) if open => {
                access_teams::distribution_options(&db, &self.tenant, team.as_str(), &self.actor)
                    .await
                    .map_err(|_| ConnectError::internal("ACCESS_TEAM_DISTRIBUTION_READ_FAILED"))?
            }
            _ => None,
        };
        let timing = sales_deals::stage_timing(&db, &self.tenant, &deal)
            .await
            .map_err(|_| {
                diagnostics::read_failure(
                    &self.request_id,
                    diagnostics::Phase::SalesDealRead,
                    diagnostics::ReadFailureReason::InternalReadError,
                );
                ConnectError::unavailable("SALES_STAGE_TIMING_READ_FAILED")
            })?;
        let timing = timing.map(Self::stage_timing_wire);
        RpcResponse::ok(sale_wire::GetDealResponse {
            stage_timing: timing.into(),
            deal: Some(Self::convert(&deal)?).into(),
            team_distribution: distribution.map(member_handlers::distribution_wire).into(),
            confirmed_mutation: confirmed_mutation.into(),
            capabilities: Some(self.deal_capabilities(&deal, version)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_deals(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, sale_wire::ListDealsRequest>,
    ) -> ServiceResult<sale_wire::ListDealsResponse> {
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
        let pipeline = req.pipeline_id;
        if let Some(id) = pipeline {
            crm_sales::PipelineId::try_new(id)
                .map_err(|_| ConnectError::invalid_argument("invalid pipeline filter"))?;
        }
        let status = match req.status {
            None => None,
            Some(s) => Some(match s {
                x if x == sale_wire::DealStatus::DEAL_STATUS_OPEN => DomainDealStatus::Open,
                x if x == sale_wire::DealStatus::DEAL_STATUS_WON => DomainDealStatus::Won,
                x if x == sale_wire::DealStatus::DEAL_STATUS_LOST => DomainDealStatus::Lost,
                _ => return Err(ConnectError::invalid_argument("invalid DealStatus filter")),
            }),
        };
        let account = req.account_id;
        if let Some(id) = account {
            AccountV2Service::valid_id(id)?;
        }
        let input = req.to_owned_message();
        let owner_filter = Self::owner_scope(input.owner_filter.as_option())?;
        let db = self.d1()?;
        let (list, next) = sales_deals::list_page_typed(
            &db,
            &self.tenant,
            sales_deals::DealListQuery {
                after,
                limit: size as usize,
                pipeline,
                status,
                account,
                search: wire_search(req.search)?,
                owner_filter: owner_filter.as_ref(),
            },
        )
        .await
        .map_err(|_| {
            diagnostics::read_failure(
                &self.request_id,
                diagnostics::Phase::SalesDealList,
                diagnostics::ReadFailureReason::InternalReadError,
            );
            ConnectError::internal("Sales original D1 list failed")
        })?;
        let deals = list
            .iter()
            .map(Self::convert)
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(sale_wire::ListDealsResponse {
            account_names: self
                .account_page_names(&db, &deals)
                .await?
                .into_iter()
                .collect(),
            deal_capabilities: self.capability_page(&db, &list).await?,
            deals,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}

impl SalesV2Service {
    fn coverage_owner(
        value: Option<&core_v2::ActorOrTeamOwner>,
    ) -> std::result::Result<crm_sales::SalesOwnerScope, ConnectError> {
        Self::owner_scope(value)?
            .ok_or_else(|| ConnectError::invalid_argument("SALES_COVERAGE_OWNER_REQUIRED"))
    }

    fn territory_draft(
        id: String,
        cfg: &sale_wire::TerritoryConfiguration,
    ) -> std::result::Result<sales_territories::Record, ConnectError> {
        Ok(sales_territories::Record::Territory(
            crm_sales::SalesTerritory {
                territory_id: id,
                name: cfg.name.clone(),
                parent_id: cfg.parent_id.clone(),
                default_owner: Self::coverage_owner(cfg.default_owner.as_option())?,
                archived: cfg.archived,
                version: 1,
            },
        ))
    }

    fn assignment_draft(
        id: String,
        cfg: &sale_wire::SalesAccountAssignmentConfiguration,
    ) -> std::result::Result<sales_territories::Record, ConnectError> {
        use crm_sales::SalesOverlayRole as Domain;
        use sale_wire::SalesOverlayRole as Wire;
        let overlays = cfg
            .overlays
            .iter()
            .map(|item| {
                let role = match item.role {
                    v if v == Wire::SALES_OVERLAY_ROLE_SPECIALIST => Domain::Specialist,
                    v if v == Wire::SALES_OVERLAY_ROLE_ACCOUNT_SUPPORT => Domain::AccountSupport,
                    v if v == Wire::SALES_OVERLAY_ROLE_EXECUTIVE_SPONSOR => {
                        Domain::ExecutiveSponsor
                    }
                    _ => return Err(ConnectError::invalid_argument("SALES_OVERLAY_ROLE_INVALID")),
                };
                Ok(crm_sales::SalesAccountOverlay {
                    role,
                    owner: Self::coverage_owner(item.owner.as_option())?,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        Ok(sales_territories::Record::Assignment(
            crm_sales::SalesAccountAssignment {
                account_id: id,
                territory_id: cfg.territory_id.clone(),
                primary_owner: Self::coverage_owner(cfg.primary_owner.as_option())?,
                overlays,
                archived: cfg.archived,
                version: 1,
            },
        ))
    }

    fn territory_wire(
        record: sales_territories::Record,
    ) -> std::result::Result<sale_wire::SalesTerritory, ConnectError> {
        let sales_territories::Record::Territory(value) = record else {
            return Err(ConnectError::internal("Sales coverage kind mismatch"));
        };
        Ok(sale_wire::SalesTerritory {
            territory_id: value.territory_id,
            version: value.version,
            configuration: Some(sale_wire::TerritoryConfiguration {
                name: value.name,
                parent_id: value.parent_id,
                default_owner: Some(Self::owner_wire(&value.default_owner)).into(),
                archived: value.archived,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    fn assignment_wire(
        record: sales_territories::Record,
    ) -> std::result::Result<sale_wire::SalesAccountAssignment, ConnectError> {
        use crm_sales::SalesOverlayRole as Domain;
        use sale_wire::SalesOverlayRole as Wire;
        let sales_territories::Record::Assignment(value) = record else {
            return Err(ConnectError::internal("Sales coverage kind mismatch"));
        };
        Ok(sale_wire::SalesAccountAssignment {
            account_id: value.account_id,
            version: value.version,
            configuration: Some(sale_wire::SalesAccountAssignmentConfiguration {
                territory_id: value.territory_id,
                primary_owner: Some(Self::owner_wire(&value.primary_owner)).into(),
                overlays: value
                    .overlays
                    .into_iter()
                    .map(|item| sale_wire::SalesAccountOverlay {
                        owner: Some(Self::owner_wire(&item.owner)).into(),
                        role: match item.role {
                            Domain::Specialist => Wire::SALES_OVERLAY_ROLE_SPECIALIST,
                            Domain::AccountSupport => Wire::SALES_OVERLAY_ROLE_ACCOUNT_SUPPORT,
                            Domain::ExecutiveSponsor => Wire::SALES_OVERLAY_ROLE_EXECUTIVE_SPONSOR,
                        }
                        .into(),
                        ..Default::default()
                    })
                    .collect(),
                archived: value.archived,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    fn coverage_receipt(&self, saved: &sales_territories::Saved) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            original_request_id: saved.original_request_id.clone(),
            resource_version: saved.record.version(),
            replayed: saved.replayed,
            ..Default::default()
        }
    }
}
