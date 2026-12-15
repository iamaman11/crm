//! One Cloudflare D1 boundary for the original crm_sales::SalesPipeline owner.
use super::bind;
use crm_sales::{PipelineStage, PipelineStageInput, SalesPipeline, StageMigrationMapping};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateInput {
    pub pipeline_id: String,
    pub name: String,
    pub stages: Vec<PipelineStageInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clone_from: Option<crm_sales::PipelineRevision>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateInput {
    pub pipeline_id: String,
    pub expected_version: i64,
    pub name: String,
    pub stages: Vec<PipelineStageInput>,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub migration: Vec<StageMigrationMapping>,
}

#[derive(Serialize)]
struct MigrationProjection {
    deal_id: String,
    expected_version: i64,
    source_stage_id: String,
    target_stage_id: String,
    target_ordinal: u16,
    probability_basis_points: u16,
    occurred_at_unix_nanos: i64,
    reason_code: String,
    receipt_key: String,
    receipt_digest: String,
}

#[derive(Deserialize)]
struct StateRow {
    state: String,
}
#[derive(Deserialize)]
struct PageRow {
    id: String,
    state: String,
}
use super::d1_write::Receipt;

pub(super) struct Saved {
    pub value: SalesPipeline,
    pub replayed: bool,
    pub(super) original_request_id: Option<String>,
}
pub(super) use super::d1_write::OwnerFailure as Failure;
use connectrpc::ErrorCode;
fn digest<T: Serialize>(kind: &str, input: &T) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&json!([kind, input])).expect("typed pipeline request"))
    )
}
async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_sales_pipeline_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}
pub(super) async fn get(db: &D1Database, tenant: &str, id: &str) -> Result<Option<SalesPipeline>> {
    bind(
        db,
        "SELECT state FROM crm_sales_pipeline_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StateRow>(None)
    .await?
    .map(|row| SalesPipeline::decode(row.state.as_bytes()))
    .transpose()
    .map_err(|e| worker::Error::RustError(e.code))
}
/// Published editions are already stored atomically in original Sales receipts.
/// Do not reconstruct a former catalog from current stages or a Deal snapshot.
pub(super) async fn get_revision(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: i64,
) -> Result<Option<SalesPipeline>> {
    let rows = bind(
        db,
        "SELECT state FROM crm_sales_pipeline_receipts WHERE tenant=? \
         AND json_extract(state,'$.pipeline_id')=? \
         AND CAST(json_extract(state,'$.version') AS INTEGER)=CAST(? AS INTEGER) LIMIT 2",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_str(&version.to_string()),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let mut rows = rows.into_iter();
    let Some(row) = rows.next() else {
        return Ok(None);
    };
    let value = SalesPipeline::decode(row.state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    if rows.next().is_some() || value.pipeline_id != id || value.version != version {
        return Err(worker::Error::RustError(
            "SALES_PIPELINE_REVISION_EVIDENCE_INVALID".into(),
        ));
    }
    Ok(Some(value))
}

#[derive(Deserialize)]
struct PublicationRow {
    state: String,
    version: i64,
    copies: i64,
}

/// Read only original committed editions, bounded by the current version
/// already observed by the caller. Group before paging so duplicate evidence
/// cannot be silently skipped at a version cursor boundary.
pub(super) async fn publication_page(
    db: &D1Database,
    tenant: &str,
    current: &SalesPipeline,
    before: Option<i64>,
    size: usize,
) -> Result<(Vec<SalesPipeline>, Option<i64>)> {
    let upper = before
        .map(|version| version.saturating_sub(1).min(current.version))
        .unwrap_or(current.version);
    let rows = bind(
        db,
        "SELECT MIN(state) AS state,CAST(json_extract(state,'$.version') AS INTEGER) AS version,COUNT(*) AS copies \
         FROM crm_sales_pipeline_receipts WHERE tenant=?1 AND json_extract(state,'$.pipeline_id')=?2 \
         AND CAST(json_extract(state,'$.version') AS INTEGER)<=CAST(?3 AS INTEGER) \
         GROUP BY CAST(json_extract(state,'$.version') AS INTEGER) ORDER BY version DESC LIMIT ?4",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&current.pipeline_id),
            JsValue::from_str(&upper.to_string()),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<PublicationRow>()?;
    let invalid = || worker::Error::RustError("SALES_PIPELINE_REVISION_EVIDENCE_INVALID".into());
    let mut expected = upper;
    let mut publications = Vec::with_capacity(rows.len());
    for row in rows {
        if row.copies != 1 || row.version != expected || row.version <= 0 {
            return Err(invalid());
        }
        let value = SalesPipeline::decode(row.state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
        if value.pipeline_id != current.pipeline_id || value.version != row.version {
            return Err(invalid());
        }
        publications.push(value);
        expected -= 1;
    }
    let next = if publications.len() > size {
        publications.truncate(size);
        publications.last().map(|value| value.version)
    } else {
        if expected != 0 {
            return Err(invalid());
        }
        None
    };
    Ok((publications, next))
}

/// The original Rust sales catalog alone assigns the current stage rank.
pub(super) async fn active_stage(
    db: &D1Database,
    tenant: &str,
    pipeline_id: &str,
    stage_id: &str,
) -> Result<Option<PipelineStage>> {
    Ok(active_stage_with_version(db, tenant, pipeline_id, stage_id)
        .await?
        .map(|(stage, _)| stage))
}

pub(super) async fn active_stage_with_version(
    db: &D1Database,
    tenant: &str,
    pipeline_id: &str,
    stage_id: &str,
) -> Result<Option<(PipelineStage, i64)>> {
    let Some(pipeline) = get(db, tenant, pipeline_id).await? else {
        return Ok(None);
    };
    if pipeline.archived {
        return Ok(None);
    }
    Ok(pipeline
        .stage(stage_id)
        .filter(|stage| !stage.archived)
        .cloned()
        .map(|stage| (stage, pipeline.version)))
}

/// Bind the exact configuration used by the owner in the original mutation.
/// A concurrent catalog edit cannot authorize a transition on a stale rule.
pub(super) fn append_version_guard(
    sql: &mut String,
    values: &mut Vec<JsValue>,
    tenant: &str,
    pipeline_id: &str,
    version: i64,
) {
    sql.push_str(
        " AND EXISTS (SELECT 1 FROM crm_sales_pipeline_records p WHERE p.tenant=? AND p.id=? AND p.version=CAST(? AS INTEGER))",
    );
    values.extend([
        JsValue::from_str(tenant),
        JsValue::from_str(pipeline_id),
        JsValue::from_str(&version.to_string()),
    ]);
}
pub(super) async fn create(
    input: CreateInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    actor: &str,
    request_id: &str,
) -> Result<std::result::Result<Saved, Failure>> {
    let hash = digest("pipeline.create", &input);
    let replay = |prior: Receipt| {
        if prior.digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(Saved {
            value: SalesPipeline::decode(prior.state.as_bytes())
                .map_err(|e| worker::Error::RustError(e.code))?,
            replayed: true,
            original_request_id: prior.original_request_id,
        }))
    };
    if let Some(prior) = receipt(db, tenant, key).await? {
        return replay(prior);
    }
    let result = if let Some(origin) = &input.clone_from {
        if !input.stages.is_empty() || origin.version < 1 {
            return Ok(Err(Failure::domain(
                "SALES_PIPELINE_CLONE_INPUT_INVALID",
                ErrorCode::InvalidArgument,
            )));
        }
        let Some(source) = get(db, tenant, &origin.pipeline_id).await? else {
            return Ok(Err(Failure::domain(
                "SALES_PIPELINE_CLONE_SOURCE_NOT_FOUND",
                ErrorCode::NotFound,
            )));
        };
        source.clone_as(origin.version, input.pipeline_id, input.name)
    } else {
        SalesPipeline::create(input.pipeline_id, input.name, input.stages)
    };
    let pipeline = match result {
        Ok(pipeline) => pipeline,
        Err(err) => {
            let code = if err.category == crm_module_sdk::ErrorCategory::Conflict {
                ErrorCode::Aborted
            } else {
                ErrorCode::InvalidArgument
            };
            return Ok(Err(Failure::domain(err.code, code)));
        }
    };
    let state = pipeline
        .encode()
        .map_err(|e| worker::Error::RustError(e.code))?;
    let mut sql = String::from(
        "INSERT INTO crm_sales_pipeline_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,last_action) SELECT ?,?,?,?,?,?,?,?,? WHERE 1=1",
    );
    let mut values = vec![
        JsValue::from_str(tenant),
        JsValue::from_str(&pipeline.pipeline_id),
        JsValue::from_str(&state),
        JsValue::from_f64(pipeline.version as f64),
        JsValue::from_str(key),
        JsValue::from_str(&hash),
        JsValue::from_str(request_id),
        JsValue::from_str(actor),
        JsValue::from_str("sales_pipeline.create"),
    ];
    if let Some(origin) = &pipeline.cloned_from {
        append_version_guard(
            &mut sql,
            &mut values,
            tenant,
            &origin.pipeline_id,
            origin.version,
        );
    }
    sql.push_str(" ON CONFLICT(tenant,id) DO NOTHING");
    let inserted = bind(db, &sql, &values)?.run().await;
    match super::d1_write::confirm(
        inserted,
        receipt(db, tenant, key),
        "SALES_PIPELINE_CREATE_CONFLICT",
        "SALES_PIPELINE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        value: pipeline,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    }))
}
pub(super) async fn update(
    input: UpdateInput,
    key: &str,
    db: &D1Database,
    tenant: &str,
    actor: &str,
    request_id: &str,
) -> Result<std::result::Result<Saved, Failure>> {
    let hash = digest("pipeline.update", &input);
    let replay = |prior: Receipt| {
        if prior.digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(Saved {
            value: SalesPipeline::decode(prior.state.as_bytes())
                .map_err(|e| worker::Error::RustError(e.code))?,
            replayed: true,
            original_request_id: prior.original_request_id,
        }))
    };
    let current = get(db, tenant, &input.pipeline_id).await;
    if let Some(prior) = receipt(db, tenant, key).await? {
        return replay(prior);
    }
    let Some(existing) = current? else {
        return Ok(Err(Failure::domain(
            "SALES_PIPELINE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let changed = match existing.reconfigure(
        input.expected_version,
        input.name,
        input.archived,
        input.stages,
    ) {
        Ok(pipeline) => pipeline,
        Err(e) => {
            return Ok(Err(Failure::domain(
                e.code,
                if e.category == crm_module_sdk::ErrorCategory::Conflict {
                    ErrorCode::Aborted
                } else {
                    ErrorCode::InvalidArgument
                },
            )));
        }
    };
    if let Err(error) = existing.validate_migration(&changed, &input.migration) {
        return Ok(Err(Failure::domain(error.code, ErrorCode::InvalidArgument)));
    }
    let mut migration = Vec::new();
    if !input.migration.is_empty() {
        let mapping_json = serde_json::to_string(&input.migration)
            .map_err(|error| worker::Error::RustError(error.to_string()))?;
        let rows = bind(
            db,
            "SELECT d.state FROM crm_sales_deal_records d WHERE d.tenant=? AND json_extract(d.state,'$.stage.pipeline_id')=? AND json_extract(d.state,'$.status')='open' AND EXISTS (SELECT 1 FROM json_each(?) m WHERE json_extract(m.value,'$.source_stage_id')=json_extract(d.state,'$.stage.stage_id')) ORDER BY d.id",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(&existing.pipeline_id),
                JsValue::from_str(&mapping_json),
            ],
        )?
        .all()
        .await?
        .results::<StateRow>()?;
        let now = super::now_nanos();
        for row in rows {
            let mut deal = super::sales_deals::decode(&row.state)?;
            let Some(mapping) = input
                .migration
                .iter()
                .find(|mapping| mapping.source_stage_id == deal.stage().stage_id().as_str())
            else {
                return Ok(Err(Failure::domain(
                    "SALES_PIPELINE_MIGRATION_MAPPING_INVALID",
                    ErrorCode::InvalidArgument,
                )));
            };
            let Some(target) = changed.stage(&mapping.target_stage_id) else {
                return Ok(Err(Failure::domain(
                    "SALES_PIPELINE_MIGRATION_MAPPING_INVALID",
                    ErrorCode::InvalidArgument,
                )));
            };
            if let Err(error) = target.check_entry(&deal, true) {
                return Ok(Err(Failure::domain(error.code, ErrorCode::Aborted)));
            }
            let target_stage = crm_sales::DealStage::try_new(
                deal.stage().pipeline_id().clone(),
                crm_sales::StageId::try_new(target.stage_id.clone())
                    .map_err(|error| worker::Error::RustError(error.code))?,
                target.ordinal,
            )
            .map_err(|error| worker::Error::RustError(error.code))?;
            let probability =
                crm_core_contracts::BasisPoints::try_new(target.probability_basis_points)
                    .map_err(|error| worker::Error::RustError(error.code.to_owned()))?;
            let expected_version = deal.version();
            if let Err(error) = deal.migrate_stage(target_stage, probability, now) {
                return Ok(Err(Failure::domain(error.code, ErrorCode::Aborted)));
            }
            let receipt_digest = digest(
                "pipeline.migrate_deal",
                &(&hash, deal.deal_id().as_str(), expected_version),
            );
            migration.push(MigrationProjection {
                deal_id: deal.deal_id().as_str().to_owned(),
                expected_version,
                source_stage_id: mapping.source_stage_id.clone(),
                target_stage_id: mapping.target_stage_id.clone(),
                target_ordinal: target.ordinal,
                probability_basis_points: deal.probability().get(),
                occurred_at_unix_nanos: now,
                reason_code: mapping.reason_code.clone(),
                receipt_key: format!("pipeline-migration:{receipt_digest}"),
                receipt_digest,
            });
        }
    }
    let migration = serde_json::to_string(&migration)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let state = changed
        .encode()
        .map_err(|e| worker::Error::RustError(e.code))?;
    let result = bind(
        db,
        "UPDATE crm_sales_pipeline_records SET state=?1,version=?2,idem_key=?3,idem_digest=?4,request_id=?5,actor=?6,last_action='sales_pipeline.update',last_migration=?10 WHERE tenant=?7 AND id=?8 AND version=?9 AND NOT EXISTS (
SELECT 1 FROM crm_sales_deal_records d
  WHERE d.tenant=crm_sales_pipeline_records.tenant
    AND json_extract(d.state,'$.stage.pipeline_id')=crm_sales_pipeline_records.id
    AND (
      (json_extract(?1,'$.archived')=1
        AND json_extract(d.state,'$.status')='open')
      OR NOT EXISTS (
        SELECT 1 FROM json_each(?1,'$.stages') s
        WHERE json_extract(s.value,'$.stage_id')=json_extract(d.state,'$.stage.stage_id')
          AND (json_extract(d.state,'$.status')!='open'
            OR json_extract(s.value,'$.archived')=0)
      )
    ) AND NOT (
      json_extract(d.state,'$.status')='open'
      AND EXISTS (SELECT 1 FROM json_each(?10) m
        WHERE json_extract(m.value,'$.deal_id')=d.id
        AND json_extract(m.value,'$.expected_version')=d.version
        AND json_extract(m.value,'$.source_stage_id')=json_extract(d.state,'$.stage.stage_id'))
    )) AND NOT EXISTS (
SELECT 1 FROM crm_sales_routing_rule_records r
 WHERE r.tenant=crm_sales_pipeline_records.tenant
 AND json_extract(r.state,'$.archived')=0
 AND json_extract(r.state,'$.criteria.pipeline_id')=crm_sales_pipeline_records.id
 AND (json_extract(?1,'$.archived')=1 OR
      (json_extract(r.state,'$.criteria.stage_id') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM json_each(?1,'$.stages') s
        WHERE json_extract(s.value,'$.stage_id')=json_extract(r.state,'$.criteria.stage_id')
        AND json_extract(s.value,'$.archived')=0)))
 )",
        &[
            JsValue::from_str(&state),
            JsValue::from_f64(changed.version as f64),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(request_id),
            JsValue::from_str(actor),
            JsValue::from_str(tenant),
            JsValue::from_str(&changed.pipeline_id),
            JsValue::from_f64(input.expected_version as f64),
            JsValue::from_str(&migration),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        receipt(db, tenant, key),
        "SALES_PIPELINE_REFERENCED_STAGE_OR_VERSION_CONFLICT",
        "SALES_PIPELINE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        value: changed,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    }))
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    after: &str,
    limit: usize,
    include_archived: bool,
) -> Result<(Vec<SalesPipeline>, Option<String>)> {
    let mut sql =
        "SELECT id,state FROM crm_sales_pipeline_records WHERE tenant=? AND id>?".to_owned();
    if !include_archived {
        sql.push_str(" AND json_extract(state,'$.archived')=0");
    }
    sql.push_str(" ORDER BY id LIMIT ?");
    let mut rows = bind(
        db,
        &sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(after),
            JsValue::from_f64((limit + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<PageRow>()?;
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let cursor = if has_more {
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    let pipelines = rows
        .iter()
        .map(|row| {
            SalesPipeline::decode(row.state.as_bytes())
                .map_err(|e| worker::Error::RustError(e.code))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((pipelines, cursor))
}
