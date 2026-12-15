//! Typed Access Membership RPCs over the ORIGINAL native Access authority.
//! This is only a signed staff roster, not a JS identity backend.
use super::*;
use crate::{access_workspace, diagnostics};

impl member_wire::MemberService for MemberV2Service {
    #[worker::send]
    async fn list_compiled_operations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ListCompiledOperationsRequest>,
    ) -> ServiceResult<member_wire::ListCompiledOperationsResponse> {
        use crate::RpcPermission;
        use member_wire::CompiledPermission as Permission;
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let input = req.to_owned_message();
        let selected = match input.permission {
            buffa::EnumValue::Known(Permission::COMPILED_PERMISSION_UNSPECIFIED) => None,
            buffa::EnumValue::Known(Permission::COMPILED_PERMISSION_READ) => {
                Some(RpcPermission::Read)
            }
            buffa::EnumValue::Known(Permission::COMPILED_PERMISSION_ADMIN_READ) => {
                Some(RpcPermission::AdminRead)
            }
            buffa::EnumValue::Known(Permission::COMPILED_PERMISSION_WRITE) => {
                Some(RpcPermission::Write)
            }
            buffa::EnumValue::Known(Permission::COMPILED_PERMISSION_SELF_WRITE) => {
                Some(RpcPermission::SelfWrite)
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "COMPILED_PERMISSION_INVALID",
                ));
            }
        };
        let mut services = std::collections::BTreeSet::new();
        let mut rows = Vec::new();
        let page_token = req.page.page_token;
        for (path, policy) in crate::RPC_POLICIES {
            let Some((service, method)) = path.trim_start_matches('/').split_once('/') else {
                continue;
            };
            services.insert(service);
            if (input.service.is_empty() || input.service == service)
                && selected.is_none_or(|value| value == policy.permission)
            {
                rows.push((*path, service, method, policy.permission));
            }
        }
        if !input.service.is_empty() && !services.contains(input.service.as_str()) {
            return Err(ConnectError::invalid_argument("COMPILED_SERVICE_INVALID"));
        }
        rows.sort_unstable_by_key(|row| row.0);
        if !page_token.is_empty() && !rows.iter().any(|row| row.0 == page_token) {
            return Err(ConnectError::invalid_argument("COMPILED_CURSOR_INVALID"));
        }
        rows.retain(|row| row.0 > page_token);
        let next = if rows.len() > size as usize {
            rows.get(size as usize - 1)
                .map(|row| row.0.to_owned())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let operations = rows
            .into_iter()
            .take(size as usize)
            .map(
                |(_, service, method, permission)| member_wire::CompiledOperation {
                    service: service.into(),
                    method: method.into(),
                    permission: match permission {
                        RpcPermission::Read => Permission::COMPILED_PERMISSION_READ,
                        RpcPermission::AdminRead => Permission::COMPILED_PERMISSION_ADMIN_READ,
                        RpcPermission::Write => Permission::COMPILED_PERMISSION_WRITE,
                        RpcPermission::SelfWrite => Permission::COMPILED_PERMISSION_SELF_WRITE,
                    }
                    .into(),
                    ..Default::default()
                },
            )
            .collect();
        RpcResponse::ok(member_wire::ListCompiledOperationsResponse {
            operations,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            services: services.into_iter().map(str::to_owned).collect(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_administrative_audit(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ListAdministrativeAuditRequest>,
    ) -> ServiceResult<member_wire::ListAdministrativeAuditResponse> {
        use member_wire::AdministrativeAuditScope as Scope;
        let input = req.to_owned_message();
        let scope = match input.scope {
            buffa::EnumValue::Known(Scope::ADMINISTRATIVE_AUDIT_SCOPE_UNSPECIFIED) => {
                access_workspace::AuditScope::All
            }
            buffa::EnumValue::Known(Scope::ADMINISTRATIVE_AUDIT_SCOPE_ACCESS) => {
                access_workspace::AuditScope::Access
            }
            buffa::EnumValue::Known(Scope::ADMINISTRATIVE_AUDIT_SCOPE_AUTOMATION) => {
                access_workspace::AuditScope::Automation
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "ADMINISTRATIVE_AUDIT_SCOPE_INVALID",
                ));
            }
        };
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let (events, next) = access_workspace::audit_page(
            &self.d1()?,
            &self.actor.tenant,
            scope,
            &input.operation_id,
            &input.subject_id,
            &input.page.page_token,
            size as usize,
        )
        .await?;
        RpcResponse::ok(member_wire::ListAdministrativeAuditResponse {
            events: events
                .into_iter()
                .map(|event| member_wire::AdministrativeAuditEvent {
                    audit_id: event.id,
                    action: event.action,
                    subject_id: event.subject_id,
                    created_at: event.created_at,
                    request_id: event.request_id,
                    actor: event.actor,
                    ..Default::default()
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

    #[worker::send]
    async fn get_workspace_settings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::GetWorkspaceSettingsRequest>,
    ) -> ServiceResult<member_wire::GetWorkspaceSettingsResponse> {
        let input = req.to_owned_message();
        if input
            .version
            .is_some_and(|version| !(0..=9_007_199_254_740_991).contains(&version))
        {
            return Err(ConnectError::invalid_argument(
                "ACCESS_WORKSPACE_VERSION_INVALID",
            ));
        }
        let db = self.d1()?;
        let settings = access_workspace::read(&db, &self.actor.tenant, input.version)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("ACCESS_WORKSPACE_VERSION_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => access_workspace::receipt(&db, &self.actor.tenant, key)
                .await
                .map_err(|_| ConnectError::unavailable("ACCESS_WORKSPACE_RECEIPT_READ_FAILED"))?
                .map(|saved| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: saved.request_id,
                    resource_version: saved.version,
                    ..Default::default()
                }),
        };
        RpcResponse::ok(member_wire::GetWorkspaceSettingsResponse {
            settings: Some(workspace_wire(settings)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_workspace_settings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ListWorkspaceSettingsRequest>,
    ) -> ServiceResult<member_wire::ListWorkspaceSettingsResponse> {
        let input = req.to_owned_message();
        let size = if input.page_size == 0 {
            25
        } else {
            input.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        if input
            .before_version
            .is_some_and(|version| !(1..=9_007_199_254_740_991).contains(&version))
        {
            return Err(ConnectError::invalid_argument(
                "ACCESS_WORKSPACE_VERSION_INVALID",
            ));
        }
        let (settings, next) = access_workspace::list(
            &self.d1()?,
            &self.actor.tenant,
            input.before_version,
            size as usize,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(member_wire::ListWorkspaceSettingsResponse {
            settings: settings
                .into_iter()
                .map(workspace_wire)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            next_before_version: next,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn preview_workspace_settings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::PreviewWorkspaceSettingsRequest>,
    ) -> ServiceResult<member_wire::PreviewWorkspaceSettingsResponse> {
        let input = req.to_owned_message();
        let candidate = workspace_input(input.values.as_option())?;
        let candidate_content_digest =
            workspace_content_digest(&candidate, &input.expected_content_digest)?;
        let current = access_workspace::read(&self.d1()?, &self.actor.tenant, None)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::internal("ACCESS_WORKSPACE_READ_FAILED"))?;
        if current.version != input.base_version {
            return Err(ConnectError::aborted("ACCESS_WORKSPACE_VERSION_CONFLICT"));
        }
        let current_paused = current.values.automation_paused;
        let candidate_paused = candidate.automation_paused;
        let branding_changed = current.values.workspace_name != candidate.workspace_name;
        let date_format_changed = current.values.format_locale != candidate.format_locale;
        let home_changed = current.values.home_section != candidate.home_section;
        let navigation_changed = current.values.navigation_profile != candidate.navigation_profile;
        let display_timezone_changed =
            current.values.display_timezone != candidate.display_timezone;
        let automation_history_view_changed =
            current.values.automation_history_view != candidate.automation_history_view;
        let account_record_layout_changed =
            current.values.account_sections != candidate.account_sections;
        let account_list_view_changed =
            current.values.account_list_views != candidate.account_list_views;
        let account_fields_changed = current.values.account_fields != candidate.account_fields;
        let account_form_changed =
            current.values.account_form_fields != candidate.account_form_fields;
        let process_fields_changed = current.values.process_text_field
            != candidate.process_text_field
            || current.values.process_number_field != candidate.process_number_field
            || current.values.process_number_min != candidate.process_number_min
            || current.values.process_number_max != candidate.process_number_max
            || current.values.process_text_max_length != candidate.process_text_max_length;
        let page_size = if input.impact_page_size == 0 {
            25
        } else {
            input.impact_page_size
        };
        if page_size > 25
            || input.impact_after_rule_id.len() > 200
            || input.impact_after_rule_id.chars().any(char::is_control)
        {
            return Err(ConnectError::invalid_argument(
                "ACCESS_WORKSPACE_IMPACT_PAGE_INVALID",
            ));
        }
        let impact = crate::activity_automation::metadata_impact(
            &self.d1()?,
            &self.actor.tenant,
            &candidate,
            &input.impact_after_rule_id,
            page_size,
        )
        .await?;
        let incompatible_active_rule_count = impact.first().map_or(0, |row| row.total);
        let next_impact_after_rule_id = if impact.len() > page_size as usize {
            impact[page_size as usize - 1].rule_id.clone()
        } else {
            String::new()
        };
        let incompatible_active_rules = impact
            .into_iter()
            .filter(|row| !row.rule_id.is_empty())
            .take(page_size as usize)
            .map(|row| member_wire::WorkspaceProcessRuleImpact {
                rule_id: row.rule_id,
                rule_version: row.rule_version,
                text_label_mismatch: row.text_label_mismatch == 1,
                number_label_mismatch: row.number_label_mismatch == 1,
                number_range_mismatch: row.number_range_mismatch == 1,
                text_length_mismatch: row.text_length_mismatch == 1,
                ..Default::default()
            })
            .collect();
        RpcResponse::ok(member_wire::PreviewWorkspaceSettingsResponse {
            current: Some(workspace_wire(current)?).into(),
            candidate_content_digest,
            candidate: Some(workspace_values(candidate)).into(),
            branding_changed,
            date_format_changed,
            home_changed,
            navigation_changed,
            display_timezone_changed,
            automation_history_view_changed,
            automation_execution_changed: current_paused != candidate_paused,
            account_record_layout_changed,
            account_list_view_changed,
            account_fields_changed,
            account_form_changed,
            process_fields_changed,
            incompatible_active_rule_count,
            incompatible_active_rules,
            next_impact_after_rule_id,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_workspace_settings(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::PublishWorkspaceSettingsRequest>,
    ) -> ServiceResult<member_wire::PublishWorkspaceSettingsResponse> {
        let input = req.to_owned_message();
        let create = input
            .precondition
            .as_option()
            .and_then(|value| value.expected_version)
            .is_none();
        let (key, expected) = wire_precondition(input.precondition.as_option(), create)?;
        let values = workspace_input(input.values.as_option())?;
        workspace_content_digest(&values, &input.expected_content_digest)?;
        let db = self.d1()?;
        let ctx = access_members::MemberContext {
            db: &db,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
        };
        let (saved, replayed) =
            access_workspace::publish(&ctx, values, expected.unwrap_or(0), &key, &self.request_id)
                .await
                .map_err(|error| error.connect("PublishWorkspaceSettings", &self.request_id))?;
        let receipt = core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.version,
            replayed,
            original_request_id: Some(saved.request_id.clone()),
            ..Default::default()
        };
        RpcResponse::ok(member_wire::PublishWorkspaceSettingsResponse {
            settings: Some(workspace_wire(saved)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_team(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::GetTeamRequest>,
    ) -> ServiceResult<member_wire::GetTeamResponse> {
        let input = req.to_owned_message();
        let id =
            access_teams::id(&input.team_id).map_err(|e| e.connect("GetTeam", &self.request_id))?;
        let db = self.d1()?;
        let team = access_teams::get_projected(&db, &self.actor.tenant, &id)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("ACCESS_TEAM_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => {
                let row = crud_receipt(&db, &self.actor.tenant, key, CrudReceiptOwner::Team)
                    .await
                    .map_err(|_| ConnectError::unavailable("ACCESS_TEAM_RECEIPT_READ_FAILED"))?;
                crud_commit_evidence(row, &id, &self.request_id, |state| {
                    access_teams::decode(state).map(|team| (team.team_id, team.version))
                })
                .map_err(|_| ConnectError::unavailable("ACCESS_TEAM_RECEIPT_DECODE_FAILED"))?
            }
        };
        RpcResponse::ok(member_wire::GetTeamResponse {
            team: Some(team_wire(team.team, Some(&team.effective_coordinators))).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_teams(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ListTeamsRequest>,
    ) -> ServiceResult<member_wire::ListTeamsResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = req.page.page_token;
        if !after.is_empty() {
            access_teams::id(after).map_err(|e| e.connect("ListTeams", &self.request_id))?;
        }
        let (teams, next) = access_teams::list(
            &self.d1()?,
            &self.actor.tenant,
            after,
            size as usize,
            req.include_inactive,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        RpcResponse::ok(member_wire::ListTeamsResponse {
            teams: teams
                .into_iter()
                .map(|view| team_wire(view.team, Some(&view.effective_coordinators)))
                .collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn create_team(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::CreateTeamRequest>,
    ) -> ServiceResult<member_wire::CreateTeamResponse> {
        let input = req.to_owned_message();
        let id = access_teams::id(&input.team_id)
            .map_err(|e| e.connect("CreateTeam", &self.request_id))?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = access_teams::mutate(
            &self.d1()?,
            &self.actor,
            &id,
            access_teams::Intent {
                name: Some(input.name),
                description: Some(input.description),
                active: Some(true),
                roster: input.roster.as_option().map(|v| v.member_emails.clone()),
                queue_coordinator: None,
                expected: None,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "CreateTeam",
                &self.request_id,
                "ACCESS_TEAM_WRITE_FAILED",
            )
        })?
        .map_err(|e| e.connect("CreateTeam", &self.request_id))?;
        let receipt = team_receipt(&saved, &self.request_id);
        RpcResponse::ok(member_wire::CreateTeamResponse {
            team: Some(team_wire(saved.team, None)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn update_team(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::UpdateTeamRequest>,
    ) -> ServiceResult<member_wire::UpdateTeamResponse> {
        let input = req.to_owned_message();
        let id = access_teams::id(&input.team_id)
            .map_err(|e| e.connect("UpdateTeam", &self.request_id))?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        if input.name.is_none()
            && input.description.is_none()
            && input.active.is_none()
            && input.roster.as_option().is_none()
            && input.queue_coordinator.as_option().is_none()
        {
            return Err(ConnectError::invalid_argument("ACCESS_TEAM_NO_CHANGES"));
        }
        let saved = access_teams::mutate(
            &self.d1()?,
            &self.actor,
            &id,
            access_teams::Intent {
                name: input.name,
                description: input.description,
                active: input.active,
                roster: input.roster.as_option().map(|v| v.member_emails.clone()),
                queue_coordinator: input.queue_coordinator.as_option().map(|change| {
                    access_teams::QueueCoordinatorChange {
                        email: change.email.clone(),
                        enabled: change.enabled,
                    }
                }),
                expected,
            },
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateTeam",
                &self.request_id,
                "ACCESS_TEAM_WRITE_FAILED",
            )
        })?
        .map_err(|e| e.connect("UpdateTeam", &self.request_id))?;
        let receipt = team_receipt(&saved, &self.request_id);
        RpcResponse::ok(member_wire::UpdateTeamResponse {
            team: Some(team_wire(saved.team, None)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_my_membership(
        &self,
        _ctx: RequestContext,
        _req: ServiceRequest<'_, member_wire::GetMyMembershipRequest>,
    ) -> ServiceResult<member_wire::GetMyMembershipResponse> {
        let member = access_members::get(&self.d1()?, &self.actor.tenant, &self.actor.identity)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::permission_denied("ACCESS_NOT_ENROLLED"))?;
        RpcResponse::ok(member_wire::GetMyMembershipResponse {
            member: Some(Self::wire(&member)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_members(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ListMembersRequest>,
    ) -> ServiceResult<member_wire::ListMembersResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let cursor = req.page.page_token;
        if !cursor.is_empty() {
            access_members::email(cursor)
                .map_err(|_| ConnectError::invalid_argument("INVALID_MEMBER_CURSOR"))?;
        }
        let (members, next) = access_members::list(
            &self.d1()?,
            &self.actor.tenant,
            cursor,
            size as usize,
            req.include_inactive,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let mut converted = Vec::with_capacity(members.len());
        for m in &members {
            converted.push(Self::wire(m)?);
        }
        RpcResponse::ok(member_wire::ListMembersResponse {
            members: converted,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_member(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::GetMemberRequest>,
    ) -> ServiceResult<member_wire::GetMemberResponse> {
        let input = req.to_owned_message();
        let email = access_members::email(&input.email)
            .map_err(|e| e.connect("GetMember", &self.request_id))?;
        let db = self.d1()?;
        let member = access_members::get(&db, &self.actor.tenant, &email)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("ACCESS_MEMBER_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            None => None,
            Some(key) => access_members::proof(&db, &self.actor.tenant, &email, key)
                .await
                .map_err(|_| ConnectError::unavailable("ACCESS_MEMBER_RECEIPT_READ_FAILED"))?
                .map(|(original, version)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: original,
                    resource_version: version,
                    ..Default::default()
                }),
        };
        RpcResponse::ok(member_wire::GetMemberResponse {
            member: Some(Self::wire(&member)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn provision_member(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::ProvisionMemberRequest>,
    ) -> ServiceResult<member_wire::ProvisionMemberResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let role = Self::role(input.role)?;
        let db = self.d1()?;
        let ctx = access_members::MemberContext {
            db: &db,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
        };
        let saved = access_members::provision(&ctx, &input.email, role, &key, &self.request_id)
            .await
            .map_err(|_| {
                diagnostics::mutation_adapter_error(
                    "ProvisionMember",
                    &self.request_id,
                    "ACCESS_MEMBER_WRITE_FAILED",
                )
            })?
            .map_err(|e| e.connect("ProvisionMember", &self.request_id))?;
        RpcResponse::ok(member_wire::ProvisionMemberResponse {
            member: Some(Self::wire(&saved.member)?).into(),
            receipt: Some(self.receipt(&saved)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn update_member(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, member_wire::UpdateMemberRequest>,
    ) -> ServiceResult<member_wire::UpdateMemberResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let new_role = input.role.map(Self::role).transpose()?;
        let db = self.d1()?;
        let ctx = access_members::MemberContext {
            db: &db,
            tenant: &self.actor.tenant,
            actor: &self.actor.identity,
        };
        let saved = access_members::update(
            &ctx,
            &input.email,
            new_role,
            input.active,
            expected.unwrap_or_default(),
            &key,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UpdateMember",
                &self.request_id,
                "ACCESS_MEMBER_WRITE_FAILED",
            )
        })?
        .map_err(|e| e.connect("UpdateMember", &self.request_id))?;
        RpcResponse::ok(member_wire::UpdateMemberResponse {
            member: Some(Self::wire(&saved.member)?).into(),
            receipt: Some(self.receipt(&saved)).into(),
            ..Default::default()
        })
    }
}

fn workspace_input(
    input: Option<&member_wire::WorkspaceSettingsInput>,
) -> std::result::Result<access_workspace::Values, ConnectError> {
    let input = input.ok_or_else(|| ConnectError::invalid_argument("ACCESS_WORKSPACE_REQUIRED"))?;
    let values = access_workspace::Values {
        workspace_name: input.workspace_name.clone(),
        format_locale: input.format_locale.clone(),
        home_section: input.home_section.clone(),
        navigation_profile: if input.navigation_profile.is_empty() {
            "standard".into()
        } else {
            input.navigation_profile.clone()
        },
        display_timezone: input.display_timezone.clone(),
        automation_history_view: input.automation_history_view.clone(),
        automation_paused: i32::from(input.automation_paused),
        account_sections: input
            .account_sections
            .iter()
            .map(|section| {
                use access_workspace::AccountSectionKind as Kind;
                use member_wire::AccountSectionKind as Wire;
                let kind = match section.kind {
                    buffa::EnumValue::Known(Wire::ACCOUNT_SECTION_KIND_RELATIONS) => {
                        Kind::Relations
                    }
                    buffa::EnumValue::Known(Wire::ACCOUNT_SECTION_KIND_WORK) => Kind::Work,
                    buffa::EnumValue::Known(Wire::ACCOUNT_SECTION_KIND_COMMERCIAL) => {
                        Kind::Commercial
                    }
                    buffa::EnumValue::Known(Wire::ACCOUNT_SECTION_KIND_TIMELINE) => Kind::Timeline,
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACCESS_ACCOUNT_SECTION_LAYOUT_INVALID",
                        ));
                    }
                };
                Ok(access_workspace::AccountSection {
                    kind,
                    collapse_when_empty: section.collapse_when_empty,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        account_list_views: input
            .account_list_views
            .iter()
            .map(|view| {
                use access_workspace::AccountListStatus as Status;
                use account_wire::AccountStatus as Wire;
                let status = match view.status {
                    buffa::EnumValue::Known(Wire::ACCOUNT_STATUS_UNSPECIFIED) => Status::All,
                    buffa::EnumValue::Known(Wire::ACCOUNT_STATUS_ACTIVE) => Status::Active,
                    buffa::EnumValue::Known(Wire::ACCOUNT_STATUS_INACTIVE) => Status::Inactive,
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACCESS_ACCOUNT_LIST_VIEW_INVALID",
                        ));
                    }
                };
                Ok(access_workspace::AccountListView {
                    key: view.key.clone(),
                    name: view.name.clone(),
                    search: view.search.clone(),
                    status,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        account_fields: input
            .account_fields
            .iter()
            .map(|field| {
                use access_workspace::AccountFieldKind as Kind;
                use member_wire::AccountFieldKind as Wire;
                let kind = match field.kind {
                    buffa::EnumValue::Known(Wire::ACCOUNT_FIELD_KIND_TEXT) => Kind::Text,
                    buffa::EnumValue::Known(Wire::ACCOUNT_FIELD_KIND_INTEGER) => Kind::Integer,
                    buffa::EnumValue::Known(Wire::ACCOUNT_FIELD_KIND_BOOLEAN) => Kind::Boolean,
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACCESS_ACCOUNT_FIELD_KIND_INVALID",
                        ));
                    }
                };
                Ok(access_workspace::AccountField {
                    key: field.key.clone(),
                    label: field.label.clone(),
                    kind,
                    required: field.required,
                    text_max_length: field.text_max_length,
                    integer_min: field.integer_min,
                    integer_max: field.integer_max,
                    subject_disclosable: field.subject_disclosable,
                    calculation: field
                        .calculation
                        .as_option()
                        .map(|formula| {
                            use crm_customer_accounts::AccountCalculationOperation as Op;
                            use member_wire::AccountCalculationOperation as Wire;
                            let operation = match formula.operation {
                                buffa::EnumValue::Known(
                                    Wire::ACCOUNT_CALCULATION_OPERATION_ADD,
                                ) => Op::Add,
                                buffa::EnumValue::Known(
                                    Wire::ACCOUNT_CALCULATION_OPERATION_SUBTRACT,
                                ) => Op::Subtract,
                                buffa::EnumValue::Known(
                                    Wire::ACCOUNT_CALCULATION_OPERATION_MULTIPLY,
                                ) => Op::Multiply,
                                buffa::EnumValue::Known(
                                    Wire::ACCOUNT_CALCULATION_OPERATION_DIVIDE_EXACT,
                                ) => Op::DivideExact,
                                _ => {
                                    return Err(ConnectError::invalid_argument(
                                        "ACCESS_ACCOUNT_CALCULATION_OPERATION_INVALID",
                                    ));
                                }
                            };
                            Ok(crm_customer_accounts::AccountFieldCalculation {
                                operation,
                                left_key: formula.left_key.clone(),
                                right_key: formula.right_key.clone(),
                            })
                        })
                        .transpose()?,
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        account_form_fields: input
            .account_form_fields
            .iter()
            .map(|field| {
                use access_workspace::AccountFormFieldKind as Kind;
                use member_wire::AccountFormFieldKind as Wire;
                let kind = match field.kind {
                    buffa::EnumValue::Known(Wire::ACCOUNT_FORM_FIELD_KIND_NAME) => Kind::Name,
                    buffa::EnumValue::Known(Wire::ACCOUNT_FORM_FIELD_KIND_PRIMARY_PARTY) => {
                        Kind::PrimaryParty
                    }
                    buffa::EnumValue::Known(Wire::ACCOUNT_FORM_FIELD_KIND_STATUS) => Kind::Status,
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ACCESS_ACCOUNT_FORM_INVALID",
                        ));
                    }
                };
                Ok(access_workspace::AccountFormField {
                    kind,
                    guidance: field.guidance.clone(),
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
        process_text_field: input.process_text_field.clone(),
        process_number_field: input.process_number_field.clone(),
        process_number_min: input.process_number_min,
        process_number_max: input.process_number_max,
        process_text_max_length: input.process_text_max_length,
    };
    values.validate().map_err(ConnectError::invalid_argument)?;
    Ok(values)
}

fn workspace_values(values: access_workspace::Values) -> member_wire::WorkspaceSettingsInput {
    member_wire::WorkspaceSettingsInput {
        workspace_name: values.workspace_name,
        format_locale: values.format_locale,
        home_section: values.home_section,
        navigation_profile: values.navigation_profile,
        display_timezone: values.display_timezone,
        automation_history_view: values.automation_history_view,
        automation_paused: values.automation_paused != 0,
        account_sections: values
            .account_sections
            .into_iter()
            .map(|section| {
                use access_workspace::AccountSectionKind as Kind;
                use member_wire::AccountSectionKind as Wire;
                member_wire::AccountSection {
                    kind: match section.kind {
                        Kind::Relations => Wire::ACCOUNT_SECTION_KIND_RELATIONS,
                        Kind::Work => Wire::ACCOUNT_SECTION_KIND_WORK,
                        Kind::Commercial => Wire::ACCOUNT_SECTION_KIND_COMMERCIAL,
                        Kind::Timeline => Wire::ACCOUNT_SECTION_KIND_TIMELINE,
                    }
                    .into(),
                    collapse_when_empty: section.collapse_when_empty,
                    ..Default::default()
                }
            })
            .collect(),
        account_list_views: values
            .account_list_views
            .into_iter()
            .map(|view| {
                use access_workspace::AccountListStatus as Status;
                use account_wire::AccountStatus as Wire;
                member_wire::AccountListView {
                    key: view.key,
                    name: view.name,
                    search: view.search,
                    status: match view.status {
                        Status::All => Wire::ACCOUNT_STATUS_UNSPECIFIED,
                        Status::Active => Wire::ACCOUNT_STATUS_ACTIVE,
                        Status::Inactive => Wire::ACCOUNT_STATUS_INACTIVE,
                    }
                    .into(),
                    ..Default::default()
                }
            })
            .collect(),
        account_fields: values
            .account_fields
            .into_iter()
            .map(|field| {
                use access_workspace::AccountFieldKind as Kind;
                use member_wire::AccountFieldKind as Wire;
                member_wire::AccountFieldDefinition {
                    key: field.key,
                    label: field.label,
                    kind: match field.kind {
                        Kind::Text => Wire::ACCOUNT_FIELD_KIND_TEXT,
                        Kind::Integer => Wire::ACCOUNT_FIELD_KIND_INTEGER,
                        Kind::Boolean => Wire::ACCOUNT_FIELD_KIND_BOOLEAN,
                    }
                    .into(),
                    required: field.required,
                    text_max_length: field.text_max_length,
                    integer_min: field.integer_min,
                    integer_max: field.integer_max,
                    subject_disclosable: field.subject_disclosable,
                    calculation: field
                        .calculation
                        .map(|formula| {
                            use crm_customer_accounts::AccountCalculationOperation as Op;
                            use member_wire::AccountCalculationOperation as Wire;
                            member_wire::AccountFieldCalculation {
                                operation: match formula.operation {
                                    Op::Add => Wire::ACCOUNT_CALCULATION_OPERATION_ADD,
                                    Op::Subtract => Wire::ACCOUNT_CALCULATION_OPERATION_SUBTRACT,
                                    Op::Multiply => Wire::ACCOUNT_CALCULATION_OPERATION_MULTIPLY,
                                    Op::DivideExact => {
                                        Wire::ACCOUNT_CALCULATION_OPERATION_DIVIDE_EXACT
                                    }
                                }
                                .into(),
                                left_key: formula.left_key,
                                right_key: formula.right_key,
                                ..Default::default()
                            }
                        })
                        .into(),
                    ..Default::default()
                }
            })
            .collect(),
        account_form_fields: values
            .account_form_fields
            .into_iter()
            .map(|field| {
                use access_workspace::AccountFormFieldKind as Kind;
                use member_wire::AccountFormFieldKind as Wire;
                member_wire::AccountFormField {
                    kind: match field.kind {
                        Kind::Name => Wire::ACCOUNT_FORM_FIELD_KIND_NAME,
                        Kind::PrimaryParty => Wire::ACCOUNT_FORM_FIELD_KIND_PRIMARY_PARTY,
                        Kind::Status => Wire::ACCOUNT_FORM_FIELD_KIND_STATUS,
                    }
                    .into(),
                    guidance: field.guidance,
                    ..Default::default()
                }
            })
            .collect(),
        process_text_field: values.process_text_field,
        process_number_field: values.process_number_field,
        process_number_min: values.process_number_min,
        process_number_max: values.process_number_max,
        process_text_max_length: values.process_text_max_length,
        ..Default::default()
    }
}

fn workspace_content_digest(
    values: &access_workspace::Values,
    expected: &str,
) -> std::result::Result<String, ConnectError> {
    let digest = values
        .content_digest()
        .map_err(|_| ConnectError::internal("ACCESS_WORKSPACE_DIGEST_FAILED"))?;
    if !expected.is_empty() && expected != digest {
        return Err(ConnectError::invalid_argument(
            "ACCESS_WORKSPACE_CONTENT_DIGEST_MISMATCH",
        ));
    }
    Ok(digest)
}

fn workspace_wire(
    row: access_workspace::Publication,
) -> std::result::Result<member_wire::WorkspaceSettings, ConnectError> {
    let content_digest = workspace_content_digest(&row.values, "")?;
    Ok(member_wire::WorkspaceSettings {
        version: row.version,
        values: Some(workspace_values(row.values)).into(),
        published_by: row.actor,
        publication_request_id: row.request_id,
        content_digest,
        ..Default::default()
    })
}

pub(super) fn distribution_wire(
    options: access_teams::DistributionOptions,
) -> core_v2::TeamDistributionOptions {
    core_v2::TeamDistributionOptions {
        scope: Some(core_v2::TeamDistributionScope {
            team_id: options.scope.team_id,
            team_version: options.scope.team_version,
            ..Default::default()
        })
        .into(),
        eligible_member_emails: options.eligible_member_emails,
        ..Default::default()
    }
}

fn team_wire(team: access_teams::Team, effective: Option<&[String]>) -> member_wire::Team {
    member_wire::Team {
        team_id: team.team_id,
        name: team.name,
        description: team.description,
        active: team.active,
        member_emails: team.member_emails,
        queue_coordinators: team
            .queue_coordinators
            .into_iter()
            .map(|grant| member_wire::TeamQueueCoordinator {
                effective: effective.map(|emails| emails.contains(&grant.email)),
                email: grant.email,
                member_version: grant.member_version,
                ..Default::default()
            })
            .collect(),
        version: team.version,
        ..Default::default()
    }
}
fn team_receipt(saved: &access_teams::Saved, trace: &str) -> core_v2::MutationReceipt {
    core_v2::MutationReceipt {
        request_id: trace.to_owned(),
        resource_version: saved.team.version,
        replayed: saved.replayed,
        original_request_id: saved.original_request_id.clone(),
        ..Default::default()
    }
}
