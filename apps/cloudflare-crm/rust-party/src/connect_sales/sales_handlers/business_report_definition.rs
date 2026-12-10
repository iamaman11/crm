//! Immutable named report configurations. No copied source facts, grants
//! or alternative owner operations. Running a definition is a fresh typed read.
use super::*;
use crate::{bind, d1_write};
use sale_wire::BusinessReportField as Field;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;

type Checked<T> = std::result::Result<T, ConnectError>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    id: String,
    name: String,
    account_id: Option<String>,
    start: i64,
    end: i64,
    fields: Vec<i32>,
    admin_only: bool,
}

#[derive(Deserialize)]
struct Row {
    state: String,
    request_id: String,
    idem_digest: String,
}

fn storage() -> ConnectError {
    ConnectError::internal("BUSINESS_REPORT_DEFINITION_READ_FAILED")
}

fn decode(row: &Row) -> Checked<sale_wire::BusinessReportDefinition> {
    let value: Definition = serde_json::from_str(&row.state).map_err(|_| storage())?;
    let fields = value
        .fields
        .into_iter()
        .map(|code| {
            let field = match code {
                1 => Field::BUSINESS_REPORT_FIELD_ORDER_COUNT,
                2 => Field::BUSINESS_REPORT_FIELD_ORDER_VALUE,
                3 => Field::BUSINESS_REPORT_FIELD_ORDER_MARGIN,
                4 => Field::BUSINESS_REPORT_FIELD_ORDER_REFUND_INTENT,
                5 => Field::BUSINESS_REPORT_FIELD_ORDER_RECOGNIZED_REVENUE,
                6 => Field::BUSINESS_REPORT_FIELD_SERVICE_BACKLOG,
                7 => Field::BUSINESS_REPORT_FIELD_SERVICE_REOPENED,
                8 => Field::BUSINESS_REPORT_FIELD_SERVICE_SLA_BREACHED,
                9 => Field::BUSINESS_REPORT_FIELD_PROJECT_ACTIVE,
                10 => Field::BUSINESS_REPORT_FIELD_PROJECT_OVERDUE,
                11 => Field::BUSINESS_REPORT_FIELD_PROJECT_OBSERVED_SECONDS,
                12 => Field::BUSINESS_REPORT_FIELD_RETENTION_RENEWED,
                13 => Field::BUSINESS_REPORT_FIELD_RETENTION_TERMINATED,
                14 => Field::BUSINESS_REPORT_FIELD_RETENTION_UNKNOWN,
                15 => Field::BUSINESS_REPORT_FIELD_RETENTION_KNOWN_PERCENT,
                _ => return Err(storage()),
            };
            Ok(field.into())
        })
        .collect::<Checked<Vec<_>>>()?;
    Ok(sale_wire::BusinessReportDefinition {
        definition_id: value.id,
        name: value.name,
        selection: Some(sale_wire::GetBusinessReportRequest {
            account_id: value.account_id,
            start_unix_seconds: value.start,
            end_exclusive_unix_seconds: value.end,
            fields,
            ..Default::default()
        })
        .into(),
        admin_only: value.admin_only,
        version: 1,
        ..Default::default()
    })
}

async fn receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> worker::Result<Option<Row>> {
    bind(
        db,
        "SELECT state,request_id,idem_digest FROM crm_sales_business_report_definitions WHERE tenant=? AND idem_key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first(None)
    .await
}

impl SalesV2Service {
    fn business_definition_read_allowed(&self) -> Checked<()> {
        if matches!(self.role.as_str(), "admin" | "viewer") {
            Ok(())
        } else {
            Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "BUSINESS_REPORT_DEFINITION_DENIED",
            ))
        }
    }

    pub(super) async fn save_business_definition(
        &self,
        input: sale_wire::SaveBusinessReportDefinitionRequest,
    ) -> Checked<sale_wire::SaveBusinessReportDefinitionResponse> {
        if !self.admin || self.actor.starts_with("service:") {
            return Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "BUSINESS_REPORT_DEFINITION_DENIED",
            ));
        }
        let id = Self::id(&input.definition_id)?;
        crm_sales::PerformanceReport::validate_name(&input.name)
            .map_err(|e| ConnectError::invalid_argument(e.code))?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let selection = input
            .selection
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("BUSINESS_REPORT_SELECTION_REQUIRED"))?;
        let (_, account_id, fields) = self.validate_business_selection(selection).await?;
        let value = Definition {
            id,
            name: input.name,
            account_id,
            start: selection.start_unix_seconds,
            end: selection.end_exclusive_unix_seconds,
            fields: fields.iter().map(|(field, _, _)| *field as i32).collect(),
            admin_only: input.admin_only,
        };
        let preparation = || {
            diagnostics::mutation_preparation_failure(
                "SaveBusinessReportDefinition",
                &self.request_id,
            )
        };
        let state = serde_json::to_string(&value).map_err(|_| preparation())?;
        let fingerprint = format!("{:x}", Sha256::digest(state.as_bytes()));
        let db = self.d1()?;
        let prior = receipt(&db, &self.tenant, &key)
            .await
            .map_err(|_| preparation())?;
        let (row, replayed) = if let Some(row) = prior {
            (row, true)
        } else {
            let write = bind(
                &db,
                "INSERT INTO crm_sales_business_report_definitions(tenant,id,state,admin_only,actor,request_id,idem_key,idem_digest) SELECT ?1,?2,?3,?4,?5,?6,?7,?8 WHERE EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?5 AND role='admin' AND active=1) ON CONFLICT DO NOTHING",
                &[
                    JsValue::from_str(&self.tenant),
                    JsValue::from_str(&value.id),
                    JsValue::from_str(&state),
                    JsValue::from_f64(if value.admin_only { 1.0 } else { 0.0 }),
                    JsValue::from_str(&self.actor),
                    JsValue::from_str(&self.request_id),
                    JsValue::from_str(&key),
                    JsValue::from_str(&fingerprint),
                ],
            )
            .map_err(|_| preparation())?
            .run()
            .await;
            match d1_write::confirm(
                write,
                receipt(&db, &self.tenant, &key),
                "BUSINESS_REPORT_DEFINITION_CONFLICT",
                "BUSINESS_REPORT_DEFINITION_UNCONFIRMED",
            )
            .await
            {
                Ok(d1_write::Confirmation::Applied) => (
                    d1_write::require_receipt(
                        receipt(&db, &self.tenant, &key),
                        "BUSINESS_REPORT_DEFINITION_UNCONFIRMED",
                    )
                    .await
                    .map_err(|e| e.connect("SaveBusinessReportDefinition", &self.request_id))?,
                    false,
                ),
                Ok(d1_write::Confirmation::Replayed(row)) => (row, true),
                Err(e) => {
                    return Err(d1_write::OwnerFailure::Write(e)
                        .connect("SaveBusinessReportDefinition", &self.request_id));
                }
            }
        };
        if row.idem_digest != fingerprint {
            return Err(ConnectError::aborted("BUSINESS_REPORT_DEFINITION_CONFLICT"));
        }
        let proof = diagnostics::receipt(
            "SaveBusinessReportDefinition",
            &self.request_id,
            Some(&row.request_id),
            1,
            replayed,
            None,
        );
        Ok(sale_wire::SaveBusinessReportDefinitionResponse {
            definition: Some(decode(&row)?).into(),
            receipt: Some(proof).into(),
            ..Default::default()
        })
    }

    pub(super) async fn get_business_definition(
        &self,
        input: sale_wire::GetBusinessReportDefinitionRequest,
    ) -> Checked<sale_wire::GetBusinessReportDefinitionResponse> {
        self.business_definition_read_allowed()?;
        let id = Self::id(&input.definition_id)?;
        let key = receipt_key(input.receipt_idempotency_key.as_deref())?;
        if key.is_some() && !self.admin {
            return Err(ConnectError::new(
                connectrpc::ErrorCode::PermissionDenied,
                "BUSINESS_REPORT_DEFINITION_RECEIPT_DENIED",
            ));
        }
        let db = self.d1()?;
        let row: Row = bind(
            &db,
            "SELECT state,request_id,idem_digest FROM crm_sales_business_report_definitions WHERE tenant=? AND id=? AND (admin_only=0 OR ?=1)",
            &[
                JsValue::from_str(&self.tenant),
                JsValue::from_str(&id),
                JsValue::from_f64(if self.admin { 1.0 } else { 0.0 }),
            ],
        )
        .map_err(|_| storage())?
        .first(None)
        .await
        .map_err(|_| storage())?
        .ok_or_else(|| ConnectError::not_found("BUSINESS_REPORT_DEFINITION_NOT_FOUND"))?;
        let confirmed = if let Some(key) = key {
            receipt(&db, &self.tenant, key)
                .await
                .map_err(|_| storage())?
                .filter(|prior| prior.state == row.state && prior.request_id == row.request_id)
                .map(|prior| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    original_request_id: prior.request_id,
                    resource_version: 1,
                    ..Default::default()
                })
        } else {
            None
        };
        Ok(sale_wire::GetBusinessReportDefinitionResponse {
            definition: Some(decode(&row)?).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    pub(super) async fn list_business_definition(
        &self,
        input: sale_wire::ListBusinessReportDefinitionsRequest,
    ) -> Checked<sale_wire::ListBusinessReportDefinitionsResponse> {
        self.business_definition_read_allowed()?;
        let size = Self::performance_page_size(input.page.page_size)?;
        let after = &input.page.page_token;
        if !after.is_empty() {
            Self::id(after)?;
        }
        let db = self.d1()?;
        let mut rows = bind(
            &db,
            "SELECT state,request_id,idem_digest FROM crm_sales_business_report_definitions WHERE tenant=? AND id>? AND (admin_only=0 OR ?=1) ORDER BY id LIMIT ?",
            &[
                JsValue::from_str(&self.tenant),
                JsValue::from_str(after),
                JsValue::from_f64(if self.admin { 1.0 } else { 0.0 }),
                JsValue::from_f64((size + 1) as f64),
            ],
        )
        .map_err(|_| storage())?
        .all()
        .await
        .map_err(|_| storage())?
        .results::<Row>()
        .map_err(|_| storage())?;
        let more = rows.len() > size;
        rows.truncate(size);
        let definitions = rows.iter().map(decode).collect::<Checked<Vec<_>>>()?;
        let next = if more {
            definitions
                .last()
                .map(|value| value.definition_id.clone())
                .unwrap_or_default()
        } else {
            String::new()
        };
        Ok(sale_wire::ListBusinessReportDefinitionsResponse {
            definitions,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
