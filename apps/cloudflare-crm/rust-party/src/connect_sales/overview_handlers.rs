//! Account-rooted Customer360: typed composition of original owner values.
use super::super::account_overview;
use super::*;
use crm_customer_360_query_adapter::account_overview::COLLECTION_LIMIT;

mod business;

pub(super) struct Customer360V2Service {
    pub(super) env: Arc<Env>,
    pub(super) actor: access::Actor,
    pub(super) request_id: String,
}

impl OwnedService for Customer360V2Service {
    const OWNER: &'static str = crm_customer_360_query_adapter::MODULE_ID;
}
impl overview_wire::Customer360Service for Customer360V2Service {
    #[worker::send]
    async fn get_account_overview(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, overview_wire::GetAccountOverviewRequest>,
    ) -> ServiceResult<overview_wire::GetAccountOverviewResponse> {
        let input = req.to_owned_message();
        let id = AccountV2Service::valid_id(&input.account_id)?;
        let db = self
            .env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))?;
        let overview = account_overview::overview(&db, &self.actor.tenant, &id)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
            .ok_or_else(|| ConnectError::not_found("CUSTOMER_ACCOUNTS_NOT_FOUND"))?;
        let (timeline, page_info) = match input.page.as_option() {
            Some(page) => {
                let (timeline, page_info) = self.timeline(&db, &id, page).await?;
                (Some(timeline), Some(page_info))
            }
            None => (None, None),
        };
        let values = overview.sources();
        let truncated = overview.truncation();
        let business = if input.include_business {
            Some(self.business(&id).await?)
        } else {
            None
        };
        RpcResponse::ok(overview_wire::GetAccountOverviewResponse {
            overview: Some(overview_wire::AccountOverview {
                account: Some(AccountV2Service::convert(&values.account)?).into(),
                primary_party: Some(PartyV3Service::convert(&values.primary_party)?).into(),
                contact_points: values
                    .contact_points
                    .iter()
                    .map(ContactPointV2Service::convert)
                    .collect::<std::result::Result<Vec<_>, _>>()?,
                relationships: values
                    .relationships
                    .iter()
                    .map(RelationshipV2Service::convert)
                    .collect::<std::result::Result<Vec<_>, _>>()?,
                deals: values
                    .deals
                    .iter()
                    .map(SalesV2Service::convert)
                    .collect::<std::result::Result<Vec<_>, _>>()?,
                tasks: values
                    .tasks
                    .iter()
                    .map(|(task, account)| TaskV2Service::convert(task, account))
                    .collect::<std::result::Result<Vec<_>, _>>()?,
                truncated: Some(overview_wire::CollectionTruncation {
                    contact_points: truncated.contact_points,
                    relationships: truncated.relationships,
                    deals: truncated.deals,
                    tasks: truncated.tasks,
                    ..Default::default()
                })
                .into(),
                per_collection_limit: COLLECTION_LIMIT as u32,
                business: business.into(),
                ..Default::default()
            })
            .into(),
            timeline: timeline.into(),
            page_info: page_info.into(),
            ..Default::default()
        })
    }
}

impl Customer360V2Service {
    async fn timeline(
        &self,
        db: &worker::D1Database,
        id: &str,
        page: &core_v2::PageRequest,
    ) -> std::result::Result<(overview_wire::AccountTimelinePage, core_v2::PageInfo), ConnectError>
    {
        let size = if page.page_size == 0 {
            25
        } else {
            page.page_size
        };
        let invalid = || ConnectError::invalid_argument("CUSTOMER_TIMELINE_CURSOR_INVALID");
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = if page.page_token.is_empty() {
            (String::new(), String::new(), String::new(), 0)
        } else {
            if page.page_token.len() > 1024 {
                return Err(invalid());
            }
            let (account, key, source, resource, version): (String, String, String, String, i64) =
                serde_json::from_str(&page.page_token).map_err(|_| invalid())?;
            if account != id
                || key.len() != 20
                || !key.bytes().all(|byte| byte.is_ascii_digit())
                || key.parse::<i64>().ok().filter(|value| *value > 0).is_none()
                || !matches!(source.as_str(), "interaction" | "deal" | "case" | "project")
                || version <= 0
                || resource.contains('/')
                || resource.trim() != resource
                || crm_module_sdk::RecordId::try_new(resource.clone()).is_err()
            {
                return Err(invalid());
            }
            (key, source, resource, version)
        };
        let mut rows = account_overview::timeline(db, &self.actor, id, &after, size as usize)
            .await
            .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?;
        let mut next = String::new();
        if rows.len() > size as usize {
            rows.pop();
            if let Some(last) = rows.last() {
                next = serde_json::to_string(&(
                    id,
                    &last.occurred_key,
                    &last.source,
                    &last.resource_id,
                    last.resource_version,
                ))
                .map_err(|_| ConnectError::internal("CUSTOMER_TIMELINE_CURSOR_INVALID"))?;
            }
        }
        let events = rows
            .into_iter()
            .map(|row| {
                use overview_wire::AccountTimelineSource as Source;
                let source = match row.source.as_str() {
                    "interaction" => Source::ACCOUNT_TIMELINE_SOURCE_INTERACTION,
                    "deal" => Source::ACCOUNT_TIMELINE_SOURCE_DEAL,
                    "case" => Source::ACCOUNT_TIMELINE_SOURCE_CASE,
                    "project" => Source::ACCOUNT_TIMELINE_SOURCE_PROJECT,
                    _ => return Err(ConnectError::internal("CUSTOMER_TIMELINE_SOURCE_INVALID")),
                };
                let at = row
                    .occurred_key
                    .parse::<i64>()
                    .map_err(|_| ConnectError::internal("CUSTOMER_TIMELINE_TIME_INVALID"))?;
                Ok(overview_wire::AccountTimelineEvent {
                    source: source.into(),
                    resource_id: row.resource_id,
                    resource_version: row.resource_version,
                    action_code: row.action_code,
                    occurred_at: Some(ContactPointV2Service::timestamp(at)).into(),
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        Ok((
            overview_wire::AccountTimelinePage {
                events,
                ..Default::default()
            },
            core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            },
        ))
    }
}
