//! Typed wire conversion for structured commercial service commitments.
use super::*;
use crm_contracts::service_terms::{
    AgreedPlanReference, ContractServiceTerms, ContractualSla, LineServiceTerms, ServiceLine,
    ServiceTerms, SlaPolicyReference, TermOverride, WarrantyDuration, WarrantyStart, WarrantyTerms,
};
use proto::crm::contracts::v2 as wire;

type Checked<T> = std::result::Result<T, ConnectError>;

fn policy_input(value: Option<&wire::ServiceSlaPolicyReference>) -> Checked<SlaPolicyReference> {
    let value =
        value.ok_or_else(|| ConnectError::invalid_argument("SERVICE_SLA_POLICY_REQUIRED"))?;
    Ok(SlaPolicyReference {
        policy_id: value.policy_id.clone(),
        version: value.version,
    })
}

fn policy_wire(value: &SlaPolicyReference) -> wire::ServiceSlaPolicyReference {
    wire::ServiceSlaPolicyReference {
        policy_id: value.policy_id.clone(),
        version: value.version,
        ..Default::default()
    }
}

fn sla_input(value: &wire::ContractualSlaTerms) -> Checked<ContractualSla> {
    Ok(ContractualSla {
        low: policy_input(value.low.as_option())?,
        normal: policy_input(value.normal.as_option())?,
        high: policy_input(value.high.as_option())?,
        urgent: policy_input(value.urgent.as_option())?,
    })
}

pub(super) fn sla_wire(value: &ContractualSla) -> wire::ContractualSlaTerms {
    wire::ContractualSlaTerms {
        low: Some(policy_wire(&value.low)).into(),
        normal: Some(policy_wire(&value.normal)).into(),
        high: Some(policy_wire(&value.high)).into(),
        urgent: Some(policy_wire(&value.urgent)).into(),
        ..Default::default()
    }
}

fn warranty_input(value: &wire::ServiceWarrantyTerms) -> Checked<WarrantyTerms> {
    use wire::{WarrantyDurationUnit as Unit, WarrantyStartKind as Start};
    let start = match value.start_kind {
        kind if kind == Start::WARRANTY_START_KIND_FIXED => WarrantyStart::Fixed {
            at: ContactPointV2Service::nanos(value.fixed_start.as_option().ok_or_else(|| {
                ConnectError::invalid_argument("SERVICE_WARRANTY_FIXED_START_REQUIRED")
            })?)?,
        },
        kind if value.fixed_start.as_option().is_none() => match kind {
            k if k == Start::WARRANTY_START_KIND_DELIVERY => WarrantyStart::Delivery,
            k if k == Start::WARRANTY_START_KIND_INSTALLATION => WarrantyStart::Installation,
            k if k == Start::WARRANTY_START_KIND_ACCEPTANCE => WarrantyStart::Acceptance,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SERVICE_WARRANTY_START_INVALID",
                ));
            }
        },
        _ => {
            return Err(ConnectError::invalid_argument(
                "SERVICE_WARRANTY_START_INVALID",
            ));
        }
    };
    let duration = match value.duration_unit {
        unit if unit == Unit::WARRANTY_DURATION_UNIT_CALENDAR_DAYS => {
            WarrantyDuration::CalendarDays(value.duration)
        }
        unit if unit == Unit::WARRANTY_DURATION_UNIT_CALENDAR_MONTHS => {
            WarrantyDuration::CalendarMonths(value.duration)
        }
        _ => {
            return Err(ConnectError::invalid_argument(
                "SERVICE_WARRANTY_DURATION_INVALID",
            ));
        }
    };
    Ok(WarrantyTerms {
        start,
        duration,
        timezone: value.timezone.clone(),
        covered_service_codes: value.covered_service_codes.clone(),
        excluded_service_codes: value.excluded_service_codes.clone(),
        survives_contract_end: value.survives_contract_end,
    })
}

pub(super) fn warranty_wire(value: &WarrantyTerms) -> wire::ServiceWarrantyTerms {
    use wire::{WarrantyDurationUnit as Unit, WarrantyStartKind as Start};
    let (start_kind, fixed_start) = match value.start {
        WarrantyStart::Delivery => (Start::WARRANTY_START_KIND_DELIVERY, None),
        WarrantyStart::Installation => (Start::WARRANTY_START_KIND_INSTALLATION, None),
        WarrantyStart::Acceptance => (Start::WARRANTY_START_KIND_ACCEPTANCE, None),
        WarrantyStart::Fixed { at } => (
            Start::WARRANTY_START_KIND_FIXED,
            Some(ContactPointV2Service::timestamp(at)),
        ),
    };
    let (duration_unit, duration) = match value.duration {
        WarrantyDuration::CalendarDays(days) => (Unit::WARRANTY_DURATION_UNIT_CALENDAR_DAYS, days),
        WarrantyDuration::CalendarMonths(months) => {
            (Unit::WARRANTY_DURATION_UNIT_CALENDAR_MONTHS, months)
        }
    };
    wire::ServiceWarrantyTerms {
        start_kind: start_kind.into(),
        fixed_start: fixed_start.into(),
        duration_unit: duration_unit.into(),
        duration,
        timezone: value.timezone.clone(),
        covered_service_codes: value.covered_service_codes.clone(),
        excluded_service_codes: value.excluded_service_codes.clone(),
        survives_contract_end: value.survives_contract_end,
        ..Default::default()
    }
}

pub(super) fn terms_input(value: &wire::CommercialServiceTerms) -> Checked<ServiceTerms> {
    let sla = match (value.sla_disabled, value.sla.as_option()) {
        (false, None) => TermOverride::Inherit,
        (true, None) => TermOverride::None,
        (false, Some(sla)) => TermOverride::Defined(sla_input(sla)?),
        (true, Some(_)) => {
            return Err(ConnectError::invalid_argument("SERVICE_SLA_CONTRADICTORY"));
        }
    };
    let warranty = match (value.warranty_disabled, value.warranty.as_option()) {
        (false, None) => TermOverride::Inherit,
        (true, None) => TermOverride::None,
        (false, Some(warranty)) => TermOverride::Defined(warranty_input(warranty)?),
        (true, Some(_)) => {
            return Err(ConnectError::invalid_argument(
                "SERVICE_WARRANTY_CONTRADICTORY",
            ));
        }
    };
    Ok(ServiceTerms { sla, warranty })
}

pub(super) fn terms_wire(value: &ServiceTerms) -> wire::CommercialServiceTerms {
    wire::CommercialServiceTerms {
        sla: match &value.sla {
            TermOverride::Defined(sla) => Some(sla_wire(sla)),
            _ => None,
        }
        .into(),
        sla_disabled: matches!(&value.sla, TermOverride::None),
        warranty: match &value.warranty {
            TermOverride::Defined(warranty) => Some(warranty_wire(warranty)),
            _ => None,
        }
        .into(),
        warranty_disabled: matches!(&value.warranty, TermOverride::None),
        ..Default::default()
    }
}

pub(super) fn contract_input(value: &wire::ContractServiceTerms) -> Checked<ContractServiceTerms> {
    let defaults = value
        .defaults
        .as_option()
        .map(terms_input)
        .transpose()?
        .unwrap_or_default();
    let lines = value
        .lines
        .iter()
        .map(|entry| {
            let line = entry
                .line
                .as_option()
                .ok_or_else(|| ConnectError::invalid_argument("SERVICE_CONTRACT_LINE_REQUIRED"))?;
            Ok(LineServiceTerms {
                line: ServiceLine {
                    line_index: line.line_index,
                    catalog_item_id: line.catalog_item_id.clone(),
                    catalog_item_version_id: line.catalog_item_version_id.clone(),
                    price_book_version_id: line.price_book_version_id.clone(),
                },
                terms: entry
                    .terms
                    .as_option()
                    .map(terms_input)
                    .transpose()?
                    .unwrap_or_default(),
                agreed_plan: entry
                    .agreed_plan
                    .as_option()
                    .map(|plan| AgreedPlanReference {
                        plan_id: plan.plan_id.clone(),
                        version: plan.version,
                    }),
            })
        })
        .collect::<Checked<Vec<_>>>()?;
    Ok(ContractServiceTerms { defaults, lines })
}

pub(super) fn contract_wire(value: &ContractServiceTerms) -> wire::ContractServiceTerms {
    wire::ContractServiceTerms {
        defaults: Some(terms_wire(&value.defaults)).into(),
        lines: value
            .lines
            .iter()
            .map(|entry| wire::ContractLineServiceTerms {
                line: Some(wire::CommercialServiceLine {
                    line_index: entry.line.line_index,
                    catalog_item_id: entry.line.catalog_item_id.clone(),
                    catalog_item_version_id: entry.line.catalog_item_version_id.clone(),
                    price_book_version_id: entry.line.price_book_version_id.clone(),
                    ..Default::default()
                })
                .into(),
                terms: Some(terms_wire(&entry.terms)).into(),
                agreed_plan: entry
                    .agreed_plan
                    .as_ref()
                    .map(|plan| wire::AgreedServicePlanReference {
                        plan_id: plan.plan_id.clone(),
                        version: plan.version,
                        ..Default::default()
                    })
                    .into(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

pub(super) fn instance_warranty_wire(
    value: &crm_contracts::service_terms::InstanceWarrantyBinding,
) -> wire::InstanceWarrantyBinding {
    use crm_contracts::service_terms::{TermsSource, WarrantyStatus};
    use wire::WarrantyCoverageStatus as Status;
    let status = match value.evaluation.status {
        WarrantyStatus::AwaitingEvidence => Status::WARRANTY_COVERAGE_STATUS_AWAITING_EVIDENCE,
        WarrantyStatus::NotStarted => Status::WARRANTY_COVERAGE_STATUS_NOT_STARTED,
        WarrantyStatus::Active => Status::WARRANTY_COVERAGE_STATUS_ACTIVE,
        WarrantyStatus::Expired => Status::WARRANTY_COVERAGE_STATUS_EXPIRED,
        WarrantyStatus::Excluded => Status::WARRANTY_COVERAGE_STATUS_EXCLUDED,
        WarrantyStatus::Uncovered => Status::WARRANTY_COVERAGE_STATUS_UNCOVERED,
        WarrantyStatus::AgreementInactive => Status::WARRANTY_COVERAGE_STATUS_AGREEMENT_INACTIVE,
    };
    let source = match value.warranty_source {
        TermsSource::ContractLine => "contract_line",
        TermsSource::ContractDefault => "contract_default",
        TermsSource::AgreedPlan => "agreed_plan",
        TermsSource::CatalogDefault => "catalog_default",
        TermsSource::Unspecified => "unspecified",
    };
    wire::InstanceWarrantyBinding {
        instance: Some(wire::ServiceInstanceReference {
            instance_id: value.instance_id.clone(),
            version: value.version,
            ..Default::default()
        })
        .into(),
        registered_contract_version: value.registered_contract_version,
        contract_revision: value.contract_revision,
        serial: value.serial.clone(),
        terms: value.terms.as_ref().map(warranty_wire).into(),
        status: status.into(),
        starts_at: value
            .evaluation
            .period
            .map(|p| ContactPointV2Service::timestamp(p.start))
            .into(),
        expires_at: value
            .evaluation
            .period
            .map(|p| ContactPointV2Service::timestamp(p.end))
            .into(),
        as_of: Some(ContactPointV2Service::timestamp(value.evaluation.as_of)).into(),
        warranty_source: source.into(),
        extension: value.extension.as_ref().map(extension_wire).into(),
        ..Default::default()
    }
}

pub(super) fn extension_wire(
    value: &crm_contracts::service_terms::WarrantyExtension,
) -> wire::ServiceWarrantyExtension {
    use crm_contracts::service_terms::TermsSource;
    let source = match value.warranty_source {
        TermsSource::ContractLine => "contract_line",
        TermsSource::ContractDefault => "contract_default",
        TermsSource::AgreedPlan => "agreed_plan",
        TermsSource::CatalogDefault => "catalog_default",
        TermsSource::Unspecified => "unspecified",
    };
    wire::ServiceWarrantyExtension {
        contract_version: value.contract_version,
        contract_revision: value.contract_revision,
        agreed_plan: value
            .agreed_plan
            .as_ref()
            .map(|plan| wire::AgreedServicePlanReference {
                plan_id: plan.plan_id.clone(),
                version: plan.version,
                ..Default::default()
            })
            .into(),
        warranty_source: source.into(),
        terms: Some(warranty_wire(&value.terms)).into(),
        previous_end: Some(ContactPointV2Service::timestamp(value.previous_end)).into(),
        extended_end: Some(ContactPointV2Service::timestamp(value.extended_end)).into(),
        recorded_at: Some(ContactPointV2Service::timestamp(value.recorded_at)).into(),
        reason: value.reason.clone(),
        ..Default::default()
    }
}
