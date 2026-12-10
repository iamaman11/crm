//! Read-only cross-owner report presentation. No direct reads from foreign
//! owner tables and no arithmetic across independent sources.
use super::*;
use buffa::Message;
use buffa::view::HasMessageView;
use prost::bytes::Bytes;
use proto::crm::customer_success::v2 as success;
use proto::crm::orders::v2 as orders;
use proto::crm::projects::v2 as projects;
use proto::crm::support::v2 as support;
use sale_wire::{
    BusinessReportCoverage as Coverage, BusinessReportField as Field, BusinessReportOwner as Owner,
    BusinessReportUnit as Unit,
};

type Checked<T> = std::result::Result<T, ConnectError>;

macro_rules! typed_call {
    ($message:expr, $message_type:ty, $call:expr) => {{
        let body = Bytes::from(Message::encode_to_vec(&$message));
        let view = <$message_type>::decode_view(&body)
            .map_err(|_| ConnectError::internal("BUSINESS_REPORT_TYPED_REQUEST_INVALID"))?;
        let request = ServiceRequest::<$message_type>::from_parts(&view, &body);
        ($call)(request).await
    }};
}

pub(super) fn field_owner(field: Field) -> Checked<(Owner, Unit)> {
    Ok(match field {
        Field::BUSINESS_REPORT_FIELD_ORDER_COUNT => (
            Owner::BUSINESS_REPORT_OWNER_ORDERS,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_ORDER_VALUE => (
            Owner::BUSINESS_REPORT_OWNER_ORDERS,
            Unit::BUSINESS_REPORT_UNIT_MINOR_UNITS,
        ),
        Field::BUSINESS_REPORT_FIELD_ORDER_MARGIN => (
            Owner::BUSINESS_REPORT_OWNER_ORDERS,
            Unit::BUSINESS_REPORT_UNIT_MINOR_UNITS,
        ),
        Field::BUSINESS_REPORT_FIELD_ORDER_REFUND_INTENT => (
            Owner::BUSINESS_REPORT_OWNER_ORDERS,
            Unit::BUSINESS_REPORT_UNIT_MINOR_UNITS,
        ),
        Field::BUSINESS_REPORT_FIELD_ORDER_RECOGNIZED_REVENUE => (
            Owner::BUSINESS_REPORT_OWNER_ORDERS,
            Unit::BUSINESS_REPORT_UNIT_MINOR_UNITS,
        ),
        Field::BUSINESS_REPORT_FIELD_SERVICE_BACKLOG => (
            Owner::BUSINESS_REPORT_OWNER_SUPPORT,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_SERVICE_REOPENED => (
            Owner::BUSINESS_REPORT_OWNER_SUPPORT,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_SERVICE_SLA_BREACHED => (
            Owner::BUSINESS_REPORT_OWNER_SUPPORT,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_PROJECT_ACTIVE => (
            Owner::BUSINESS_REPORT_OWNER_PROJECTS,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_PROJECT_OVERDUE => (
            Owner::BUSINESS_REPORT_OWNER_PROJECTS,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_PROJECT_OBSERVED_SECONDS => (
            Owner::BUSINESS_REPORT_OWNER_PROJECTS,
            Unit::BUSINESS_REPORT_UNIT_SECONDS,
        ),
        Field::BUSINESS_REPORT_FIELD_RETENTION_RENEWED => (
            Owner::BUSINESS_REPORT_OWNER_RETENTION,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_RETENTION_TERMINATED => (
            Owner::BUSINESS_REPORT_OWNER_RETENTION,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_RETENTION_UNKNOWN => (
            Owner::BUSINESS_REPORT_OWNER_RETENTION,
            Unit::BUSINESS_REPORT_UNIT_COUNT,
        ),
        Field::BUSINESS_REPORT_FIELD_RETENTION_KNOWN_PERCENT => (
            Owner::BUSINESS_REPORT_OWNER_RETENTION,
            Unit::BUSINESS_REPORT_UNIT_PERCENT,
        ),
        _ => {
            return Err(ConnectError::invalid_argument(
                "BUSINESS_REPORT_FIELD_INVALID",
            ));
        }
    })
}

fn stamp(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        nanos: 0,
        ..Default::default()
    }
}

fn nanos_stamp(value: i64) -> Timestamp {
    Timestamp {
        seconds: value.div_euclid(1_000_000_000),
        nanos: value.rem_euclid(1_000_000_000) as i32,
        ..Default::default()
    }
}

fn metric(
    field: Field,
    owner: Owner,
    unit: Unit,
    exact_value: Option<String>,
    currency_code: Option<String>,
) -> sale_wire::BusinessReportMetric {
    sale_wire::BusinessReportMetric {
        field: field.into(),
        owner: owner.into(),
        unit: unit.into(),
        exact_value,
        currency_code,
        ..Default::default()
    }
}

pub(super) type Selection = (access::Actor, Option<String>, Vec<(Field, Owner, Unit)>);

impl SalesV2Service {
    pub(super) async fn validate_business_selection(
        &self,
        input: &sale_wire::GetBusinessReportRequest,
    ) -> Checked<Selection> {
        if !matches!(self.role.as_str(), "admin" | "viewer") {
            return Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "BUSINESS_REPORT_DENIED",
            ));
        }
        let start = input.start_unix_seconds;
        let end = input.end_exclusive_unix_seconds;
        if start <= 0
            || end <= start
            || end > crate::now_nanos() / 1_000_000_000
            || end - start > 366 * 86_400
            || input.fields.is_empty()
            || input.fields.len() > 15
        {
            return Err(ConnectError::invalid_argument(
                "BUSINESS_REPORT_SELECTION_INVALID",
            ));
        }
        let mut fields = Vec::new();
        for field in &input.fields {
            let buffa::EnumValue::Known(field) = field else {
                return Err(ConnectError::invalid_argument(
                    "BUSINESS_REPORT_FIELD_INVALID",
                ));
            };
            let (owner, unit) = field_owner(*field)?;
            if fields.iter().any(|(previous, _, _)| previous == field) {
                return Err(ConnectError::invalid_argument(
                    "BUSINESS_REPORT_FIELD_DUPLICATE",
                ));
            }
            fields.push((*field, owner, unit));
        }
        let actor = access::Actor {
            tenant: self.tenant.clone(),
            role: self.role.clone(),
            identity: self.actor.clone(),
            scope_grant_id: self.scope_grant_id.clone(),
        };
        let account_id = input.account_id.as_deref().map(Self::id).transpose()?;
        if let Some(id) = &account_id {
            let service = AccountV2Service {
                env: Arc::clone(&self.env),
                actor: actor.clone(),
                request_id: self.request_id.clone(),
            };
            let message = account_wire::GetAccountRequest {
                account_id: id.clone(),
                ..Default::default()
            };
            let response = typed_call!(message, account_wire::GetAccountRequest, |request| {
                account_wire::AccountService::get_account(
                    &service,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?;
            if response.body.account.as_option().is_none() {
                return Err(ConnectError::not_found("BUSINESS_REPORT_ACCOUNT_NOT_FOUND"));
            }
        }
        Ok((actor, account_id, fields))
    }

    pub(super) async fn business_report(
        &self,
        input: sale_wire::GetBusinessReportRequest,
    ) -> Checked<sale_wire::GetBusinessReportResponse> {
        let (actor, account_id, fields) = self.validate_business_selection(&input).await?;
        let start = input.start_unix_seconds;
        let end = input.end_exclusive_unix_seconds;
        let wants = |owner: Owner| fields.iter().any(|(_, candidate, _)| *candidate == owner);
        let mut sources = Vec::new();
        let mut rows = Vec::new();

        if wants(Owner::BUSINESS_REPORT_OWNER_ORDERS) {
            let service = order_handlers::OrdersV2Service {
                env: Arc::clone(&self.env),
                actor: actor.clone(),
                request_id: self.request_id.clone(),
            };
            let message = orders::ListOrdersRequest {
                account_id: account_id.clone(),
                page: Some(core_v2::PageRequest {
                    page_size: 1,
                    ..Default::default()
                })
                .into(),
                economics: Some(orders::OrderEconomicsFilter {
                    start_unix_nanos: start * 1_000_000_000,
                    end_exclusive_unix_nanos: end * 1_000_000_000,
                    ..Default::default()
                })
                .into(),
                ..Default::default()
            };
            let response = typed_call!(message, orders::ListOrdersRequest, |request| {
                orders::OrderService::list_orders(
                    &service,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?;
            let report =
                response.body.economics.as_option().ok_or_else(|| {
                    ConnectError::internal("BUSINESS_REPORT_ORDER_SOURCE_INVALID")
                })?;
            if report.start_unix_nanos != start * 1_000_000_000
                || report.end_exclusive_unix_nanos != end * 1_000_000_000
                || report.source_fingerprint.is_empty()
            {
                return Err(ConnectError::internal(
                    "BUSINESS_REPORT_ORDER_SOURCE_INVALID",
                ));
            }
            sources.push(sale_wire::BusinessReportSource {
                owner: Owner::BUSINESS_REPORT_OWNER_ORDERS.into(),
                coverage: Coverage::BUSINESS_REPORT_COVERAGE_COMPLETE.into(),
                observed_at: Some(nanos_stamp(report.read_completed_at_unix_nanos)).into(),
                formula_version: Some(report.formula_version.to_string()),
                source_fingerprint: Some(report.source_fingerprint.clone()),
                current_state: true,
                ..Default::default()
            });
            for &(field, owner, unit) in &fields {
                if owner != Owner::BUSINESS_REPORT_OWNER_ORDERS {
                    continue;
                }
                for row in &report.currencies {
                    let value = match field {
                        Field::BUSINESS_REPORT_FIELD_ORDER_COUNT => {
                            Some(row.order_count.to_string())
                        }
                        Field::BUSINESS_REPORT_FIELD_ORDER_VALUE => {
                            Some(row.active_order_value_minor_units.clone())
                        }
                        Field::BUSINESS_REPORT_FIELD_ORDER_MARGIN => {
                            Some(row.known_margin_minor_units.clone())
                        }
                        Field::BUSINESS_REPORT_FIELD_ORDER_REFUND_INTENT => {
                            Some(row.refund_intent_minor_units.clone())
                        }
                        Field::BUSINESS_REPORT_FIELD_ORDER_RECOGNIZED_REVENUE => {
                            row.recognized_revenue_minor_units.clone()
                        }
                        _ => return Err(ConnectError::internal("BUSINESS_REPORT_FIELD_INVALID")),
                    };
                    rows.push(metric(
                        field,
                        owner,
                        unit,
                        value,
                        Some(row.currency_code.clone()),
                    ));
                }
            }
        }
        if wants(Owner::BUSINESS_REPORT_OWNER_SUPPORT) {
            let service = support_case_handlers::SupportV2Service(self.clone());
            let message = support::GetServiceReportRequest {
                account_id: account_id.clone(),
                from_unix_seconds: start,
                to_unix_seconds: end,
                page: Some(core_v2::PageRequest {
                    page_size: 100,
                    ..Default::default()
                })
                .into(),
                ..Default::default()
            };
            let report = typed_call!(message, support::GetServiceReportRequest, |request| {
                support::CaseService::get_service_report(
                    &service,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?
            .body;
            if report.from_unix_seconds != start || report.to_unix_seconds != end {
                return Err(ConnectError::internal(
                    "BUSINESS_REPORT_SUPPORT_SOURCE_INVALID",
                ));
            }
            let summary = report
                .summary
                .as_option()
                .ok_or_else(|| ConnectError::internal("BUSINESS_REPORT_SUPPORT_SOURCE_INVALID"))?;
            sources.push(sale_wire::BusinessReportSource {
                owner: Owner::BUSINESS_REPORT_OWNER_SUPPORT.into(),
                coverage: if report.complete_scope {
                    Coverage::BUSINESS_REPORT_COVERAGE_COMPLETE
                } else {
                    Coverage::BUSINESS_REPORT_COVERAGE_INCOMPLETE
                }
                .into(),
                observed_at: Some(stamp(report.captured_at_unix_seconds)).into(),
                current_state: true,
                ..Default::default()
            });
            for &(field, owner, unit) in &fields {
                if owner != Owner::BUSINESS_REPORT_OWNER_SUPPORT {
                    continue;
                }
                let value = match field {
                    Field::BUSINESS_REPORT_FIELD_SERVICE_BACKLOG => {
                        Some(summary.backlog.to_string())
                    }
                    Field::BUSINESS_REPORT_FIELD_SERVICE_REOPENED => {
                        Some(summary.reopened_cases.to_string())
                    }
                    Field::BUSINESS_REPORT_FIELD_SERVICE_SLA_BREACHED => summary
                        .first_response
                        .as_option()
                        .map(|v| v.sla_breached.to_string()),
                    _ => return Err(ConnectError::internal("BUSINESS_REPORT_FIELD_INVALID")),
                };
                rows.push(metric(
                    field,
                    owner,
                    unit,
                    if report.complete_scope { value } else { None },
                    None,
                ));
            }
        }
        if wants(Owner::BUSINESS_REPORT_OWNER_PROJECTS) {
            let service = projects_handlers::ProjectsV2Service {
                env: Arc::clone(&self.env),
                actor: actor.clone(),
                request_id: self.request_id.clone(),
            };
            let message = projects::GetProjectPortfolioRequest {
                account_id: account_id.clone(),
                ..Default::default()
            };
            let report = typed_call!(message, projects::GetProjectPortfolioRequest, |request| {
                projects::ProjectService::get_project_portfolio(
                    &service,
                    RequestContext::new(Default::default()),
                    request,
                )
            })?
            .body;
            sources.push(sale_wire::BusinessReportSource {
                owner: Owner::BUSINESS_REPORT_OWNER_PROJECTS.into(),
                coverage: Coverage::BUSINESS_REPORT_COVERAGE_COMPLETE.into(),
                observed_at: report.as_of.clone(),
                current_state: true,
                ..Default::default()
            });
            for &(field, owner, unit) in &fields {
                if owner != Owner::BUSINESS_REPORT_OWNER_PROJECTS {
                    continue;
                }
                let value = match field {
                    Field::BUSINESS_REPORT_FIELD_PROJECT_ACTIVE => {
                        Some(report.active_count.to_string())
                    }
                    Field::BUSINESS_REPORT_FIELD_PROJECT_OVERDUE => {
                        Some(report.overdue_count.to_string())
                    }
                    Field::BUSINESS_REPORT_FIELD_PROJECT_OBSERVED_SECONDS => {
                        report.observed_seconds.map(|v| v.to_string())
                    }
                    _ => return Err(ConnectError::internal("BUSINESS_REPORT_FIELD_INVALID")),
                };
                rows.push(metric(field, owner, unit, value, None));
            }
        }
        if wants(Owner::BUSINESS_REPORT_OWNER_RETENTION) {
            if account_id.is_some() {
                sources.push(sale_wire::BusinessReportSource {
                    owner: Owner::BUSINESS_REPORT_OWNER_RETENTION.into(),
                    coverage: Coverage::BUSINESS_REPORT_COVERAGE_UNSUPPORTED_SCOPE.into(),
                    ..Default::default()
                });
                for &(field, owner, unit) in &fields {
                    if owner == Owner::BUSINESS_REPORT_OWNER_RETENTION {
                        rows.push(metric(field, owner, unit, None, None));
                    }
                }
            } else {
                let service = customer_success_handlers::CustomerSuccessV2Service::new(
                    Arc::clone(&self.env),
                    actor,
                    self.request_id.clone(),
                );
                let message = success::GetRetentionPortfolioRequest {
                    period_start: Some(stamp(start)).into(),
                    period_end_exclusive: Some(stamp(end)).into(),
                    ..Default::default()
                };
                let report =
                    typed_call!(message, success::GetRetentionPortfolioRequest, |request| {
                        success::CustomerSuccessService::get_retention_portfolio(
                            &service,
                            RequestContext::new(Default::default()),
                            request,
                        )
                    })?
                    .body;
                sources.push(sale_wire::BusinessReportSource {
                    owner: Owner::BUSINESS_REPORT_OWNER_RETENTION.into(),
                    coverage: if report.complete {
                        Coverage::BUSINESS_REPORT_COVERAGE_COMPLETE
                    } else {
                        Coverage::BUSINESS_REPORT_COVERAGE_INCOMPLETE
                    }
                    .into(),
                    observed_at: report.read_at.clone(),
                    formula_version: Some(report.formula_version.clone()),
                    ..Default::default()
                });
                for &(field, owner, unit) in &fields {
                    if owner != Owner::BUSINESS_REPORT_OWNER_RETENTION {
                        continue;
                    }
                    let value = match field {
                        Field::BUSINESS_REPORT_FIELD_RETENTION_RENEWED => {
                            Some(report.confirmed_renewals.to_string())
                        }
                        Field::BUSINESS_REPORT_FIELD_RETENTION_TERMINATED => {
                            Some(report.confirmed_terminations.to_string())
                        }
                        Field::BUSINESS_REPORT_FIELD_RETENTION_UNKNOWN => {
                            Some(report.ended_unconfirmed.to_string())
                        }
                        Field::BUSINESS_REPORT_FIELD_RETENTION_KNOWN_PERCENT => report
                            .known_outcome_retention_percent
                            .map(|v| v.to_string()),
                        _ => return Err(ConnectError::internal("BUSINESS_REPORT_FIELD_INVALID")),
                    };
                    rows.push(metric(
                        field,
                        owner,
                        unit,
                        if report.complete { value } else { None },
                        None,
                    ));
                }
            }
        }
        // Preserve the request's field order; owner currency order is stable.
        rows.sort_by_key(|row| fields.iter().position(|(field, _, _)| row.field == *field));
        Ok(sale_wire::GetBusinessReportResponse {
            selection: Some(input).into(),
            sources,
            metrics: rows,
            ..Default::default()
        })
    }
}
