//! Project aggregate, independent of Support Case lifecycle.
//! Completion depends on original Task readback, not a copied Task status.
use crate::operational_case::{
    Field, FieldValue, OperationalCase, validate_fields, validate_values,
};
use crate::{DomainResult, Owner, instant, label, next_version, valid_id};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const MAX_MILESTONES: usize = 128;
const MAX_CHECKS: usize = 32;
const MAX_TASKS: usize = 128;
const MAX_RECORDS: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectKind {
    CustomerDelivery,
    InternalOperations,
    Implementation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectStatus {
    Planned,
    Active,
    Paused,
    Completed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectDetails {
    pub title: String,
    pub description: String,
    pub owner: Owner,
    pub deadline: Option<i64>,
    pub customer_visible: bool,
}

impl ProjectDetails {
    fn validate(&self, kind: ProjectKind) -> DomainResult<()> {
        self.owner.validate()?;
        if !label(&self.title, 240)
            || self.description.len() > 4000
            || self.deadline.is_some_and(|t| !instant(t))
            || (kind == ProjectKind::InternalOperations && self.customer_visible)
        {
            return Err("PROJECTS_DETAILS_INVALID");
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workstream {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub id: String,
    pub title: String,
    pub completed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Milestone {
    pub id: String,
    pub workstream_id: String,
    pub title: String,
    pub owner: Owner,
    pub deadline: Option<i64>,
    pub dependencies: Vec<String>,
    pub checklist: Vec<ChecklistItem>,
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub customer_visible: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskLink {
    pub milestone_id: String,
    pub task_id: String,
    pub linked_version: i64,
    pub original_request_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordKind {
    Risk,
    Issue,
    Decision,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: String,
    pub kind: RecordKind,
    pub source_id: Option<String>,
    pub title: String,
    pub description: String,
    pub owner: Owner,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub resolution: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cost {
    pub minor_units: i64,
    pub currency_code: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Observation {
    pub id: String,
    pub milestone_id: String,
    pub source_reference: String,
    pub seconds: Option<i64>,
    pub cost: Option<Cost>,
    pub recorded_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplateMilestone {
    pub id: String,
    pub workstream_id: String,
    pub title: String,
    pub dependencies: Vec<String>,
    pub checklist: Vec<ChecklistItem>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkTemplate {
    pub id: String,
    pub version: i64,
    pub title: String,
    pub workstreams: Vec<Workstream>,
    pub milestones: Vec<TemplateMilestone>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub case_fields: Vec<Field>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplateApplication {
    pub template_id: String,
    pub template_version: i64,
    pub period_key: String,
    pub application_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub version: i64,
    pub account_id: String,
    pub kind: ProjectKind,
    pub details: ProjectDetails,
    pub status: ProjectStatus,
    pub workstreams: Vec<Workstream>,
    pub milestones: Vec<Milestone>,
    pub tasks: Vec<TaskLink>,
    pub records: Vec<ProjectRecord>,
    pub observations: Vec<Observation>,
    pub applications: Vec<TemplateApplication>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operational_case: Option<OperationalCase>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize)]
pub enum Action {
    Edit(ProjectDetails),
    Transition(ProjectStatus),
    AddWorkstream(Workstream),
    SaveMilestone(Milestone),
    SetChecklist {
        milestone_id: String,
        item_id: String,
        completed: bool,
    },
    LinkTask(TaskLink),
    CompleteMilestone(String),
    RecordRiskIssueDecision(ProjectRecord),
    ResolveRecord {
        record_id: String,
        resolution: String,
    },
    RecordObservation(Observation),
    ApplyTemplate {
        template: WorkTemplate,
        period_key: String,
        application_id: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        case_values: Vec<FieldValue>,
    },
}

fn unique_ids<'a>(ids: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = BTreeSet::new();
    ids.into_iter().all(|id| valid_id(id) && seen.insert(id))
}

fn validate_workstreams(streams: &[Workstream]) -> DomainResult<()> {
    if streams.len() > MAX_MILESTONES
        || !unique_ids(streams.iter().map(|s| s.id.as_str()))
        || streams.iter().any(|s| !label(&s.title, 240))
    {
        return Err("PROJECTS_WORKSTREAM_INVALID");
    }
    Ok(())
}

fn validate_checklist(items: &[ChecklistItem]) -> DomainResult<()> {
    if items.len() > MAX_CHECKS
        || !unique_ids(items.iter().map(|c| c.id.as_str()))
        || items.iter().any(|c| !label(&c.title, 240))
    {
        return Err("PROJECTS_CHECKLIST_INVALID");
    }
    Ok(())
}

fn validate_graph<'a>(graph: impl Iterator<Item = (&'a str, &'a [String])>) -> DomainResult<()> {
    let graph: BTreeMap<_, _> = graph.collect();
    let mut completed = BTreeSet::new();
    for (&id, deps) in &graph {
        if deps.len() > MAX_MILESTONES
            || !unique_ids(deps.iter().map(String::as_str))
            || deps
                .iter()
                .any(|d| d == id || !graph.contains_key(d.as_str()))
        {
            return Err("PROJECTS_DEPENDENCY_INVALID");
        }
    }
    // Bounded topological elimination. No recursion on user-controlled input.
    while completed.len() < graph.len() {
        let before = completed.len();
        for (&id, deps) in &graph {
            if deps.iter().all(|d| completed.contains(d.as_str())) {
                completed.insert(id);
            }
        }
        if completed.len() == before {
            return Err("PROJECTS_DEPENDENCY_CYCLE");
        }
    }
    Ok(())
}

impl WorkTemplate {
    pub fn validate(&self) -> DomainResult<()> {
        if !valid_id(&self.id)
            || self.version <= 0
            || !label(&self.title, 240)
            || self.milestones.is_empty()
            || self.milestones.len() > MAX_MILESTONES
            || !unique_ids(self.milestones.iter().map(|m| m.id.as_str()))
        {
            return Err("PROJECTS_TEMPLATE_INVALID");
        }
        validate_workstreams(&self.workstreams)?;
        validate_fields(&self.case_fields)?;
        for m in &self.milestones {
            validate_checklist(&m.checklist)?;
            if !label(&m.title, 240)
                || !self.workstreams.iter().any(|s| s.id == m.workstream_id)
                || m.checklist.iter().any(|c| c.completed)
            {
                return Err("PROJECTS_TEMPLATE_INVALID");
            }
        }
        validate_graph(
            self.milestones
                .iter()
                .map(|m| (m.id.as_str(), m.dependencies.as_slice())),
        )
    }
}

impl Project {
    pub fn create(
        id: String,
        account_id: String,
        kind: ProjectKind,
        details: ProjectDetails,
        now: i64,
    ) -> DomainResult<Self> {
        if !valid_id(&id) || !valid_id(&account_id) || !instant(now) {
            return Err("PROJECTS_ID_INVALID");
        }
        details.validate(kind)?;
        Ok(Self {
            id,
            version: 1,
            account_id,
            kind,
            details,
            status: ProjectStatus::Planned,
            workstreams: Vec::new(),
            milestones: Vec::new(),
            tasks: Vec::new(),
            records: Vec::new(),
            observations: Vec::new(),
            applications: Vec::new(),
            operational_case: None,
            created_at: now,
            updated_at: now,
        })
    }

    fn validate_milestones(&self) -> DomainResult<()> {
        if self.milestones.len() > MAX_MILESTONES
            || !unique_ids(self.milestones.iter().map(|m| m.id.as_str()))
        {
            return Err("PROJECTS_MILESTONE_INVALID");
        }
        for m in &self.milestones {
            m.owner.validate()?;
            validate_checklist(&m.checklist)?;
            if !label(&m.title, 240)
                || m.deadline.is_some_and(|t| !instant(t))
                || !self.workstreams.iter().any(|s| s.id == m.workstream_id)
                || (m.completed_at.is_some() && m.checklist.iter().any(|c| !c.completed))
            {
                return Err("PROJECTS_MILESTONE_INVALID");
            }
        }
        validate_graph(
            self.milestones
                .iter()
                .map(|m| (m.id.as_str(), m.dependencies.as_slice())),
        )?;
        for m in self.milestones.iter().filter(|m| m.completed_at.is_some()) {
            if m.dependencies.iter().any(|d| {
                !self
                    .milestones
                    .iter()
                    .any(|p| &p.id == d && p.completed_at.is_some())
            }) {
                return Err("PROJECTS_PREREQUISITE_OPEN");
            }
        }
        Ok(())
    }

    fn milestone_mut(&mut self, id: &str) -> DomainResult<&mut Milestone> {
        self.milestones
            .iter_mut()
            .find(|m| m.id == id)
            .ok_or("PROJECTS_MILESTONE_NOT_FOUND")
    }

    /// The D1 owner must obtain Task completion from the original owner in the
    /// signed tenant. An absent observation is not completion.
    pub fn apply(
        &self,
        action: Action,
        now: i64,
        completed_tasks: &BTreeSet<String>,
    ) -> DomainResult<Self> {
        if !instant(now) || now < self.updated_at {
            return Err("PROJECTS_TIME_INVALID");
        }
        if matches!(
            self.status,
            ProjectStatus::Completed | ProjectStatus::Cancelled
        ) {
            return Err("PROJECTS_TERMINAL");
        }
        let mut next = self.clone();
        match action {
            Action::Edit(details) => {
                details.validate(self.kind)?;
                next.details = details;
            }
            Action::Transition(status) => {
                let allowed = matches!(
                    (self.status, status),
                    (
                        ProjectStatus::Planned,
                        ProjectStatus::Active | ProjectStatus::Cancelled
                    ) | (
                        ProjectStatus::Active,
                        ProjectStatus::Paused | ProjectStatus::Completed | ProjectStatus::Cancelled
                    ) | (
                        ProjectStatus::Paused,
                        ProjectStatus::Active | ProjectStatus::Cancelled
                    )
                );
                if !allowed {
                    return Err("PROJECTS_TRANSITION_INVALID");
                }
                if status == ProjectStatus::Completed
                    && (self.milestones.is_empty()
                        || self.milestones.iter().any(|m| m.completed_at.is_none())
                        || self
                            .tasks
                            .iter()
                            .any(|t| !completed_tasks.contains(&t.task_id)))
                {
                    return Err("PROJECTS_WORK_OPEN");
                }
                next.status = status;
            }
            Action::AddWorkstream(stream) => {
                next.workstreams.push(stream);
                validate_workstreams(&next.workstreams)?;
            }
            Action::SaveMilestone(milestone) => {
                if milestone.completed_at.is_some() {
                    return Err("PROJECTS_COMPLETION_REQUIRES_ACTION");
                }
                if let Some(old) = next.milestones.iter_mut().find(|m| m.id == milestone.id) {
                    if old.completed_at.is_some() {
                        return Err("PROJECTS_MILESTONE_COMPLETED");
                    }
                    // Ordinary edits cannot forge checklist execution.
                    if milestone.checklist.iter().any(|c| {
                        c.completed
                            && !old
                                .checklist
                                .iter()
                                .any(|p| p.id == c.id && p.title == c.title && p.completed)
                    }) {
                        return Err("PROJECTS_CHECKLIST_EXECUTION_REQUIRED");
                    }
                    *old = milestone;
                } else {
                    if milestone.checklist.iter().any(|c| c.completed) {
                        return Err("PROJECTS_CHECKLIST_EXECUTION_REQUIRED");
                    }
                    next.milestones.push(milestone);
                }
            }
            Action::SetChecklist {
                milestone_id,
                item_id,
                completed,
            } => {
                let m = next.milestone_mut(&milestone_id)?;
                if m.completed_at.is_some() {
                    return Err("PROJECTS_MILESTONE_COMPLETED");
                }
                let item = m
                    .checklist
                    .iter_mut()
                    .find(|c| c.id == item_id)
                    .ok_or("PROJECTS_CHECKLIST_NOT_FOUND")?;
                item.completed = completed;
            }
            Action::LinkTask(link) => {
                if !valid_id(&link.task_id)
                    || link.linked_version <= 0
                    || !label(&link.original_request_id, 120)
                    || self.tasks.len() >= MAX_TASKS
                    || self.tasks.iter().any(|t| t.task_id == link.task_id)
                {
                    return Err("PROJECTS_TASK_LINK_INVALID");
                }
                if next
                    .milestone_mut(&link.milestone_id)?
                    .completed_at
                    .is_some()
                {
                    return Err("PROJECTS_MILESTONE_COMPLETED");
                }
                next.tasks.push(link);
            }
            Action::CompleteMilestone(id) => {
                if self.status != ProjectStatus::Active {
                    return Err("PROJECTS_TRANSITION_INVALID");
                }
                if self
                    .tasks
                    .iter()
                    .any(|t| t.milestone_id == id && !completed_tasks.contains(&t.task_id))
                {
                    return Err("PROJECTS_TASK_OPEN");
                }
                let m = next.milestone_mut(&id)?;
                if m.completed_at.is_some() || m.checklist.iter().any(|c| !c.completed) {
                    return Err("PROJECTS_CHECKLIST_OPEN");
                }
                m.completed_at = Some(now);
            }
            Action::RecordRiskIssueDecision(mut record) => {
                record.owner.validate()?;
                if !valid_id(&record.id)
                    || !label(&record.title, 240)
                    || record.description.len() > 4000
                    || self.records.len() >= MAX_RECORDS
                    || self.records.iter().any(|r| r.id == record.id)
                    || record
                        .source_id
                        .as_ref()
                        .is_some_and(|id| !self.records.iter().any(|r| &r.id == id))
                    || (record.kind == RecordKind::Decision && record.source_id.is_none())
                    || record.resolved_at.is_some()
                    || !record.resolution.is_empty()
                {
                    return Err("PROJECTS_RECORD_INVALID");
                }
                record.created_at = now;
                next.records.push(record);
            }
            Action::ResolveRecord {
                record_id,
                resolution,
            } => {
                if !label(&resolution, 4000) {
                    return Err("PROJECTS_RESOLUTION_INVALID");
                }
                let record = next
                    .records
                    .iter_mut()
                    .find(|r| r.id == record_id)
                    .ok_or("PROJECTS_RECORD_NOT_FOUND")?;
                if record.resolved_at.is_some() {
                    return Err("PROJECTS_RECORD_RESOLVED");
                }
                record.resolved_at = Some(now);
                record.resolution = resolution;
            }
            Action::RecordObservation(mut observation) => {
                if !valid_id(&observation.id)
                    || !label(&observation.source_reference, 240)
                    || self.observations.len() >= MAX_RECORDS
                    || self.observations.iter().any(|o| {
                        o.id == observation.id || o.source_reference == observation.source_reference
                    })
                    || !self
                        .milestones
                        .iter()
                        .any(|m| m.id == observation.milestone_id)
                    || observation
                        .seconds
                        .is_some_and(|s| !(0..=31_536_000).contains(&s))
                    || observation.cost.as_ref().is_some_and(|c| {
                        c.minor_units < 0
                            || c.currency_code.len() != 3
                            || !c.currency_code.bytes().all(|b| b.is_ascii_uppercase())
                    })
                {
                    return Err("PROJECTS_OBSERVATION_INVALID");
                }
                // The storage owner validates actual currency against canonical
                // reference data; a missing amount remains unknown.
                observation.recorded_at = now;
                next.observations.push(observation);
            }
            Action::ApplyTemplate {
                template,
                period_key,
                application_id,
                case_values,
            } => {
                template.validate()?;
                validate_values(&template.case_fields, &case_values)?;
                if !template.case_fields.is_empty() {
                    if self.operational_case.is_some()
                        || self.status != ProjectStatus::Planned
                        || !self.workstreams.is_empty()
                        || !self.applications.is_empty()
                        || !self.records.is_empty()
                    {
                        return Err("PROJECTS_CASE_ALREADY_STARTED");
                    }
                    next.operational_case = Some(OperationalCase {
                        type_id: template.id.clone(),
                        type_version: template.version,
                        title: template.title.clone(),
                        fields: template.case_fields.clone(),
                        values: case_values,
                    });
                }
                if !valid_id(&period_key)
                    || !valid_id(&application_id)
                    || self.applications.len() >= MAX_MILESTONES
                    || self.applications.iter().any(|a| {
                        a.application_id == application_id
                            || (a.template_id == template.id && a.period_key == period_key)
                    })
                {
                    return Err("PROJECTS_TEMPLATE_ALREADY_APPLIED");
                }
                let scoped = |id: &str| format!("{application_id}.{id}");
                next.workstreams
                    .extend(template.workstreams.into_iter().map(|s| Workstream {
                        id: scoped(&s.id),
                        title: s.title,
                    }));
                next.milestones
                    .extend(template.milestones.into_iter().map(|m| Milestone {
                        id: scoped(&m.id),
                        workstream_id: scoped(&m.workstream_id),
                        title: m.title,
                        owner: self.details.owner.clone(),
                        deadline: None,
                        dependencies: m.dependencies.iter().map(|d| scoped(d)).collect(),
                        checklist: m.checklist,
                        completed_at: None,
                        customer_visible: false,
                    }));
                next.applications.push(TemplateApplication {
                    template_id: template.id,
                    template_version: template.version,
                    period_key,
                    application_id,
                });
                validate_workstreams(&next.workstreams)?;
            }
        }
        next.validate_milestones()?;
        next.version = next_version(self.version)?;
        next.updated_at = now;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> Project {
        Project::create(
            "p".into(),
            "a".into(),
            ProjectKind::CustomerDelivery,
            ProjectDetails {
                title: "Delivery".into(),
                description: String::new(),
                owner: Owner::Team("team".into()),
                deadline: None,
                customer_visible: true,
            },
            1,
        )
        .unwrap()
    }

    fn milestone(id: &str, dependencies: &[&str]) -> Milestone {
        Milestone {
            id: id.into(),
            workstream_id: "s".into(),
            title: id.into(),
            owner: Owner::Team("team".into()),
            deadline: None,
            dependencies: dependencies.iter().map(|s| (*s).into()).collect(),
            checklist: Vec::new(),
            completed_at: None,
            customer_visible: false,
        }
    }

    #[test]
    fn dependencies_and_original_task_completion() {
        let empty = BTreeSet::new();
        let p = project()
            .apply(
                Action::AddWorkstream(Workstream {
                    id: "s".into(),
                    title: "Stream".into(),
                }),
                2,
                &empty,
            )
            .unwrap()
            .apply(Action::SaveMilestone(milestone("a", &[])), 3, &empty)
            .unwrap()
            .apply(Action::SaveMilestone(milestone("b", &["a"])), 4, &empty)
            .unwrap()
            .apply(Action::Transition(ProjectStatus::Active), 5, &empty)
            .unwrap();
        assert_eq!(
            p.apply(Action::SaveMilestone(milestone("a", &["b"])), 6, &empty),
            Err("PROJECTS_DEPENDENCY_CYCLE")
        );
        assert_eq!(
            p.apply(Action::CompleteMilestone("b".into()), 6, &empty),
            Err("PROJECTS_PREREQUISITE_OPEN")
        );
        let p = p
            .apply(
                Action::LinkTask(TaskLink {
                    milestone_id: "a".into(),
                    task_id: "t".into(),
                    linked_version: 1,
                    original_request_id: "receipt".into(),
                }),
                6,
                &empty,
            )
            .unwrap();
        assert_eq!(
            p.apply(Action::CompleteMilestone("a".into()), 7, &empty),
            Err("PROJECTS_TASK_OPEN")
        );
        let completed = BTreeSet::from(["t".into()]);
        let p = p
            .apply(Action::CompleteMilestone("a".into()), 7, &completed)
            .unwrap()
            .apply(Action::CompleteMilestone("b".into()), 8, &completed)
            .unwrap()
            .apply(Action::Transition(ProjectStatus::Completed), 9, &completed)
            .unwrap();
        assert_eq!(p.status, ProjectStatus::Completed);
        assert!(
            p.apply(Action::Edit(p.details.clone()), 10, &completed)
                .is_err()
        );
    }

    #[test]
    fn internal_project_cannot_be_customer_visible() {
        let p = project();
        assert_eq!(
            Project::create(
                "p".into(),
                "a".into(),
                ProjectKind::InternalOperations,
                p.details,
                1
            ),
            Err("PROJECTS_DETAILS_INVALID")
        );
    }

    #[test]
    fn immutable_template_snapshot_and_period_dedup() {
        let template = WorkTemplate {
            id: "t".into(),
            version: 3,
            title: "Repeat".into(),
            workstreams: vec![Workstream {
                id: "s".into(),
                title: "Stream".into(),
            }],
            milestones: vec![TemplateMilestone {
                id: "m".into(),
                workstream_id: "s".into(),
                title: "Check".into(),
                dependencies: Vec::new(),
                checklist: Vec::new(),
            }],
            case_fields: Vec::new(),
        };
        let empty = BTreeSet::new();
        let p = project()
            .apply(
                Action::ApplyTemplate {
                    template: template.clone(),
                    period_key: "2026-12".into(),
                    application_id: "first".into(),
                    case_values: Vec::new(),
                },
                2,
                &empty,
            )
            .unwrap();
        assert_eq!(p.applications[0].template_version, 3);
        assert_eq!(p.milestones[0].id, "first.m");
        assert_eq!(
            p.apply(
                Action::ApplyTemplate {
                    template: template.clone(),
                    period_key: "2026-12".into(),
                    application_id: "second".into(),
                    case_values: Vec::new(),
                },
                3,
                &empty
            ),
            Err("PROJECTS_TEMPLATE_ALREADY_APPLIED")
        );
        let next = p
            .apply(
                Action::ApplyTemplate {
                    template,
                    period_key: "2027-01".into(),
                    application_id: "second".into(),
                    case_values: Vec::new(),
                },
                4,
                &empty,
            )
            .unwrap();
        assert_eq!(next.version, p.version + 1);
        assert_eq!(next.applications.len(), 2);
        assert_eq!(next.applications[0], p.applications[0]);
        assert_eq!(next.applications[1].period_key, "2027-01");
        assert_eq!(next.workstreams.len(), 2);
        assert_eq!(next.milestones.len(), 2);
        assert_eq!(next.milestones[0], p.milestones[0]);
        assert_eq!(next.milestones[1].id, "second.m");
    }
}
