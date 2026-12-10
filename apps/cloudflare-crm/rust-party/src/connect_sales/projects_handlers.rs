//! Generated Connect service boundary; typed commands only.
use super::*;
use crate::diagnostics;
use crate::projects as owner;
use crm_projects::{Owner, field_work as f, grant as g, project as p, scheduling as s};
use proto::crm::projects::v2 as wire;
use serde::Serialize;

mod codec;
use codec::*;
type Checked<T> = std::result::Result<T, ConnectError>;

#[derive(Clone)]
pub(super) struct ProjectsV2Service {
    pub(super) env: Arc<Env>,
    pub(super) actor: access::Actor,
    pub(super) request_id: String,
}
impl OwnedService for ProjectsV2Service {
    const OWNER: &'static str = crm_projects::MODULE_ID;
}

impl ProjectsV2Service {
    fn db(&self) -> Checked<D1Database> {
        self.env.d1("DB").map_err(|_| owner::storage())
    }
    fn mutation<'a>(
        &'a self,
        db: &'a D1Database,
        key: &'a str,
        expected: i64,
        id: &'a str,
        action: &'static str,
    ) -> owner::Mutation<'a> {
        owner::Mutation {
            db,
            actor: &self.actor,
            key,
            request_id: &self.request_id,
            expected,
            id,
            action,
            at: owner::now(),
        }
    }
    fn saved<T: owner::Versioned>(
        &self,
        saved: owner::Saved<T>,
        operation: &'static str,
    ) -> (T, core_v2::MutationReceipt) {
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            Some(&saved.original_request_id),
            saved.value.version(),
            saved.replayed,
            None,
        );
        (saved.value, receipt)
    }
    async fn evidence<T: owner::Versioned>(
        &self,
        db: &D1Database,
        id: &str,
        key: Option<&str>,
    ) -> Checked<Option<core_v2::MutationCommitEvidence>> {
        let Some(key) = receipt_key(key)? else {
            return Ok(None);
        };
        Ok(owner::evidence::<T>(db, &self.actor, id, key)
            .await?
            .map(|(version, original)| core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: version,
                original_request_id: original,
                ..Default::default()
            }))
    }
}
fn page(value: Option<&core_v2::PageRequest>) -> Checked<(&str, u32)> {
    let size = value.map(|p| p.page_size).filter(|n| *n > 0).unwrap_or(25);
    if size > 100 {
        return Err(owner::invalid("PROJECTS_PAGE_INVALID"));
    }
    Ok((
        value.map(|p| p.page_token.as_str()).unwrap_or_default(),
        size,
    ))
}
fn page_info(next: String) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: next,
        ..Default::default()
    }
}
fn pre(value: Option<&core_v2::MutationPrecondition>, create: bool) -> Checked<(String, i64)> {
    let (key, expected) = wire_precondition(value, create)?;
    Ok((key, expected.unwrap_or(0)))
}
fn upsert_pre(value: Option<&core_v2::MutationPrecondition>) -> Checked<(String, i64)> {
    let value = required(value)?;
    pre(Some(value), value.expected_version.is_none())
}
fn id_filter(value: Option<&str>) -> Checked<Option<&str>> {
    if value.is_some_and(|v| !crm_projects::valid_id(v)) {
        return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
    }
    Ok(value)
}
fn search_filter(value: Option<&str>) -> Checked<Option<&str>> {
    if value.is_some_and(|v| v.chars().count() > 200 || v.chars().any(char::is_control)) {
        return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
    }
    Ok(value)
}
#[derive(Serialize)]
enum ProjectIntent {
    Action(p::Action),
    Link {
        milestone: String,
        task: String,
        version: i64,
    },
    Template {
        id: String,
        version: i64,
        period: String,
        application: String,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        case_values: Vec<crm_projects::operational_case::FieldValue>,
    },
}
impl ProjectIntent {
    fn action(&self) -> &'static str {
        match self {
            Self::Link { .. } => "link_task",
            Self::Template { .. } => "apply_template",
            Self::Action(v) => match v {
                p::Action::Edit(_) => "edit",
                p::Action::Transition(_) => "transition",
                p::Action::AddWorkstream(_) => "add_workstream",
                p::Action::SaveMilestone(_) => "save_milestone",
                p::Action::SetChecklist { .. } => "set_checklist",
                p::Action::LinkTask(_) => "link_task",
                p::Action::CompleteMilestone(_) => "complete_milestone",
                p::Action::RecordRiskIssueDecision(_) => "record_risk_issue_decision",
                p::Action::ResolveRecord { .. } => "resolve_record",
                p::Action::RecordObservation(_) => "record_observation",
                p::Action::ApplyTemplate { .. } => "apply_template",
            },
        }
    }
    async fn resolve(
        self,
        db: &D1Database,
        tenant: &str,
        project: &p::Project,
    ) -> Checked<p::Action> {
        match self {
            Self::Action(action) => Ok(action),
            Self::Link {
                milestone,
                task,
                version,
            } => Ok(p::Action::LinkTask(
                owner::task_link(db, tenant, &project.account_id, milestone, task, version).await?,
            )),
            Self::Template {
                id,
                version,
                period,
                application,
                case_values,
            } => {
                if version <= 0 {
                    return Err(owner::invalid("PROJECTS_TEMPLATE_VERSION_INVALID"));
                }
                let template =
                    owner::get::<p::WorkTemplate>(db, tenant, &id, Some(version)).await?;
                Ok(p::Action::ApplyTemplate {
                    template,
                    period_key: period,
                    application_id: application,
                    case_values,
                })
            }
        }
    }
}
fn project_intent(input: wire::change_project_request::Change) -> Checked<ProjectIntent> {
    use wire::change_project_request::Change as C;
    Ok(ProjectIntent::Action(match input {
        C::Edit(v) => p::Action::Edit(from_details(&v)?),
        C::Transition(v) => p::Action::Transition(from_project_status(v)?),
        C::AddWorkstream(v) => p::Action::AddWorkstream(from_workstream(&v)?),
        C::SaveMilestone(v) => p::Action::SaveMilestone(from_milestone(&v)?),
        C::SetChecklist(v) => p::Action::SetChecklist {
            milestone_id: v.milestone_id,
            item_id: v.item_id,
            completed: v.completed,
        },
        C::CompleteMilestoneId(v) => p::Action::CompleteMilestone(v),
        C::RecordRiskIssueDecision(v) => p::Action::RecordRiskIssueDecision(from_record(&v)?),
        C::ResolveRecord(v) => p::Action::ResolveRecord {
            record_id: v.record_id,
            resolution: v.resolution,
        },
        C::RecordObservation(v) => p::Action::RecordObservation(from_observation(&v)?),
        C::LinkTask(v) => {
            return Ok(ProjectIntent::Link {
                milestone: v.milestone_id,
                task: v.task_id,
                version: v.expected_task_version,
            });
        }
        C::ApplyTemplate(v) => {
            return Ok(ProjectIntent::Template {
                id: v.template_id,
                version: v.template_version,
                period: v.period_key,
                application: v.application_id,
                case_values: v
                    .case_values
                    .iter()
                    .map(from_case_value)
                    .collect::<Checked<Vec<_>>>()?,
            });
        }
    }))
}
impl wire::ProjectService for ProjectsV2Service {
    #[worker::send]
    async fn create_project(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateProjectRequest>,
    ) -> ServiceResult<wire::CreateProjectResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let (key, expected) = pre(v.precondition.as_option(), true)?;
        let m = self.mutation(&db, &key, expected, &v.project_id, "create");
        let intent = (
            v.account_id,
            from_project_kind(v.kind)?,
            from_details(required(v.details.as_option())?)?,
        );
        let saved = if let Some(row) = m.prior::<p::Project>(&intent).await? {
            row
        } else {
            let next = p::Project::create(
                v.project_id.clone(),
                intent.0.clone(),
                intent.1,
                intent.2.clone(),
                m.at,
            )
            .map_err(owner::domain)?;
            m.append(next, &intent).await?
        };
        let (project, receipt) = self.saved(saved, "CreateProject");
        RpcResponse::ok(wire::CreateProjectResponse {
            project: Some(to_project(project)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn change_project(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeProjectRequest>,
    ) -> ServiceResult<wire::ChangeProjectResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let (key, expected) = pre(v.precondition.as_option(), false)?;
        let intent = project_intent(
            v.change
                .ok_or_else(|| owner::invalid("PROJECTS_CHANGE_REQUIRED"))?,
        )?;
        let m = self.mutation(&db, &key, expected, &v.project_id, intent.action());
        let saved = if let Some(row) = m.prior::<p::Project>(&intent).await? {
            row
        } else {
            let project = m.current::<p::Project>().await?;
            let action = resolve_project_intent(&intent, &db, &self.actor.tenant, &project).await?;
            let completed = owner::completed_tasks(&db, &self.actor.tenant, &project).await?;
            let next = project
                .apply(action, m.at, &completed)
                .map_err(owner::domain)?;
            m.append(next, &intent).await?
        };
        let (project, receipt) = self.saved(saved, "ChangeProject");
        RpcResponse::ok(wire::ChangeProjectResponse {
            project: Some(to_project(project)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_project(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetProjectRequest>,
    ) -> ServiceResult<wire::GetProjectResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        let project =
            owner::get::<p::Project>(&db, &self.actor.tenant, &v.project_id, v.version).await?;
        let proof = self
            .evidence::<p::Project>(&db, &v.project_id, v.receipt_idempotency_key.as_deref())
            .await?;
        RpcResponse::ok(wire::GetProjectResponse {
            project: Some(to_project(project)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_projects(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListProjectsRequest>,
    ) -> ServiceResult<wire::ListProjectsResponse> {
        let v = req.to_owned_message();
        let (cursor, size) = page(v.page.as_option())?;
        let owner_filter = v.owner.as_option().map(from_owner).transpose()?;
        let (kind, id) = match owner_filter.as_ref() {
            Some(Owner::Member(id)) => (Some("member"), Some(id.as_str())),
            Some(Owner::Team(id)) => (Some("team"), Some(id.as_str())),
            None => (None, None),
        };
        let status = v
            .status
            .map(from_project_status)
            .transpose()?
            .map(project_status_name);
        let deadline_before = optional_time(v.deadline_before.as_option())?;
        let deadline_after = optional_time(v.deadline_after.as_option())?;
        if deadline_before
            .zip(deadline_after)
            .is_some_and(|(b, a)| a >= b)
        {
            return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
        }
        let (rows, next) = owner::list::<p::Project>(
            &self.db()?,
            &self.actor.tenant,
            cursor,
            size,
            owner::Filter::Project {
                account: id_filter(v.account_id.as_deref())?,
                status,
                owner_kind: kind,
                owner_id: id,
                search: search_filter(v.search.as_deref())?,
                deadline_before,
                deadline_after,
            },
        )
        .await?;
        RpcResponse::ok(wire::ListProjectsResponse {
            projects: rows.into_iter().map(to_project).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_project_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListProjectHistoryRequest>,
    ) -> ServiceResult<wire::ListProjectHistoryResponse> {
        let v = req.to_owned_message();
        let (cursor, size) = page(v.page.as_option())?;
        let db = self.db()?;
        let (rows, next) =
            owner::history::<p::Project>(&db, &self.actor.tenant, &v.project_id, cursor, size)
                .await?;
        RpcResponse::ok(wire::ListProjectHistoryResponse {
            entries: rows
                .into_iter()
                .map(|r| wire::ProjectHistoryEntry {
                    version: r.version,
                    action: r.action,
                    actor: r.actor,
                    occurred_at: Some(time(r.occurred_at)).into(),
                    original_request_id: r.request_id,
                    ..Default::default()
                })
                .collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_project_portfolio(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetProjectPortfolioRequest>,
    ) -> ServiceResult<wire::GetProjectPortfolioResponse> {
        let v = req.to_owned_message();
        let at = owner::now();
        let r = owner::portfolio(
            &self.db()?,
            &self.actor.tenant,
            id_filter(v.account_id.as_deref())?,
            at,
        )
        .await?;
        RpcResponse::ok(wire::GetProjectPortfolioResponse {
            project_count: r.project_count,
            active_count: r.active_count,
            completed_count: r.completed_count,
            overdue_count: r.overdue_count,
            milestone_count: r.milestone_count,
            completed_milestone_count: r.completed_milestone_count,
            observation_count: r.observation_count,
            observed_seconds: r.observed_seconds,
            unknown_duration_count: r.unknown_duration_count,
            unknown_cost_count: r.unknown_cost_count,
            costs: r
                .costs
                .into_iter()
                .map(
                    |(currency, (minor_units, observation_count))| wire::PortfolioCost {
                        currency_code: currency,
                        minor_units,
                        observation_count,
                        ..Default::default()
                    },
                )
                .collect(),
            as_of: Some(time(at)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn publish_work_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishWorkTemplateRequest>,
    ) -> ServiceResult<wire::PublishWorkTemplateResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let (key, expected) = upsert_pre(v.precondition.as_option())?;
        let m = self.mutation(&db, &key, expected, &v.template_id, "publish");
        let next = p::WorkTemplate {
            id: v.template_id.clone(),
            version: crm_projects::next_version(expected).map_err(owner::domain)?,
            title: v.title,
            workstreams: v
                .workstreams
                .iter()
                .map(from_workstream)
                .collect::<Checked<Vec<_>>>()?,
            milestones: v
                .milestones
                .iter()
                .map(from_template_milestone)
                .collect::<Checked<Vec<_>>>()?,
            case_fields: v
                .case_fields
                .iter()
                .map(from_case_field)
                .collect::<Checked<Vec<_>>>()?,
        };
        next.validate().map_err(owner::domain)?;
        let saved = if let Some(row) = m.prior::<p::WorkTemplate>(&next).await? {
            row
        } else {
            m.append(next.clone(), &next).await?
        };
        let (template, receipt) = self.saved(saved, "PublishWorkTemplate");
        RpcResponse::ok(wire::PublishWorkTemplateResponse {
            template: Some(to_template(template)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_work_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetWorkTemplateRequest>,
    ) -> ServiceResult<wire::GetWorkTemplateResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        let r = owner::get::<p::WorkTemplate>(&db, &self.actor.tenant, &v.template_id, v.version)
            .await?;
        let proof = self
            .evidence::<p::WorkTemplate>(&db, &v.template_id, v.receipt_idempotency_key.as_deref())
            .await?;
        RpcResponse::ok(wire::GetWorkTemplateResponse {
            template: Some(to_template(r)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_work_templates(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWorkTemplatesRequest>,
    ) -> ServiceResult<wire::ListWorkTemplatesResponse> {
        let v = req.to_owned_message();
        let (cursor, size) = page(v.page.as_option())?;
        let (rows, next) = owner::list::<p::WorkTemplate>(
            &self.db()?,
            &self.actor.tenant,
            cursor,
            size,
            owner::Filter::All,
        )
        .await?;
        RpcResponse::ok(wire::ListWorkTemplatesResponse {
            templates: rows.into_iter().map(to_template).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn change_project_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeProjectGrantRequest>,
    ) -> ServiceResult<wire::ChangeProjectGrantResponse> {
        use wire::change_project_grant_request::Change as C;
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let change = v
            .change
            .ok_or_else(|| owner::invalid("PROJECTS_CHANGE_REQUIRED"))?;
        let saved = match change {
            C::Issue(i) => {
                let (key, expected) = pre(v.precondition.as_option(), true)?;
                let m = self.mutation(&db, &key, expected, &v.grant_id, "issue");
                let intent = (
                    i.project_id,
                    i.subject,
                    seconds(required(i.expires_at.as_option())?)?,
                );
                if let Some(row) = m.prior::<g::Grant>(&intent).await? {
                    row
                } else {
                    let project =
                        owner::get::<p::Project>(&db, &self.actor.tenant, &intent.0, None).await?;
                    let next = g::Grant::issue(
                        v.grant_id.clone(),
                        &project,
                        intent.1.clone(),
                        intent.2,
                        m.at,
                    )
                    .map_err(owner::domain)?;
                    m.append(next, &intent).await?
                }
            }
            C::Revoke(true) => {
                let (key, expected) = pre(v.precondition.as_option(), false)?;
                let m = self.mutation(&db, &key, expected, &v.grant_id, "revoke");
                if let Some(row) = m.prior::<g::Grant>(&true).await? {
                    row
                } else {
                    let next = m
                        .current::<g::Grant>()
                        .await?
                        .revoke(m.at)
                        .map_err(owner::domain)?;
                    m.append(next, &true).await?
                }
            }
            _ => return Err(owner::invalid("PROJECTS_CHANGE_REQUIRED")),
        };
        let (grant, receipt) = self.saved(saved, "ChangeProjectGrant");
        RpcResponse::ok(wire::ChangeProjectGrantResponse {
            grant: Some(to_grant(grant)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_project_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetProjectGrantRequest>,
    ) -> ServiceResult<wire::GetProjectGrantResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let r = owner::get::<g::Grant>(&db, &self.actor.tenant, &v.grant_id, None).await?;
        let proof = self
            .evidence::<g::Grant>(&db, &v.grant_id, v.receipt_idempotency_key.as_deref())
            .await?;
        RpcResponse::ok(wire::GetProjectGrantResponse {
            grant: Some(to_grant(r)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_project_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListProjectGrantsRequest>,
    ) -> ServiceResult<wire::ListProjectGrantsResponse> {
        let v = req.to_owned_message();
        let db = self.db()?;
        owner::admin(&db, &self.actor).await?;
        let (cursor, size) = page(v.page.as_option())?;
        let _ = id_filter(Some(&v.project_id))?;
        let (rows, next) = owner::list::<g::Grant>(
            &db,
            &self.actor.tenant,
            cursor,
            size,
            owner::Filter::Grant {
                project: &v.project_id,
            },
        )
        .await?;
        RpcResponse::ok(wire::ListProjectGrantsResponse {
            grants: rows.into_iter().map(to_grant).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_customer_project(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCustomerProjectRequest>,
    ) -> ServiceResult<wire::GetCustomerProjectResponse> {
        let v = req.to_owned_message();
        let r = owner::customer_project(&self.db()?, &self.actor.identity, &v.grant_id).await?;
        RpcResponse::ok(wire::GetCustomerProjectResponse {
            project: Some(to_customer_project(r)).into(),
            ..Default::default()
        })
    }
}
async fn resolve_project_intent(
    intent: &ProjectIntent,
    db: &D1Database,
    tenant: &str,
    project: &p::Project,
) -> Checked<p::Action> {
    // Resolve only after replay lookup so an accepted original command still
    // replays if a linked Task or template later changes.
    match intent {
        ProjectIntent::Action(a) => Ok(a.clone()),
        ProjectIntent::Link {
            milestone,
            task,
            version,
        } => {
            ProjectIntent::Link {
                milestone: milestone.clone(),
                task: task.clone(),
                version: *version,
            }
            .resolve(db, tenant, project)
            .await
        }
        ProjectIntent::Template {
            id,
            version,
            period,
            application,
            case_values,
        } => {
            ProjectIntent::Template {
                id: id.clone(),
                version: *version,
                period: period.clone(),
                application: application.clone(),
                case_values: case_values.clone(),
            }
            .resolve(db, tenant, project)
            .await
        }
    }
}

#[derive(Clone)]
pub(super) struct FieldWorkV2Service(pub(super) ProjectsV2Service);
impl OwnedService for FieldWorkV2Service {
    const OWNER: &'static str = crm_projects::MODULE_ID;
}

impl wire::FieldWorkService for FieldWorkV2Service {
    #[worker::send]
    async fn save_resource_profile(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveResourceProfileRequest>,
    ) -> ServiceResult<wire::SaveResourceProfileResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        owner::admin(&db, &svc.actor).await?;
        let (key, expected) = upsert_pre(v.precondition.as_option())?;
        let m = svc.mutation(&db, &key, expected, &v.member_identity, "save");
        let profile = s::ResourceProfile {
            member: v.member_identity.clone(),
            version: crm_projects::next_version(expected).map_err(owner::domain)?,
            active: v.active,
            territories: v.territories,
            availability: v
                .availability
                .iter()
                .map(from_window)
                .collect::<Checked<Vec<_>>>()?,
            capacity_minutes: v.capacity_minutes,
        };
        profile.validate().map_err(owner::domain)?;
        let saved = if let Some(row) = m.prior::<s::ResourceProfile>(&profile).await? {
            row
        } else {
            m.append(profile.clone(), &profile).await?
        };
        let (profile, receipt) = svc.saved(saved, "SaveResourceProfile");
        RpcResponse::ok(wire::SaveResourceProfileResponse {
            profile: Some(to_profile(profile)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_resource_profile(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetResourceProfileRequest>,
    ) -> ServiceResult<wire::GetResourceProfileResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        let r =
            owner::get::<s::ResourceProfile>(&db, &svc.actor.tenant, &v.member_identity, v.version)
                .await?;
        let proof = svc
            .evidence::<s::ResourceProfile>(
                &db,
                &v.member_identity,
                v.receipt_idempotency_key.as_deref(),
            )
            .await?;
        RpcResponse::ok(wire::GetResourceProfileResponse {
            profile: Some(to_profile(r)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_resource_profiles(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListResourceProfilesRequest>,
    ) -> ServiceResult<wire::ListResourceProfilesResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let (cursor, size) = page(v.page.as_option())?;
        let (rows, next) = owner::list::<s::ResourceProfile>(
            &svc.db()?,
            &svc.actor.tenant,
            cursor,
            size,
            owner::Filter::All,
        )
        .await?;
        RpcResponse::ok(wire::ListResourceProfilesResponse {
            profiles: rows.into_iter().map(to_profile).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn reserve_appointment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ReserveAppointmentRequest>,
    ) -> ServiceResult<wire::ReserveAppointmentResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        owner::admin(&db, &svc.actor).await?;
        let (key, expected) = pre(v.precondition.as_option(), true)?;
        let m = svc.mutation(&db, &key, expected, &v.appointment_id, "reserve");
        let intent = (
            v.title,
            v.account_id,
            v.work_order_id,
            from_reservation(required(v.reservation.as_option())?)?,
        );
        let saved = if let Some(row) = m.prior::<s::Appointment>(&intent).await? {
            row
        } else {
            let next = s::Appointment::create(
                v.appointment_id.clone(),
                intent.0.clone(),
                intent.1.clone(),
                intent.2.clone(),
                intent.3.clone(),
            )
            .map_err(owner::domain)?;
            owner::check_reservation(&db, &svc.actor.tenant, &v.appointment_id, &next.reservation)
                .await?;
            m.append(next, &intent).await?
        };
        let (appointment, receipt) = svc.saved(saved, "ReserveAppointment");
        RpcResponse::ok(wire::ReserveAppointmentResponse {
            appointment: Some(to_appointment(appointment)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn change_appointment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeAppointmentRequest>,
    ) -> ServiceResult<wire::ChangeAppointmentResponse> {
        use wire::change_appointment_request::Change as C;
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        owner::admin(&db, &svc.actor).await?;
        let (key, expected) = pre(v.precondition.as_option(), false)?;
        let saved = match v
            .change
            .ok_or_else(|| owner::invalid("PROJECTS_CHANGE_REQUIRED"))?
        {
            C::Move(r) => {
                let intent = from_reservation(&r)?;
                let m = svc.mutation(&db, &key, expected, &v.appointment_id, "move");
                if let Some(row) = m.prior::<s::Appointment>(&intent).await? {
                    row
                } else {
                    let next = m
                        .current::<s::Appointment>()
                        .await?
                        .reschedule(intent.clone())
                        .map_err(owner::domain)?;
                    owner::check_reservation(
                        &db,
                        &svc.actor.tenant,
                        &v.appointment_id,
                        &next.reservation,
                    )
                    .await?;
                    m.append(next, &intent).await?
                }
            }
            C::Finish(status) => {
                let intent = from_appointment_status(status)?;
                let action = match intent {
                    s::AppointmentStatus::Cancelled => "cancel",
                    s::AppointmentStatus::Finished => "finish",
                    _ => return Err(owner::invalid("PROJECTS_APPOINTMENT_STATUS_INVALID")),
                };
                let m = svc.mutation(&db, &key, expected, &v.appointment_id, action);
                if let Some(row) = m.prior::<s::Appointment>(&intent).await? {
                    row
                } else {
                    let next = m
                        .current::<s::Appointment>()
                        .await?
                        .finish(intent)
                        .map_err(owner::domain)?;
                    m.append(next, &intent).await?
                }
            }
        };
        let (appointment, receipt) = svc.saved(saved, "ChangeAppointment");
        RpcResponse::ok(wire::ChangeAppointmentResponse {
            appointment: Some(to_appointment(appointment)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_appointment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetAppointmentRequest>,
    ) -> ServiceResult<wire::GetAppointmentResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        let r = owner::get::<s::Appointment>(&db, &svc.actor.tenant, &v.appointment_id, v.version)
            .await?;
        let proof = svc
            .evidence::<s::Appointment>(
                &db,
                &v.appointment_id,
                v.receipt_idempotency_key.as_deref(),
            )
            .await?;
        RpcResponse::ok(wire::GetAppointmentResponse {
            appointment: Some(to_appointment(r)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_appointments(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListAppointmentsRequest>,
    ) -> ServiceResult<wire::ListAppointmentsResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let (cursor, size) = page(v.page.as_option())?;
        if v.assigned_to_me && v.member_identity.is_some() {
            return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
        }
        let member = if v.assigned_to_me {
            Some(svc.actor.identity.as_str())
        } else {
            v.member_identity.as_deref()
        };
        if !v.assigned_to_me && member.is_some_and(|m| !crm_projects::identity(m)) {
            return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
        }
        let starts_before = optional_time(v.starts_before.as_option())?;
        let ends_after = optional_time(v.ends_after.as_option())?;
        if starts_before.zip(ends_after).is_some_and(|(b, a)| a >= b) {
            return Err(owner::invalid("PROJECTS_FILTER_INVALID"));
        }
        let status = v
            .status
            .map(from_appointment_status)
            .transpose()?
            .map(appointment_status_name);
        let (rows, next) = owner::list::<s::Appointment>(
            &svc.db()?,
            &svc.actor.tenant,
            cursor,
            size,
            owner::Filter::Appointment {
                account: id_filter(v.account_id.as_deref())?,
                member,
                order: id_filter(v.work_order_id.as_deref())?,
                starts_before,
                ends_after,
                status,
            },
        )
        .await?;
        RpcResponse::ok(wire::ListAppointmentsResponse {
            appointments: rows.into_iter().map(to_appointment).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_appointment_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListAppointmentHistoryRequest>,
    ) -> ServiceResult<wire::ListAppointmentHistoryResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let (cursor, size) = page(v.page.as_option())?;
        let (rows, next) = owner::history::<s::Appointment>(
            &svc.db()?,
            &svc.actor.tenant,
            &v.appointment_id,
            cursor,
            size,
        )
        .await?;
        let appointments = rows
            .into_iter()
            .map(|r| owner::decode::<s::Appointment>(&r.state).map(to_appointment))
            .collect::<Checked<Vec<_>>>()?;
        RpcResponse::ok(wire::ListAppointmentHistoryResponse {
            appointments,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn create_work_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateWorkOrderRequest>,
    ) -> ServiceResult<wire::CreateWorkOrderResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        owner::admin(&db, &svc.actor).await?;
        let (key, expected) = pre(v.precondition.as_option(), true)?;
        let m = svc.mutation(&db, &key, expected, &v.work_order_id, "create");
        let next = f::WorkOrder::create(
            v.work_order_id.clone(),
            from_source(required(v.source.as_option())?)?,
            v.title,
            v.instructions,
            v.territory,
            v.required_skills
                .iter()
                .map(from_skill)
                .collect::<Checked<Vec<_>>>()?,
            v.checklist
                .iter()
                .map(from_checklist)
                .collect::<Checked<Vec<_>>>()?,
        )
        .map_err(owner::domain)?;
        let saved = if let Some(row) = m.prior::<f::WorkOrder>(&next).await? {
            row
        } else {
            m.append(next.clone(), &next).await?
        };
        let (work_order, receipt) = svc.saved(saved, "CreateWorkOrder");
        RpcResponse::ok(wire::CreateWorkOrderResponse {
            work_order: Some(to_work_order(work_order)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn perform_work_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PerformWorkOrderRequest>,
    ) -> ServiceResult<wire::PerformWorkOrderResponse> {
        use wire::perform_work_order_request::Action as A;
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        let (key, expected) = pre(v.precondition.as_option(), false)?;
        let (action, command) = match v
            .action
            .ok_or_else(|| owner::invalid("PROJECTS_CHANGE_REQUIRED"))?
        {
            A::Start(true) => ("start", f::WorkAction::Start),
            A::Check(c) => (
                "check",
                f::WorkAction::Check {
                    item_id: c.item_id,
                    completed: c.completed,
                },
            ),
            A::RequestPart(p) => ("request_part", f::WorkAction::RequestPart(from_part(&p)?)),
            A::Complete(c) => (
                "complete",
                f::WorkAction::Complete {
                    summary: c.summary,
                    evidence_reference: c.evidence_reference,
                },
            ),
            A::Cancel(true) => ("cancel", f::WorkAction::Cancel),
            A::RejectPart(r) => (
                "reject_part",
                f::WorkAction::RejectPart {
                    part_id: r.part_request_id,
                    reason: r.reason,
                },
            ),
            _ => return Err(owner::invalid("PROJECTS_CHANGE_REQUIRED")),
        };
        let administrative = matches!(
            &command,
            f::WorkAction::Cancel | f::WorkAction::RejectPart { .. }
        );
        if administrative {
            owner::admin(&db, &svc.actor).await?;
        } else if !crm_projects::identity(&svc.actor.identity) {
            return Err(ConnectError::permission_denied(
                "PROJECTS_TECHNICIAN_REQUIRED",
            ));
        }
        let m = svc.mutation(&db, &key, expected, &v.work_order_id, action);
        let intent = (command, v.expected_appointment_version);
        let saved = if let Some(row) = m.prior::<f::WorkOrder>(&intent).await? {
            row
        } else {
            let current = m.current::<f::WorkOrder>().await?;
            let appointment =
                owner::assigned_appointment(&db, &svc.actor.tenant, &current.id).await?;
            if !administrative && appointment.as_ref().map(|a| a.version) != intent.1 {
                return Err(owner::conflict("PROJECTS_APPOINTMENT_VERSION_CONFLICT"));
            }
            if !administrative && intent.1.is_none() {
                return Err(owner::invalid("PROJECTS_APPOINTMENT_VERSION_REQUIRED"));
            }
            let next = current
                .apply(
                    intent.0.clone(),
                    &svc.actor.identity,
                    svc.actor.role == "admin",
                    appointment.as_ref(),
                    m.at,
                )
                .map_err(owner::domain)?;
            m.append(next, &intent).await?
        };
        let (work_order, receipt) = svc.saved(saved, "PerformWorkOrder");
        RpcResponse::ok(wire::PerformWorkOrderResponse {
            work_order: Some(to_work_order(work_order)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_work_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetWorkOrderRequest>,
    ) -> ServiceResult<wire::GetWorkOrderResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let db = svc.db()?;
        let r =
            owner::get::<f::WorkOrder>(&db, &svc.actor.tenant, &v.work_order_id, v.version).await?;
        let proof = svc
            .evidence::<f::WorkOrder>(&db, &v.work_order_id, v.receipt_idempotency_key.as_deref())
            .await?;
        RpcResponse::ok(wire::GetWorkOrderResponse {
            work_order: Some(to_work_order(r)).into(),
            confirmed_mutation: proof.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_work_orders(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWorkOrdersRequest>,
    ) -> ServiceResult<wire::ListWorkOrdersResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let (cursor, size) = page(v.page.as_option())?;
        let status = v
            .status
            .map(from_work_status)
            .transpose()?
            .map(work_status_name);
        let (rows, next) = owner::list::<f::WorkOrder>(
            &svc.db()?,
            &svc.actor.tenant,
            cursor,
            size,
            owner::Filter::WorkOrder {
                account: id_filter(v.account_id.as_deref())?,
                case_id: id_filter(v.case_id.as_deref())?,
                status,
                member: v.assigned_to_me.then_some(svc.actor.identity.as_str()),
            },
        )
        .await?;
        RpcResponse::ok(wire::ListWorkOrdersResponse {
            work_orders: rows.into_iter().map(to_work_order).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_work_order_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWorkOrderHistoryRequest>,
    ) -> ServiceResult<wire::ListWorkOrderHistoryResponse> {
        let v = req.to_owned_message();
        let svc = &self.0;
        let (cursor, size) = page(v.page.as_option())?;
        let (rows, next) = owner::history::<f::WorkOrder>(
            &svc.db()?,
            &svc.actor.tenant,
            &v.work_order_id,
            cursor,
            size,
        )
        .await?;
        let work_orders = rows
            .into_iter()
            .map(|r| owner::decode::<f::WorkOrder>(&r.state).map(to_work_order))
            .collect::<Checked<Vec<_>>>()?;
        RpcResponse::ok(wire::ListWorkOrderHistoryResponse {
            work_orders,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
}
