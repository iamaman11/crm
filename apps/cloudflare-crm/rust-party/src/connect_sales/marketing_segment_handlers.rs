//! Typed wire boundary of Sales marketing membership.
use super::*;
use crate::marketing_segments as owner;
use crm_sales::marketing::{SegmentAccountStatus, SegmentSelection, SegmentSnapshot};
use proto::crm::sales::v2 as wire;

type Outcome<T> = std::result::Result<T, ConnectError>;
pub(super) struct MarketingSegmentV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for MarketingSegmentV2Service {
    const OWNER: &'static str = crm_sales::MODULE_ID;
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_SEGMENT_SELECTION_INVALID")
}
fn selection(value: Option<&wire::SegmentSelection>) -> Outcome<SegmentSelection> {
    use wire::SegmentAccountStatus as W;
    use wire::segment_selection::Selection as S;
    match value.and_then(|v| v.selection.as_ref()) {
        Some(S::StaticAccounts(v)) => SegmentSelection::static_accounts(v.account_ids.clone()),
        Some(S::DynamicAccounts(v)) => {
            let status = if v.status == W::SEGMENT_ACCOUNT_STATUS_ACTIVE {
                Some(SegmentAccountStatus::Active)
            } else if v.status == W::SEGMENT_ACCOUNT_STATUS_INACTIVE {
                Some(SegmentAccountStatus::Inactive)
            } else if v.status == W::SEGMENT_ACCOUNT_STATUS_UNSPECIFIED {
                None
            } else {
                return Err(invalid());
            };
            SegmentSelection::dynamic(v.search.clone(), status)
        }
        None => return Err(invalid()),
    }
    .map_err(|e| ConnectError::invalid_argument(e.code))
}
fn projection(v: SegmentSnapshot) -> wire::MarketingSegmentVersion {
    use wire::SegmentAccountStatus as W;
    use wire::segment_selection::Selection as S;
    let selection = match v.selection {
        SegmentSelection::Static { account_ids } => {
            S::StaticAccounts(Box::new(wire::StaticSegmentSelection {
                account_ids,
                ..Default::default()
            }))
        }
        SegmentSelection::Dynamic { search, status, .. } => {
            S::DynamicAccounts(Box::new(wire::DynamicSegmentSelection {
                search,
                status: match status {
                    Some(SegmentAccountStatus::Active) => W::SEGMENT_ACCOUNT_STATUS_ACTIVE,
                    Some(SegmentAccountStatus::Inactive) => W::SEGMENT_ACCOUNT_STATUS_INACTIVE,
                    None => W::SEGMENT_ACCOUNT_STATUS_UNSPECIFIED,
                }
                .into(),
                ..Default::default()
            }))
        }
    };
    wire::MarketingSegmentVersion {
        segment_id: v.segment_id,
        name: v.name,
        version: v.version,
        captured_at_unix_nanos: v.captured_at,
        selection: Some(wire::SegmentSelection {
            selection: Some(selection),
            ..Default::default()
        })
        .into(),
        members: v
            .members
            .into_iter()
            .map(|m| wire::SegmentMember {
                account_id: m.account_id,
                account_version: m.account_version,
                party_id: m.party_id,
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}
impl MarketingSegmentV2Service {
    fn db(&self) -> Outcome<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("SALES_SEGMENT_STORAGE_UNAVAILABLE"))
    }
}
impl wire::MarketingSegmentService for MarketingSegmentV2Service {
    #[worker::send]
    async fn capture_marketing_segment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CaptureMarketingSegmentRequest>,
    ) -> ServiceResult<wire::CaptureMarketingSegmentResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let selection = selection(input.selection.as_option())?;
        let saved = owner::capture(
            &self.db()?,
            owner::Mutation {
                actor: &self.actor,
                key: &key,
                request_id: &self.request_id,
                expected,
            },
            owner::Input {
                segment_id: input.segment_id,
                name: input.name,
                selection,
            },
        )
        .await?;
        RpcResponse::ok(wire::CaptureMarketingSegmentResponse {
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
    async fn get_marketing_segment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetMarketingSegmentRequest>,
    ) -> ServiceResult<wire::GetMarketingSegmentResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let value = owner::get(&db, &self.actor.tenant, &input.segment_id, input.version)
            .await?
            .ok_or_else(|| ConnectError::not_found("SALES_SEGMENT_NOT_FOUND"))?;
        let mut confirmed = None;
        if let Some(key) = input.receipt_idempotency_key
            && let Some(saved) = owner::receipt(&db, &self.actor.tenant, &key).await?
            && saved.segment_id == input.segment_id
        {
            confirmed = Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: saved.resource_version()?,
                original_request_id: saved.request_id,
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::GetMarketingSegmentResponse {
            segment: Some(projection(value)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_marketing_segments(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListMarketingSegmentsRequest>,
    ) -> ServiceResult<wire::ListMarketingSegmentsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 25), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 25 } else { p.page_size },
            )
        });
        let (items, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            input.segment_id.as_deref(),
            cursor,
            size,
        )
        .await?;
        RpcResponse::ok(wire::ListMarketingSegmentsResponse {
            segments: items.into_iter().map(projection).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
