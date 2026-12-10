//! Explicit mapping between canonical Protobuf and the Projects Rust owner.
use super::*;
use crm_projects::{Owner, field_work as f, grant as g, project as p, scheduling as s};
use crm_projects::operational_case as oc;
use proto::crm::support::v2 as support;

pub(super) fn required<T>(value: Option<&T>) -> Checked<&T> {
    value.ok_or_else(|| owner::invalid("PROJECTS_FIELD_REQUIRED"))
}

pub(super) fn seconds(value: &Timestamp) -> Checked<i64> {
    if value.nanos != 0 || !crm_projects::instant(value.seconds) {
        return Err(owner::invalid("PROJECTS_TIME_INVALID"));
    }
    Ok(value.seconds)
}
pub(super) fn optional_time(value: Option<&Timestamp>) -> Checked<Option<i64>> {
    value.map(seconds).transpose()
}
pub(super) fn time(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        ..Default::default()
    }
}
pub(super) fn from_owner(value: &core_v2::ActorOrTeamOwner) -> Checked<Owner> {
    use core_v2::actor_or_team_owner::Owner as WireOwner;
    let v = match value.owner.as_ref() {
        Some(WireOwner::AssigneeIdentity(value)) => Owner::Member(value.clone()),
        Some(WireOwner::TeamId(value)) => Owner::Team(value.clone()),
        None => return Err(owner::invalid("PROJECTS_OWNER_INVALID")),
    };
    v.validate().map_err(owner::domain)?;
    Ok(v)
}
pub(super) fn to_owner(value: Owner) -> core_v2::ActorOrTeamOwner {
    use core_v2::actor_or_team_owner::Owner as WireOwner;
    wire_owner(match value {
        Owner::Member(value) => WireOwner::AssigneeIdentity(value),
        Owner::Team(value) => WireOwner::TeamId(value),
    })
}

pub(super) fn from_project_kind(
    value: buffa::EnumValue<wire::ProjectKind>,
) -> Checked<p::ProjectKind> {
    match value {
        buffa::EnumValue::Known(wire::ProjectKind::PROJECT_KIND_CUSTOMER_DELIVERY) => {
            Ok(p::ProjectKind::CustomerDelivery)
        }
        buffa::EnumValue::Known(wire::ProjectKind::PROJECT_KIND_INTERNAL_OPERATIONS) => {
            Ok(p::ProjectKind::InternalOperations)
        }
        buffa::EnumValue::Known(wire::ProjectKind::PROJECT_KIND_IMPLEMENTATION) => {
            Ok(p::ProjectKind::Implementation)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_project_kind(value: p::ProjectKind) -> buffa::EnumValue<wire::ProjectKind> {
    match value {
        p::ProjectKind::CustomerDelivery => wire::ProjectKind::PROJECT_KIND_CUSTOMER_DELIVERY,
        p::ProjectKind::InternalOperations => wire::ProjectKind::PROJECT_KIND_INTERNAL_OPERATIONS,
        p::ProjectKind::Implementation => wire::ProjectKind::PROJECT_KIND_IMPLEMENTATION,
    }
    .into()
}

pub(super) fn from_project_status(
    value: buffa::EnumValue<wire::ProjectStatus>,
) -> Checked<p::ProjectStatus> {
    match value {
        buffa::EnumValue::Known(wire::ProjectStatus::PROJECT_STATUS_PLANNED) => {
            Ok(p::ProjectStatus::Planned)
        }
        buffa::EnumValue::Known(wire::ProjectStatus::PROJECT_STATUS_ACTIVE) => {
            Ok(p::ProjectStatus::Active)
        }
        buffa::EnumValue::Known(wire::ProjectStatus::PROJECT_STATUS_PAUSED) => {
            Ok(p::ProjectStatus::Paused)
        }
        buffa::EnumValue::Known(wire::ProjectStatus::PROJECT_STATUS_COMPLETED) => {
            Ok(p::ProjectStatus::Completed)
        }
        buffa::EnumValue::Known(wire::ProjectStatus::PROJECT_STATUS_CANCELLED) => {
            Ok(p::ProjectStatus::Cancelled)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_project_status(value: p::ProjectStatus) -> buffa::EnumValue<wire::ProjectStatus> {
    match value {
        p::ProjectStatus::Planned => wire::ProjectStatus::PROJECT_STATUS_PLANNED,
        p::ProjectStatus::Active => wire::ProjectStatus::PROJECT_STATUS_ACTIVE,
        p::ProjectStatus::Paused => wire::ProjectStatus::PROJECT_STATUS_PAUSED,
        p::ProjectStatus::Completed => wire::ProjectStatus::PROJECT_STATUS_COMPLETED,
        p::ProjectStatus::Cancelled => wire::ProjectStatus::PROJECT_STATUS_CANCELLED,
    }
    .into()
}

pub(super) fn project_status_name(value: p::ProjectStatus) -> &'static str {
    match value {
        p::ProjectStatus::Planned => "planned",
        p::ProjectStatus::Active => "active",
        p::ProjectStatus::Paused => "paused",
        p::ProjectStatus::Completed => "completed",
        p::ProjectStatus::Cancelled => "cancelled",
    }
}

pub(super) fn from_record_kind(
    value: buffa::EnumValue<wire::ProjectRecordKind>,
) -> Checked<p::RecordKind> {
    match value {
        buffa::EnumValue::Known(wire::ProjectRecordKind::PROJECT_RECORD_KIND_RISK) => {
            Ok(p::RecordKind::Risk)
        }
        buffa::EnumValue::Known(wire::ProjectRecordKind::PROJECT_RECORD_KIND_ISSUE) => {
            Ok(p::RecordKind::Issue)
        }
        buffa::EnumValue::Known(wire::ProjectRecordKind::PROJECT_RECORD_KIND_DECISION) => {
            Ok(p::RecordKind::Decision)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_record_kind(value: p::RecordKind) -> buffa::EnumValue<wire::ProjectRecordKind> {
    match value {
        p::RecordKind::Risk => wire::ProjectRecordKind::PROJECT_RECORD_KIND_RISK,
        p::RecordKind::Issue => wire::ProjectRecordKind::PROJECT_RECORD_KIND_ISSUE,
        p::RecordKind::Decision => wire::ProjectRecordKind::PROJECT_RECORD_KIND_DECISION,
    }
    .into()
}

pub(super) fn from_appointment_status(
    value: buffa::EnumValue<wire::AppointmentStatus>,
) -> Checked<s::AppointmentStatus> {
    match value {
        buffa::EnumValue::Known(wire::AppointmentStatus::APPOINTMENT_STATUS_RESERVED) => {
            Ok(s::AppointmentStatus::Reserved)
        }
        buffa::EnumValue::Known(wire::AppointmentStatus::APPOINTMENT_STATUS_CANCELLED) => {
            Ok(s::AppointmentStatus::Cancelled)
        }
        buffa::EnumValue::Known(wire::AppointmentStatus::APPOINTMENT_STATUS_FINISHED) => {
            Ok(s::AppointmentStatus::Finished)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_appointment_status(
    value: s::AppointmentStatus,
) -> buffa::EnumValue<wire::AppointmentStatus> {
    match value {
        s::AppointmentStatus::Reserved => wire::AppointmentStatus::APPOINTMENT_STATUS_RESERVED,
        s::AppointmentStatus::Cancelled => wire::AppointmentStatus::APPOINTMENT_STATUS_CANCELLED,
        s::AppointmentStatus::Finished => wire::AppointmentStatus::APPOINTMENT_STATUS_FINISHED,
    }
    .into()
}

pub(super) fn appointment_status_name(value: s::AppointmentStatus) -> &'static str {
    match value {
        s::AppointmentStatus::Reserved => "reserved",
        s::AppointmentStatus::Cancelled => "cancelled",
        s::AppointmentStatus::Finished => "finished",
    }
}

pub(super) fn from_work_status(
    value: buffa::EnumValue<wire::WorkStatus>,
) -> Checked<f::WorkStatus> {
    match value {
        buffa::EnumValue::Known(wire::WorkStatus::WORK_STATUS_READY) => Ok(f::WorkStatus::Ready),
        buffa::EnumValue::Known(wire::WorkStatus::WORK_STATUS_IN_PROGRESS) => {
            Ok(f::WorkStatus::InProgress)
        }
        buffa::EnumValue::Known(wire::WorkStatus::WORK_STATUS_COMPLETED) => {
            Ok(f::WorkStatus::Completed)
        }
        buffa::EnumValue::Known(wire::WorkStatus::WORK_STATUS_CANCELLED) => {
            Ok(f::WorkStatus::Cancelled)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_work_status(value: f::WorkStatus) -> buffa::EnumValue<wire::WorkStatus> {
    match value {
        f::WorkStatus::Ready => wire::WorkStatus::WORK_STATUS_READY,
        f::WorkStatus::InProgress => wire::WorkStatus::WORK_STATUS_IN_PROGRESS,
        f::WorkStatus::Completed => wire::WorkStatus::WORK_STATUS_COMPLETED,
        f::WorkStatus::Cancelled => wire::WorkStatus::WORK_STATUS_CANCELLED,
    }
    .into()
}

pub(super) fn work_status_name(value: f::WorkStatus) -> &'static str {
    match value {
        f::WorkStatus::Ready => "ready",
        f::WorkStatus::InProgress => "in_progress",
        f::WorkStatus::Completed => "completed",
        f::WorkStatus::Cancelled => "cancelled",
    }
}

pub(super) fn from_part_outcome(
    value: buffa::EnumValue<wire::PartOutcome>,
) -> Checked<f::PartOutcome> {
    match value {
        buffa::EnumValue::Known(wire::PartOutcome::PART_OUTCOME_UNKNOWN) => {
            Ok(f::PartOutcome::Unknown)
        }
        buffa::EnumValue::Known(wire::PartOutcome::PART_OUTCOME_CONFIRMED) => {
            Ok(f::PartOutcome::Confirmed)
        }
        buffa::EnumValue::Known(wire::PartOutcome::PART_OUTCOME_REJECTED) => {
            Ok(f::PartOutcome::Rejected)
        }
        _ => Err(owner::invalid("PROJECTS_ENUM_INVALID")),
    }
}
pub(super) fn to_part_outcome(value: f::PartOutcome) -> buffa::EnumValue<wire::PartOutcome> {
    match value {
        f::PartOutcome::Unknown => wire::PartOutcome::PART_OUTCOME_UNKNOWN,
        f::PartOutcome::Confirmed => wire::PartOutcome::PART_OUTCOME_CONFIRMED,
        f::PartOutcome::Rejected => wire::PartOutcome::PART_OUTCOME_REJECTED,
    }
    .into()
}

pub(super) fn from_details(v: &wire::ProjectDetails) -> Checked<p::ProjectDetails> {
    Ok(p::ProjectDetails {
        title: v.title.clone(),
        description: v.description.clone(),
        owner: from_owner(required(v.owner.as_option())?)?,
        deadline: optional_time(v.deadline.as_option())?,
        customer_visible: v.customer_visible,
    })
}

pub(super) fn to_details(v: p::ProjectDetails) -> wire::ProjectDetails {
    wire::ProjectDetails {
        title: v.title,
        description: v.description,
        owner: Some(to_owner(v.owner)).into(),
        deadline: v.deadline.map(time).into(),
        customer_visible: v.customer_visible,
        ..Default::default()
    }
}

pub(super) fn from_workstream(v: &wire::Workstream) -> Checked<p::Workstream> {
    Ok(p::Workstream {
        id: v.workstream_id.clone(),
        title: v.title.clone(),
    })
}

pub(super) fn to_workstream(v: p::Workstream) -> wire::Workstream {
    wire::Workstream {
        workstream_id: v.id,
        title: v.title,
        ..Default::default()
    }
}

pub(super) fn from_checklist(v: &wire::ChecklistItem) -> Checked<p::ChecklistItem> {
    Ok(p::ChecklistItem {
        id: v.item_id.clone(),
        title: v.title.clone(),
        completed: v.completed,
    })
}

pub(super) fn to_checklist(v: p::ChecklistItem) -> wire::ChecklistItem {
    wire::ChecklistItem {
        item_id: v.id,
        title: v.title,
        completed: v.completed,
        ..Default::default()
    }
}

pub(super) fn from_milestone(v: &wire::Milestone) -> Checked<p::Milestone> {
    Ok(p::Milestone {
        id: v.milestone_id.clone(),
        workstream_id: v.workstream_id.clone(),
        title: v.title.clone(),
        owner: from_owner(required(v.owner.as_option())?)?,
        deadline: optional_time(v.deadline.as_option())?,
        dependencies: v.dependency_ids.clone(),
        checklist: v
            .checklist
            .iter()
            .map(from_checklist)
            .collect::<Checked<Vec<_>>>()?,
        completed_at: optional_time(v.completed_at.as_option())?,
        customer_visible: v.customer_visible,
    })
}

pub(super) fn to_milestone(v: p::Milestone) -> wire::Milestone {
    wire::Milestone {
        milestone_id: v.id,
        workstream_id: v.workstream_id,
        title: v.title,
        owner: Some(to_owner(v.owner)).into(),
        deadline: v.deadline.map(time).into(),
        dependency_ids: v.dependencies,
        checklist: v.checklist.into_iter().map(to_checklist).collect(),
        completed_at: v.completed_at.map(time).into(),
        customer_visible: v.customer_visible,
        ..Default::default()
    }
}

pub(super) fn to_task_link(v: p::TaskLink) -> wire::ProjectTaskLink {
    wire::ProjectTaskLink {
        milestone_id: v.milestone_id,
        task_id: v.task_id,
        linked_task_version: v.linked_version,
        original_task_request_id: v.original_request_id,
        ..Default::default()
    }
}

pub(super) fn from_record(v: &wire::ProjectRecord) -> Checked<p::ProjectRecord> {
    Ok(p::ProjectRecord {
        id: v.record_id.clone(),
        kind: from_record_kind(v.kind)?,
        source_id: v.source_record_id.clone(),
        title: v.title.clone(),
        description: v.description.clone(),
        owner: from_owner(required(v.owner.as_option())?)?,
        created_at: optional_time(v.created_at.as_option())?.unwrap_or_default(),
        resolved_at: optional_time(v.resolved_at.as_option())?,
        resolution: v.resolution.clone(),
    })
}

pub(super) fn to_record(v: p::ProjectRecord) -> wire::ProjectRecord {
    wire::ProjectRecord {
        record_id: v.id,
        kind: to_record_kind(v.kind),
        source_record_id: v.source_id,
        title: v.title,
        description: v.description,
        owner: Some(to_owner(v.owner)).into(),
        created_at: Some(time(v.created_at)).into(),
        resolved_at: v.resolved_at.map(time).into(),
        resolution: v.resolution,
        ..Default::default()
    }
}

pub(super) fn from_cost(v: &core_v2::ExactMoney) -> Checked<p::Cost> {
    Ok(p::Cost {
        minor_units: v.minor_units,
        currency_code: crm_core_contracts::CurrencyCode::try_new(v.currency_code.clone())
            .map_err(|_| owner::invalid("PROJECTS_CURRENCY_INVALID"))?
            .as_str()
            .to_owned(),
    })
}

pub(super) fn to_cost(v: p::Cost) -> core_v2::ExactMoney {
    core_v2::ExactMoney {
        minor_units: v.minor_units,
        currency_code: v.currency_code,
        ..Default::default()
    }
}

pub(super) fn from_observation(v: &wire::ProjectObservation) -> Checked<p::Observation> {
    Ok(p::Observation {
        id: v.observation_id.clone(),
        milestone_id: v.milestone_id.clone(),
        source_reference: v.source_reference.clone(),
        seconds: v.elapsed_seconds,
        cost: v.cost.as_option().map(from_cost).transpose()?,
        recorded_at: optional_time(v.recorded_at.as_option())?.unwrap_or_default(),
    })
}

pub(super) fn to_observation(v: p::Observation) -> wire::ProjectObservation {
    wire::ProjectObservation {
        observation_id: v.id,
        milestone_id: v.milestone_id,
        source_reference: v.source_reference,
        elapsed_seconds: v.seconds,
        cost: v.cost.map(to_cost).into(),
        recorded_at: Some(time(v.recorded_at)).into(),
        ..Default::default()
    }
}

pub(super) fn from_template_milestone(
    v: &wire::TemplateMilestone,
) -> Checked<p::TemplateMilestone> {
    Ok(p::TemplateMilestone {
        id: v.milestone_id.clone(),
        workstream_id: v.workstream_id.clone(),
        title: v.title.clone(),
        dependencies: v.dependency_ids.clone(),
        checklist: v
            .checklist
            .iter()
            .map(from_checklist)
            .collect::<Checked<Vec<_>>>()?,
    })
}

pub(super) fn to_template_milestone(v: p::TemplateMilestone) -> wire::TemplateMilestone {
    wire::TemplateMilestone {
        milestone_id: v.id,
        workstream_id: v.workstream_id,
        title: v.title,
        dependency_ids: v.dependencies,
        checklist: v.checklist.into_iter().map(to_checklist).collect(),
        ..Default::default()
    }
}

pub(super) fn from_case_field(v: &wire::OperationalCaseField) -> Checked<oc::Field> {
    let kind = match v.kind {
        buffa::EnumValue::Known(wire::OperationalFieldKind::OPERATIONAL_FIELD_KIND_TEXT) => {
            oc::FieldKind::Text
        }
        buffa::EnumValue::Known(wire::OperationalFieldKind::OPERATIONAL_FIELD_KIND_FLAG) => {
            oc::FieldKind::Flag
        }
        _ => return Err(owner::invalid("PROJECTS_CASE_FIELDS_INVALID")),
    };
    Ok(oc::Field {
        id: v.field_id.clone(),
        label: v.label.clone(),
        kind,
        required: v.required,
    })
}

pub(super) fn to_case_field(v: oc::Field) -> wire::OperationalCaseField {
    let kind = match v.kind {
        oc::FieldKind::Text => wire::OperationalFieldKind::OPERATIONAL_FIELD_KIND_TEXT,
        oc::FieldKind::Flag => wire::OperationalFieldKind::OPERATIONAL_FIELD_KIND_FLAG,
    };
    wire::OperationalCaseField {
        field_id: v.id,
        label: v.label,
        kind: kind.into(),
        required: v.required,
        ..Default::default()
    }
}

pub(super) fn from_case_value(v: &wire::OperationalCaseValue) -> Checked<oc::FieldValue> {
    use wire::operational_case_value::Value;
    let value = match v.value.as_ref() {
        Some(Value::Text(text)) => oc::Value::Text(text.clone()),
        Some(Value::Flag(flag)) => oc::Value::Flag(*flag),
        None => return Err(owner::invalid("PROJECTS_CASE_VALUE_INVALID")),
    };
    Ok(oc::FieldValue {
        field_id: v.field_id.clone(),
        value,
    })
}

fn to_case_value(v: oc::FieldValue) -> wire::OperationalCaseValue {
    use wire::operational_case_value::Value;
    wire::OperationalCaseValue {
        field_id: v.field_id,
        value: Some(match v.value {
            oc::Value::Text(text) => Value::Text(text),
            oc::Value::Flag(flag) => Value::Flag(flag),
        }),
        ..Default::default()
    }
}

fn to_operational_case(v: oc::OperationalCase) -> wire::OperationalCase {
    wire::OperationalCase {
        type_id: v.type_id,
        type_version: v.type_version,
        title: v.title,
        fields: v.fields.into_iter().map(to_case_field).collect(),
        values: v.values.into_iter().map(to_case_value).collect(),
        ..Default::default()
    }
}

pub(super) fn to_template(v: p::WorkTemplate) -> wire::WorkTemplate {
    wire::WorkTemplate {
        template_id: v.id,
        version: v.version,
        title: v.title,
        workstreams: v.workstreams.into_iter().map(to_workstream).collect(),
        milestones: v
            .milestones
            .into_iter()
            .map(to_template_milestone)
            .collect(),
        case_fields: v.case_fields.into_iter().map(to_case_field).collect(),
        ..Default::default()
    }
}

pub(super) fn to_application(v: p::TemplateApplication) -> wire::TemplateApplication {
    wire::TemplateApplication {
        template_id: v.template_id,
        template_version: v.template_version,
        period_key: v.period_key,
        application_id: v.application_id,
        ..Default::default()
    }
}

pub(super) fn to_project(v: p::Project) -> wire::Project {
    wire::Project {
        project_id: v.id,
        version: v.version,
        account_id: v.account_id,
        kind: to_project_kind(v.kind),
        details: Some(to_details(v.details)).into(),
        status: to_project_status(v.status),
        workstreams: v.workstreams.into_iter().map(to_workstream).collect(),
        milestones: v.milestones.into_iter().map(to_milestone).collect(),
        tasks: v.tasks.into_iter().map(to_task_link).collect(),
        records: v.records.into_iter().map(to_record).collect(),
        observations: v.observations.into_iter().map(to_observation).collect(),
        applications: v.applications.into_iter().map(to_application).collect(),
        operational_case: v.operational_case.map(to_operational_case).into(),
        created_at: Some(time(v.created_at)).into(),
        updated_at: Some(time(v.updated_at)).into(),
        ..Default::default()
    }
}

pub(super) fn to_grant(v: g::Grant) -> wire::ProjectGrant {
    wire::ProjectGrant {
        grant_id: v.id,
        project_id: v.project_id,
        version: v.version,
        subject: v.subject,
        expires_at: Some(time(v.expires_at)).into(),
        revoked_at: v.revoked_at.map(time).into(),
        ..Default::default()
    }
}

pub(super) fn to_customer_milestone(v: g::CustomerMilestone) -> wire::CustomerProjectMilestone {
    wire::CustomerProjectMilestone {
        title: v.title,
        deadline: v.deadline.map(time).into(),
        completed: v.completed,
        ..Default::default()
    }
}

pub(super) fn to_customer_project(v: g::CustomerProject) -> wire::CustomerProject {
    wire::CustomerProject {
        project_id: v.id,
        title: v.title,
        status: to_project_status(v.status),
        deadline: v.deadline.map(time).into(),
        milestones: v
            .milestones
            .into_iter()
            .map(to_customer_milestone)
            .collect(),
        ..Default::default()
    }
}

pub(super) fn from_local_time(v: &wire::LocalTime) -> Checked<s::LocalTime> {
    Ok(s::LocalTime {
        civil: v.civil.clone(),
        offset_seconds: v
            .offset_seconds
            .ok_or_else(|| owner::invalid("PROJECTS_OFFSET_REQUIRED"))?,
    })
}

pub(super) fn to_local_time(v: s::LocalTime) -> wire::LocalTime {
    wire::LocalTime {
        civil: v.civil,
        offset_seconds: Some(v.offset_seconds),
        ..Default::default()
    }
}

pub(super) fn from_skill(v: &support::SkillRequirement) -> Checked<s::SkillRef> {
    Ok(s::SkillRef {
        id: v.skill_id.clone(),
        version: v.skill_version,
    })
}

pub(super) fn to_skill(v: s::SkillRef) -> support::SkillRequirement {
    support::SkillRequirement {
        skill_id: v.id,
        skill_version: v.version,
        ..Default::default()
    }
}

pub(super) fn to_profile(v: s::ResourceProfile) -> wire::ResourceProfile {
    wire::ResourceProfile {
        member_identity: v.member,
        version: v.version,
        active: v.active,
        territories: v.territories,
        availability: v.availability.into_iter().map(to_window).collect(),
        capacity_minutes: v.capacity_minutes,
        ..Default::default()
    }
}

pub(super) fn from_reservation(v: &wire::Reservation) -> Checked<s::Reservation> {
    Ok(s::Reservation {
        member: v.member_identity.clone(),
        profile_version: v.profile_version,
        territory: v.territory.clone(),
        skills: v
            .skills
            .iter()
            .map(from_skill)
            .collect::<Checked<Vec<_>>>()?,
        window: from_window(required(v.window.as_option())?)?,
    })
}

pub(super) fn to_reservation(v: s::Reservation) -> wire::Reservation {
    wire::Reservation {
        member_identity: v.member,
        profile_version: v.profile_version,
        territory: v.territory,
        skills: v.skills.into_iter().map(to_skill).collect(),
        window: Some(to_window(v.window)).into(),
        ..Default::default()
    }
}

pub(super) fn to_appointment(v: s::Appointment) -> wire::Appointment {
    wire::Appointment {
        appointment_id: v.id,
        version: v.version,
        title: v.title,
        account_id: v.account_id,
        work_order_id: v.work_order_id,
        status: to_appointment_status(v.status),
        reservation: Some(to_reservation(v.reservation)).into(),
        ..Default::default()
    }
}

pub(super) fn from_version_ref(v: &wire::WorkSourceReference) -> Checked<f::VersionRef> {
    Ok(f::VersionRef {
        id: v.source_id.clone(),
        version: v.version,
    })
}

pub(super) fn to_version_ref(v: f::VersionRef) -> wire::WorkSourceReference {
    wire::WorkSourceReference {
        source_id: v.id,
        version: v.version,
        ..Default::default()
    }
}

pub(super) fn from_source(v: &wire::WorkSource) -> Checked<f::WorkSource> {
    Ok(f::WorkSource {
        account_id: v.account_id.clone(),
        account_version: v.account_version,
        case: v
            .support_case
            .as_option()
            .map(from_version_ref)
            .transpose()?,
        service_instance: v
            .service_instance
            .as_option()
            .map(from_version_ref)
            .transpose()?,
        product_revision_id: v.product_revision_id.clone(),
        order: v.order.as_option().map(from_version_ref).transpose()?,
    })
}

pub(super) fn to_source(v: f::WorkSource) -> wire::WorkSource {
    wire::WorkSource {
        account_id: v.account_id,
        account_version: v.account_version,
        support_case: v.case.map(to_version_ref).into(),
        service_instance: v.service_instance.map(to_version_ref).into(),
        product_revision_id: v.product_revision_id,
        order: v.order.map(to_version_ref).into(),
        ..Default::default()
    }
}

pub(super) fn from_part(v: &wire::PartRequest) -> Checked<f::PartRequest> {
    Ok(f::PartRequest {
        id: v.part_request_id.clone(),
        catalog_revision_id: v.catalog_revision_id.clone(),
        quantity_coefficient: v.quantity_coefficient,
        quantity_scale: v.quantity_scale,
        unit: v.unit.clone(),
        outcome: from_part_outcome(v.outcome)?,
        external_reference: v.external_reference.clone(),
        rejection_reason: v.rejection_reason.clone(),
    })
}

pub(super) fn to_part(v: f::PartRequest) -> wire::PartRequest {
    wire::PartRequest {
        part_request_id: v.id,
        catalog_revision_id: v.catalog_revision_id,
        quantity_coefficient: v.quantity_coefficient,
        quantity_scale: v.quantity_scale,
        unit: v.unit,
        outcome: to_part_outcome(v.outcome),
        external_reference: v.external_reference,
        rejection_reason: v.rejection_reason,
        ..Default::default()
    }
}

pub(super) fn to_work_result(v: f::WorkResult) -> wire::WorkResult {
    wire::WorkResult {
        summary: v.summary,
        evidence_reference: v.evidence_reference,
        completed_by: v.completed_by,
        completed_at: Some(time(v.completed_at)).into(),
        appointment_id: v.appointment_id,
        appointment_version: v.appointment_version,
        ..Default::default()
    }
}

pub(super) fn to_work_order(v: f::WorkOrder) -> wire::WorkOrder {
    wire::WorkOrder {
        work_order_id: v.id,
        version: v.version,
        source: Some(to_source(v.source)).into(),
        title: v.title,
        instructions: v.instructions,
        territory: v.territory,
        required_skills: v.required_skills.into_iter().map(to_skill).collect(),
        status: to_work_status(v.status),
        checklist: v.checklist.into_iter().map(to_checklist).collect(),
        parts: v.parts.into_iter().map(to_part).collect(),
        result: v.result.map(to_work_result).into(),
        started_appointment_id: v.started_appointment_id,
        technician: v.technician,
        started_appointment_version: v.started_appointment_version,
        ..Default::default()
    }
}

pub(super) fn from_window(v: &wire::AppointmentWindow) -> Checked<s::Window> {
    let w = s::Window::new(
        v.timezone.clone(),
        from_local_time(required(v.local_start.as_option())?)?,
        from_local_time(required(v.local_end.as_option())?)?,
    )
    .map_err(owner::domain)?;
    if optional_time(v.start.as_option())?.is_some_and(|t| t != w.start)
        || optional_time(v.end.as_option())?.is_some_and(|t| t != w.end)
    {
        return Err(owner::invalid("PROJECTS_WINDOW_INVALID"));
    }
    Ok(w)
}
pub(super) fn to_window(v: s::Window) -> wire::AppointmentWindow {
    wire::AppointmentWindow {
        timezone: v.timezone,
        local_start: Some(to_local_time(v.local_start)).into(),
        local_end: Some(to_local_time(v.local_end)).into(),
        start: Some(time(v.start)).into(),
        end: Some(time(v.end)).into(),
        ..Default::default()
    }
}
