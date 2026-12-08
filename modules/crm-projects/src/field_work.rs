//! Field work references existing customer owners and an actual reservation.
//! Inventory evidence is an observation, never an internal stock deduction.
use crate::project::ChecklistItem;
use crate::scheduling::{Appointment, AppointmentStatus, SkillRef};
use crate::{DomainResult, identity, instant, label, next_version, valid_id};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct VersionRef {
    pub id: String,
    pub version: i64,
}

impl VersionRef {
    fn valid(&self) -> bool {
        valid_id(&self.id) && self.version > 0
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkSource {
    pub account_id: String,
    pub account_version: i64,
    pub case: Option<VersionRef>,
    pub service_instance: Option<VersionRef>,
    pub product_revision_id: Option<String>,
    pub order: Option<VersionRef>,
}

impl WorkSource {
    pub fn validate(&self) -> DomainResult<()> {
        if !valid_id(&self.account_id)
            || self.account_version <= 0
            || self.case.as_ref().is_some_and(|v| !v.valid())
            || self.service_instance.as_ref().is_some_and(|v| !v.valid())
            || self.order.as_ref().is_some_and(|v| !v.valid())
            || self
                .product_revision_id
                .as_ref()
                .is_some_and(|id| !valid_id(id))
        {
            return Err("PROJECTS_WORK_SOURCE_INVALID");
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkStatus {
    Ready,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartOutcome {
    Unknown,
    Confirmed,
    Rejected,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartRequest {
    pub id: String,
    pub catalog_revision_id: String,
    /// Exact positive decimal, represented by integer coefficient and scale.
    pub quantity_coefficient: i64,
    pub quantity_scale: u32,
    pub unit: String,
    pub outcome: PartOutcome,
    pub external_reference: String,
    #[serde(default)]
    pub rejection_reason: Option<String>,
}

impl PartRequest {
    fn validate(&self) -> DomainResult<()> {
        if !valid_id(&self.id)
            || !valid_id(&self.catalog_revision_id)
            || !(1..=9_000_000_000_000_000).contains(&self.quantity_coefficient)
            || self.quantity_scale > 9
            || !label(&self.unit, 80)
            || self.external_reference.len() > 240
            || (self.outcome == PartOutcome::Confirmed && !label(&self.external_reference, 240))
            || (self.outcome == PartOutcome::Rejected
                && !self
                    .rejection_reason
                    .as_ref()
                    .is_some_and(|r| label(r, 240)))
            || (self.outcome != PartOutcome::Rejected && self.rejection_reason.is_some())
        {
            return Err("PROJECTS_PART_REQUEST_INVALID");
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkResult {
    pub summary: String,
    pub evidence_reference: String,
    pub completed_by: String,
    pub completed_at: i64,
    pub appointment_id: String,
    pub appointment_version: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkOrder {
    pub id: String,
    pub version: i64,
    pub source: WorkSource,
    pub title: String,
    pub instructions: String,
    pub territory: String,
    pub required_skills: Vec<SkillRef>,
    pub status: WorkStatus,
    pub checklist: Vec<ChecklistItem>,
    pub parts: Vec<PartRequest>,
    pub result: Option<WorkResult>,
    pub started_appointment_id: Option<String>,
    pub started_appointment_version: Option<i64>,
    pub technician: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub enum WorkAction {
    Start,
    Check {
        item_id: String,
        completed: bool,
    },
    RequestPart(PartRequest),
    RejectPart {
        part_id: String,
        reason: String,
    },
    Complete {
        summary: String,
        evidence_reference: String,
    },
    Cancel,
}

impl WorkOrder {
    pub fn create(
        id: String,
        source: WorkSource,
        title: String,
        instructions: String,
        territory: String,
        required_skills: Vec<SkillRef>,
        checklist: Vec<ChecklistItem>,
    ) -> DomainResult<Self> {
        source.validate()?;
        let skills: BTreeSet<_> = required_skills.iter().map(|s| s.id.as_str()).collect();
        let steps: BTreeSet<_> = checklist.iter().map(|c| c.id.as_str()).collect();
        if !valid_id(&id)
            || !label(&title, 240)
            || instructions.len() > 4000
            || !label(&territory, 120)
            || required_skills.len() > 64
            || skills.len() != required_skills.len()
            || required_skills
                .iter()
                .any(|s| !valid_id(&s.id) || s.version <= 0)
            || checklist.len() > 64
            || steps.len() != checklist.len()
            || checklist
                .iter()
                .any(|c| !valid_id(&c.id) || !label(&c.title, 240) || c.completed)
        {
            return Err("PROJECTS_WORK_ORDER_INVALID");
        }
        Ok(Self {
            id,
            version: 1,
            source,
            title,
            instructions,
            territory,
            required_skills,
            status: WorkStatus::Ready,
            checklist,
            parts: Vec::new(),
            result: None,
            started_appointment_id: None,
            started_appointment_version: None,
            technician: None,
        })
    }

    /// Persistence rechecks membership, source and current appointment/version
    /// in the same tenant. The caller cannot claim a technician identity.
    pub fn apply(
        &self,
        action: WorkAction,
        actor: &str,
        admin: bool,
        appointment: Option<&Appointment>,
        now: i64,
    ) -> DomainResult<Self> {
        if !instant(now) {
            return Err("PROJECTS_TIME_INVALID");
        }
        let mut next = self.clone();
        // Internal refusal to fulfil a request is not an external stock effect.
        // Reconcile it independently of the technician's work result.
        let action = match action {
            WorkAction::RejectPart { part_id, reason } => {
                if !admin || !label(&reason, 240) {
                    return Err("PROJECTS_PART_REJECTION_DENIED");
                }
                let part = next
                    .parts
                    .iter_mut()
                    .find(|p| p.id == part_id)
                    .ok_or("PROJECTS_PART_NOT_FOUND")?;
                if part.outcome != PartOutcome::Unknown {
                    return Err("PROJECTS_PART_ALREADY_RESOLVED");
                }
                part.outcome = PartOutcome::Rejected;
                part.rejection_reason = Some(reason);
                part.validate()?;
                next.version = next_version(self.version)?;
                return Ok(next);
            }
            other => other,
        };
        if matches!(self.status, WorkStatus::Completed | WorkStatus::Cancelled) {
            return Err("PROJECTS_WORK_TERMINAL");
        }
        if matches!(action, WorkAction::Cancel) {
            if !admin
                || self.status != WorkStatus::Ready
                || appointment.is_some_and(|a| a.status == AppointmentStatus::Reserved)
            {
                return Err("PROJECTS_WORK_CANCEL_DENIED");
            }
            next.status = WorkStatus::Cancelled;
        } else {
            let appointment = appointment
                .filter(|a| {
                    a.status == AppointmentStatus::Reserved
                        && a.work_order_id.as_deref() == Some(self.id.as_str())
                        && a.account_id == self.source.account_id
                        && a.reservation.territory == self.territory
                        && self
                            .required_skills
                            .iter()
                            .all(|s| a.reservation.skills.contains(s))
                })
                .ok_or("PROJECTS_WORK_NOT_RESERVED")?;
            if !identity(actor) || actor != appointment.reservation.member {
                return Err("PROJECTS_TECHNICIAN_REQUIRED");
            }
            if self.status == WorkStatus::InProgress
                && (self.started_appointment_id.as_deref() != Some(appointment.id.as_str())
                    || self.started_appointment_version != Some(appointment.version)
                    || self.technician.as_deref() != Some(actor))
            {
                return Err("PROJECTS_WORK_ASSIGNMENT_CHANGED");
            }
            match action {
                WorkAction::Start if self.status == WorkStatus::Ready => {
                    next.status = WorkStatus::InProgress;
                    next.started_appointment_id = Some(appointment.id.clone());
                    next.started_appointment_version = Some(appointment.version);
                    next.technician = Some(actor.into());
                }
                WorkAction::Check { item_id, completed }
                    if self.status == WorkStatus::InProgress =>
                {
                    let step = next
                        .checklist
                        .iter_mut()
                        .find(|c| c.id == item_id)
                        .ok_or("PROJECTS_CHECKLIST_NOT_FOUND")?;
                    step.completed = completed;
                }
                WorkAction::RequestPart(part) if self.status == WorkStatus::InProgress => {
                    part.validate()?;
                    // A local technician request does not prove inventory effect.
                    if part.outcome != PartOutcome::Unknown
                        || !part.external_reference.is_empty()
                        || self.parts.len() >= 128
                        || self.parts.iter().any(|p| p.id == part.id)
                    {
                        return Err("PROJECTS_PART_OUTCOME_UNPROVEN");
                    }
                    next.parts.push(part);
                }
                WorkAction::Complete {
                    summary,
                    evidence_reference,
                } if self.status == WorkStatus::InProgress => {
                    if !label(&summary, 4000)
                        || !label(&evidence_reference, 240)
                        || self.checklist.iter().any(|c| !c.completed)
                    {
                        return Err("PROJECTS_WORK_RESULT_INVALID");
                    }
                    next.status = WorkStatus::Completed;
                    next.result = Some(WorkResult {
                        summary,
                        evidence_reference,
                        completed_by: actor.into(),
                        completed_at: now,
                        appointment_id: appointment.id.clone(),
                        appointment_version: appointment.version,
                    });
                }
                _ => return Err("PROJECTS_WORK_TRANSITION_INVALID"),
            }
        }
        next.version = next_version(self.version)?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduling::{LocalTime, Reservation, Window};

    #[test]
    fn technician_steps_result_and_unknown_parts() {
        let w = WorkOrder::create(
            "w".into(),
            WorkSource {
                account_id: "a".into(),
                account_version: 1,
                case: None,
                service_instance: None,
                product_revision_id: None,
                order: None,
            },
            "Visit".into(),
            String::new(),
            "north".into(),
            Vec::new(),
            vec![ChecklistItem {
                id: "check".into(),
                title: "Test".into(),
                completed: false,
            }],
        )
        .unwrap();
        let a = Appointment::create(
            "appt".into(),
            "Visit".into(),
            "a".into(),
            Some("w".into()),
            Reservation {
                member: "tech@example.test".into(),
                profile_version: 1,
                territory: "north".into(),
                skills: Vec::new(),
                window: Window::new(
                    "UTC".into(),
                    LocalTime {
                        civil: "2026-12-08T08:00:00".into(),
                        offset_seconds: 0,
                    },
                    LocalTime {
                        civil: "2026-12-08T10:00:00".into(),
                        offset_seconds: 0,
                    },
                )
                .unwrap(),
            },
        )
        .unwrap();
        assert!(
            w.apply(WorkAction::Start, "other@example.test", true, Some(&a), 1)
                .is_err()
        );
        let w = w
            .apply(WorkAction::Start, "tech@example.test", false, Some(&a), 1)
            .unwrap();
        let complete = WorkAction::Complete {
            summary: "Done".into(),
            evidence_reference: "check-report".into(),
        };
        assert!(
            w.apply(complete.clone(), "tech@example.test", false, Some(&a), 2)
                .is_err()
        );
        let part = PartRequest {
            id: "part".into(),
            catalog_revision_id: "product-v1".into(),
            quantity_coefficient: 125,
            quantity_scale: 2,
            unit: "m".into(),
            outcome: PartOutcome::Unknown,
            external_reference: String::new(),
            rejection_reason: None,
        };
        let mut fake = part.clone();
        fake.outcome = PartOutcome::Confirmed;
        fake.external_reference = "unverified".into();
        assert!(
            w.apply(
                WorkAction::RequestPart(fake),
                "tech@example.test",
                false,
                Some(&a),
                2
            )
            .is_err()
        );
        let w = w
            .apply(
                WorkAction::RequestPart(part),
                "tech@example.test",
                false,
                Some(&a),
                2,
            )
            .unwrap()
            .apply(
                WorkAction::Check {
                    item_id: "check".into(),
                    completed: true,
                },
                "tech@example.test",
                false,
                Some(&a),
                3,
            )
            .unwrap()
            .apply(complete.clone(), "tech@example.test", false, Some(&a), 4)
            .unwrap();
        assert_eq!(w.status, WorkStatus::Completed);
        assert_eq!(w.parts[0].outcome, PartOutcome::Unknown);
        assert!(
            w.apply(complete, "tech@example.test", false, Some(&a), 5)
                .is_err()
        );
        let rejection = WorkAction::RejectPart {
            part_id: "part".into(),
            reason: "Not available".into(),
        };
        assert!(
            w.apply(rejection.clone(), "tech@example.test", false, None, 6)
                .is_err()
        );
        let rejected = w
            .apply(rejection.clone(), "admin@example.test", true, None, 6)
            .unwrap();
        assert_eq!(rejected.parts[0].outcome, PartOutcome::Rejected);
        assert!(
            rejected
                .apply(rejection, "admin@example.test", true, None, 7)
                .is_err()
        );
        assert_eq!(rejected.result, w.result);
    }
}
