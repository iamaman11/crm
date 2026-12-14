//! Read-only scorecard of original partner registration facts. No grant,
//! registration, Deal or financial mutation and no inferred revenue attribution.
use super::*;
use crm_sales::partner_registration::{PartnerContribution, PartnerDecision};

const LIMIT: usize = 1000;
const MAX_WINDOW: i64 = 366 * 86_400_000_000_000;

impl SalesV2Service {
    pub(super) async fn partner_performance(
        &self,
        input: sale_wire::GetPartnerPerformanceRequest,
    ) -> std::result::Result<sale_wire::GetPartnerPerformanceResponse, ConnectError> {
        if !matches!(self.role.as_str(), "admin" | "viewer") {
            return Err(ConnectError::permission_denied(
                "SALES_PARTNER_PERFORMANCE_DENIED",
            ));
        }
        let partner = Self::id(&input.partner_account_id)?;
        let start = input.start_unix_nanos;
        let end = input.end_exclusive_unix_nanos;
        if start <= 0 || end <= start || end > crate::now_nanos() || end - start > MAX_WINDOW {
            return Err(ConnectError::invalid_argument(
                "SALES_PARTNER_PERFORMANCE_PERIOD_INVALID",
            ));
        }
        let size = Self::performance_page_size(input.page.page_size)?;
        let after = &input.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let db = self.d1()?;
        accounts::load(&db, &self.tenant, &partner)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("SALES_PARTNER_ACCOUNT_NOT_FOUND"))?;
        let rows = crate::sales_deals::partner_registration::performance_sources(
            &db,
            &self.tenant,
            &partner,
            start,
            end,
            LIMIT + 1,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        if rows.len() > LIMIT {
            return Err(ConnectError::resource_exhausted(
                "SALES_PARTNER_PERFORMANCE_CAPACITY",
            ));
        }
        let mut sourced = sale_wire::PartnerPerformanceCounts::default();
        let mut influenced = sale_wire::PartnerPerformanceCounts::default();
        for row in &rows {
            let counts = match row.input.contribution {
                PartnerContribution::Source => &mut sourced,
                PartnerContribution::Influence => &mut influenced,
            };
            let registered = row.registered_at >= start && row.registered_at < end;
            if registered {
                counts.registered += 1;
                if row.decision.is_none() {
                    counts.registered_pending_at_end += 1;
                }
            }
            if let Some(decision) = &row.decision
                && decision.at_unix_nanos >= start
                && decision.at_unix_nanos < end
            {
                match decision.outcome {
                    PartnerDecision::Accept => counts.accepted += 1,
                    PartnerDecision::Reject => counts.rejected += 1,
                }
            }
        }
        let mut page: Vec<_> = rows
            .iter()
            .filter(|row| row.registration_id.as_str() > after.as_str())
            .take(size + 1)
            .map(partner_registration::wire)
            .collect();
        let next = if page.len() > size {
            page.pop();
            page.last()
                .map(|row| row.registration_id.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        Ok(sale_wire::GetPartnerPerformanceResponse {
            partner_account_id: partner,
            start_unix_nanos: start,
            end_exclusive_unix_nanos: end,
            formula_version: 1,
            sourced: Some(sourced).into(),
            influenced: Some(influenced).into(),
            registrations: page,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            source_count: rows.len() as u64,
            source_limit: LIMIT as u32,
            ..Default::default()
        })
    }
}
