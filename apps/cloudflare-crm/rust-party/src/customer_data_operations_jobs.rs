//! Durable import/export job persistence for the original customer-data owner.
//! CSV bytes are stored only in bounded job-scoped D1 chunk tables. Party mutations
//! always re-enter the existing Parties owner and its source-identity/idempotency path.
use super::{access, bind, now_nanos, parties};
use connectrpc::ErrorCode;
use crm_customer_data_operations::*;
use crm_parties::PartyKind as DomainPartyKind;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[path = "customer_data_source_privacy.rs"]
mod source_privacy;

const MAX_SOURCE_BYTES: usize = 262_144;
const MAX_SOURCE_CHUNK_BYTES: usize = 16_384;
const MAX_SOURCE_CHUNKS: u32 = 16;
const MAX_EXPORT_ARTIFACT_BYTES: usize = 262_144;
const MAX_EXPORT_SELECTION: usize = 100;
const MAX_IMPORT_VALIDATION_BATCH: u32 = 20;
const MAX_IMPORT_EXECUTION_BATCH: usize = 20;

#[derive(Debug, Clone)]
pub(super) struct SourceArtifactSnapshot {
    pub id: String,
    pub expected_size_bytes: u64,
    pub expected_sha256_hex: String,
    pub received_size_bytes: u64,
    pub next_chunk_index: u32,
    pub finalized: bool,
}
#[derive(Deserialize)]
struct SourceArtifactRow {
    id: String,
    expected_size_bytes: i64,
    expected_sha256: String,
    received_size_bytes: i64,
    next_chunk_index: i64,
    finalized: i64,
}
#[derive(Deserialize)]
struct SourceChunkRow {
    chunk_index: i64,
    chunk_sha256: String,
    chunk_hex: String,
    size_bytes: i64,
}
#[derive(Deserialize)]
struct OperationReceiptRow {
    operation: String,
    digest: String,
    result_state: String,
    original_request_id: String,
}
#[derive(Deserialize)]
struct ImportJobRecord {
    artifact_id: String,
    source_id: String,
    state: String,
}
#[derive(Deserialize)]
struct ImportRowRecord {
    row_position: u32,
    state: String,
    expected_party_version: Option<i64>,
    version: i64,
}
#[derive(Deserialize)]
struct ExistingRow {
    present: i64,
}
#[derive(Deserialize)]
struct ReceiptResult {
    artifact_id: Option<String>,
    job_id: Option<String>,
}

fn invalid(code: &'static str) -> parties::MutationFailure {
    parties::MutationFailure::domain(code, ErrorCode::InvalidArgument)
}
fn conflict(code: &'static str) -> parties::MutationFailure {
    parties::MutationFailure::domain(code, ErrorCode::Aborted)
}
fn missing(code: &'static str) -> parties::MutationFailure {
    parties::MutationFailure::domain(code, ErrorCode::NotFound)
}
fn precondition(code: &'static str) -> parties::MutationFailure {
    parties::MutationFailure::domain(code, ErrorCode::FailedPrecondition)
}
fn sdk_error(error: crm_module_sdk::SdkError) -> worker::Error {
    worker::Error::RustError(error.code)
}
fn hex(bytes: impl AsRef<[u8]>) -> String {
    let bytes = bytes.as_ref();
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        write!(&mut output, "{byte:02x}").expect("writing to String cannot fail");
    }
    output
}
fn unhex(value: &str) -> Result<Vec<u8>> {
    if !value.len().is_multiple_of(2)
        || !value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_CHUNK_HEX_INVALID".into(),
        ));
    }
    let mut output = Vec::with_capacity(value.len() / 2);
    for pair in value.as_bytes().as_chunks::<2>().0 {
        let digit = |b: u8| -> u8 {
            match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                _ => 0,
            }
        };
        output.push((digit(pair[0]) << 4) | digit(pair[1]));
    }
    Ok(output)
}
fn digest(value: &str) -> String {
    hex(Sha256::digest(value.as_bytes()))
}
fn artifact_snapshot(row: SourceArtifactRow) -> Result<SourceArtifactSnapshot> {
    Ok(SourceArtifactSnapshot {
        id: row.id,
        expected_size_bytes: u64::try_from(row.expected_size_bytes)
            .map_err(|_| worker::Error::RustError("CUSTOMER_DATA_ARTIFACT_SIZE_INVALID".into()))?,
        expected_sha256_hex: row.expected_sha256,
        received_size_bytes: u64::try_from(row.received_size_bytes).map_err(|_| {
            worker::Error::RustError("CUSTOMER_DATA_ARTIFACT_RECEIVED_SIZE_INVALID".into())
        })?,
        next_chunk_index: u32::try_from(row.next_chunk_index).map_err(|_| {
            worker::Error::RustError("CUSTOMER_DATA_ARTIFACT_CHUNK_INDEX_INVALID".into())
        })?,
        finalized: row.finalized == 1,
    })
}
async fn source_artifact(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<SourceArtifactSnapshot>> {
    bind(db,
        "SELECT id,expected_size_bytes,expected_sha256,received_size_bytes,next_chunk_index,finalized FROM crm_customer_data_source_artifacts WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant),JsValue::from_str(id)])?
        .first::<SourceArtifactRow>(None).await?
        .map(artifact_snapshot).transpose()
}
async fn source_chunk(
    db: &D1Database,
    tenant: &str,
    artifact_id: &str,
    index: u32,
) -> Result<Option<SourceChunkRow>> {
    bind(db,
        "SELECT chunk_index,chunk_sha256,chunk_hex,size_bytes FROM crm_customer_data_source_chunks WHERE tenant=? AND artifact_id=? AND chunk_index=?",
        &[JsValue::from_str(tenant),JsValue::from_str(artifact_id),JsValue::from_f64(index as f64)])?
        .first::<SourceChunkRow>(None).await
}
async fn source_bytes(
    db: &D1Database,
    tenant: &str,
    artifact_id: &str,
    require_finalized: bool,
) -> Result<Vec<u8>> {
    let artifact = source_artifact(db, tenant, artifact_id)
        .await?
        .ok_or_else(|| {
            worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND".into())
        })?;
    if require_finalized && !artifact.finalized {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FINALIZED".into(),
        ));
    }
    let chunks = bind(db,
        "SELECT chunk_index,chunk_sha256,chunk_hex,size_bytes FROM crm_customer_data_source_chunks WHERE tenant=? AND artifact_id=? ORDER BY chunk_index",
        &[JsValue::from_str(tenant),JsValue::from_str(artifact_id)])?
        .all().await?.results::<SourceChunkRow>()?;
    let mut bytes = Vec::with_capacity(artifact.expected_size_bytes as usize);
    for (offset, chunk) in chunks.iter().enumerate() {
        let expected = u32::try_from(offset + 1).map_err(|_| {
            worker::Error::RustError("CUSTOMER_DATA_SOURCE_CHUNK_INDEX_INVALID".into())
        })?;
        if chunk.chunk_index != i64::from(expected) {
            return Err(worker::Error::RustError(
                "CUSTOMER_DATA_SOURCE_CHUNK_ORDER_INVALID".into(),
            ));
        }
        let decoded = unhex(&chunk.chunk_hex)?;
        if decoded.len() != usize::try_from(chunk.size_bytes).unwrap_or(usize::MAX)
            || hex(Sha256::digest(&decoded)) != chunk.chunk_sha256
        {
            return Err(worker::Error::RustError(
                "CUSTOMER_DATA_SOURCE_CHUNK_DIGEST_INVALID".into(),
            ));
        }
        bytes.extend_from_slice(&decoded);
    }
    let disposed = source_privacy::current_digest(db, tenant, &artifact).await?;
    let expected = disposed.as_deref().unwrap_or(&artifact.expected_sha256_hex);
    if bytes.len() != artifact.received_size_bytes as usize
        || bytes.len() > MAX_SOURCE_BYTES
        || ((artifact.finalized || disposed.is_some())
            && (bytes.len() as u64 != artifact.expected_size_bytes
                || hex(Sha256::digest(&bytes)) != expected))
    {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_INTEGRITY_FAILED".into(),
        ));
    }
    Ok(bytes)
}
async fn operation_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<OperationReceiptRow>> {
    bind(db,
        "SELECT operation,digest,result_state,original_request_id FROM crm_customer_data_operation_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant),JsValue::from_str(key)])?
        .first::<OperationReceiptRow>(None).await
}
struct ReceiptAuditContext<'a> {
    request_id: &'a str,
    actor_identity: &'a str,
}
fn receipt_statement(
    db: &D1Database,
    tenant: &str,
    key: &str,
    operation: &str,
    digest_value: &str,
    result_state: &str,
    audit: ReceiptAuditContext<'_>,
) -> Result<worker::d1::D1PreparedStatement> {
    bind(
        db,
        "INSERT INTO crm_customer_data_operation_receipts(tenant,key,operation,digest,result_state,original_request_id,actor) VALUES(?,?,?,?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(operation),
            JsValue::from_str(digest_value),
            JsValue::from_str(result_state),
            JsValue::from_str(audit.request_id),
            JsValue::from_str(audit.actor_identity),
        ],
    )
}
fn batch_ack(results: Result<Vec<worker::D1Result>>, expected: usize) -> bool {
    results.is_ok_and(|items| items.len() == expected && items.iter().all(|item| item.success()))
}
fn receipt_replay(
    old: &OperationReceiptRow,
    operation: &str,
    digest_value: &str,
) -> std::result::Result<ReceiptResult, parties::MutationFailure> {
    if old.operation != operation || old.digest != digest_value {
        return Err(conflict("IDEMPOTENCY_CONFLICT"));
    }
    serde_json::from_str(&old.result_state)
        .map_err(|_| conflict("CUSTOMER_DATA_OPERATION_RECEIPT_INVALID"))
}
fn source_key(value: &str) -> bool {
    (8..=120).contains(&value.len())
}
pub(super) async fn create_source_artifact(
    db: &D1Database,
    actor: &access::Actor,
    expected_size: u64,
    expected_sha256: &str,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(SourceArtifactSnapshot, bool, String), parties::MutationFailure>> {
    if !source_key(key)
        || expected_size == 0
        || expected_size > MAX_SOURCE_BYTES as u64
        || expected_sha256.len() != 64
        || !expected_sha256
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Ok(Err(invalid(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_DECLARATION_INVALID",
        )));
    }
    let operation = "source.artifact.create";
    let operation_digest = digest(&format!("{expected_size}:{expected_sha256}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let result = match receipt_replay(&old, operation, &operation_digest) {
            Ok(value) => value,
            Err(error) => return Ok(Err(error)),
        };
        let Some(id) = result.artifact_id else {
            return Ok(Err(conflict("CUSTOMER_DATA_OPERATION_RECEIPT_INVALID")));
        };
        let Some(artifact) = source_artifact(db, &actor.tenant, &id).await? else {
            return Err(worker::Error::RustError(
                "CUSTOMER_DATA_SOURCE_ARTIFACT_RECEIPT_TARGET_MISSING".into(),
            ));
        };
        return Ok(Ok((artifact, true, old.original_request_id)));
    }
    if source_content_privacy_stale(db, &actor.tenant, expected_size, expected_sha256).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let id = format!(
        "cdo-source-{}",
        digest(&format!(
            "crm.customer-data.source-artifact/v1:{}:{key}",
            actor.tenant
        ))
    );
    let result_state = serde_json::to_string(&json!({"artifact_id":id}))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let statements = vec![
        bind(
            db,
            "INSERT INTO crm_customer_data_source_artifacts(tenant,id,expected_size_bytes,expected_sha256,created_by,request_id) VALUES(?,?,?,?,?,?)",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(&id),
                JsValue::from_f64(expected_size as f64),
                JsValue::from_str(expected_sha256),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(request_id),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result_state,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let result = match receipt_replay(&old, operation, &operation_digest) {
                Ok(value) => value,
                Err(error) => return Ok(Err(error)),
            };
            let id = result.artifact_id.ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_OPERATION_RECEIPT_INVALID".into())
            })?;
            let artifact = source_artifact(db, &actor.tenant, &id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError(
                        "CUSTOMER_DATA_SOURCE_ARTIFACT_RECEIPT_TARGET_MISSING".into(),
                    )
                })?;
            return Ok(Ok((artifact, true, old.original_request_id)));
        }
        if source_content_privacy_stale(db, &actor.tenant, expected_size, expected_sha256).await? {
            return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_CREATE_UNCONFIRMED".into(),
        ));
    }
    let artifact = source_artifact(db, &actor.tenant, &id)
        .await?
        .ok_or_else(|| {
            worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_CREATE_READBACK_FAILED".into())
        })?;
    Ok(Ok((artifact, false, request_id.to_owned())))
}
pub(super) async fn append_source_chunk(
    db: &D1Database,
    actor: &access::Actor,
    input: AppendSourceChunkInput<'_>,
) -> Result<std::result::Result<(SourceArtifactSnapshot, bool, String), parties::MutationFailure>> {
    let AppendSourceChunkInput {
        artifact_id,
        chunk_index,
        chunk_sha256,
        chunk_bytes,
        key,
        request_id,
    } = input;
    if !source_key(key)
        || chunk_index == 0
        || chunk_index > MAX_SOURCE_CHUNKS
        || chunk_bytes.is_empty()
        || chunk_bytes.len() > MAX_SOURCE_CHUNK_BYTES
        || chunk_sha256 != hex(Sha256::digest(chunk_bytes))
    {
        return Ok(Err(invalid("CUSTOMER_DATA_SOURCE_CHUNK_INVALID")));
    }
    let operation = "source.chunk.append";
    let chunk_hex = hex(chunk_bytes);
    let operation_digest = digest(&format!(
        "{artifact_id}:{chunk_index}:{chunk_sha256}:{chunk_hex}"
    ));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let result = match receipt_replay(&old, operation, &operation_digest) {
            Ok(value) => value,
            Err(error) => return Ok(Err(error)),
        };
        let id = result.artifact_id.unwrap_or_else(|| artifact_id.to_owned());
        let artifact = source_artifact(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND".into())
            })?;
        return Ok(Ok((artifact, true, old.original_request_id)));
    }
    let Some(artifact) = source_artifact(db, &actor.tenant, artifact_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND")));
    };
    if source_privacy_stale(db, &actor.tenant, artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    if artifact.finalized {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_ARTIFACT_FINALIZED")));
    }
    if chunk_index < artifact.next_chunk_index {
        let Some(old_chunk) = source_chunk(db, &actor.tenant, artifact_id, chunk_index).await?
        else {
            return Ok(Err(conflict("CUSTOMER_DATA_SOURCE_CHUNK_REPLAY_MISSING")));
        };
        if old_chunk.chunk_sha256 != chunk_sha256 || old_chunk.chunk_hex != chunk_hex {
            return Ok(Err(conflict("CUSTOMER_DATA_SOURCE_CHUNK_REPLAY_CONFLICT")));
        }
        let result_state = serde_json::to_string(&json!({"artifact_id":artifact_id}))
            .map_err(|error| worker::Error::RustError(error.to_string()))?;
        let statement = receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result_state,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?;
        if !batch_ack(db.batch(vec![statement]).await, 1) {
            return Err(worker::Error::RustError(
                "CUSTOMER_DATA_SOURCE_CHUNK_RECEIPT_UNCONFIRMED".into(),
            ));
        }
        let refreshed = source_artifact(db, &actor.tenant, artifact_id)
            .await?
            .unwrap();
        return Ok(Ok((refreshed, true, request_id.to_owned())));
    }
    if chunk_index != artifact.next_chunk_index
        || artifact
            .received_size_bytes
            .saturating_add(chunk_bytes.len() as u64)
            > artifact.expected_size_bytes
    {
        return Ok(Err(conflict("CUSTOMER_DATA_SOURCE_CHUNK_ORDER_CONFLICT")));
    }
    let result_state = serde_json::to_string(&json!({"artifact_id":artifact_id}))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let statements = vec![
        bind(
            db,
            "INSERT INTO crm_customer_data_source_chunks(tenant,artifact_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(artifact_id),
                JsValue::from_f64(chunk_index as f64),
                JsValue::from_str(chunk_sha256),
                JsValue::from_str(&chunk_hex),
                JsValue::from_f64(chunk_bytes.len() as f64),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result_state,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let result = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let id = result.artifact_id.unwrap_or_else(|| artifact_id.to_owned());
            let artifact = source_artifact(db, &actor.tenant, &id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND".into())
                })?;
            return Ok(Ok((artifact, true, old.original_request_id)));
        }
        if source_privacy_stale(db, &actor.tenant, artifact_id).await? {
            return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_SOURCE_CHUNK_APPEND_UNCONFIRMED".into(),
        ));
    }
    let refreshed = source_artifact(db, &actor.tenant, artifact_id)
        .await?
        .ok_or_else(|| {
            worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_READBACK_FAILED".into())
        })?;
    Ok(Ok((refreshed, false, request_id.to_owned())))
}
pub(super) struct AppendSourceChunkInput<'a> {
    pub(super) artifact_id: &'a str,
    pub(super) chunk_index: u32,
    pub(super) chunk_sha256: &'a str,
    pub(super) chunk_bytes: &'a [u8],
    pub(super) key: &'a str,
    pub(super) request_id: &'a str,
}

pub(super) struct CreateImportJobInput<'a> {
    pub(super) import_job_id: &'a str,
    pub(super) artifact_id: &'a str,
    pub(super) source_id: &'a str,
    pub(super) source_name: &'a str,
    pub(super) source_system_id: &'a str,
    pub(super) parser_profile: ImportParserProfile,
    pub(super) mapping: PartyImportMapping,
    pub(super) partial_policy: PartialExecutionPolicy,
    pub(super) key: &'a str,
    pub(super) request_id: &'a str,
}

pub(super) struct ValidateImportRowsInput<'a> {
    pub(super) job_id: &'a str,
    pub(super) start_row: u32,
    pub(super) max_rows: u32,
    pub(super) expected_version: i64,
    pub(super) key: &'a str,
    pub(super) request_id: &'a str,
}

pub(super) async fn finalize_source_artifact(
    db: &D1Database,
    actor: &access::Actor,
    artifact_id: &str,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(SourceArtifactSnapshot, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "source.artifact.finalize";
    let operation_digest = digest(artifact_id);
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let result = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let id = result.artifact_id.unwrap_or_else(|| artifact_id.to_owned());
        let artifact = source_artifact(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND".into())
            })?;
        return Ok(Ok((artifact, true, old.original_request_id)));
    }
    let Some(artifact) = source_artifact(db, &actor.tenant, artifact_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND")));
    };
    if source_privacy_stale(db, &actor.tenant, artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    if artifact.received_size_bytes != artifact.expected_size_bytes
        || artifact.next_chunk_index <= 1
    {
        return Ok(Err(precondition(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_INCOMPLETE",
        )));
    }
    let bytes = source_bytes(db, &actor.tenant, artifact_id, false).await?;
    if bytes.len() as u64 != artifact.expected_size_bytes
        || hex(Sha256::digest(&bytes)) != artifact.expected_sha256_hex
    {
        return Ok(Err(conflict(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_DIGEST_MISMATCH",
        )));
    }
    let result_state = serde_json::to_string(&json!({"artifact_id":artifact_id}))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let statements = vec![
        bind(
            db,
            "UPDATE crm_customer_data_source_artifacts SET finalized=1 WHERE tenant=? AND id=? AND finalized=0",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(artifact_id),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result_state,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let result = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let id = result.artifact_id.unwrap_or_else(|| artifact_id.to_owned());
            let artifact = source_artifact(db, &actor.tenant, &id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND".into())
                })?;
            return Ok(Ok((artifact, true, old.original_request_id)));
        }
        if source_privacy_stale(db, &actor.tenant, artifact_id).await? {
            return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_SOURCE_FINALIZE_UNCONFIRMED".into(),
        ));
    }
    let refreshed = source_artifact(db, &actor.tenant, artifact_id)
        .await?
        .ok_or_else(|| {
            worker::Error::RustError("CUSTOMER_DATA_SOURCE_ARTIFACT_READBACK_FAILED".into())
        })?;
    Ok(Ok((refreshed, false, request_id.to_owned())))
}
async fn source_content_privacy_stale(
    db: &D1Database,
    tenant: &str,
    expected_size: u64,
    expected_sha256: &str,
) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT 1 AS present FROM crm_customer_data_privacy_stale_source_artifacts v
         JOIN crm_customer_data_source_artifacts a ON a.tenant=v.tenant AND a.id=v.artifact_id
         WHERE a.tenant=? AND a.expected_sha256=? AND a.expected_size_bytes=? LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(expected_sha256),
            JsValue::from_f64(expected_size as f64),
        ],
    )?
    .first::<ExistingRow>(None)
    .await?
    .is_some())
}

async fn source_privacy_stale(db: &D1Database, tenant: &str, artifact_id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT 1 AS present FROM crm_customer_data_privacy_stale_source_artifacts
         WHERE tenant=? AND artifact_id=? LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(artifact_id)],
    )?
    .first::<ExistingRow>(None)
    .await?
    .is_some())
}

pub(super) struct SourceBatchInfo {
    pub parsed_rows: u32,
    pub next_row_position: u32,
    pub source_exhausted: bool,
    pub source_sha256_hex: String,
}
pub(super) async fn validate_source_batch(
    db: &D1Database,
    tenant: &str,
    artifact_id: &str,
    start_row: u32,
    max_rows: u32,
) -> Result<std::result::Result<SourceBatchInfo, parties::MutationFailure>> {
    if max_rows == 0 || max_rows > MAX_IMPORT_VALIDATION_BATCH {
        return Ok(Err(invalid("CUSTOMER_DATA_SOURCE_BATCH_SIZE_INVALID")));
    }
    let Some(artifact) = source_artifact(db, tenant, artifact_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND")));
    };
    if !artifact.finalized {
        return Ok(Err(precondition(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FINALIZED",
        )));
    }
    if source_privacy_stale(db, tenant, artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let bytes = source_bytes(db, tenant, artifact_id, true).await?;
    let profile = ImportParserProfile::csv_v1(b',', b'"').map_err(sdk_error)?;
    let parsed = match parse_import_source(&bytes, &profile) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let rows = match parsed.rows_inclusive_from(start_row, max_rows as usize) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let count = u32::try_from(rows.len())
        .map_err(|_| worker::Error::RustError("CUSTOMER_DATA_SOURCE_BATCH_COUNT_INVALID".into()))?;
    Ok(Ok(SourceBatchInfo {
        parsed_rows: count,
        next_row_position: start_row.saturating_add(count),
        source_exhausted: start_row.saturating_add(count) > parsed.row_count(),
        source_sha256_hex: artifact.expected_sha256_hex,
    }))
}

pub(super) async fn create_import_job(
    db: &D1Database,
    actor: &access::Actor,
    input: CreateImportJobInput<'_>,
) -> Result<std::result::Result<(ImportJob, bool, String), parties::MutationFailure>> {
    let CreateImportJobInput {
        import_job_id,
        artifact_id,
        source_id,
        source_name,
        source_system_id,
        parser_profile,
        mapping,
        partial_policy,
        key,
        request_id,
    } = input;
    if !source_key(key)
        || import_job_id.is_empty()
        || source_id.is_empty()
        || source_system_id != source_id
        || mapping.source_external_id_column().is_none()
    {
        return Ok(Err(invalid("CUSTOMER_DATA_IMPORT_JOB_DECLARATION_INVALID")));
    }
    let operation = "import.job.create";
    let parser_identity = format!(
        "{}:{}:{}:{}:{}:{}:{}",
        parser_profile.format().code(),
        parser_profile.encoding().code(),
        parser_profile.delimiter(),
        parser_profile.quote(),
        parser_profile.header_mode().code(),
        parser_profile.parser_version().code(),
        parser_profile.canonicalization_version().code(),
    );
    let operation_digest = digest(&format!(
        "{import_job_id}:{artifact_id}:{source_id}:{source_name}:{source_system_id}:{}:{parser_identity}:{partial_policy:?}",
        mapping.version_id().map_err(sdk_error)?.as_str()
    ));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let result = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let id = result.job_id.unwrap_or_else(|| import_job_id.to_owned());
        let job = read_import_job(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_RECEIPT_TARGET_MISSING".into())
            })?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(artifact) = source_artifact(db, &actor.tenant, artifact_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FOUND")));
    };
    if !artifact.finalized {
        return Ok(Err(precondition(
            "CUSTOMER_DATA_SOURCE_ARTIFACT_NOT_FINALIZED",
        )));
    }
    if !parties::import_source_exists(db, &actor.tenant, source_id).await? {
        return Ok(Err(missing("IMPORT_SOURCE_NOT_FOUND")));
    }
    if source_privacy_stale(db, &actor.tenant, artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let bytes = source_bytes(db, &actor.tenant, artifact_id, true).await?;
    let parsed = match parse_import_source(&bytes, &parser_profile) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let source_system = match SourceSystemId::try_new(source_system_id.to_owned()) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let source_artifact_id = match SourceArtifactId::try_new(artifact_id.to_owned()) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let source = match SourceDescriptor::try_new_bound(
        source_artifact_id,
        source_name.to_owned(),
        artifact.expected_sha256_hex.clone(),
        parsed.row_count(),
        source_system,
        parser_profile,
    ) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let job_id = match ImportJobId::try_new(import_job_id.to_owned()) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let job = match ImportJob::create(CreateImportJob {
        job_id,
        source,
        mapping,
        partial_execution_policy: partial_policy,
        occurred_at_unix_nanos: now_nanos(),
    }) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let state = String::from_utf8(encode_import_job_state(&job).map_err(sdk_error)?)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let result_state = serde_json::to_string(&json!({"job_id":import_job_id}))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let statements = vec![
        bind(
            db,
            "INSERT INTO crm_customer_data_import_jobs(tenant,id,artifact_id,source_id,state,status,version,actor,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(import_job_id),
                JsValue::from_str(artifact_id),
                JsValue::from_str(source_id),
                JsValue::from_str(&state),
                JsValue::from_str("created"),
                JsValue::from_f64(job.version() as f64),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(key),
                JsValue::from_str(&operation_digest),
                JsValue::from_str(request_id),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result_state,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let result = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let id = result.job_id.unwrap_or_else(|| import_job_id.to_owned());
            let job = read_import_job(db, &actor.tenant, &id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError(
                        "CUSTOMER_DATA_IMPORT_JOB_RECEIPT_TARGET_MISSING".into(),
                    )
                })?;
            return Ok(Ok((job, true, old.original_request_id)));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_IMPORT_JOB_CREATE_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}
async fn import_job_record(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<ImportJobRecord>> {
    bind(db,"SELECT artifact_id,source_id,state FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",
      &[JsValue::from_str(tenant),JsValue::from_str(id)])?.first::<ImportJobRecord>(None).await
}
async fn read_import_job(db: &D1Database, tenant: &str, id: &str) -> Result<Option<ImportJob>> {
    import_job_record(db, tenant, id)
        .await?
        .map(|record| decode_import_job_state(record.state.as_bytes()).map_err(sdk_error))
        .transpose()
}
async fn import_rows(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    start: u32,
    limit: u32,
) -> Result<Vec<ImportRowRecord>> {
    bind(db,
      "SELECT row_position,state,expected_party_version,version FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? AND row_position>=? ORDER BY row_position LIMIT ?",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_f64(start as f64),JsValue::from_f64(limit as f64)])?
      .all().await?.results::<ImportRowRecord>()
}
async fn row_exists_for_source_digest(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    digest_value: &str,
) -> Result<bool> {
    Ok(bind(db,
      "SELECT 1 AS present FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? AND source_external_id_sha256=? LIMIT 1",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_str(digest_value)])?
      .first::<ExistingRow>(None).await?.map(|row| row.present).is_some())
}
async fn row_exists_for_target(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    party_id: &str,
) -> Result<bool> {
    Ok(bind(db,
      "SELECT 1 AS present FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? AND status='valid' AND json_extract(state,'$.prepared_party.party_id')=? LIMIT 1",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_str(party_id)])?
      .first::<ExistingRow>(None).await?.map(|row| row.present).is_some())
}

async fn row_exists_for_id(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    row_id: &str,
) -> Result<bool> {
    Ok(bind(db,
      "SELECT 1 AS present FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? AND row_id=? LIMIT 1",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_str(row_id)])?
      .first::<ExistingRow>(None).await?.map(|row| row.present).is_some())
}
fn import_job_status_text(status: ImportJobStatus) -> &'static str {
    match status {
        ImportJobStatus::Created => "created",
        ImportJobStatus::Validated => "validated",
        ImportJobStatus::Executing => "executing",
        ImportJobStatus::Completed => "completed",
        ImportJobStatus::Cancelled => "cancelled",
    }
}
fn import_row_status_text(status: ImportRowStatus) -> &'static str {
    match status {
        ImportRowStatus::Valid => "valid",
        ImportRowStatus::Invalid => "invalid",
        ImportRowStatus::FailedRetryable => "failed_retryable",
        ImportRowStatus::Succeeded => "succeeded",
        ImportRowStatus::Pending => "invalid",
    }
}
fn diagnostic(code: &str, field: &str) -> RowDiagnostic {
    RowDiagnostic::try_new(code.to_owned(), field.to_owned()).expect("static import diagnostic")
}
fn kind_from_source(value: Option<&String>) -> Option<PartyImportKind> {
    match value?.trim().to_ascii_lowercase().as_str() {
        "person" => Some(PartyImportKind::Person),
        "organization" => Some(PartyImportKind::Organization),
        _ => None,
    }
}
fn party_kind(kind: PartyImportKind) -> DomainPartyKind {
    match kind {
        PartyImportKind::Person => DomainPartyKind::Person,
        PartyImportKind::Organization => DomainPartyKind::Organization,
    }
}
pub(super) struct ImportRowReadback {
    pub row: ImportRow,
    pub expected_party_version: Option<i64>,
}

fn import_row_readback(record: ImportRowRecord) -> Result<ImportRowReadback> {
    Ok(ImportRowReadback {
        row: decode_import_row_state(record.state.as_bytes()).map_err(sdk_error)?,
        expected_party_version: record.expected_party_version,
    })
}

pub(super) async fn validate_import_rows(
    db: &D1Database,
    actor: &access::Actor,
    input: ValidateImportRowsInput<'_>,
) -> Result<
    std::result::Result<
        (ImportJob, Vec<ImportRowReadback>, bool, String),
        parties::MutationFailure,
    >,
> {
    let ValidateImportRowsInput {
        job_id,
        start_row,
        max_rows,
        expected_version,
        key,
        request_id,
    } = input;
    if !source_key(key) || start_row == 0 || max_rows == 0 || max_rows > MAX_IMPORT_VALIDATION_BATCH
    {
        return Ok(Err(invalid(
            "CUSTOMER_DATA_IMPORT_VALIDATION_BATCH_INVALID",
        )));
    }
    let operation = "import.rows.validate";
    let operation_digest = digest(&format!(
        "{job_id}:{start_row}:{max_rows}:{expected_version}"
    ));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let Some(job) = read_import_job(db, &actor.tenant, job_id).await? else {
            return Ok(Err(missing("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND")));
        };
        let records = import_rows(db, &actor.tenant, job_id, start_row, max_rows).await?;
        let rows = records
            .into_iter()
            .map(import_row_readback)
            .collect::<Result<Vec<_>>>()?;
        return Ok(Ok((job, rows, true, old.original_request_id)));
    }
    let Some(record) = import_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND")));
    };
    if source_privacy_stale(db, &actor.tenant, &record.artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let mut job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_IMPORT_JOB_VERSION_CONFLICT")));
    }
    if job.status() != ImportJobStatus::Created {
        return Ok(Err(precondition("CUSTOMER_DATA_IMPORT_JOB_NOT_CREATED")));
    }
    let expected_start = job
        .valid_rows()
        .saturating_add(job.invalid_rows())
        .saturating_add(1);
    if start_row != expected_start {
        return Ok(Err(conflict(
            "CUSTOMER_DATA_IMPORT_VALIDATION_SEQUENCE_CONFLICT",
        )));
    }
    let bytes = source_bytes(db, &actor.tenant, &record.artifact_id, true).await?;
    let parsed = match parse_import_source(&bytes, job.source().parser_profile()) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let selected = match parsed.rows_inclusive_from(start_row, max_rows as usize) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(parties::MutationFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    if selected.is_empty() {
        return Ok(Err(precondition(
            "CUSTOMER_DATA_IMPORT_VALIDATION_BATCH_EMPTY",
        )));
    }
    let mut seen_source_ids = BTreeSet::new();
    let mut seen_row_keys = BTreeSet::new();
    let mut seen_target_ids = BTreeSet::new();
    let mut rows_out = Vec::with_capacity(selected.len());
    let mut statements = Vec::with_capacity(selected.len() + 2);
    let mut valid_count = 0_u32;
    let mut invalid_count = 0_u32;
    let mut occurred = now_nanos().max(job.snapshot().updated_at_unix_nanos.saturating_add(1));
    for source_row in selected {
        let columns = &source_row.columns;
        let raw_kind = columns.get(job.mapping().party_kind_column());
        let raw_name = columns.get(job.mapping().display_name_column());
        let raw_external = job
            .mapping()
            .source_external_id_column()
            .and_then(|column| columns.get(column))
            .cloned();
        let raw_row_key = job
            .mapping()
            .external_row_key_column()
            .and_then(|column| columns.get(column))
            .cloned();
        let mut diagnostics = Vec::new();
        let source_external_id_field = job
            .mapping()
            .source_external_id_column()
            .unwrap_or("source_external_id");
        let (valid_source_external_id, external_digest) = match raw_external.as_ref() {
            Some(value) if value.trim().is_empty() => {
                diagnostics.push(diagnostic(
                    "IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID",
                    source_external_id_field,
                ));
                (None, None)
            }
            Some(value) => match ExternalPartyIdentifierDigest::for_identifier(value.clone()) {
                Ok(external_digest) => (Some(value.clone()), Some(external_digest)),
                Err(error) => {
                    diagnostics.push(diagnostic(&error.code, source_external_id_field));
                    (None, None)
                }
            },
            None => {
                diagnostics.push(diagnostic(
                    "IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID",
                    source_external_id_field,
                ));
                (None, None)
            }
        };
        let mut row_key = raw_row_key.filter(|value| !value.trim().is_empty());
        if let Some(value) = row_key.as_ref() {
            match RowIdentitySource::for_row(source_row.row_position, Some(value)) {
                Ok(identity) => {
                    if let Some(identity_key) = identity.external_key_sha256()
                        && !seen_row_keys.insert(identity_key.to_owned())
                    {
                        row_key = None;
                    }
                }
                Err(error) => {
                    diagnostics.push(diagnostic(
                        &error.code,
                        job.mapping()
                            .external_row_key_column()
                            .unwrap_or("external_row_key"),
                    ));
                    row_key = None;
                }
            }
        }
        let kind = kind_from_source(raw_kind);
        if kind.is_none() {
            diagnostics.push(diagnostic(
                "IMPORT_KIND_INVALID",
                job.mapping().party_kind_column(),
            ));
        }
        let name = raw_name
            .map(|value| value.trim().to_owned())
            .unwrap_or_default();
        if name.is_empty() {
            diagnostics.push(diagnostic(
                "IMPORT_PARTY_INVALID",
                job.mapping().display_name_column(),
            ));
        }
        if raw_name.is_some_and(|value| value != value.trim()) {
            diagnostics.push(diagnostic(
                "IMPORT_NAME_NONCANONICAL",
                job.mapping().display_name_column(),
            ));
        }
        let mut expected_party_version = None;
        let mut target_party_id = None;
        let mut source_digest_value = None;
        if let Some(external_digest) = external_digest.as_ref() {
            source_digest_value = Some(external_digest.as_str().to_owned());
            if !seen_source_ids.insert(external_digest.as_str().to_owned())
                || row_exists_for_source_digest(db, &actor.tenant, job_id, external_digest.as_str())
                    .await?
            {
                diagnostics.push(diagnostic(
                    "IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID",
                    job.mapping()
                        .source_external_id_column()
                        .unwrap_or("source_external_id"),
                ));
                if row_key.as_deref() == raw_external.as_deref() {
                    row_key = None;
                }
            }
        }
        let mut base_row = ImportRow::create(CreateImportRow {
            job_id: job.job_id().clone(),
            row_position: source_row.row_position,
            external_row_key: row_key.clone(),
            source_external_id: valid_source_external_id.clone(),
            occurred_at_unix_nanos: occurred,
        })
        .map_err(sdk_error)?;
        if row_exists_for_id(db, &actor.tenant, job_id, base_row.row_id().as_str()).await? {
            row_key = None;
            base_row = ImportRow::create(CreateImportRow {
                job_id: job.job_id().clone(),
                row_position: source_row.row_position,
                external_row_key: None,
                source_external_id: valid_source_external_id.clone(),
                occurred_at_unix_nanos: occurred,
            })
            .map_err(sdk_error)?;
        }
        if diagnostics.is_empty() {
            let mapped = parties::source_identity(
                db,
                &actor.tenant,
                &record.source_id,
                source_digest_value.as_deref().unwrap_or_default(),
            )
            .await?;
            let explicit_target = job
                .mapping()
                .target_party_id_column()
                .and_then(|column| columns.get(column))
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty());
            let candidate = if let Some(mapped_id) = mapped {
                if explicit_target.as_ref().is_some_and(|id| id != &mapped_id) {
                    diagnostics.push(diagnostic(
                        "IMPORT_SOURCE_TARGET_MAPPING_CONFLICT",
                        job.mapping().target_party_id_column().unwrap_or("party_id"),
                    ));
                }
                match parties::stored_versioned(db, &actor.tenant, &mapped_id).await? {
                    Some((party, version))
                        if Some(party.kind()) == kind.map(party_kind)
                            && party.display_name() == name =>
                    {
                        expected_party_version = Some(version);
                        mapped_id
                    }
                    Some(_) => {
                        diagnostics.push(diagnostic(
                            "IMPORT_SOURCE_IDENTITY_CONFLICT",
                            job.mapping()
                                .source_external_id_column()
                                .unwrap_or("source_external_id"),
                        ));
                        String::new()
                    }
                    None => {
                        diagnostics.push(diagnostic(
                            "IMPORT_SOURCE_IDENTITY_TARGET_MISSING",
                            job.mapping()
                                .source_external_id_column()
                                .unwrap_or("source_external_id"),
                        ));
                        String::new()
                    }
                }
            } else {
                let derived = if let Some(value) = explicit_target {
                    value
                } else {
                    base_row
                        .derived_target_party_id()
                        .map_err(sdk_error)?
                        .as_str()
                        .to_owned()
                };
                if parties::stored_versioned(db, &actor.tenant, &derived)
                    .await?
                    .is_some()
                {
                    diagnostics.push(diagnostic(
                        "IMPORT_TARGET_PARTY_CONFLICT",
                        job.mapping().target_party_id_column().unwrap_or("party_id"),
                    ));
                }
                derived
            };
            if !candidate.is_empty()
                && (!seen_target_ids.insert(candidate.clone())
                    || row_exists_for_target(db, &actor.tenant, job_id, &candidate).await?)
            {
                diagnostics.push(diagnostic(
                    "IMPORT_TARGET_PARTY_CONFLICT",
                    job.mapping().target_party_id_column().unwrap_or("party_id"),
                ));
            }
            if diagnostics.is_empty() {
                match TargetPartyId::try_new(candidate) {
                    Ok(target) => {
                        match PreparedPartyRow::try_new(
                            target,
                            kind.expect("validated kind"),
                            name.clone(),
                        ) {
                            Ok(prepared) => target_party_id = Some(prepared),
                            Err(error) => diagnostics
                                .push(diagnostic(&error.code, job.mapping().display_name_column())),
                        }
                    }
                    Err(_) => diagnostics.push(diagnostic(
                        "IMPORT_TARGET_ID_INVALID",
                        job.mapping().target_party_id_column().unwrap_or("party_id"),
                    )),
                }
            }
        }
        let outcome = if diagnostics.is_empty() {
            InitialImportRowValidation::Valid(
                target_party_id.take().expect("valid row prepared party"),
            )
        } else {
            InitialImportRowValidation::Invalid(diagnostics)
        };
        let row = create_validated_import_row(CreateValidatedImportRow {
            job_id: job.job_id().clone(),
            row_position: source_row.row_position,
            external_row_key: row_key,
            source_external_id: valid_source_external_id,
            outcome,
            occurred_at_unix_nanos: occurred,
        })
        .map_err(sdk_error)?;
        occurred = occurred.saturating_add(1);
        match row.status() {
            ImportRowStatus::Valid => valid_count += 1,
            ImportRowStatus::Invalid => invalid_count += 1,
            _ => {}
        }
        let state = String::from_utf8(encode_import_row_state(&row).map_err(sdk_error)?)
            .map_err(|error| worker::Error::RustError(error.to_string()))?;
        statements.push(bind(db,
            "INSERT INTO crm_customer_data_import_rows(tenant,job_id,row_position,row_id,state,status,source_external_id_sha256,expected_party_version,version,request_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
            &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_f64(row.row_position() as f64),
              JsValue::from_str(row.row_id().as_str()),JsValue::from_str(&state),JsValue::from_str(import_row_status_text(row.status())),
              source_digest_value.as_deref().map(JsValue::from_str).unwrap_or(JsValue::NULL),
              expected_party_version.map(|v|JsValue::from_f64(v as f64)).unwrap_or(JsValue::NULL),
              JsValue::from_f64(row.version() as f64),JsValue::from_str(request_id)])?);
        rows_out.push(ImportRowReadback {
            row,
            expected_party_version,
        });
    }
    job.record_validation_batch(RecordImportValidationBatch {
        expected_version,
        valid_rows: valid_count,
        invalid_rows: invalid_count,
        occurred_at_unix_nanos: occurred,
    })
    .map_err(sdk_error)?;
    let job_state = String::from_utf8(encode_import_job_state(&job).map_err(sdk_error)?)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    statements.push(bind(db,
        "UPDATE crm_customer_data_import_jobs SET state=?,status=?,version=?,updated_at=datetime('now'),request_id=? WHERE tenant=? AND id=? AND version=?",
        &[JsValue::from_str(&job_state),JsValue::from_str(import_job_status_text(job.status())),
          JsValue::from_f64(job.version() as f64),JsValue::from_str(request_id),JsValue::from_str(&actor.tenant),
          JsValue::from_str(job_id),JsValue::from_f64(expected_version as f64)])?);
    let result_state=serde_json::to_string(&json!({"job_id":job_id,"next_row_position":start_row.saturating_add(rows_out.len() as u32)}))
        .map_err(|error|worker::Error::RustError(error.to_string()))?;
    statements.push(receipt_statement(
        db,
        &actor.tenant,
        key,
        operation,
        &operation_digest,
        &result_state,
        ReceiptAuditContext {
            request_id,
            actor_identity: &actor.identity,
        },
    )?);
    let count = statements.len();
    if !batch_ack(db.batch(statements).await, count) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let _ = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let current = read_import_job(db, &actor.tenant, job_id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED".into())
                })?;
            let records = import_rows(db, &actor.tenant, job_id, start_row, max_rows).await?;
            let rows = records
                .into_iter()
                .map(import_row_readback)
                .collect::<Result<Vec<_>>>()?;
            return Ok(Ok((current, rows, true, old.original_request_id)));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_IMPORT_VALIDATION_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, rows_out, false, request_id.to_owned())))
}
pub(super) async fn finalize_import_validation(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(ImportJob, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "import.validation.finalize";
    let operation_digest = digest(&format!("{job_id}:{expected_version}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let job = read_import_job(db, &actor.tenant, job_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND".into()))?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(record) = import_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND")));
    };
    if source_privacy_stale(db, &actor.tenant, &record.artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let mut job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_IMPORT_JOB_VERSION_CONFLICT")));
    }
    job.finalize_validation(FinalizeImportValidation {
        expected_version,
        occurred_at_unix_nanos: now_nanos().max(job.snapshot().updated_at_unix_nanos + 1),
    })
    .map_err(sdk_error)?;
    let state = String::from_utf8(encode_import_job_state(&job).map_err(sdk_error)?)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let result = serde_json::to_string(&json!({"job_id":job_id}))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let statements = vec![
        bind(
            db,
            "UPDATE crm_customer_data_import_jobs SET state=?,status=?,version=?,updated_at=datetime('now'),request_id=? WHERE tenant=? AND id=? AND version=?",
            &[
                JsValue::from_str(&state),
                JsValue::from_str(import_job_status_text(job.status())),
                JsValue::from_f64(job.version() as f64),
                JsValue::from_str(request_id),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(job_id),
                JsValue::from_f64(expected_version as f64),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_IMPORT_VALIDATION_FINALIZE_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}
fn import_job_update_statement(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    old_version: i64,
    job: &ImportJob,
    request_id: &str,
) -> Result<worker::d1::D1PreparedStatement> {
    let state = String::from_utf8(encode_import_job_state(job).map_err(sdk_error)?)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    bind(
        db,
        "UPDATE crm_customer_data_import_jobs SET state=?,status=?,version=?,updated_at=datetime('now'),request_id=? WHERE tenant=? AND id=? AND version=?",
        &[
            JsValue::from_str(&state),
            JsValue::from_str(import_job_status_text(job.status())),
            JsValue::from_f64(job.version() as f64),
            JsValue::from_str(request_id),
            JsValue::from_str(tenant),
            JsValue::from_str(job_id),
            JsValue::from_f64(old_version as f64),
        ],
    )
}
pub(super) async fn start_import_execution(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(ImportJob, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "import.execution.start";
    let operation_digest = digest(&format!("{job_id}:{expected_version}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(value) => value,
            Err(error) => return Ok(Err(error)),
        };
        let job = read_import_job(db, &actor.tenant, job_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND".into()))?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(record) = import_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND")));
    };
    if source_privacy_stale(db, &actor.tenant, &record.artifact_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_SOURCE_PRIVACY_STALE")));
    }
    let mut job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_IMPORT_JOB_VERSION_CONFLICT")));
    }

    let mut statements = Vec::new();
    if job.status() == ImportJobStatus::Validated {
        let old_version = job.version();
        job.start_execution(StartImportExecution {
            expected_version: old_version,
            occurred_at_unix_nanos: now_nanos().max(job.snapshot().updated_at_unix_nanos + 1),
        })
        .map_err(sdk_error)?;
        statements.push(import_job_update_statement(
            db,
            &actor.tenant,
            job_id,
            old_version,
            &job,
            request_id,
        )?);
    } else if job.status() != ImportJobStatus::Executing {
        return Ok(Err(precondition("CUSTOMER_DATA_IMPORT_JOB_NOT_STARTABLE")));
    }

    let start = job.checkpoint_row_position().saturating_add(1);
    let records = import_rows(
        db,
        &actor.tenant,
        job_id,
        start,
        MAX_IMPORT_EXECUTION_BATCH as u32,
    )
    .await?;
    if records.is_empty() {
        return Ok(Err(precondition(
            "CUSTOMER_DATA_IMPORT_EXECUTION_ROWS_MISSING",
        )));
    }
    let mut decoded = Vec::with_capacity(records.len());
    let mut source_rows = Vec::new();
    for record_row in &records {
        let row = decode_import_row_state(record_row.state.as_bytes()).map_err(sdk_error)?;
        if row.row_position() != start.saturating_add(decoded.len() as u32) {
            return Ok(Err(conflict(
                "CUSTOMER_DATA_IMPORT_EXECUTION_ROW_SEQUENCE_INVALID",
            )));
        }
        if row.status() == ImportRowStatus::Valid {
            let prepared = row.prepared_party().ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_IMPORT_PREPARED_PARTY_MISSING".into())
            })?;
            let external_id = row.source_external_id_sha256().ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_IMPORT_SOURCE_ID_MISSING".into())
            })?;
            source_rows.push(parties::SourceImportRow {
                party_id: prepared.party_id().as_str().to_owned(),
                kind: party_kind(prepared.kind()),
                display_name: prepared.display_name().to_owned(),
                row_key: row.target_idempotency_key(),
                external_id_sha256: external_id.as_str().to_owned(),
                expected_version: record_row.expected_party_version,
            });
        }
        decoded.push(row);
    }

    if !source_rows.is_empty() {
        let batch_identity = format!(
            "{}:{}:{}",
            job_id,
            start,
            records.last().expect("non-empty batch").row_position
        );
        let batch_key = format!("cdo-import-batch-{}", digest(&batch_identity));
        let fingerprint = digest(&format!(
            "{}:{}:{}",
            job.source().content_sha256(),
            batch_identity,
            source_rows
                .iter()
                .map(|row| format!(
                    "{}:{}:{}",
                    row.party_id,
                    row.external_id_sha256,
                    row.expected_version.unwrap_or(0)
                ))
                .collect::<Vec<_>>()
                .join("|")
        ));
        let proof = parties::SourceImportProof {
            source_hash: job.source().content_sha256(),
            preview_fingerprint: &fingerprint,
        };
        let applied = parties::import_source_batch(
            db,
            actor,
            job.source().source_system_id().as_str(),
            source_rows,
            &batch_key,
            proof,
            request_id,
        )
        .await?;
        if let Err(failure) = applied {
            return Ok(Err(failure));
        }
    }

    let mut occurred = now_nanos().max(job.snapshot().updated_at_unix_nanos.saturating_add(1));
    for (index, (record_row, mut row)) in records.into_iter().zip(decoded).enumerate() {
        let position = start.saturating_add(index as u32);
        if row.status() == ImportRowStatus::Valid {
            let target = TargetPartyId::try_new(
                row.prepared_party()
                    .expect("valid row has a prepared Party")
                    .party_id()
                    .as_str()
                    .to_owned(),
            )
            .map_err(sdk_error)?;
            row.mark_succeeded(MarkImportRowSucceeded {
                expected_version: row.version(),
                target_party_id: target,
                occurred_at_unix_nanos: occurred,
            })
            .map_err(sdk_error)?;
            let row_state = String::from_utf8(encode_import_row_state(&row).map_err(sdk_error)?)
                .map_err(|error| worker::Error::RustError(error.to_string()))?;
            statements.push(bind(
                db,
                "UPDATE crm_customer_data_import_rows SET state=?,status='succeeded',version=?,updated_at=datetime('now'),request_id=? WHERE tenant=? AND job_id=? AND row_position=? AND version=?",
                &[
                    JsValue::from_str(&row_state),
                    JsValue::from_f64(row.version() as f64),
                    JsValue::from_str(request_id),
                    JsValue::from_str(&actor.tenant),
                    JsValue::from_str(job_id),
                    JsValue::from_f64(position as f64),
                    JsValue::from_f64(record_row.version as f64),
                ],
            )?);
        } else if row.status() != ImportRowStatus::Invalid {
            return Ok(Err(conflict("CUSTOMER_DATA_IMPORT_ROW_NOT_EXECUTABLE")));
        }

        let old_job_version = job.version();
        let outcome = if row.status() == ImportRowStatus::Invalid {
            CheckpointOutcome::SkippedInvalid
        } else {
            CheckpointOutcome::Succeeded
        };
        job.advance_checkpoint(AdvanceImportCheckpoint {
            expected_version: old_job_version,
            row_position: position,
            outcome,
            occurred_at_unix_nanos: occurred.saturating_add(1),
        })
        .map_err(sdk_error)?;
        statements.push(import_job_update_statement(
            db,
            &actor.tenant,
            job_id,
            old_job_version,
            &job,
            request_id,
        )?);
        occurred = occurred.saturating_add(3);
    }

    if job.checkpoint_row_position() == job.total_rows() {
        let old_job_version = job.version();
        job.complete(FinishImportJob {
            expected_version: old_job_version,
            occurred_at_unix_nanos: occurred.max(job.snapshot().updated_at_unix_nanos + 1),
        })
        .map_err(sdk_error)?;
        statements.push(import_job_update_statement(
            db,
            &actor.tenant,
            job_id,
            old_job_version,
            &job,
            request_id,
        )?);
    }

    let result_state = serde_json::to_string(&json!({
        "job_id": job_id,
        "checkpoint": job.checkpoint_row_position()
    }))
    .map_err(|error| worker::Error::RustError(error.to_string()))?;
    statements.push(receipt_statement(
        db,
        &actor.tenant,
        key,
        operation,
        &operation_digest,
        &result_state,
        ReceiptAuditContext {
            request_id,
            actor_identity: &actor.identity,
        },
    )?);
    let count = statements.len();
    if !batch_ack(db.batch(statements).await, count) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let _ = match receipt_replay(&old, operation, &operation_digest) {
                Ok(value) => value,
                Err(error) => return Ok(Err(error)),
            };
            let current = read_import_job(db, &actor.tenant, job_id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_READBACK_FAILED".into())
                })?;
            return Ok(Ok((current, true, old.original_request_id)));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_IMPORT_EXECUTION_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}

pub(super) async fn cancel_import_job(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(ImportJob, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "import.job.cancel";
    let operation_digest = digest(&format!("{job_id}:{expected_version}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let job = read_import_job(db, &actor.tenant, job_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND".into()))?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(record) = import_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND")));
    };
    let mut job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_IMPORT_JOB_VERSION_CONFLICT")));
    }
    job.cancel(CancelImportJob {
        expected_version,
        occurred_at_unix_nanos: now_nanos().max(job.snapshot().updated_at_unix_nanos + 1),
    })
    .map_err(sdk_error)?;
    let state = String::from_utf8(encode_import_job_state(&job).map_err(sdk_error)?)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let result = serde_json::to_string(&json!({"job_id":job_id}))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let statements = vec![
        bind(
            db,
            "UPDATE crm_customer_data_import_jobs SET state=?,status=?,version=?,updated_at=datetime('now'),request_id=? WHERE tenant=? AND id=? AND version=?",
            &[
                JsValue::from_str(&state),
                JsValue::from_str(import_job_status_text(job.status())),
                JsValue::from_f64(job.version() as f64),
                JsValue::from_str(request_id),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(job_id),
                JsValue::from_f64(expected_version as f64),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_IMPORT_CANCEL_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}
#[derive(Deserialize)]
struct StateOnly {
    state: String,
}
pub(super) async fn list_import_rows(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    status: Option<&str>,
    cursor: u32,
    page_size: u32,
) -> Result<(Vec<ImportRowReadback>, Option<u32>)> {
    let size = page_size.clamp(1, 100) as usize;
    let mut rows=bind(db,
      "SELECT row_position,state,expected_party_version,version FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? AND (?='' OR status=?) AND row_position>? ORDER BY row_position LIMIT ?",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_str(status.unwrap_or("")),
        JsValue::from_str(status.unwrap_or("")),JsValue::from_f64(cursor as f64),JsValue::from_f64((size+1) as f64)])?
      .all().await?.results::<ImportRowRecord>()?;
    let more = rows.len() > size;
    rows.truncate(size);
    let next = if more {
        rows.last().map(|record| record.row_position)
    } else {
        None
    };
    Ok((
        rows.into_iter()
            .map(import_row_readback)
            .collect::<Result<Vec<_>>>()?,
        next,
    ))
}

#[derive(Deserialize)]
struct ExportJobRecord {
    state: String,
}
#[derive(Deserialize)]
struct ExportSelectionRecord {
    state: String,
}
#[derive(Deserialize)]
struct ExportOutcomeRecord {
    state: String,
}
#[derive(Deserialize)]
struct ExportChunkRecord {
    chunk_index: i64,
    chunk_sha256: String,
    chunk_hex: String,
    size_bytes: i64,
}
pub(super) struct ExportChunkSnapshot {
    pub artifact_id: String,
    pub chunk_index: u32,
    pub chunk_count: u32,
    pub chunk_sha256: String,
    pub chunk_bytes: Vec<u8>,
    pub content_sha256: String,
    pub total_size_bytes: u64,
}
// The existing PrivacyAccessExportReference identifies one immutable actual
// disclosure file, not completion of every item in the Privacy case.
pub(super) struct SavedPrivacyExport {
    pub(super) reference: crm_customer_privacy::PrivacyAccessExportReference,
    pub(super) payload: String,
    pub(super) idem_key: String,
    pub(super) original_request_id: String,
}

#[derive(Deserialize)]
struct PrivacyExportRow {
    reference_state: String,
    payload: String,
    idem_key: String,
    request_id: String,
}

pub(super) async fn saved_privacy_export(
    db: &D1Database,
    actor: &access::Actor,
    version: u64,
    expected: &crm_customer_privacy::PrivacyAccessExportReference,
) -> Result<Option<SavedPrivacyExport>> {
    let Some(row) = bind(
        db,
        "SELECT e.reference_state,e.payload,e.idem_key,e.request_id FROM crm_customer_data_privacy_exports e
         JOIN crm_customer_data_privacy_export_current v
          ON v.tenant=e.tenant AND v.id=e.id
         WHERE e.tenant=? AND e.id=? AND e.case_version=?
          AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=e.tenant
           AND u.email=? AND u.active=1 AND u.role='admin')",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(expected.export_job_id().as_str()),
            JsValue::from_str(&version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .first::<PrivacyExportRow>(None)
    .await?
    else {
        return Ok(None);
    };
    let reference =
        crm_customer_privacy::decode_access_export_reference(row.reference_state.as_bytes())
            .map_err(sdk_error)?;
    let invalid = || worker::Error::RustError("PRIVACY_EXPORT_INTEGRITY_FAILED".into());
    let artifact = reference.artifact().ok_or_else(invalid)?;
    let hash: [u8; 32] = Sha256::digest(row.payload.as_bytes()).into();
    if reference.manifest() != expected.manifest()
        || reference.export_job_id() != expected.export_job_id()
        || reference.target_idempotency_key() != expected.target_idempotency_key()
        || artifact.content_sha256() != &hash
        || artifact.size_bytes() != row.payload.len() as u64
    {
        return Err(invalid());
    }
    Ok(Some(SavedPrivacyExport {
        reference,
        payload: row.payload,
        idem_key: row.idem_key,
        original_request_id: row.request_id,
    }))
}

pub(super) async fn persist_privacy_export(
    db: &D1Database,
    actor: &access::Actor,
    version: u64,
    mut reference: crm_customer_privacy::PrivacyAccessExportReference,
    payload: &str,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<(SavedPrivacyExport, bool), parties::MutationFailure>> {
    use crm_customer_privacy::{ACCESS_EXPORT_MANIFEST_MEDIA_TYPE, encode_access_export_reference};
    let job_id = reference.export_job_id().clone();
    let file_id = crm_module_sdk::FileId::try_new(format!(
        "privacy-export-artifact-{}",
        hex(reference.manifest().digest())
    ))
    .map_err(|_| worker::Error::RustError("PRIVACY_EXPORT_FILE_ID_INVALID".into()))?;
    let hash: [u8; 32] = Sha256::digest(payload.as_bytes()).into();
    reference
        .complete(
            &job_id,
            file_id,
            ACCESS_EXPORT_MANIFEST_MEDIA_TYPE.to_owned(),
            hash,
            payload.len() as u64,
            crm_module_sdk::RetentionPolicyId::try_new("customer_privacy_access_export")
                .map_err(|_| worker::Error::RustError("PRIVACY_EXPORT_RETENTION_INVALID".into()))?,
            now_nanos(),
        )
        .map_err(sdk_error)?;
    let state = String::from_utf8(encode_access_export_reference(&reference).map_err(sdk_error)?)
        .map_err(|_| worker::Error::RustError("PRIVACY_EXPORT_ENCODING_INVALID".into()))?;
    // D1's row limit is 2 MB; reuse the current export byte limit and never
    // silently truncate a disclosure. Metadata is bounded by the same domain.
    if payload.is_empty()
        || payload.len() > MAX_EXPORT_ARTIFACT_BYTES
        || state.len().saturating_add(payload.len()) > 1_900_000
    {
        return Ok(Err(precondition("PRIVACY_EXPORT_ARTIFACT_TOO_LARGE")));
    }
    let artifact = reference
        .artifact()
        .ok_or_else(|| worker::Error::RustError("PRIVACY_EXPORT_ARTIFACT_MISSING".into()))?;
    let result = bind(
        db,
        "INSERT INTO crm_customer_data_privacy_exports
         (tenant,id,case_id,case_version,party_id,file_id,content_sha256,size_bytes,
          reference_state,payload,idem_key,request_id,actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(job_id.as_str()),
            JsValue::from_str(reference.manifest().privacy_case_id().as_str()),
            JsValue::from_str(&version.to_string()),
            JsValue::from_str(reference.manifest().canonical_party_id().as_str()),
            JsValue::from_str(artifact.file_id().as_str()),
            JsValue::from_str(&hex(hash)),
            JsValue::from_str(&payload.len().to_string()),
            JsValue::from_str(&state),
            JsValue::from_str(payload),
            JsValue::from_str(key),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    // D1 changes can include audit-trigger writes. Only the original
    // request recorded on the authoritative file establishes first execution.
    // Always read the committed file through the live authorization boundary;
    // a lost response or competing identical request never creates a second file.
    if let Some(saved) = saved_privacy_export(db, actor, version, &reference).await? {
        if saved.idem_key != key {
            return Ok(Err(conflict("PRIVACY_EXPORT_KEY_CONFLICT")));
        }
        let replayed = saved.original_request_id != trace;
        return Ok(Ok((saved, replayed)));
    }
    let used_key = bind(
        db,
        "SELECT 1 AS present FROM crm_customer_data_privacy_exports WHERE tenant=? AND idem_key=? AND id<>?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(key),
            JsValue::from_str(job_id.as_str()),
        ],
    )?
    .first::<ExistingRow>(None)
    .await?;
    if used_key.is_some() {
        return Ok(Err(conflict("PRIVACY_EXPORT_KEY_CONFLICT")));
    }
    if result.is_err() {
        return Ok(Err(precondition(
            "PRIVACY_EXPORT_WRITE_UNCONFIRMED_OR_REVOKED",
        )));
    }
    Ok(Err(precondition("PRIVACY_EXPORT_AUTHORIZATION_CHANGED")))
}

pub(super) const PRIVACY_DISCLOSURE_ARTIFACT: &str =
    "crm.customer-data-operations.privacy-disclosure-artifact";

pub(super) struct PrivacyExportErasureInput<'a> {
    pub(super) attempt: &'a crm_customer_privacy::PrivacyOwnerActionAttempt,
    pub(super) case_version: u64,
    pub(super) party_id: &'a str,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

pub(super) struct PrivacyExportErasureEvidence {
    pub(super) attempt: crm_customer_privacy::PrivacyOwnerActionAttempt,
    pub(super) outcome: crm_customer_privacy::PrivacyOwnerActionOutcome,
    pub(super) request_id: String,
    pub(super) replayed: bool,
}

#[derive(Deserialize)]
pub(super) struct PrivacyExportErasureRow {
    pub(super) file_id: String,
    party_id: String,
    erase_case_id: String,
    erase_case_version: u64,
    pub(super) erase_key: String,
    erase_digest: String,
    erase_request_id: String,
    erase_actor: String,
    erase_attempt_state: String,
    erase_outcome_state: String,
    erased: i64,
}

fn privacy_export_erasure_digest(
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    version: u64,
    actor: &str,
) -> String {
    hex(Sha256::digest(
        serde_json::to_vec(&(attempt.digest(), version, actor))
            .expect("static privacy erasure coordinates"),
    ))
}

impl PrivacyExportErasureRow {
    pub(super) fn evidence(
        &self,
        expected: &crm_customer_privacy::PrivacyOwnerActionAttempt,
        version: u64,
        party_id: &str,
    ) -> Result<PrivacyExportErasureEvidence> {
        use crm_customer_privacy::{
            PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus,
            decode_owner_action_attempt_state, decode_owner_action_outcome_state,
        };
        let invalid = || worker::Error::RustError("PRIVACY_EXPORT_ERASURE_RECEIPT_INVALID".into());
        let attempt = decode_owner_action_attempt_state(self.erase_attempt_state.as_bytes())
            .map_err(sdk_error)?;
        let outcome = decode_owner_action_outcome_state(self.erase_outcome_state.as_bytes())
            .map_err(sdk_error)?;
        if &attempt != expected
            || self.file_id != attempt.resource_id().as_str()
            || self.party_id != party_id
            || self.erase_case_id != attempt.privacy_case_id().as_str()
            || self.erase_case_version != version
            || self.erased != 1
            || self.erase_request_id.is_empty()
            || self.erase_digest
                != privacy_export_erasure_digest(expected, version, &self.erase_actor)
            || outcome
                != PrivacyOwnerActionOutcome::record(
                    &attempt,
                    PrivacyOwnerOutcomeStatus::Succeeded,
                    None,
                    outcome.recorded_at_unix_nanos(),
                )
                .map_err(sdk_error)?
        {
            return Err(invalid());
        }
        Ok(PrivacyExportErasureEvidence {
            attempt,
            outcome,
            request_id: self.erase_request_id.clone(),
            replayed: true,
        })
    }
}

pub(super) async fn privacy_export_erasure_rows(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    version: u64,
) -> Result<Vec<PrivacyExportErasureRow>> {
    bind(
        db,
        "SELECT file_id,party_id,erase_case_id,erase_case_version,erase_key,erase_digest,
          erase_request_id,erase_actor,erase_attempt_state,erase_outcome_state,payload IS NULL AS erased
         FROM crm_customer_data_privacy_exports WHERE tenant=? AND erase_case_id=? AND erase_case_version=?
         ORDER BY file_id",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&version.to_string()),
        ],
    )?
    .all()
    .await?
    .results()
}

type ExportErasureResult =
    std::result::Result<PrivacyExportErasureEvidence, super::d1_write::OwnerFailure>;

async fn privacy_export_erasure_receipt(
    db: &D1Database,
    actor: &access::Actor,
    input: &PrivacyExportErasureInput<'_>,
) -> Result<Option<ExportErasureResult>> {
    use super::d1_write::OwnerFailure;
    let row = bind(
        db,
        "SELECT file_id,party_id,erase_case_id,erase_case_version,erase_key,erase_digest,
          erase_request_id,erase_actor,erase_attempt_state,erase_outcome_state,payload IS NULL AS erased
         FROM crm_customer_data_privacy_exports WHERE tenant=? AND erase_key=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.key),
        ],
    )?
    .first::<PrivacyExportErasureRow>(None)
    .await?;
    let Some(row) = row else { return Ok(None) };
    if row.erase_digest
        != privacy_export_erasure_digest(input.attempt, input.case_version, &actor.identity)
    {
        return Ok(Some(Err(OwnerFailure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        ))));
    }
    Ok(Some(Ok(row.evidence(
        input.attempt,
        input.case_version,
        input.party_id,
    )?)))
}

pub(super) async fn erase_privacy_export(
    db: &D1Database,
    actor: &access::Actor,
    input: PrivacyExportErasureInput<'_>,
) -> Result<ExportErasureResult> {
    use super::d1_write::{self, OwnerFailure};
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    if let Some(saved) = privacy_export_erasure_receipt(db, actor, &input).await? {
        return Ok(saved);
    }
    #[derive(Deserialize)]
    struct FileRow {
        reference_state: String,
        payload: Option<String>,
    }
    let file_id = input.attempt.resource_id().as_str();
    let Some(row) = bind(
        db,
        "SELECT reference_state,payload FROM crm_customer_data_privacy_exports
         WHERE tenant=? AND party_id=? AND file_id=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.party_id),
            JsValue::from_str(file_id),
        ],
    )?
    .first::<FileRow>(None)
    .await?
    else {
        return Ok(Err(OwnerFailure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    let Some(payload) = row.payload else {
        return Ok(Err(OwnerFailure::domain(
            "PRIVACY_EXPORT_ALREADY_ERASED",
            ErrorCode::Aborted,
        )));
    };
    let reference =
        crm_customer_privacy::decode_access_export_reference(row.reference_state.as_bytes())
            .map_err(sdk_error)?;
    let invalid = || worker::Error::RustError("PRIVACY_EXPORT_ERASURE_SOURCE_INVALID".into());
    let artifact = reference.artifact().ok_or_else(invalid)?;
    let hash: [u8; 32] = Sha256::digest(payload.as_bytes()).into();
    if reference.manifest().tenant_id().as_str() != actor.tenant
        || reference.manifest().canonical_party_id().as_str() != input.party_id
        || artifact.file_id().as_str() != file_id
        || artifact.content_sha256() != &hash
        || artifact.size_bytes() != payload.len() as u64
        || input.attempt.resource_version() != 1
    {
        return Err(invalid());
    }
    let outcome = PrivacyOwnerActionOutcome::record(
        input.attempt,
        PrivacyOwnerOutcomeStatus::Succeeded,
        None,
        now_nanos(),
    )
    .map_err(sdk_error)?;
    let attempt_state =
        String::from_utf8(encode_owner_action_attempt_state(input.attempt).map_err(sdk_error)?)
            .map_err(|_| invalid())?;
    let outcome_state =
        String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(sdk_error)?)
            .map_err(|_| invalid())?;
    let digest = privacy_export_erasure_digest(input.attempt, input.case_version, &actor.identity);
    let write = bind(
        db,
        "UPDATE crm_customer_data_privacy_exports SET payload=NULL,erase_case_id=?,
          erase_case_version=?,erase_attempt_state=?,erase_outcome_state=?,erase_key=?,
          erase_digest=?,erase_request_id=?,erase_actor=?
         WHERE tenant=? AND party_id=? AND file_id=? AND payload IS NOT NULL",
        &[
            JsValue::from_str(input.attempt.privacy_case_id().as_str()),
            JsValue::from_str(&input.case_version.to_string()),
            JsValue::from_str(&attempt_state),
            JsValue::from_str(&outcome_state),
            JsValue::from_str(input.key),
            JsValue::from_str(&digest),
            JsValue::from_str(input.trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.party_id),
            JsValue::from_str(file_id),
        ],
    )?
    .run()
    .await;
    let lookup = || privacy_export_erasure_receipt(db, actor, &input);
    match d1_write::confirm(
        write,
        lookup(),
        "PRIVACY_EXPORT_ERASURE_CONFLICT",
        "PRIVACY_EXPORT_ERASURE_UNCONFIRMED",
    )
    .await
    {
        Ok(d1_write::Confirmation::Applied) => {}
        Ok(d1_write::Confirmation::Replayed(saved)) => {
            return Ok(saved.map(|mut evidence| {
                evidence.replayed = evidence.request_id != input.trace;
                evidence
            }));
        }
        Err(failure) => return Ok(Err(OwnerFailure::Write(failure))),
    }
    let mut saved =
        match d1_write::require_receipt(lookup(), "PRIVACY_EXPORT_ERASURE_UNCONFIRMED").await {
            Ok(Ok(saved)) => saved,
            Ok(Err(failure)) | Err(failure) => return Ok(Err(failure)),
        };
    saved.replayed = saved.request_id != input.trace;
    Ok(Ok(saved))
}

fn export_job_status_text(status: PartyExportJobStatus) -> &'static str {
    match status {
        PartyExportJobStatus::Created => "created",
        PartyExportJobStatus::Selecting => "selecting",
        PartyExportJobStatus::Ready => "ready",
        PartyExportJobStatus::Executing => "executing",
        PartyExportJobStatus::Completed => "completed",
        PartyExportJobStatus::FailedRetryable => "failed_retryable",
        PartyExportJobStatus::Cancelled => "cancelled",
    }
}
async fn export_job_record(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<ExportJobRecord>> {
    bind(
        db,
        "SELECT state FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<ExportJobRecord>(None)
    .await
}
async fn read_export_job(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartyExportJob>> {
    export_job_record(db, tenant, id)
        .await?
        .map(|record| decode_export_job_state(record.state.as_bytes()).map_err(sdk_error))
        .transpose()
}
pub(super) async fn get_export_job(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartyExportJob>> {
    read_export_job(db, tenant, id).await
}
pub(super) async fn privacy_export_scope(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: i64,
    creation_plan_digest: Option<&[u8]>,
) -> Result<std::result::Result<PartyExportScope, parties::MutationFailure>> {
    let tenant = actor.tenant.as_str();
    let Some(case) = super::customer_privacy::stored(db, tenant, case_id).await? else {
        return Ok(Err(missing("PRIVACY_CASE_NOT_FOUND")));
    };
    let Ok(version) = u64::try_from(case_version) else {
        return Ok(Err(invalid("PRIVACY_CASE_VERSION_INVALID")));
    };
    if case.version() != version {
        return Ok(Err(conflict("PRIVACY_CASE_VERSION_CONFLICT")));
    }
    let party_id = if case.status() == crm_customer_privacy::PrivacyCaseStatus::Planned {
        if creation_plan_digest.is_some_and(|digest| digest.len() != 32) {
            return Ok(Err(invalid("PRIVACY_EXPORT_PLAN_DIGEST_REQUIRED")));
        }
        match super::customer_privacy::approved_party_export_target(
            db,
            actor,
            case_id,
            version,
            creation_plan_digest,
        )
        .await?
        {
            Ok(id) => id,
            Err(failure) => return Ok(Err(failure)),
        }
    } else {
        if creation_plan_digest.is_some_and(|digest| !digest.is_empty()) {
            return Ok(Err(precondition("PRIVACY_EXPORT_APPROVAL_REQUIRED")));
        }
        match case.party_export_subject(version) {
            Ok(id) => id.clone(),
            Err(error) => return Ok(Err(precondition(error.code()))),
        }
    };
    if super::identity_resolution::has_active_lineage(db, tenant, party_id.as_str()).await? {
        return Ok(Err(precondition(
            "PRIVACY_SCOPE_CANONICAL_GENERATION_REQUIRED",
        )));
    }
    let scope = PartyExportScope::for_privacy_case(case.case_id().clone(), case_version, party_id)
        .map_err(sdk_error)?;
    Ok(Ok(scope))
}

fn export_creation_digest(export_job_id: &str, specification: &PartyExportSpecification) -> String {
    if specification.profile().fields().len() == 4
        && specification.scope().privacy_subject().is_none()
    {
        let kind_filter = specification.scope().kind_filter();
        let maximum_resources = specification.scope().maximum_resources();
        digest(&format!(
            "{export_job_id}:{kind_filter:?}:{maximum_resources}"
        ))
    } else {
        digest(
            &json!([
                "export-specification-v1",
                export_job_id,
                specification.version_id().as_str()
            ])
            .to_string(),
        )
    }
}

pub(super) async fn export_creation_proof(
    db: &D1Database,
    tenant: &str,
    job: &PartyExportJob,
    key: &str,
) -> Result<Option<String>> {
    let Some(row) = operation_receipt(db, tenant, key).await? else {
        return Ok(None);
    };
    let expected = export_creation_digest(job.job_id().as_str(), job.specification());
    if row.operation != "export.job.create" || row.digest != expected {
        return Ok(None);
    }
    let result: ReceiptResult = serde_json::from_str(&row.result_state)
        .map_err(|_| worker::Error::RustError("CUSTOMER_DATA_EXPORT_RECEIPT_INVALID".into()))?;
    if result.job_id.as_deref() != Some(job.job_id().as_str()) || row.original_request_id.is_empty()
    {
        return Ok(None);
    }
    Ok(Some(row.original_request_id))
}

pub(super) async fn create_export_job(
    db: &D1Database,
    actor: &access::Actor,
    export_job_id: &str,
    specification: PartyExportSpecification,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(PartyExportJob, bool, String), parties::MutationFailure>> {
    let maximum_resources = specification.scope().maximum_resources();
    if !source_key(key)
        || export_job_id.is_empty()
        || maximum_resources == 0
        || maximum_resources > 100
    {
        return Ok(Err(invalid("CUSTOMER_DATA_EXPORT_JOB_DECLARATION_INVALID")));
    }
    let operation = "export.job.create";
    let operation_digest = export_creation_digest(export_job_id, &specification);
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let result = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let id = result.job_id.unwrap_or_else(|| export_job_id.to_owned());
        let job = read_export_job(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| {
                worker::Error::RustError("CUSTOMER_DATA_EXPORT_JOB_RECEIPT_TARGET_MISSING".into())
            })?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let job = PartyExportJob::create(
        ExportJobId::try_new(export_job_id.to_owned()).map_err(sdk_error)?,
        specification,
        now_nanos(),
    )
    .map_err(sdk_error)?;
    let state = String::from_utf8(encode_export_job_state(&job).map_err(sdk_error)?)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let result = serde_json::to_string(&json!({"job_id":export_job_id}))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let statements = vec![
        bind(
            db,
            "INSERT INTO crm_customer_data_export_jobs(tenant,id,state,status,version,actor,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?)",
            &[
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(export_job_id),
                JsValue::from_str(&state),
                JsValue::from_str("created"),
                JsValue::from_f64(job.version() as f64),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(key),
                JsValue::from_str(&operation_digest),
                JsValue::from_str(request_id),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let result = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let id = result.job_id.unwrap_or_else(|| export_job_id.to_owned());
            let job = read_export_job(db, &actor.tenant, &id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError(
                        "CUSTOMER_DATA_EXPORT_JOB_RECEIPT_TARGET_MISSING".into(),
                    )
                })?;
            return Ok(Ok((job, true, old.original_request_id)));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_EXPORT_JOB_CREATE_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}
async fn export_selection_items(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<Vec<PartyExportSelectionItem>> {
    let rows=bind(db,"SELECT state FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=? ORDER BY manifest_position",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id)])?
      .all().await?.results::<ExportSelectionRecord>()?;
    rows.into_iter()
        .map(|row| decode_export_selection_item_state(row.state.as_bytes()).map_err(sdk_error))
        .collect()
}
async fn export_outcomes(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<Vec<PartyExportExecutionOutcome>> {
    let rows=bind(db,"SELECT state FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=? ORDER BY manifest_position",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id)])?
      .all().await?.results::<ExportOutcomeRecord>()?;
    rows.into_iter()
        .map(|row| decode_export_execution_outcome_state(row.state.as_bytes()).map_err(sdk_error))
        .collect()
}
async fn export_chunks(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<Vec<ExportChunkRecord>> {
    bind(db,"SELECT chunk_index,chunk_sha256,chunk_hex,size_bytes FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? ORDER BY chunk_index",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id)])?
      .all().await?.results::<ExportChunkRecord>()
}
fn export_header(job: &PartyExportJob) -> Result<Vec<u8>> {
    let cells = job
        .specification()
        .profile()
        .fields()
        .iter()
        .map(|field| field.canonical_name().to_owned())
        .collect::<Vec<_>>();
    canonical_party_export_csv_record(&cells).map_err(sdk_error)
}
fn export_row_cells(
    job: &PartyExportJob,
    party: &crm_parties::Party,
    resource_version: i64,
) -> Vec<String> {
    job.specification()
        .profile()
        .fields()
        .iter()
        .map(|field| match field {
            PartyExportField::PartyId => party.party_id().as_str().to_owned(),
            PartyExportField::Kind => match party.kind() {
                DomainPartyKind::Person => "person".to_owned(),
                DomainPartyKind::Organization => "organization".to_owned(),
            },
            PartyExportField::DisplayName => party.display_name().to_owned(),
            PartyExportField::ResourceVersion => resource_version.to_string(),
        })
        .collect()
}
async fn insert_export_job_state(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
    old_version: i64,
    job: &PartyExportJob,
    request_id: &str,
) -> Result<worker::d1::D1PreparedStatement> {
    let state = String::from_utf8(encode_export_job_state(job).map_err(sdk_error)?)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    bind(
        db,
        "UPDATE crm_customer_data_export_jobs SET state=?,status=?,version=?,request_id=?,updated_at=datetime('now') WHERE tenant=? AND id=? AND version=?",
        &[
            JsValue::from_str(&state),
            JsValue::from_str(export_job_status_text(job.status())),
            JsValue::from_f64(job.version() as f64),
            JsValue::from_str(request_id),
            JsValue::from_str(tenant),
            JsValue::from_str(job_id),
            JsValue::from_f64(old_version as f64),
        ],
    )
}
/// Check the exact original selection without loading any artifact bytes.
async fn ordinary_export_restricted(db: &D1Database, tenant: &str, job_id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT 1 AS present FROM crm_customer_data_restricted_export_jobs WHERE tenant=? AND job_id=? LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(job_id)],
    )?
    .first::<ExistingRow>(None)
    .await?
    .is_some())
}

pub(super) async fn export_privacy_stale(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT 1 AS present FROM crm_customer_data_stale_privacy_export_jobs
         WHERE tenant=? AND job_id=? LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(job_id)],
    )?
    .first::<ExistingRow>(None)
    .await?
    .is_some())
}

pub(super) async fn start_export_execution(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(PartyExportJob, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "export.execution.start";
    let operation_digest = digest(&format!("{job_id}:{expected_version}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let job = read_export_job(db, &actor.tenant, job_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_EXPORT_JOB_NOT_FOUND".into()))?;
        if let Some(subject) = job.specification().scope().privacy_subject() {
            let current = privacy_export_scope(
                db,
                actor,
                subject.case_id().as_str(),
                subject.case_version(),
                None,
            )
            .await?;
            match current {
                Ok(scope) if &scope == job.specification().scope() => {}
                Ok(_) => return Ok(Err(conflict("PRIVACY_EXPORT_SUBJECT_CHANGED"))),
                Err(failure) => return Ok(Err(failure)),
            }
        }
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(record) = export_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_EXPORT_JOB_NOT_FOUND")));
    };
    let mut job = decode_export_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_EXPORT_JOB_VERSION_CONFLICT")));
    }
    if let Some(subject) = job.specification().scope().privacy_subject() {
        let current = privacy_export_scope(
            db,
            actor,
            subject.case_id().as_str(),
            subject.case_version(),
            None,
        )
        .await?;
        match current {
            Ok(scope) if &scope == job.specification().scope() => {}
            Ok(_) => return Ok(Err(conflict("PRIVACY_EXPORT_SUBJECT_CHANGED"))),
            Err(failure) => return Ok(Err(failure)),
        }
    }
    if export_privacy_stale(db, &actor.tenant, job_id).await? {
        return Ok(Err(precondition("CUSTOMER_DATA_EXPORT_PRIVACY_STALE")));
    }
    if ordinary_export_restricted(db, &actor.tenant, job_id).await? {
        return Ok(Err(precondition("PRIVACY_PROCESSING_RESTRICTED")));
    }
    let mut statements = Vec::new();
    let mut expected_db_version = expected_version;
    let mut selection_items = Vec::<PartyExportSelectionItem>::new();
    let mut new_chunks = Vec::<Vec<u8>>::new();
    let mut new_outcomes = Vec::<PartyExportExecutionOutcome>::new();
    if job.status() == PartyExportJobStatus::Created {
        job.start_or_resume(
            expected_db_version,
            now_nanos().max(job.updated_at_unix_nanos() + 1),
        )
        .map_err(sdk_error)?;
        let selecting_state = job.clone();
        let selecting_version = expected_db_version;
        expected_db_version = job.version();
        statements.push(
            insert_export_job_state(
                db,
                &actor.tenant,
                job_id,
                selecting_version,
                &selecting_state,
                request_id,
            )
            .await?,
        );
        let kind_filter = job
            .specification()
            .scope()
            .kind_filter()
            .map(|kind| match kind {
                PartyExportKindFilter::Person => DomainPartyKind::Person,
                PartyExportKindFilter::Organization => DomainPartyKind::Organization,
            });
        let maximum_resources = usize::try_from(job.specification().scope().maximum_resources())
            .map_err(|_| {
                worker::Error::RustError("CUSTOMER_DATA_EXPORT_SELECTION_LIMIT_INVALID".into())
            })?
            .min(MAX_EXPORT_SELECTION);
        let rows = if let Some(subject) = job.specification().scope().privacy_subject() {
            let Some(party) =
                parties::stored(db, &actor.tenant, subject.party_id().as_str()).await?
            else {
                return Ok(Err(missing("PRIVACY_EXPORT_SUBJECT_NOT_FOUND")));
            };
            if party.kind() != DomainPartyKind::Person {
                return Ok(Err(precondition("PRIVACY_EXPORT_SUBJECT_INVALID")));
            }
            vec![party]
        } else {
            parties::list_page_typed(
                db,
                &actor.tenant,
                "",
                maximum_resources + 1,
                kind_filter,
                super::name_search::NameSearch::default(),
            )
            .await?
            .0
        };
        if rows.len() > maximum_resources {
            return Ok(Err(precondition(
                "CUSTOMER_DATA_EXPORT_SCOPE_LIMIT_EXCEEDED",
            )));
        }
        if job.specification().scope().privacy_subject().is_none() {
            let party_ids = rows
                .iter()
                .map(|party| party.party_id().as_str())
                .collect::<Vec<_>>();
            let ids = serde_json::to_string(&party_ids)
                .map_err(|error| worker::Error::RustError(error.to_string()))?;
            if bind(
                db,
                "SELECT 1 AS present FROM crm_privacy_communication_restrictions
                 WHERE tenant=? AND status='active'
                 AND json_extract(state,'$.scope')='processing_and_communication'
                 AND party_id IN (SELECT value FROM json_each(?)) LIMIT 1",
                &[JsValue::from_str(&actor.tenant), JsValue::from_str(&ids)],
            )?
            .first::<ExistingRow>(None)
            .await?
            .is_some()
            {
                return Ok(Err(precondition("PRIVACY_PROCESSING_RESTRICTED")));
            }
        }
        let mut selection = Vec::new();
        let mut projected_export_bytes = export_header(&job)?.len();
        let mut occurred = now_nanos().max(job.updated_at_unix_nanos() + 1);
        for party in rows {
            let projected_row =
                canonical_party_export_csv_record(&export_row_cells(&job, &party, party.version()))
                    .map_err(sdk_error)?;
            if projected_row.len() > MAX_SOURCE_CHUNK_BYTES {
                return Ok(Err(precondition("CUSTOMER_DATA_EXPORT_ROW_TOO_LARGE")));
            }
            projected_export_bytes = projected_export_bytes.saturating_add(projected_row.len());
            if projected_export_bytes > MAX_EXPORT_ARTIFACT_BYTES {
                return Ok(Err(precondition(
                    "CUSTOMER_DATA_EXPORT_ARTIFACT_SIZE_LIMIT",
                )));
            }
            let position = u32::try_from(selection.len() + 1).map_err(|_| {
                worker::Error::RustError("CUSTOMER_DATA_EXPORT_SELECTION_LIMIT_INVALID".into())
            })?;
            let item = PartyExportSelectionItem::create(
                job.job_id().clone(),
                position,
                SelectedPartyId::try_new(party.party_id().as_str().to_owned())
                    .map_err(sdk_error)?,
                party.version(),
                occurred,
            )
            .map_err(sdk_error)?;
            selection.push(item);
            occurred = occurred.saturating_add(1);
        }
        // Preflight every row and the header before adding selection or chunk writes.
        for item in &selection {
            let state =
                String::from_utf8(encode_export_selection_item_state(item).map_err(sdk_error)?)
                    .map_err(|e| worker::Error::RustError(e.to_string()))?;
            statements.push(bind(db,
                "INSERT INTO crm_customer_data_export_selection(tenant,job_id,manifest_position,party_id,party_resource_version,state) VALUES(?,?,?,?,?,?)",
                &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_f64(item.manifest_position() as f64),
                  JsValue::from_str(item.party_id().as_str()),JsValue::from_f64(item.party_resource_version() as f64),JsValue::from_str(&state)])?);
        }
        let manifest =
            party_export_selection_manifest_sha256(job.job_id(), &selection).map_err(sdk_error)?;
        let summary = PartyExportSelectionSummary::try_new(
            manifest,
            selection.len() as u32,
            job.specification().scope().maximum_resources(),
        )
        .map_err(sdk_error)?;
        selection_items = selection;
        job.complete_selection(job.version(), summary, occurred)
            .map_err(sdk_error)?;
        let ready_state = job.clone();
        let ready_old = expected_db_version;
        expected_db_version = job.version();
        statements.push(
            insert_export_job_state(
                db,
                &actor.tenant,
                job_id,
                ready_old,
                &ready_state,
                request_id,
            )
            .await?,
        );
        job.start_or_resume(job.version(), occurred.saturating_add(1))
            .map_err(sdk_error)?;
        let executing_state = job.clone();
        let executing_old = expected_db_version;
        expected_db_version = job.version();
        statements.push(
            insert_export_job_state(
                db,
                &actor.tenant,
                job_id,
                executing_old,
                &executing_state,
                request_id,
            )
            .await?,
        );
        let header = export_header(&job)?;
        let header_sha = hex(Sha256::digest(&header));
        new_chunks.push(header.clone());
        statements.push(bind(db,
            "INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,0,?,?,?)",
            &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_str(&header_sha),
              JsValue::from_str(&hex(&header)),JsValue::from_f64(header.len() as f64)])?);
    } else if job.status() == PartyExportJobStatus::Executing {
        // A previous bounded invocation committed its checkpoint. Continue from the durable prefix.
    } else if job.status() == PartyExportJobStatus::FailedRetryable {
        let old = job.version();
        job.start_or_resume(old, now_nanos().max(job.updated_at_unix_nanos() + 1))
            .map_err(sdk_error)?;
        statements.push(
            insert_export_job_state(
                db,
                &actor.tenant,
                job_id,
                expected_db_version,
                &job,
                request_id,
            )
            .await?,
        );
        expected_db_version = job.version();
    } else {
        return Ok(Err(precondition("CUSTOMER_DATA_EXPORT_JOB_NOT_EXECUTABLE")));
    }
    let selection_count = job
        .selection()
        .map_or(0, PartyExportSelectionSummary::selected_resources);
    let next_position = job.checkpoint_manifest_position().saturating_add(1);
    if selection_items.is_empty() && selection_count > 0 {
        selection_items = export_selection_items(db, &actor.tenant, job_id).await?;
    }
    let existing_chunks = export_chunks(db, &actor.tenant, job_id).await?;
    let mut staged_export_bytes = existing_chunks
        .iter()
        .map(|chunk| chunk.size_bytes as usize)
        .sum::<usize>()
        .saturating_add(new_chunks.iter().map(Vec::len).sum::<usize>());
    if next_position <= selection_count {
        let mut occurred = now_nanos().max(job.updated_at_unix_nanos() + 1);
        let mut next_chunk_index =
            u32::try_from(existing_chunks.iter().filter(|c| c.chunk_index > 0).count() + 1)
                .map_err(|_| {
                    worker::Error::RustError("CUSTOMER_DATA_EXPORT_CHUNK_INDEX_INVALID".into())
                })?;
        for item in selection_items
            .iter()
            .filter(|item| item.manifest_position() >= next_position)
            .take(20)
        {
            let outcome = if let Some((party, current_version)) =
                parties::stored_versioned(db, &actor.tenant, item.party_id().as_str()).await?
            {
                if current_version != item.party_resource_version() {
                    PartyExportExecutionOutcome::excluded(
                        job.job_id().clone(),
                        item.manifest_position(),
                        PartyExportExclusionReason::VersionChanged,
                        occurred,
                    )
                    .map_err(sdk_error)?
                } else {
                    let cells = export_row_cells(&job, &party, current_version);
                    let row_bytes = canonical_party_export_csv_record(&cells).map_err(sdk_error)?;
                    if row_bytes.len() > MAX_SOURCE_CHUNK_BYTES {
                        return Ok(Err(precondition("CUSTOMER_DATA_EXPORT_ROW_TOO_LARGE")));
                    }
                    if staged_export_bytes.saturating_add(row_bytes.len())
                        > MAX_EXPORT_ARTIFACT_BYTES
                    {
                        return Ok(Err(precondition(
                            "CUSTOMER_DATA_EXPORT_ARTIFACT_SIZE_LIMIT",
                        )));
                    }
                    staged_export_bytes = staged_export_bytes.saturating_add(row_bytes.len());
                    let row_utf8 = String::from_utf8(row_bytes.clone()).map_err(|_| {
                        worker::Error::RustError("CUSTOMER_DATA_EXPORT_ROW_UTF8_INVALID".into())
                    })?;
                    let stage = PartyExportExecutionStage::emitted(
                        job.job_id().clone(),
                        item.manifest_position(),
                        row_utf8,
                        0,
                        occurred,
                    )
                    .map_err(sdk_error)?;
                    let (row_sha, stage_bytes) = match stage.kind() {
                        PartyExportExecutionStageKind::Emitted { row_sha256, .. } => (
                            row_sha256.clone(),
                            encode_export_execution_stage_state(&stage).map_err(sdk_error)?,
                        ),
                        PartyExportExecutionStageKind::Excluded(_) => unreachable!(),
                    };
                    let stage_state = String::from_utf8(stage_bytes)
                        .map_err(|e| worker::Error::RustError(e.to_string()))?;
                    statements.push(bind(db,
                        "INSERT INTO crm_customer_data_export_stages(tenant,job_id,manifest_position,state,row_sha256) VALUES(?,?,?,?,?)",
                        &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_f64(item.manifest_position() as f64),
                          JsValue::from_str(&stage_state),JsValue::from_str(&row_sha)])?);
                    let chunk_sha = hex(Sha256::digest(&row_bytes));
                    let chunk_index = next_chunk_index;
                    let row_size_bytes = row_bytes.len() as u64;
                    statements.push(bind(db,
                        "INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
                        &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_f64(chunk_index as f64),
                          JsValue::from_str(&chunk_sha),JsValue::from_str(&hex(&row_bytes)),JsValue::from_f64(row_size_bytes as f64)])?);
                    next_chunk_index = next_chunk_index.saturating_add(1);
                    new_chunks.push(row_bytes);
                    PartyExportExecutionOutcome::emitted(
                        job.job_id().clone(),
                        item.manifest_position(),
                        chunk_index,
                        chunk_sha,
                        row_size_bytes,
                        0,
                        occurred,
                    )
                    .map_err(sdk_error)?
                }
            } else {
                PartyExportExecutionOutcome::excluded(
                    job.job_id().clone(),
                    item.manifest_position(),
                    PartyExportExclusionReason::Unavailable,
                    occurred,
                )
                .map_err(sdk_error)?
            };
            new_outcomes.push(outcome.clone());
            let outcome_bytes =
                encode_export_execution_outcome_state(&outcome).map_err(sdk_error)?;
            let outcome_state = String::from_utf8(outcome_bytes)
                .map_err(|e| worker::Error::RustError(e.to_string()))?;
            statements.push(bind(db,
                "INSERT INTO crm_customer_data_export_outcomes(tenant,job_id,manifest_position,state) VALUES(?,?,?,?)",
                &[JsValue::from_str(&actor.tenant),JsValue::from_str(job_id),JsValue::from_f64(item.manifest_position() as f64),
                  JsValue::from_str(&outcome_state)])?);
            let old_version = job.version();
            job.advance_checkpoint(
                old_version,
                item.manifest_position(),
                occurred.saturating_add(1),
            )
            .map_err(sdk_error)?;
            statements.push(
                insert_export_job_state(db, &actor.tenant, job_id, old_version, &job, request_id)
                    .await?,
            );
            expected_db_version = job.version();
            occurred = occurred.saturating_add(3);
        }
    }
    if job.checkpoint_manifest_position() == selection_count
        && job.status() == PartyExportJobStatus::Executing
    {
        let mut outcomes = export_outcomes(db, &actor.tenant, job_id).await?;
        outcomes.extend(new_outcomes);
        let reconciliation =
            reconcile_durable_party_export_outcomes(job.job_id(), selection_count, &outcomes)
                .map_err(sdk_error)?;
        let mut all_bytes = Vec::new();
        for chunk in &existing_chunks {
            let bytes = unhex(&chunk.chunk_hex)?;
            if bytes.len() != chunk.size_bytes as usize
                || hex(Sha256::digest(&bytes)) != chunk.chunk_sha256
            {
                return Err(worker::Error::RustError(
                    "CUSTOMER_DATA_EXPORT_CHUNK_INTEGRITY_FAILED".into(),
                ));
            }
            all_bytes.extend_from_slice(&bytes);
        }
        for bytes in &new_chunks {
            all_bytes.extend_from_slice(bytes);
        }
        if all_bytes.is_empty() || all_bytes.len() > MAX_EXPORT_ARTIFACT_BYTES {
            return Ok(Err(precondition(
                "CUSTOMER_DATA_EXPORT_ARTIFACT_SIZE_INVALID",
            )));
        }
        let artifact_id =
            PartyExportArtifactId::try_new(format!("cdo-export-artifact-{}", digest(job_id)))
                .map_err(sdk_error)?;
        let artifact = PartyExportArtifactEvidence::try_new(
            artifact_id,
            hex(Sha256::digest(&all_bytes)),
            all_bytes.len() as u64,
            job.specification().profile().retention_policy_id(),
        )
        .map_err(sdk_error)?;
        let old_version = job.version();
        job.complete(
            old_version,
            artifact,
            reconciliation,
            now_nanos().max(job.updated_at_unix_nanos() + 1),
        )
        .map_err(sdk_error)?;
        statements.push(
            insert_export_job_state(db, &actor.tenant, job_id, old_version, &job, request_id)
                .await?,
        );
        expected_db_version = job.version();
    }
    let result_state = serde_json::to_string(
        &json!({"job_id":job_id,"checkpoint":job.checkpoint_manifest_position()}),
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))?;
    statements.push(receipt_statement(
        db,
        &actor.tenant,
        key,
        operation,
        &operation_digest,
        &result_state,
        ReceiptAuditContext {
            request_id,
            actor_identity: &actor.identity,
        },
    )?);
    let count = statements.len();
    if !batch_ack(db.batch(statements).await, count) {
        if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
            let _ = match receipt_replay(&old, operation, &operation_digest) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            let current = read_export_job(db, &actor.tenant, job_id)
                .await?
                .ok_or_else(|| {
                    worker::Error::RustError("CUSTOMER_DATA_EXPORT_JOB_READBACK_FAILED".into())
                })?;
            return Ok(Ok((current, true, old.original_request_id)));
        }
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_EXPORT_EXECUTION_UNCONFIRMED".into(),
        ));
    }
    let _ = expected_db_version;
    Ok(Ok((job, false, request_id.to_owned())))
}
pub(super) async fn cancel_export_job(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<(PartyExportJob, bool, String), parties::MutationFailure>> {
    if !source_key(key) {
        return Ok(Err(invalid("IDEMPOTENCY_KEY_REQUIRED")));
    }
    let operation = "export.job.cancel";
    let operation_digest = digest(&format!("{job_id}:{expected_version}"));
    if let Some(old) = operation_receipt(db, &actor.tenant, key).await? {
        let _ = match receipt_replay(&old, operation, &operation_digest) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let job = read_export_job(db, &actor.tenant, job_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_EXPORT_JOB_NOT_FOUND".into()))?;
        return Ok(Ok((job, true, old.original_request_id)));
    }
    let Some(record) = export_job_record(db, &actor.tenant, job_id).await? else {
        return Ok(Err(missing("CUSTOMER_DATA_EXPORT_JOB_NOT_FOUND")));
    };
    let mut job = decode_export_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    if job.version() != expected_version {
        return Ok(Err(conflict("CUSTOMER_DATA_EXPORT_JOB_VERSION_CONFLICT")));
    }
    job.cancel(
        expected_version,
        now_nanos().max(job.updated_at_unix_nanos() + 1),
    )
    .map_err(sdk_error)?;
    let state = String::from_utf8(encode_export_job_state(&job).map_err(sdk_error)?)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let result = serde_json::to_string(&json!({"job_id":job_id}))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let statements = vec![
        bind(
            db,
            "UPDATE crm_customer_data_export_jobs SET state=?,status=?,version=?,request_id=?,updated_at=datetime('now') WHERE tenant=? AND id=? AND version=?",
            &[
                JsValue::from_str(&state),
                JsValue::from_str(export_job_status_text(job.status())),
                JsValue::from_f64(job.version() as f64),
                JsValue::from_str(request_id),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(job_id),
                JsValue::from_f64(expected_version as f64),
            ],
        )?,
        receipt_statement(
            db,
            &actor.tenant,
            key,
            operation,
            &operation_digest,
            &result,
            ReceiptAuditContext {
                request_id,
                actor_identity: &actor.identity,
            },
        )?,
    ];
    if !batch_ack(db.batch(statements).await, 2) {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_EXPORT_CANCEL_UNCONFIRMED".into(),
        ));
    }
    Ok(Ok((job, false, request_id.to_owned())))
}
pub(super) async fn list_export_jobs(
    db: &D1Database,
    tenant: &str,
    status: Option<&str>,
    privacy_case: Option<&str>,
    cursor: &str,
    page_size: u32,
) -> Result<Vec<PartyExportJob>> {
    let rows=bind(db,
      "SELECT state FROM crm_customer_data_export_jobs WHERE tenant=? AND (?='' OR status=?) AND (?='' OR json_extract(state,'$.specification.scope.privacy_subject.case_id')=?) AND id>? ORDER BY id LIMIT ?",
      &[JsValue::from_str(tenant),JsValue::from_str(status.unwrap_or("")),JsValue::from_str(status.unwrap_or("")),
        JsValue::from_str(privacy_case.unwrap_or("")),JsValue::from_str(privacy_case.unwrap_or("")),
        JsValue::from_str(cursor),JsValue::from_f64(page_size.clamp(1,100) as f64)])?
      .all().await?.results::<StateOnly>()?;
    rows.into_iter()
        .map(|r| decode_export_job_state(r.state.as_bytes()).map_err(sdk_error))
        .collect()
}
pub(super) async fn get_export_artifact_chunk(
    db: &D1Database,
    actor: &access::Actor,
    job_id: &str,
    chunk_index: u32,
) -> Result<Option<ExportChunkSnapshot>> {
    let tenant = actor.tenant.as_str();
    let Some(job) = read_export_job(db, tenant, job_id).await? else {
        return Ok(None);
    };
    if job.status() != PartyExportJobStatus::Completed {
        return Ok(None);
    }
    let Some(artifact) = job.artifact() else {
        return Ok(None);
    };
    // Artifact bytes must not outlive the authorization to disclose them.
    if let Some(subject) = job.specification().scope().privacy_subject() {
        let current = privacy_export_scope(
            db,
            actor,
            subject.case_id().as_str(),
            subject.case_version(),
            None,
        )
        .await?;
        if !matches!(current, Ok(scope) if &scope == job.specification().scope()) {
            return Ok(None);
        }
    }
    let Some(chunk)=bind(db,
      "SELECT k.chunk_index,k.chunk_sha256,k.chunk_hex,k.size_bytes
       FROM crm_customer_data_export_chunks k
       JOIN crm_customer_data_export_jobs j ON j.tenant=k.tenant AND j.id=k.job_id
       WHERE k.tenant=? AND k.job_id=? AND k.chunk_index=? AND j.status='completed'
       AND NOT EXISTS(SELECT 1 FROM crm_customer_data_restricted_export_jobs r
        WHERE r.tenant=j.tenant AND r.job_id=j.id)
       AND NOT EXISTS(SELECT 1 FROM crm_customer_data_stale_privacy_export_jobs v
        WHERE v.tenant=j.tenant AND v.job_id=j.id)
       AND (json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL OR EXISTS(
         SELECT 1 FROM crm_privacy_case_records c
         WHERE c.tenant=j.tenant
          AND c.id=json_extract(j.state,'$.specification.scope.privacy_subject.case_id')
          AND c.version=json_extract(j.state,'$.specification.scope.privacy_subject.case_version')
          AND json_extract(c.state,'$.kind') IN ('access','portability_export')
          AND json_extract(c.state,'$.subject_binding.canonical_party_id')=json_extract(j.state,'$.specification.scope.privacy_subject.party_id')
          AND (json_extract(c.state,'$.status.code')='subject_verified'
           OR (EXISTS(SELECT 1 FROM crm_privacy_approved_party_export_target v
            WHERE v.tenant=c.tenant AND v.case_id=c.id AND v.case_version=c.version)
            AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=c.tenant
             AND u.email=? AND u.active=1 AND u.role='admin')))
          AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records i WHERE i.tenant=c.tenant
            AND i.status='active' AND (i.source_party=json_extract(c.state,'$.subject_binding.canonical_party_id')
             OR i.survivor_party=json_extract(c.state,'$.subject_binding.canonical_party_id')))))",
      &[JsValue::from_str(tenant),JsValue::from_str(job_id),JsValue::from_f64(chunk_index as f64),JsValue::from_str(&actor.identity)])?
      .first::<ExportChunkRecord>(None).await? else{return Ok(None)};
    let bytes = unhex(&chunk.chunk_hex)?;
    if bytes.len() != chunk.size_bytes as usize || hex(Sha256::digest(&bytes)) != chunk.chunk_sha256
    {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_EXPORT_CHUNK_INTEGRITY_FAILED".into(),
        ));
    }
    let all = export_chunks(db, tenant, job_id).await?;
    let total = all
        .iter()
        .map(|item| u64::try_from(item.size_bytes).unwrap_or(0))
        .sum();
    Ok(Some(ExportChunkSnapshot {
        artifact_id: artifact.artifact_id().as_str().to_owned(),
        chunk_index,
        chunk_count: u32::try_from(all.len()).unwrap_or(0),
        chunk_sha256: chunk.chunk_sha256,
        chunk_bytes: bytes,
        content_sha256: artifact.content_sha256().to_owned(),
        total_size_bytes: total,
    }))
}

#[derive(Deserialize)]
struct ImportJobListRecord {
    artifact_id: String,
    source_id: String,
    state: String,
}
pub(super) async fn get_import_job_details(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<(ImportJob, String, String)>> {
    let Some(record)=bind(db,
      "SELECT artifact_id,source_id,state FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",
      &[JsValue::from_str(tenant),JsValue::from_str(id)])?
      .first::<ImportJobListRecord>(None).await? else{return Ok(None)};
    let job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
    Ok(Some((job, record.artifact_id, record.source_id)))
}
pub(super) async fn list_import_job_details(
    db: &D1Database,
    tenant: &str,
    status: Option<&str>,
    source_id: Option<&str>,
    mapping_version_id: Option<&str>,
    cursor: &str,
    page_size: u32,
) -> Result<Vec<(ImportJob, String, String)>> {
    let mut sql = String::from(
        "SELECT artifact_id,source_id,state FROM crm_customer_data_import_jobs WHERE tenant=?",
    );
    let mut values = vec![JsValue::from_str(tenant)];
    for (predicate, value) in [
        (" AND status=?", status),
        (" AND source_id=?", source_id),
        (
            " AND json_extract(state,'$.mapping_version_id')=?",
            mapping_version_id,
        ),
    ] {
        if let Some(value) = value {
            sql.push_str(predicate);
            values.push(JsValue::from_str(value));
        }
    }
    sql.push_str(" AND id>? ORDER BY id LIMIT ?");
    values.push(JsValue::from_str(cursor));
    values.push(JsValue::from_f64(f64::from(page_size.clamp(1, 100) + 1)));
    let rows = bind(db, &sql, &values)?
        .all()
        .await?
        .results::<ImportJobListRecord>()?;
    rows.into_iter()
        .map(|record| {
            let job = decode_import_job_state(record.state.as_bytes()).map_err(sdk_error)?;
            if source_id.is_some_and(|id| id != record.source_id)
                || mapping_version_id.is_some_and(|id| id != job.mapping_version_id().as_str())
                || job.source().source_system_id().as_str() != record.source_id
            {
                return Err(worker::Error::RustError(
                    "CUSTOMER_DATA_IMPORT_MAPPING_INDEX_MISMATCH".into(),
                ));
            }
            Ok((job, record.artifact_id, record.source_id))
        })
        .collect()
}
pub(super) async fn export_artifact_chunk_count(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<u32> {
    #[derive(Deserialize)]
    struct CountRow {
        count: i64,
    }
    let row = bind(
        db,
        "SELECT COUNT(*) AS count FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(job_id)],
    )?
    .first::<CountRow>(None)
    .await?;
    row.map(|value| u32::try_from(value.count).unwrap_or(0))
        .ok_or_else(|| worker::Error::RustError("CUSTOMER_DATA_EXPORT_CHUNK_COUNT_MISSING".into()))
}

#[derive(Deserialize)]
struct PrivacyImportRow {
    job_id: String,
    row_position: u32,
    row_id: String,
    version: i64,
    state: String,
    status: String,
    source_id: String,
    source_external_id_sha256: Option<String>,
    #[serde(default)]
    minimization_state: Option<String>,
}

#[derive(Deserialize)]
struct PrivacySelectionRow {
    job_id: String,
    manifest_position: u32,
    party_resource_version: i64,
    state: String,
    #[serde(flatten)]
    execution: PrivacyExportExecutionRow,
}

#[derive(Deserialize)]
struct PrivacyExportExecutionRow {
    outcome_state: Option<String>,
    stage_state: Option<String>,
    stage_sha256: Option<String>,
    chunk_index: Option<u32>,
    chunk_sha256: Option<String>,
    chunk_hex: Option<String>,
    size_bytes: Option<i64>,
    disposed_state: Option<String>,
}

#[derive(Deserialize)]
struct ExportRowDisposition {
    job_id: String,
    manifest_position: u32,
    stage_id: String,
    chunk_id: String,
    chunk_index: u32,
    chunk_sha256: String,
    size_bytes: u64,
}

#[derive(Deserialize)]
struct HeaderOnlyExportDisposition {
    job_id: String,
    manifest_position: u32,
    chunk_index: u32,
    outcome_id: String,
    artifact_id: String,
    artifact_sha256: String,
    artifact_size: u64,
    header_sha256: String,
    header_size: u64,
}

fn export_row_chunk_id(tenant: &str, item: &PartyExportSelectionItem, index: u32) -> String {
    format!(
        "export-row-chunk-{}",
        digest(
            &json!([
                "customer-data-export-row-chunk/v1",
                tenant,
                item.job_id().as_str(),
                item.manifest_position(),
                index,
            ])
            .to_string()
        )
    )
}

/// Exact per-subject export evidence. Mixed jobs and entire mixed artifacts
/// remain outside the scope; a row's stage, outcome and emitted chunk are
/// linked by the original immutable selection manifest.
fn privacy_export_execution_inventory(
    tenant: &str,
    item: &PartyExportSelectionItem,
    row: PrivacyExportExecutionRow,
) -> Result<Vec<crm_customer_privacy::ScopeResource>> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    let invalid =
        || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_EXPORT_EVIDENCE_INVALID".into());
    let Some(outcome_state) = row.outcome_state else {
        if row.stage_state.is_some()
            || row.stage_sha256.is_some()
            || row.chunk_index.is_some()
            || row.disposed_state.is_some()
        {
            return Err(invalid());
        }
        return Ok(Vec::new());
    };
    let outcome =
        decode_export_execution_outcome_state(outcome_state.as_bytes()).map_err(sdk_error)?;
    if outcome.job_id() != item.job_id() || outcome.manifest_position() != item.manifest_position()
    {
        return Err(invalid());
    }
    let reference = |kind, id: &str, version, evidence, retention| {
        ScopeResource::new(
            kind,
            RecordId::try_new(id).map_err(|_| invalid())?,
            version,
            DataClass::Personal,
            evidence,
            RetentionPolicyId::try_new(retention).map_err(|_| invalid())?,
        )
        .map_err(|_| invalid())
    };
    let mut resources = vec![reference(
        "crm.customer-data-operations.export-execution-outcome",
        outcome.outcome_id().as_str(),
        1,
        EvidenceClass::ImmutableRequiredEvidence,
        EXPORT_EXECUTION_OUTCOME_STATE_RETENTION_POLICY_ID,
    )?];
    match outcome.kind() {
        PartyExportExecutionOutcomeKind::Emitted {
            artifact_chunk_index,
            chunk_sha256,
            chunk_size_bytes,
        } => {
            if let Some(disposed) = row.disposed_state.as_deref() {
                let proof: ExportRowDisposition =
                    serde_json::from_str(disposed).map_err(|_| invalid())?;
                let expected_stage = PartyExportExecutionStageId::for_job_position(
                    item.job_id(),
                    item.manifest_position(),
                )
                .map_err(sdk_error)?;
                if proof.job_id != item.job_id().as_str()
                    || proof.manifest_position != item.manifest_position()
                    || proof.stage_id != expected_stage.as_str()
                    || proof.chunk_id != export_row_chunk_id(tenant, item, *artifact_chunk_index)
                    || proof.chunk_index != *artifact_chunk_index
                    || proof.chunk_sha256 != *chunk_sha256
                    || proof.size_bytes != *chunk_size_bytes
                    || row.stage_state.is_some()
                    || row.stage_sha256.is_some()
                    || row.chunk_index.is_some()
                    || row.chunk_sha256.is_some()
                    || row.chunk_hex.is_some()
                    || row.size_bytes.is_some()
                {
                    return Err(invalid());
                }
                resources.push(reference(
                    "crm.customer-data-operations.export-execution-stage",
                    &proof.stage_id,
                    2,
                    EvidenceClass::ImmutableRequiredEvidence,
                    EXPORT_EXECUTION_STAGE_STATE_RETENTION_POLICY_ID,
                )?);
                resources.push(reference(
                    "crm.customer-data-operations.export-row-chunk",
                    &proof.chunk_id,
                    2,
                    EvidenceClass::ImmutableRequiredEvidence,
                    EXPORT_EXECUTION_STAGE_STATE_RETENTION_POLICY_ID,
                )?);
                return Ok(resources);
            }
            let stage = decode_export_execution_stage_state(
                row.stage_state.as_deref().ok_or_else(invalid)?.as_bytes(),
            )
            .map_err(sdk_error)?;
            let PartyExportExecutionStageKind::Emitted {
                row_utf8,
                row_sha256,
                ..
            } = stage.kind()
            else {
                return Err(invalid());
            };
            let bytes = unhex(row.chunk_hex.as_deref().ok_or_else(invalid)?)?;
            if stage.job_id() != item.job_id()
                || stage.manifest_position() != item.manifest_position()
                || row.stage_sha256.as_deref() != Some(row_sha256.as_str())
                || row.chunk_index != Some(*artifact_chunk_index)
                || row.chunk_sha256.as_deref() != Some(chunk_sha256.as_str())
                || row.size_bytes.and_then(|size| u64::try_from(size).ok())
                    != Some(*chunk_size_bytes)
                || bytes.len() as u64 != *chunk_size_bytes
                || bytes.as_slice() != row_utf8.as_bytes()
                || row_sha256 != chunk_sha256
                || hex(Sha256::digest(&bytes)) != *chunk_sha256
            {
                return Err(invalid());
            }
            resources.push(reference(
                "crm.customer-data-operations.export-execution-stage",
                stage.stage_id().as_str(),
                1,
                EvidenceClass::RetainMinimizedEvidence,
                EXPORT_EXECUTION_STAGE_STATE_RETENTION_POLICY_ID,
            )?);
            // The opaque chunk reference is tied to the exact original
            // outcome, not a content hash that may leak personal data.
            let opaque = export_row_chunk_id(tenant, item, *artifact_chunk_index);
            resources.push(reference(
                "crm.customer-data-operations.export-row-chunk",
                &opaque,
                1,
                EvidenceClass::DestroyableSubjectData,
                EXPORT_EXECUTION_STAGE_STATE_RETENTION_POLICY_ID,
            )?);
        }
        PartyExportExecutionOutcomeKind::Excluded(_) => {
            if row.stage_state.is_some()
                || row.stage_sha256.is_some()
                || row.chunk_index.is_some()
                || row.chunk_sha256.is_some()
                || row.chunk_hex.is_some()
                || row.size_bytes.is_some()
            {
                return Err(invalid());
            }
            if let Some(disposed) = row.disposed_state.as_deref() {
                let proof: HeaderOnlyExportDisposition =
                    serde_json::from_str(disposed).map_err(|_| invalid())?;
                if proof.job_id != item.job_id().as_str()
                    || proof.manifest_position != item.manifest_position()
                    || proof.chunk_index != 0
                    || proof.outcome_id != outcome.outcome_id().as_str()
                    || proof.artifact_id.is_empty()
                    || proof.artifact_sha256 != proof.header_sha256
                    || proof.artifact_size != proof.header_size
                    || proof.header_size == 0
                {
                    return Err(invalid());
                }
            }
        }
    }
    Ok(resources)
}

// A shared job or artifact can be linked to a subject without granting
// access to that shared object. The reference has its own subject coordinate.
struct PrivacySourceInventory {
    resources: Vec<crm_customer_privacy::ScopeResource>,
    pages: u32,
    digest: [u8; 32],
    jobs: BTreeMap<String, u64>,
    artifacts: BTreeSet<String>,
    unresolved_source_data: bool,
}

fn privacy_shared_reference(
    tenant: &str,
    party_id: &str,
    kind: &str,
    identity: &str,
    version: u64,
    retention: &crm_module_sdk::RetentionPolicyId,
) -> Result<crm_customer_privacy::ScopeResource> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId};
    let invalid = || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_REFERENCE_INVALID".into());
    let opaque = format!(
        "data-evidence-{}",
        digest(
            &json!([
                "customer-data-subject-shared-reference/v1",
                tenant,
                party_id,
                kind,
                identity
            ])
            .to_string()
        )
    );
    ScopeResource::new(
        format!("crm.customer-data-operations.{kind}"),
        RecordId::try_new(opaque).map_err(|_| invalid())?,
        version,
        DataClass::Personal,
        EvidenceClass::ImmutableRequiredEvidence,
        retention.clone(),
    )
    .map_err(|_| invalid())
}

#[derive(Deserialize)]
struct PrivacyOperationReceipt {
    key: String,
    operation: String,
    digest: String,
    result_state: String,
    original_request_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrivacyReceiptTarget {
    artifact_id: Option<String>,
    job_id: Option<String>,
    next_row_position: Option<u32>,
    checkpoint: Option<u32>,
}

async fn privacy_shared_operation_receipts(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    source: &PrivacySourceInventory,
    exports: &BTreeSet<String>,
    retention: &crm_module_sdk::RetentionPolicyId,
) -> Result<(Vec<crm_customer_privacy::ScopeResource>, u32, [u8; 32])> {
    let invalid = || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_RECEIPT_INVALID".into());
    let mut resources = Vec::new();
    let mut pages = 0u32;
    let mut evidence = Sha256::new();
    evidence.update(b"customer-data-privacy-operation-receipts/v1");
    let mut after = String::new();
    let jobs =
        serde_json::to_string(&source.jobs.keys().collect::<Vec<_>>()).map_err(|_| invalid())?;
    let artifacts = serde_json::to_string(&source.artifacts).map_err(|_| invalid())?;
    let exports_json = serde_json::to_string(exports).map_err(|_| invalid())?;
    loop {
        let rows = bind(
            db,
            "SELECT key,operation,digest,result_state,original_request_id
             FROM crm_customer_data_operation_receipts
             WHERE tenant=? AND key>? AND (
                (operation IN ('source.artifact.create','source.chunk.append','source.artifact.finalize')
                 AND json_extract(result_state,'$.artifact_id') IN (SELECT value FROM json_each(?)))
                OR (operation LIKE 'import.%'
                 AND json_extract(result_state,'$.job_id') IN (SELECT value FROM json_each(?)))
                OR (operation LIKE 'export.%'
                 AND json_extract(result_state,'$.job_id') IN (SELECT value FROM json_each(?))))
             ORDER BY key LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(&after),
                JsValue::from_str(&artifacts),
                JsValue::from_str(&jobs),
                JsValue::from_str(&exports_json),
            ],
        )?
        .all()
        .await?
        .results::<PrivacyOperationReceipt>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let target: PrivacyReceiptTarget =
                serde_json::from_str(&row.result_state).map_err(|_| invalid())?;
            let valid = match row.operation.as_str() {
                "source.artifact.create" | "source.chunk.append" | "source.artifact.finalize" => {
                    target
                        .artifact_id
                        .as_ref()
                        .is_some_and(|id| source.artifacts.contains(id))
                        && target.job_id.is_none()
                        && target.next_row_position.is_none()
                        && target.checkpoint.is_none()
                }
                "import.job.create" | "import.validation.finalize" | "import.job.cancel" => {
                    target
                        .job_id
                        .as_ref()
                        .is_some_and(|id| source.jobs.contains_key(id))
                        && target.artifact_id.is_none()
                        && target.next_row_position.is_none()
                        && target.checkpoint.is_none()
                }
                "import.rows.validate" | "import.execution.start" => {
                    target
                        .job_id
                        .as_ref()
                        .is_some_and(|id| source.jobs.contains_key(id))
                        && target.artifact_id.is_none()
                        && match row.operation.as_str() {
                            "import.rows.validate" => {
                                target
                                    .next_row_position
                                    .is_some_and(|position| position > 0)
                                    && target.checkpoint.is_none()
                            }
                            _ => target.checkpoint.is_some() && target.next_row_position.is_none(),
                        }
                }
                "export.job.create" | "export.job.cancel" | "export.execution.start" => {
                    target
                        .job_id
                        .as_ref()
                        .is_some_and(|id| exports.contains(id))
                        && target.artifact_id.is_none()
                        && target.next_row_position.is_none()
                        && (target.checkpoint.is_some()
                            == (row.operation == "export.execution.start"))
                }
                _ => false,
            };
            if !valid
                || row.key <= after
                || row.original_request_id.is_empty()
                || ExternalPartyIdentifierDigest::try_from_sha256(&row.digest).is_err()
            {
                return Err(invalid());
            }
            resources.push(privacy_shared_reference(
                tenant,
                party_id,
                "operation-receipt-reference",
                &row.key,
                1,
                retention,
            )?);
            evidence.update(
                serde_json::to_vec(&(
                    &row.key,
                    &row.operation,
                    &row.digest,
                    &row.result_state,
                    &row.original_request_id,
                ))
                .map_err(|_| invalid())?,
            );
            after = row.key;
        }
        if terminal {
            break;
        }
    }
    Ok((resources, pages, evidence.finalize().into()))
}

/// Re-enter the original immutable CSV/parser/mapping boundary for every
/// tenant import job, even when no source identity is registered yet.
/// Includes rows before validation without assigning a Party from a name
/// or a proposed target.
/// Only opaque row references are returned; no shared source file is exposed.
async fn privacy_source_row_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    before: &PrivacyDataCensus,
) -> Result<PrivacySourceInventory> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    #[derive(Deserialize)]
    struct JobRow {
        id: String,
        artifact_id: String,
        source_id: String,
        state: String,
    }

    let invalid =
        || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_SOURCE_EVIDENCE_INVALID".into());
    let mut pages = 0u32;
    let mut unresolved_source_data = false;
    let mut observed_jobs = 0u64;
    let mut observed_versions = 0u64;
    let retention =
        RetentionPolicyId::try_new(IMPORT_ROW_STATE_RETENTION_POLICY_ID).map_err(|_| invalid())?;
    let mut resources = Vec::new();
    let mut evidence = Sha256::new();
    evidence.update(b"customer-data-privacy-source-rows/v5");
    let mut subject_jobs = BTreeMap::new();
    let mut subject_artifacts = BTreeSet::new();
    let mut known_content = BTreeSet::new();
    let mut subject_content = BTreeSet::new();
    let mut after_job = String::new();
    loop {
        let jobs = bind(
            db,
            "SELECT id,artifact_id,source_id,state FROM crm_customer_data_import_jobs
             WHERE tenant=? AND id>? ORDER BY id LIMIT 100",
            &[JsValue::from_str(tenant), JsValue::from_str(&after_job)],
        )?
        .all()
        .await?
        .results::<JobRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = jobs.len() < 100;
        for row in jobs {
            let job = decode_import_job_state(row.state.as_bytes()).map_err(sdk_error)?;
            if row.id <= after_job
                || job.job_id().as_str() != row.id
                || job.source().source_system_id().as_str() != row.source_id
                || job
                    .source()
                    .source_artifact_id()
                    .is_none_or(|id| id.as_str() != row.artifact_id)
            {
                return Err(invalid());
            }
            let version = u64::try_from(job.version()).map_err(|_| invalid())?;
            if version == 0 {
                return Err(invalid());
            }
            observed_jobs = observed_jobs.checked_add(1).ok_or_else(invalid)?;
            observed_versions = observed_versions.checked_add(version).ok_or_else(invalid)?;
            let bytes = source_bytes(db, tenant, &row.artifact_id, true).await?;
            let artifact = source_artifact(db, tenant, &row.artifact_id)
                .await?
                .ok_or_else(invalid)?;
            if artifact.expected_sha256_hex != job.source().content_sha256()
                || artifact.expected_size_bytes != bytes.len() as u64
            {
                return Err(invalid());
            }
            let content = (job.source().content_sha256().to_owned(), bytes.len() as u64);
            known_content.insert(content.clone());
            let parsed =
                parse_import_source(&bytes, job.source().parser_profile()).map_err(sdk_error)?;
            if parsed.row_count() != job.source().row_count() {
                return Err(invalid());
            }
            let before_rows = resources.len();
            let disposed = source_privacy::disposed_rows(db, tenant, &job).await?;
            // The mapping is pinned to the original immutable bytes. Every
            // row is either exactly attributed or explicitly unresolved.
            let mut candidates = Vec::new();
            let mut digests = BTreeSet::new();
            for source_row in parsed.rows() {
                if let Some(owner) = disposed.get(&source_row.row_position) {
                    if source_row
                        .columns
                        .values()
                        .any(|value| !value.trim().is_empty())
                    {
                        return Err(invalid());
                    }
                    if owner == party_id {
                        resources.push(
                            ScopeResource::new(
                                "crm.customer-data-operations.import-source-row",
                                RecordId::try_new(source_privacy::row_id(
                                    tenant,
                                    &row.id,
                                    source_row.row_position,
                                ))
                                .map_err(|_| invalid())?,
                                2,
                                DataClass::Personal,
                                EvidenceClass::ImmutableRequiredEvidence,
                                retention.clone(),
                            )
                            .map_err(|_| invalid())?,
                        );
                    }
                    continue;
                }
                let external = job
                    .mapping()
                    .source_external_id_column()
                    .and_then(|column| source_row.columns.get(column))
                    .and_then(|value| ExternalPartyIdentifierDigest::for_identifier(value).ok());
                let Some(external) = external else {
                    unresolved_source_data = true;
                    continue;
                };
                let digest = external.as_str().to_owned();
                digests.insert(digest.clone());
                candidates.push((source_row.row_position, digest));
            }
            let digests = digests.into_iter().collect::<Vec<_>>();
            let identities =
                parties::source_identities_for_privacy(db, tenant, &row.source_id, &digests)
                    .await?;
            for (position, digest_value) in candidates {
                match identities.get(&digest_value) {
                    None => {
                        unresolved_source_data = true;
                        continue;
                    }
                    Some(owner) if owner != party_id => continue,
                    Some(_) => {}
                }
                let opaque = source_privacy::row_id(tenant, &row.id, position);
                resources.push(
                    ScopeResource::new(
                        "crm.customer-data-operations.import-source-row",
                        RecordId::try_new(opaque).map_err(|_| invalid())?,
                        1,
                        DataClass::Personal,
                        EvidenceClass::RetainMinimizedEvidence,
                        retention.clone(),
                    )
                    .map_err(|_| invalid())?,
                );
            }
            if resources.len() != before_rows {
                if subject_jobs.insert(row.id.clone(), version).is_some() {
                    return Err(invalid());
                }
                subject_artifacts.insert(row.artifact_id.clone());
                subject_content.insert(content);
                evidence.update(
                    serde_json::to_vec(&(
                        &row.source_id,
                        &row.id,
                        job.source().content_sha256(),
                        job.mapping_version_id().as_str(),
                        version,
                    ))
                    .map_err(|_| invalid())?,
                );
            }
            after_job = row.id;
        }
        if terminal {
            break;
        }
    }
    if observed_jobs != before.jobs || observed_versions != before.job_versions {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_PRIVACY_SOURCE_INVENTORY_CHANGED".into(),
        ));
    }
    // An unbound upload is not automatically an unknown source: every
    // complete, byte-verified alias of an already observed original content
    // has exactly the same row attribution under the bound job mappings.
    // Incomplete or unknown content stays unresolved; the declared SHA alone
    // is never authority to classify its bytes.
    let mut observed_unbound = 0u64;
    let mut after_artifact = String::new();
    if before.unbound > 0 {
        loop {
            let aliases = bind(
                db,
                "SELECT a.id,a.expected_size_bytes,a.expected_sha256,a.received_size_bytes,a.next_chunk_index,a.finalized
                 FROM crm_customer_data_source_artifacts a
                 WHERE a.tenant=? AND a.id>? AND NOT EXISTS(
                  SELECT 1 FROM crm_customer_data_import_jobs j WHERE j.tenant=a.tenant AND j.artifact_id=a.id)
                 ORDER BY a.id LIMIT 100",
                &[JsValue::from_str(tenant), JsValue::from_str(&after_artifact)],
            )?
            .all()
            .await?
            .results::<SourceArtifactRow>()?;
            pages = pages.checked_add(1).ok_or_else(invalid)?;
            let terminal = aliases.len() < 100;
            for row in aliases {
                let alias = artifact_snapshot(row)?;
                if alias.id <= after_artifact {
                    return Err(invalid());
                }
                after_artifact = alias.id.clone();
                observed_unbound = observed_unbound.checked_add(1).ok_or_else(invalid)?;
                let content = (alias.expected_sha256_hex.clone(), alias.expected_size_bytes);
                if alias.received_size_bytes != alias.expected_size_bytes
                    || alias.next_chunk_index <= 1
                    || !known_content.contains(&content)
                {
                    unresolved_source_data = true;
                    continue;
                }
                let bytes = source_bytes(db, tenant, &alias.id, false).await?;
                let current = source_privacy::current_digest(db, tenant, &alias).await?;
                if bytes.len() as u64 != alias.expected_size_bytes
                    || hex(Sha256::digest(&bytes))
                        != current.as_deref().unwrap_or(&alias.expected_sha256_hex)
                {
                    unresolved_source_data = true;
                    continue;
                }
                if subject_content.contains(&content) {
                    subject_artifacts.insert(alias.id.clone());
                    evidence.update(
                        serde_json::to_vec(&(
                            "verified-content-alias/v1",
                            &alias.id,
                            &content,
                            alias.finalized,
                            alias.next_chunk_index,
                        ))
                        .map_err(|_| invalid())?,
                    );
                }
            }
            if terminal {
                break;
            }
        }
    }
    if observed_unbound != before.unbound {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_PRIVACY_SOURCE_INVENTORY_CHANGED".into(),
        ));
    }
    evidence.update([u8::from(unresolved_source_data)]);
    Ok(PrivacySourceInventory {
        resources,
        pages,
        digest: evidence.finalize().into(),
        jobs: subject_jobs,
        artifacts: subject_artifacts,
        unresolved_source_data,
    })
}

// Independent roots, not joined projection counts. All versioned owner
// records advance monotonically; immutable evidence only grows. Do not
// expose other subjects' counts in the scope or its public digest.
#[derive(Debug, Deserialize, PartialEq, Eq)]
struct PrivacyDataCensus {
    jobs: u64,
    job_versions: u64,
    unbound: u64,
    artifacts: u64,
    finalized_artifacts: u64,
    artifact_chunks: u64,
    source_dispositions: u64,
    bindings: u64,
    binding_versions: u64,
    import_rows: u64,
    import_row_versions: u64,
    export_jobs: u64,
    export_job_versions: u64,
    selections: u64,
    stages: u64,
    outcomes: u64,
    export_chunks: u64,
    export_row_dispositions: u64,
    receipts: u64,
    inbound: u64,
    outbound: u64,
    sync_receipts: u64,
    publications: u64,
    privacy_exports: u64,
    privacy_export_erasures: u64,
}

async fn privacy_data_census(db: &D1Database, tenant: &str) -> Result<PrivacyDataCensus> {
    bind(
        db,
        "SELECT
         (SELECT COUNT(*) FROM crm_customer_data_import_jobs WHERE tenant=?1) AS jobs,
         (SELECT COALESCE(SUM(version),0) FROM crm_customer_data_import_jobs WHERE tenant=?1) AS job_versions,
         (SELECT COUNT(*) FROM crm_customer_data_source_artifacts a
           WHERE a.tenant=?1 AND NOT EXISTS(SELECT 1 FROM crm_customer_data_import_jobs j
             WHERE j.tenant=a.tenant AND j.artifact_id=a.id)) AS unbound,
         (SELECT COUNT(*) FROM crm_customer_data_source_artifacts WHERE tenant=?1) AS artifacts,
         (SELECT COUNT(*) FROM crm_customer_data_source_artifacts WHERE tenant=?1 AND finalized=1) AS finalized_artifacts,
         (SELECT COUNT(*) FROM crm_customer_data_source_chunks WHERE tenant=?1) AS artifact_chunks,
         (SELECT COUNT(*) FROM crm_privacy_source_dispositions WHERE tenant=?1) AS source_dispositions,
         (SELECT COUNT(*) FROM crm_party_source_identities WHERE tenant=?1) AS bindings,
         (SELECT COALESCE(SUM(party_version),0) FROM crm_party_source_identities WHERE tenant=?1) AS binding_versions,
         (SELECT COUNT(*) FROM crm_customer_data_import_rows WHERE tenant=?1) AS import_rows,
         (SELECT COALESCE(SUM(version),0) FROM crm_customer_data_import_rows WHERE tenant=?1) AS import_row_versions,
         (SELECT COUNT(*) FROM crm_customer_data_export_jobs WHERE tenant=?1) AS export_jobs,
         (SELECT COALESCE(SUM(version),0) FROM crm_customer_data_export_jobs WHERE tenant=?1) AS export_job_versions,
         (SELECT COUNT(*) FROM crm_customer_data_export_selection WHERE tenant=?1) AS selections,
         (SELECT COUNT(*) FROM crm_customer_data_export_stages WHERE tenant=?1) AS stages,
         (SELECT COUNT(*) FROM crm_customer_data_export_outcomes WHERE tenant=?1) AS outcomes,
         (SELECT COUNT(*) FROM crm_customer_data_export_chunks WHERE tenant=?1) AS export_chunks,
         (SELECT COUNT(*) FROM crm_privacy_export_row_dispositions WHERE tenant=?1) AS export_row_dispositions,
         (SELECT COUNT(*) FROM crm_customer_data_operation_receipts WHERE tenant=?1) AS receipts,
         (SELECT COUNT(*) FROM crm_customer_data_sync_inbound WHERE tenant=?1) AS inbound,
         (SELECT COUNT(*) FROM crm_customer_data_sync_outbound WHERE tenant=?1) AS outbound,
         (SELECT COUNT(*) FROM crm_customer_data_sync_receipts WHERE tenant=?1) AS sync_receipts,
         (SELECT COUNT(*) FROM crm_customer_data_sync_receipts WHERE tenant=?1 AND json_extract(state,'$.kind')='outbound_publication_v1') AS publications,
         (SELECT COUNT(*) FROM crm_customer_data_privacy_exports WHERE tenant=?1) AS privacy_exports,
         (SELECT COUNT(*) FROM crm_customer_data_privacy_exports WHERE tenant=?1 AND payload IS NULL) AS privacy_export_erasures",
        &[JsValue::from_str(tenant)],
    )?
    .first::<PrivacyDataCensus>(None)
    .await?
    .ok_or_else(|| {
        worker::Error::RustError("CUSTOMER_DATA_PRIVACY_CENSUS_INVALID".into())
    })
}

/// Reference-only inventory of original Customer Data owner records.
/// Shared objects have opaque subject references rather than raw IDs.
/// Unbound uploads or unresolved source rows prevent a complete proof.
/// Scope completeness is not authority to disclose or destroy shared bytes.
/// Remove the prepared name from a terminal original-owner row. Shared source
/// files are independent manifest items, never silently reported as erased.
pub(super) async fn prepare_privacy_import_minimization(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    at: i64,
) -> Result<Option<serde_json::Value>> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid = || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_IMPORT_INVALID".into());
    let id = attempt.resource_id().as_str();
    if attempt.tenant_id().as_str() != tenant
        || attempt.owner_module_id().as_str() != MODULE_ID
        || attempt.resource_type() != "crm.customer-data-operations.import-row"
        || attempt.action_code() != "anonymize"
    {
        return Err(invalid());
    }
    let row = bind(
        db,
        "SELECT r.job_id,r.row_position,r.row_id,r.version,r.state,r.status,j.source_id,
          r.source_external_id_sha256
         FROM crm_customer_data_import_rows r
         JOIN crm_customer_data_import_jobs j ON j.tenant=r.tenant AND j.id=r.job_id
         WHERE r.tenant=? AND r.row_id=? AND (
           (r.status='succeeded' AND json_extract(r.state,'$.target_party_id')=?)
           OR (r.status IN ('valid','failed_retryable') AND j.status='cancelled'
             AND json_extract(r.state,'$.prepared_party.party_id')=?
             AND EXISTS(SELECT 1 FROM crm_party_source_identities b
              WHERE b.tenant=r.tenant AND b.source_id=j.source_id
               AND b.external_id_sha256=r.source_external_id_sha256
               AND b.party_id=json_extract(r.state,'$.prepared_party.party_id'))))
          AND NOT EXISTS(SELECT 1 FROM crm_privacy_import_row_minimizations m
           WHERE m.tenant=r.tenant AND m.job_id=r.job_id AND m.row_id=r.row_id)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_str(party_id),
            JsValue::from_str(party_id),
        ],
    )?
    .first::<PrivacyImportRow>(None)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let value = decode_import_row_state(row.state.as_bytes()).map_err(sdk_error)?;
    let mut snapshot = value.snapshot();
    let prepared = snapshot.prepared_party.as_ref().ok_or_else(invalid)?;
    if value.job_id().as_str() != row.job_id
        || value.row_id().as_str() != id
        || value.row_position() != row.row_position
        || value.version() != row.version
        || u64::try_from(row.version).ok() != Some(attempt.resource_version())
        || import_row_status_text(value.status()) != row.status
        || prepared.party_id().as_str() != party_id
    {
        return Err(invalid());
    }
    snapshot.prepared_party = Some(
        PreparedPartyRow::try_new(
            prepared.party_id().clone(),
            prepared.kind(),
            "privacy_minimized",
        )
        .map_err(sdk_error)?,
    );
    snapshot.version = row.version.checked_add(1).ok_or_else(invalid)?;
    let minimized = ImportRow::rehydrate(snapshot).map_err(sdk_error)?;
    let state = String::from_utf8(encode_import_row_state(&minimized).map_err(sdk_error)?)
        .map_err(|_| invalid())?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(sdk_error)?;
    let attempt_state =
        String::from_utf8(encode_owner_action_attempt_state(attempt).map_err(sdk_error)?)
            .map_err(|_| invalid())?;
    let outcome_state =
        String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(sdk_error)?)
            .map_err(|_| invalid())?;
    Ok(Some(json!({
        "job_id": row.job_id,
        "row_id": id,
        "source_version": row.version,
        "result_version": minimized.version(),
        "original_sha256": hex(Sha256::digest(row.state.as_bytes())),
        "state": state,
        "attempt_state": attempt_state,
        "outcome_state": outcome_state
    })))
}

/// Prepare completed export rows with both approved owner actions, and
/// require separate artifact approval for subject-bound exports. The completion transaction verifies the exact live row again and
/// destroys the two payload copies together; the original outcome stays intact.
pub(super) async fn prepare_privacy_export_row_dispositions(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    retention: &crm_customer_privacy::PrivacyRetentionDecisionSet,
    at: i64,
) -> Result<(Vec<serde_json::Value>, BTreeSet<u32>)> {
    use crm_customer_privacy::{
        PlannedPrivacyAction, PrivacyOwnerActionAttempt, PrivacyOwnerActionOutcome,
        PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid =
        || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_EXPORT_EVIDENCE_INVALID".into());
    let mut states = Vec::new();
    let mut settled = BTreeSet::new();
    let mut after = String::new();
    loop {
        let rows = bind(
            db,
            "SELECT s.job_id,s.manifest_position,s.party_resource_version,s.state,
              o.state AS outcome_state,e.state AS stage_state,e.row_sha256 AS stage_sha256,
              c.chunk_index,c.chunk_sha256,c.chunk_hex,c.size_bytes,NULL AS disposed_state
             FROM crm_customer_data_export_selection s
             JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
             JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position
             JOIN crm_customer_data_export_stages e ON e.tenant=s.tenant AND e.job_id=s.job_id AND e.manifest_position=s.manifest_position
             JOIN crm_customer_data_export_chunks c ON c.tenant=o.tenant AND c.job_id=o.job_id
              AND c.chunk_index=json_extract(o.state,'$.artifact_chunk_index')
             WHERE s.tenant=? AND s.party_id=? AND s.job_id>? AND j.status='completed'
              AND (json_extract(j.state,'$.specification.scope.privacy_subject') IS NULL
               OR json_extract(j.state,'$.specification.scope.privacy_subject.party_id')=s.party_id)
             ORDER BY s.job_id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<PrivacySelectionRow>()?;
        let terminal = rows.len() < 100;
        for row in rows {
            let item =
                decode_export_selection_item_state(row.state.as_bytes()).map_err(sdk_error)?;
            if item.job_id().as_str() != row.job_id
                || item.party_id().as_str() != party_id
                || item.manifest_position() != row.manifest_position
                || item.party_resource_version() != row.party_resource_version
                || row.job_id <= after
            {
                return Err(invalid());
            }
            after = row.job_id.clone();
            let index = row.execution.chunk_index.ok_or_else(invalid)?;
            let chunk_id = export_row_chunk_id(tenant, &item, index);
            let stage_id = PartyExportExecutionStageId::for_job_position(
                item.job_id(),
                item.manifest_position(),
            )
            .map_err(sdk_error)?;
            let find = |kind: &str, id: &str, action| {
                retention.items().iter().find(|entry| {
                    entry.owner_module_id().as_str() == MODULE_ID
                        && entry.resource_type() == kind
                        && entry.resource_id().as_str() == id
                        && entry.resource_version() == 1
                        && entry.final_action() == action
                        && entry.legal_hold().is_none()
                })
            };
            let Some(stage) = find(
                "crm.customer-data-operations.export-execution-stage",
                stage_id.as_str(),
                PlannedPrivacyAction::Anonymize,
            ) else {
                continue;
            };
            let Some(chunk) = find(
                "crm.customer-data-operations.export-row-chunk",
                &chunk_id,
                PlannedPrivacyAction::Delete,
            ) else {
                continue;
            };
            let chunk_sha256 = row.execution.chunk_sha256.clone().ok_or_else(invalid)?;
            let size_bytes = row.execution.size_bytes.ok_or_else(invalid)?;
            // Decode and compare the actual original bytes, not just IDs.
            privacy_export_execution_inventory(tenant, &item, row.execution)?;
            let job = read_export_job(db, tenant, &row.job_id)
                .await?
                .ok_or_else(invalid)?;
            let mut entries = vec![stage, chunk];
            let mut artifact_id = None;
            let mut artifact_sha256 = None;
            let mut artifact_size = None;
            let mut header_sha256 = None;
            let mut header_size = None;
            if let Some(subject) = job.specification().scope().privacy_subject() {
                if subject.party_id().as_str() != party_id || index != 1 {
                    return Err(invalid());
                }
                let artifact = job.artifact().ok_or_else(invalid)?;
                let Some(artifact_action) = find(
                    "crm.customer-data-operations.subject-export-artifact",
                    artifact.artifact_id().as_str(),
                    PlannedPrivacyAction::Delete,
                ) else {
                    continue;
                };
                let items = export_selection_items(db, tenant, &row.job_id).await?;
                let chunks = export_chunks(db, tenant, &row.job_id).await?;
                if items.len() != 1
                    || items[0] != item
                    || chunks.len() != 2
                    || chunks[0].chunk_index != 0
                    || chunks[1].chunk_index != i64::from(index)
                {
                    return Err(invalid());
                }
                let header = unhex(&chunks[0].chunk_hex)?;
                let payload = unhex(&chunks[1].chunk_hex)?;
                if header != export_header(&job)?
                    || hex(Sha256::digest(&header)) != chunks[0].chunk_sha256
                    || header.len() != chunks[0].size_bytes as usize
                    || hex(Sha256::digest(&payload)) != chunk_sha256
                    || payload.len() != size_bytes as usize
                {
                    return Err(invalid());
                }
                let mut bytes = header;
                bytes.extend_from_slice(&payload);
                if bytes.len() as u64 != artifact.size_bytes()
                    || hex(Sha256::digest(&bytes)) != artifact.content_sha256()
                {
                    return Err(invalid());
                }
                artifact_id = Some(artifact.artifact_id().as_str().to_owned());
                artifact_sha256 = Some(artifact.content_sha256().to_owned());
                artifact_size = Some(artifact.size_bytes());
                header_sha256 = Some(chunks[0].chunk_sha256.clone());
                header_size = Some(chunks[0].size_bytes);
                entries.push(artifact_action);
            }
            let mut effects = Vec::new();
            for entry in entries {
                let attempt = PrivacyOwnerActionAttempt::build(
                    retention.tenant_id().clone(),
                    retention.privacy_case_id().clone(),
                    retention.action_plan_id().clone(),
                    *retention.action_plan_digest(),
                    retention.decision_id().clone(),
                    *retention.digest(),
                    entry,
                    1,
                    retention.evaluated_at_unix_nanos(),
                )
                .map_err(sdk_error)?;
                let outcome = PrivacyOwnerActionOutcome::record(
                    &attempt,
                    PrivacyOwnerOutcomeStatus::Succeeded,
                    None,
                    at,
                )
                .map_err(sdk_error)?;
                effects.push(json!({
                    "attempt_state": String::from_utf8(encode_owner_action_attempt_state(&attempt).map_err(sdk_error)?).map_err(|_| invalid())?,
                    "outcome_state": String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(sdk_error)?).map_err(|_| invalid())?,
                }));
                if !settled.insert(entry.sequence()) {
                    return Err(invalid());
                }
            }
            states.push(json!({
                "job_id": row.job_id,
                "manifest_position": row.manifest_position,
                "stage_id": stage_id.as_str(),
                "chunk_id": chunk_id,
                "chunk_index": index,
                "chunk_sha256": chunk_sha256,
                "size_bytes": size_bytes,
                "artifact_id": artifact_id,
                "artifact_sha256": artifact_sha256,
                "artifact_size": artifact_size,
                "header_sha256": header_sha256,
                "header_size": header_size,
                "effects": effects
            }));
        }
        if terminal {
            break;
        }
    }
    // A subject-bound export may finish with an excluded selection and
    // only the CSV header. It has no row payload or execution stage to erase.
    // The artifact itself still needs its own approved disposal and proof.
    let mut after = String::new();
    loop {
        #[derive(Deserialize)]
        struct HeaderRow {
            job_id: String,
            manifest_position: u32,
            state: String,
            outcome_state: String,
        }
        let rows = bind(
            db,
            "SELECT s.job_id,s.manifest_position,s.state,o.state AS outcome_state
             FROM crm_customer_data_export_selection s
             JOIN crm_customer_data_export_jobs j ON j.tenant=s.tenant AND j.id=s.job_id
             JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id
              AND o.manifest_position=s.manifest_position
             WHERE s.tenant=? AND s.party_id=? AND s.job_id>? AND j.status='completed'
              AND json_extract(j.state,'$.specification.scope.privacy_subject.party_id')=s.party_id
              AND json_extract(o.state,'$.outcome_kind') IN
               ('excluded_not_visible','excluded_version_changed','excluded_unavailable')
              AND NOT EXISTS(SELECT 1 FROM crm_privacy_export_row_dispositions d
               WHERE d.tenant=s.tenant AND d.job_id=s.job_id)
             ORDER BY s.job_id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<HeaderRow>()?;
        let terminal = rows.len() < 100;
        for row in rows {
            let item =
                decode_export_selection_item_state(row.state.as_bytes()).map_err(sdk_error)?;
            let outcome = decode_export_execution_outcome_state(row.outcome_state.as_bytes())
                .map_err(sdk_error)?;
            if row.job_id <= after
                || item.job_id().as_str() != row.job_id
                || item.party_id().as_str() != party_id
                || item.manifest_position() != row.manifest_position
                || outcome.job_id() != item.job_id()
                || outcome.manifest_position() != item.manifest_position()
                || !matches!(outcome.kind(), PartyExportExecutionOutcomeKind::Excluded(_))
            {
                return Err(invalid());
            }
            after = row.job_id.clone();
            let job = read_export_job(db, tenant, &row.job_id)
                .await?
                .ok_or_else(invalid)?;
            let artifact = job.artifact().ok_or_else(invalid)?;
            let Some(entry) = retention.items().iter().find(|entry| {
                entry.owner_module_id().as_str() == MODULE_ID
                    && entry.resource_type()
                        == "crm.customer-data-operations.subject-export-artifact"
                    && entry.resource_id().as_str() == artifact.artifact_id().as_str()
                    && entry.resource_version() == 1
                    && entry.final_action() == PlannedPrivacyAction::Delete
                    && entry.legal_hold().is_none()
            }) else {
                continue;
            };
            let items = export_selection_items(db, tenant, &row.job_id).await?;
            let chunks = export_chunks(db, tenant, &row.job_id).await?;
            if items.len() != 1
                || items[0] != item
                || chunks.len() != 1
                || chunks[0].chunk_index != 0
            {
                return Err(invalid());
            }
            let header = unhex(&chunks[0].chunk_hex)?;
            if header != export_header(&job)?
                || hex(Sha256::digest(&header)) != chunks[0].chunk_sha256
                || header.len() != chunks[0].size_bytes as usize
                || header.len() as u64 != artifact.size_bytes()
                || chunks[0].chunk_sha256 != artifact.content_sha256()
            {
                return Err(invalid());
            }
            let attempt = PrivacyOwnerActionAttempt::build(
                retention.tenant_id().clone(),
                retention.privacy_case_id().clone(),
                retention.action_plan_id().clone(),
                *retention.action_plan_digest(),
                retention.decision_id().clone(),
                *retention.digest(),
                entry,
                1,
                retention.evaluated_at_unix_nanos(),
            )
            .map_err(sdk_error)?;
            let effect = PrivacyOwnerActionOutcome::record(
                &attempt,
                PrivacyOwnerOutcomeStatus::Succeeded,
                None,
                at,
            )
            .map_err(sdk_error)?;
            if !settled.insert(entry.sequence()) {
                return Err(invalid());
            }
            states.push(json!({
                "job_id": row.job_id,
                "manifest_position": row.manifest_position,
                "chunk_index": 0,
                "outcome_id": outcome.outcome_id().as_str(),
                "artifact_id": artifact.artifact_id().as_str(),
                "artifact_sha256": artifact.content_sha256(),
                "artifact_size": artifact.size_bytes(),
                "header_sha256": chunks[0].chunk_sha256,
                "header_size": chunks[0].size_bytes,
                "effects": [{
                    "attempt_state": String::from_utf8(encode_owner_action_attempt_state(&attempt).map_err(sdk_error)?).map_err(|_| invalid())?,
                    "outcome_state": String::from_utf8(encode_owner_action_outcome_state(&effect).map_err(sdk_error)?).map_err(|_| invalid())?
                }]
            }));
        }
        if terminal {
            break;
        }
    }
    Ok((states, settled))
}

pub(super) async fn prepare_privacy_source_dispositions(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    retention: &crm_customer_privacy::PrivacyRetentionDecisionSet,
    at: i64,
) -> Result<(Vec<serde_json::Value>, BTreeSet<u32>)> {
    source_privacy::prepare(db, tenant, party_id, retention, at).await
}

pub(super) struct PrivacyImportDisclosure {
    pub(super) source_id: String,
    pub(super) readback: ImportRowReadback,
}

pub(super) fn prepare_approved_import_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, u64)],
) -> Result<worker::d1::D1PreparedStatement> {
    let targets = serde_json::to_string(targets)
        .map_err(|_| worker::Error::RustError("CUSTOMER_DATA_PRIVACY_SCOPE_INVALID".into()))?;
    bind(
        db,
        "SELECT r.job_id,r.row_position,r.row_id,r.version,r.state,r.status,j.source_id,
          r.source_external_id_sha256,r.expected_party_version
         FROM crm_customer_data_import_rows r
         JOIN crm_customer_data_import_jobs j ON j.tenant=r.tenant AND j.id=r.job_id
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=r.tenant
         JOIN json_each(?) i ON r.row_id=json_extract(i.value,'$[0]') AND r.version=json_extract(i.value,'$[1]')
         WHERE r.tenant=? AND v.case_id=? AND v.case_version=?
           AND ((r.status='succeeded' AND json_extract(r.state,'$.target_party_id')=v.party_id)
            OR (r.status IN ('valid','failed_retryable','invalid')
              AND (r.status='invalid' OR json_extract(r.state,'$.prepared_party.party_id')=v.party_id)
              AND EXISTS(SELECT 1 FROM crm_party_source_identities b
                WHERE b.tenant=r.tenant AND b.source_id=j.source_id
                  AND b.external_id_sha256=r.source_external_id_sha256 AND b.party_id=v.party_id)))
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=r.tenant
             AND u.email=? AND u.active=1 AND u.role='admin')
         ORDER BY r.row_id",
        &[
            JsValue::from_str(&targets),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) fn decode_approved_import_disclosure(
    result: &worker::D1Result,
    party_id: &str,
    targets: &[(String, u64)],
) -> Result<Vec<PrivacyImportDisclosure>> {
    #[derive(Deserialize)]
    struct DisclosureRow {
        #[serde(flatten)]
        row: PrivacyImportRow,
        expected_party_version: Option<i64>,
    }
    let invalid = || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_SCOPE_INVALID".into());
    let mut expected = targets.iter().cloned().collect::<BTreeMap<_, _>>();
    let mut selected = Vec::new();
    for record in result.results::<DisclosureRow>()? {
        let row = record.row;
        let value = decode_import_row_state(row.state.as_bytes()).map_err(sdk_error)?;
        let snapshot = value.snapshot();
        if value.job_id().as_str() != row.job_id
            || value.row_id().as_str() != row.row_id
            || value.row_position() != row.row_position
            || value.version() != row.version
            || expected.remove(&row.row_id) != u64::try_from(row.version).ok()
            || import_row_status_text(value.status()) != row.status
            || value.source_external_id_sha256().map(|id| id.as_str())
                != row.source_external_id_sha256.as_deref()
            || (value.status() == ImportRowStatus::Invalid
                && (value.prepared_party().is_some() || snapshot.target_party_id.is_some()))
            || (value.status() != ImportRowStatus::Invalid
                && value
                    .prepared_party()
                    .is_none_or(|party| party.party_id().as_str() != party_id))
            || (value.status() == ImportRowStatus::Succeeded
                && snapshot
                    .target_party_id
                    .as_ref()
                    .is_none_or(|id| id.as_str() != party_id))
        {
            return Err(invalid());
        }
        selected.push(PrivacyImportDisclosure {
            source_id: row.source_id,
            readback: ImportRowReadback {
                row: value,
                expected_party_version: record.expected_party_version,
            },
        });
    }
    if !expected.is_empty() {
        return Err(invalid());
    }
    Ok(selected)
}

pub(super) async fn privacy_scope_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<(
    Vec<crm_customer_privacy::ScopeResource>,
    crm_customer_privacy::ContributionCompletenessProof,
)> {
    use crm_customer_privacy::{ContributionCompletenessProof, EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    let invalid = || worker::Error::RustError("CUSTOMER_DATA_PRIVACY_SCOPE_INVALID".into());
    let census_before = privacy_data_census(db, tenant).await?;
    let import_retention =
        RetentionPolicyId::try_new(IMPORT_ROW_STATE_RETENTION_POLICY_ID).map_err(|_| invalid())?;
    let selection_retention =
        RetentionPolicyId::try_new(EXPORT_SELECTION_ITEM_STATE_RETENTION_POLICY_ID)
            .map_err(|_| invalid())?;
    let mut resources = Vec::new();
    let mut pages = 0u32;
    let mut after_job = String::new();
    let mut after_position = 0u32;
    loop {
        let rows = bind(
            db,
            "SELECT r.job_id,r.row_position,r.row_id,r.version,r.state,r.status,j.source_id,r.source_external_id_sha256,
             m.state AS minimization_state
             FROM crm_customer_data_import_rows r
             JOIN crm_customer_data_import_jobs j ON j.tenant=r.tenant AND j.id=r.job_id
             LEFT JOIN crm_privacy_import_row_minimizations m ON m.tenant=r.tenant AND m.job_id=r.job_id AND m.row_id=r.row_id
             WHERE r.tenant=? AND (
               (r.status='succeeded' AND json_extract(r.state,'$.target_party_id')=?)
               OR (r.status IN ('valid','failed_retryable')
                 AND json_extract(r.state,'$.prepared_party.party_id')=?
                 AND EXISTS(SELECT 1 FROM crm_party_source_identities b
                   WHERE b.tenant=r.tenant AND b.source_id=j.source_id
                     AND b.external_id_sha256=r.source_external_id_sha256
                     AND b.party_id=json_extract(r.state,'$.prepared_party.party_id')))
               OR (r.status='invalid' AND EXISTS(SELECT 1 FROM crm_party_source_identities b
                   WHERE b.tenant=r.tenant AND b.source_id=j.source_id
                     AND b.external_id_sha256=r.source_external_id_sha256 AND b.party_id=?)))
               AND (r.job_id>? OR (r.job_id=? AND r.row_position>?))
             ORDER BY r.job_id,r.row_position LIMIT ?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(party_id),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_job),
                JsValue::from_str(&after_job),
                JsValue::from_f64(f64::from(after_position)),
                JsValue::from_f64(100.0),
            ],
        )?
        .all()
        .await?
        .results::<PrivacyImportRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let value = decode_import_row_state(row.state.as_bytes()).map_err(sdk_error)?;
            let snapshot = value.snapshot();
            if value.job_id().as_str() != row.job_id
                || value.row_id().as_str() != row.row_id
                || value.row_position() != row.row_position
                || value.version() != row.version
                || import_row_status_text(value.status()) != row.status
                || value.source_external_id_sha256().map(|id| id.as_str())
                    != row.source_external_id_sha256.as_deref()
                || (value.status() != ImportRowStatus::Invalid
                    && value
                        .prepared_party()
                        .is_none_or(|party| party.party_id().as_str() != party_id))
                || (row.job_id.as_str(), row.row_position) <= (after_job.as_str(), after_position)
            {
                return Err(invalid());
            }
            match value.status() {
                ImportRowStatus::Succeeded => {
                    if snapshot
                        .target_party_id
                        .as_ref()
                        .is_none_or(|id| id.as_str() != party_id)
                    {
                        return Err(invalid());
                    }
                }
                ImportRowStatus::Valid
                | ImportRowStatus::FailedRetryable
                | ImportRowStatus::Invalid => {
                    // An explicit target or conflicting value is not identity.
                    // For invalid rows expose only a reference to the diagnostic
                    // addressed to the exact original source binding.
                    if value.status() == ImportRowStatus::Invalid
                        && (value.prepared_party().is_some() || snapshot.target_party_id.is_some())
                    {
                        return Err(invalid());
                    }
                    // Re-enter the original source owner for exact evidence.
                    let source_hash = row
                        .source_external_id_sha256
                        .as_deref()
                        .ok_or_else(invalid)?;
                    let job = read_import_job(db, tenant, &row.job_id)
                        .await?
                        .ok_or_else(invalid)?;
                    if job.source().source_system_id().as_str() != row.source_id
                        || parties::source_identity(db, tenant, &row.source_id, source_hash)
                            .await?
                            .as_deref()
                            != Some(party_id)
                    {
                        return Err(invalid());
                    }
                }
                _ => return Err(invalid()),
            }
            let evidence = if let Some(minimization) = row.minimization_state.as_ref() {
                let proof: serde_json::Value =
                    serde_json::from_str(minimization).map_err(|_| invalid())?;
                if proof["result_version"].as_i64() != Some(row.version)
                    || proof["state"].as_str() != Some(row.state.as_str())
                    || value
                        .prepared_party()
                        .is_none_or(|party| party.display_name() != "privacy_minimized")
                {
                    return Err(invalid());
                }
                EvidenceClass::ImmutableRequiredEvidence
            } else if value.status() == ImportRowStatus::Invalid {
                // Invalid rows contain only canonical diagnostic codes and
                // source digests; the separate raw source row still needs work.
                EvidenceClass::ImmutableRequiredEvidence
            } else {
                EvidenceClass::RetainMinimizedEvidence
            };
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.import-row",
                    RecordId::try_new(row.row_id).map_err(|_| invalid())?,
                    u64::try_from(row.version).map_err(|_| invalid())?,
                    DataClass::Personal,
                    evidence,
                    import_retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_job = row.job_id;
            after_position = row.row_position;
        }
        if terminal {
            break;
        }
    }
    let import_cursor = (after_job, after_position);
    let mut source = privacy_source_row_inventory(db, tenant, party_id, &census_before).await?;
    resources.append(&mut source.resources);
    pages = pages.checked_add(source.pages).ok_or_else(invalid)?;
    for (job_id, version) in &source.jobs {
        resources.push(privacy_shared_reference(
            tenant,
            party_id,
            "import-job-reference",
            job_id,
            *version,
            &import_retention,
        )?);
    }
    for artifact in &source.artifacts {
        resources.push(privacy_shared_reference(
            tenant,
            party_id,
            "source-artifact-reference",
            artifact,
            1,
            &import_retention,
        )?);
    }
    let mut subject_exports = BTreeSet::new();
    let mut after_job = String::new();
    loop {
        // Original export selection has UNIQUE(tenant,job_id,party_id).
        // Each matching job therefore supplies at most one selection item.
        let rows = bind(
            db,
            "SELECT s.job_id,s.manifest_position,s.party_resource_version,s.state,
              o.state AS outcome_state,e.state AS stage_state,e.row_sha256 AS stage_sha256,
              c.chunk_index,c.chunk_sha256,c.chunk_hex,c.size_bytes,d.state AS disposed_state
             FROM crm_customer_data_export_selection s
             LEFT JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position
             LEFT JOIN crm_customer_data_export_stages e ON e.tenant=s.tenant AND e.job_id=s.job_id AND e.manifest_position=s.manifest_position
             LEFT JOIN crm_customer_data_export_chunks c ON c.tenant=o.tenant AND c.job_id=o.job_id
              AND c.chunk_index=json_extract(o.state,'$.artifact_chunk_index')
             LEFT JOIN crm_privacy_export_row_dispositions d ON d.tenant=s.tenant AND d.job_id=s.job_id AND d.manifest_position=s.manifest_position
             WHERE s.tenant=? AND s.party_id=? AND s.job_id>?
             ORDER BY s.job_id LIMIT ?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_job),
                JsValue::from_f64(100.0),
            ],
        )?
        .all()
        .await?
        .results::<PrivacySelectionRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let item =
                decode_export_selection_item_state(row.state.as_bytes()).map_err(sdk_error)?;
            if item.job_id().as_str() != row.job_id
                || item.party_id().as_str() != party_id
                || item.manifest_position() != row.manifest_position
                || item.party_resource_version() != row.party_resource_version
                || row.job_id <= after_job
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.export-selection-item",
                    RecordId::try_new(item.item_id().as_str()).map_err(|_| invalid())?,
                    u64::try_from(item.version()).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    selection_retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            let emitted =
                row.execution.chunk_index.is_some() || row.execution.disposed_state.is_some();
            resources.extend(privacy_export_execution_inventory(
                tenant,
                &item,
                row.execution,
            )?);
            let job = read_export_job(db, tenant, &row.job_id)
                .await?
                .ok_or_else(invalid)?;
            if job.job_id().as_str() != row.job_id {
                return Err(invalid());
            }
            if job.specification().scope().privacy_subject().is_none() {
                resources.push(privacy_shared_reference(
                    tenant,
                    party_id,
                    "export-job-reference",
                    &row.job_id,
                    u64::try_from(job.version()).map_err(|_| invalid())?,
                    &selection_retention,
                )?);
                if emitted && let Some(artifact) = job.artifact() {
                    resources.push(privacy_shared_reference(
                        tenant,
                        party_id,
                        "export-artifact-reference",
                        artifact.artifact_id().as_str(),
                        1,
                        &selection_retention,
                    )?);
                }
            } else if job
                .specification()
                .scope()
                .privacy_subject()
                .is_some_and(|subject| subject.party_id().as_str() != party_id)
            {
                return Err(invalid());
            }
            subject_exports.insert(row.job_id.clone());
            after_job = row.job_id;
        }
        if terminal {
            break;
        }
    }
    let selection_cursor = after_job;
    let mut after_job = String::new();
    #[derive(Deserialize)]
    struct BoundExportRow {
        id: String,
        version: i64,
        state: String,
    }
    loop {
        let rows = bind(
            db,
            "SELECT id,version,state FROM crm_customer_data_export_jobs
             WHERE tenant=? AND json_extract(state,'$.specification.scope.privacy_subject.party_id')=?
              AND id>? ORDER BY id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_job),
            ],
        )?
        .all()
        .await?
        .results::<BoundExportRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let job = decode_export_job_state(row.state.as_bytes()).map_err(sdk_error)?;
            if job.job_id().as_str() != row.id
                || job.version() != row.version
                || row.id <= after_job
                || job
                    .specification()
                    .scope()
                    .privacy_subject()
                    .is_none_or(|subject| subject.party_id().as_str() != party_id)
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.subject-export-job",
                    RecordId::try_new(row.id.clone()).map_err(|_| invalid())?,
                    u64::try_from(row.version).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::RetainMinimizedEvidence,
                    RetentionPolicyId::try_new(EXPORT_JOB_STATE_RETENTION_POLICY_ID)
                        .map_err(|_| invalid())?,
                )
                .map_err(|_| invalid())?,
            );
            if let Some(artifact) = job.artifact() {
                let items = export_selection_items(db, tenant, &row.id).await?;
                if items.len() != 1 || items[0].party_id().as_str() != party_id {
                    return Err(invalid());
                }
                let chunks = export_chunks(db, tenant, &row.id).await?;
                #[derive(Deserialize)]
                struct DisposedArtifact {
                    artifact_id: String,
                    artifact_sha256: String,
                    artifact_size: u64,
                }
                let disposed = bind(
                    db,
                    "SELECT json_extract(state,'$.artifact_id') AS artifact_id,
                     json_extract(state,'$.artifact_sha256') AS artifact_sha256,
                     json_extract(state,'$.artifact_size') AS artifact_size
                     FROM crm_privacy_export_row_dispositions WHERE tenant=? AND job_id=?
                      AND json_extract(state,'$.artifact_id') IS NOT NULL",
                    &[JsValue::from_str(tenant), JsValue::from_str(&row.id)],
                )?
                .first::<DisposedArtifact>(None)
                .await?;
                if let Some(proof) = disposed {
                    if proof.artifact_id != artifact.artifact_id().as_str()
                        || proof.artifact_sha256 != artifact.content_sha256()
                        || proof.artifact_size != artifact.size_bytes()
                        || !chunks.is_empty()
                    {
                        return Err(invalid());
                    }
                    resources.push(
                        ScopeResource::new(
                            "crm.customer-data-operations.subject-export-artifact",
                            RecordId::try_new(proof.artifact_id).map_err(|_| invalid())?,
                            2,
                            DataClass::Personal,
                            EvidenceClass::ImmutableRequiredEvidence,
                            RetentionPolicyId::try_new(artifact.retention_policy_id())
                                .map_err(|_| invalid())?,
                        )
                        .map_err(|_| invalid())?,
                    );
                    subject_exports.insert(row.id.clone());
                    after_job = row.id;
                    continue;
                }
                let mut bytes = Vec::new();
                for (index, chunk) in chunks.iter().enumerate() {
                    let part = unhex(&chunk.chunk_hex)?;
                    if chunk.chunk_index as usize != index
                        || part.len() as u64 != chunk.size_bytes as u64
                        || hex(Sha256::digest(&part)) != chunk.chunk_sha256
                    {
                        return Err(invalid());
                    }
                    bytes.extend_from_slice(&part);
                }
                if bytes.len() as u64 != artifact.size_bytes()
                    || hex(Sha256::digest(&bytes)) != artifact.content_sha256()
                {
                    return Err(invalid());
                }
                resources.push(
                    ScopeResource::new(
                        "crm.customer-data-operations.subject-export-artifact",
                        RecordId::try_new(artifact.artifact_id().as_str())
                            .map_err(|_| invalid())?,
                        1,
                        DataClass::Personal,
                        EvidenceClass::DestroyableSubjectData,
                        RetentionPolicyId::try_new(artifact.retention_policy_id())
                            .map_err(|_| invalid())?,
                    )
                    .map_err(|_| invalid())?,
                );
            }
            subject_exports.insert(row.id.clone());
            after_job = row.id;
        }
        if terminal {
            break;
        }
    }
    let (operation_receipts, receipt_pages, receipt_digest) = privacy_shared_operation_receipts(
        db,
        tenant,
        party_id,
        &source,
        &subject_exports,
        &import_retention,
    )
    .await?;
    resources.extend(operation_receipts);
    pages = pages.checked_add(receipt_pages).ok_or_else(invalid)?;
    // Sync journals are immutable operational evidence. Inbound checkpoints
    // are shared across a job: disclose only a subject-specific opaque
    // reference, never the source cursor or the shared job/artifact itself.
    let sync_retention =
        RetentionPolicyId::try_new(SYNC_EVIDENCE_RETENTION_POLICY_ID).map_err(|_| invalid())?;
    let mut inbound_after_source = String::new();
    let mut inbound_after_sequence = 0i64;
    #[derive(Deserialize)]
    struct InventoryInbound {
        source_id: String,
        sequence: i64,
        contract_revision: i64,
        cursor_sha256: String,
        previous_cursor_sha256: String,
        import_job_id: String,
        import_job_version: i64,
        mapping_version_id: String,
        artifact_sha256: String,
        idem_digest: String,
        request_id: String,
        receipt_state: Option<String>,
        receipt_digest: Option<String>,
        receipt_trace: Option<String>,
    }
    loop {
        let rows = bind(
            db,
            "SELECT i.source_id,i.sequence,i.contract_revision,i.cursor_sha256,i.previous_cursor_sha256,
             i.import_job_id,i.import_job_version,i.mapping_version_id,i.artifact_sha256,
             i.idem_digest,i.request_id,r.state AS receipt_state,r.digest AS receipt_digest,
             r.original_request_id AS receipt_trace
             FROM crm_customer_data_sync_inbound i
             LEFT JOIN crm_customer_data_sync_receipts r ON r.tenant=i.tenant AND r.key=i.idem_key
             WHERE i.tenant=? AND EXISTS(
               SELECT 1 FROM crm_customer_data_import_rows p
               WHERE p.tenant=i.tenant AND p.job_id=i.import_job_id AND p.status='succeeded'
               AND json_extract(p.state,'$.target_party_id')=?)
             AND (i.source_id,i.sequence)>(?,?)
             ORDER BY i.source_id,i.sequence LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&inbound_after_source),
                JsValue::from_f64(inbound_after_sequence as f64),
            ],
        )?
        .all()
        .await?
        .results::<InventoryInbound>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let evidence: InboundCheckpoint =
                serde_json::from_str(row.receipt_state.as_deref().ok_or_else(invalid)?)
                    .map_err(|_| invalid())?;
            let source = SourceSystemId::try_new(row.source_id.clone()).map_err(|_| invalid())?;
            let mapping =
                MappingVersionId::try_new(row.mapping_version_id.clone()).map_err(|_| invalid())?;
            let job = read_import_job(db, tenant, &row.import_job_id)
                .await?
                .ok_or_else(invalid)?;
            let legacy_digest = digest(
                &json!([
                    "sync-inbound-v1",
                    row.source_id,
                    row.sequence.checked_sub(1).ok_or_else(invalid)?,
                    row.previous_cursor_sha256,
                    row.cursor_sha256,
                    row.import_job_id,
                    row.import_job_version,
                    row.mapping_version_id,
                    row.artifact_sha256
                ])
                .to_string(),
            );
            let expected_digest =
                sync_contract::operation_digest(&legacy_digest, row.contract_revision);
            if row.sequence <= 0
                || row.contract_revision < 0
                || (row.source_id.as_str(), row.sequence)
                    <= (inbound_after_source.as_str(), inbound_after_sequence)
                || ExternalPartyIdentifierDigest::try_from_sha256(&row.cursor_sha256).is_err()
                || ExternalPartyIdentifierDigest::try_from_sha256(&row.artifact_sha256).is_err()
                || row.idem_digest != expected_digest
                || row.receipt_digest.as_deref() != Some(row.idem_digest.as_str())
                || row.receipt_trace.as_deref() != Some(row.request_id.as_str())
                || evidence.source_id != row.source_id
                || evidence.sequence != row.sequence
                || evidence.cursor_sha256 != row.cursor_sha256
                || evidence.import_job_id != row.import_job_id
                || evidence.import_job_version != row.import_job_version
                || evidence.mapping_version_id != row.mapping_version_id
                || evidence.artifact_sha256 != row.artifact_sha256
                || !job.can_checkpoint_sync(
                    &source,
                    row.import_job_version,
                    &mapping,
                    &row.artifact_sha256,
                )
            {
                return Err(invalid());
            }
            let opaque = format!(
                "sync-evidence-{}",
                digest(
                    &json!([
                        "customer-data-sync-inbound-subject/v1",
                        tenant,
                        party_id,
                        row.source_id,
                        row.sequence,
                        row.import_job_id
                    ])
                    .to_string()
                )
            );
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.sync-inbound-subject-reference",
                    RecordId::try_new(opaque).map_err(|_| invalid())?,
                    u64::try_from(row.sequence).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    sync_retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            inbound_after_source = row.source_id;
            inbound_after_sequence = row.sequence;
        }
        if terminal {
            break;
        }
    }
    let mut after_source = String::new();
    let mut after_external = String::new();
    let mut after_version = 0i64;
    loop {
        let rows = bind(
            db,
            "SELECT o.source_id,o.contract_revision,o.external_id_sha256,o.party_id,o.party_version,o.envelope_sha256,
             o.idem_digest,o.request_id,r.state AS receipt_state,r.digest AS receipt_digest,
             r.original_request_id AS receipt_trace
             FROM crm_customer_data_sync_outbound o
             LEFT JOIN crm_customer_data_sync_receipts r ON r.tenant=o.tenant AND r.key=o.idem_key
             WHERE o.tenant=? AND o.party_id=?
              AND (o.source_id,o.external_id_sha256,o.party_version)>(?,?,?)
             ORDER BY o.source_id,o.external_id_sha256,o.party_version LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_source),
                JsValue::from_str(&after_external),
                JsValue::from_f64(after_version as f64),
            ],
        )?
        .all()
        .await?
        .results::<OutboundEvidenceRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            validate_outbound_evidence(&row).map_err(|_| invalid())?;
            if row.party_id != party_id
                || (
                    row.source_id.as_str(),
                    row.external_id_sha256.as_str(),
                    row.party_version,
                ) <= (
                    after_source.as_str(),
                    after_external.as_str(),
                    after_version,
                )
            {
                return Err(invalid());
            }
            let opaque = format!(
                "sync-evidence-{}",
                digest(
                    &json!([
                        "customer-data-sync-ack/v1",
                        tenant,
                        party_id,
                        row.source_id,
                        row.external_id_sha256,
                        row.party_version
                    ])
                    .to_string()
                )
            );
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.sync-outbound-acknowledgement",
                    RecordId::try_new(opaque).map_err(|_| invalid())?,
                    u64::try_from(row.party_version).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    sync_retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_source = row.source_id;
            after_external = row.external_id_sha256;
            after_version = row.party_version;
        }
        if terminal {
            break;
        }
    }
    // Producer publication is immutable source evidence, not an outbound
    // acknowledgement. Include it separately in the original Privacy scope.
    let mut after_publication = String::new();
    loop {
        let sql = format!(
            "{PUBLICATION_SELECT} WHERE r.tenant=?1 AND json_extract(r.state,'$.kind')='outbound_publication_v1' AND json_extract(r.state,'$.coordinate.party_id')=?2 AND json_extract(r.state,'$.event_id')>?3 ORDER BY json_extract(r.state,'$.event_id') LIMIT 100"
        );
        let rows = bind(
            db,
            &sql,
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_publication),
            ],
        )?
        .all()
        .await?
        .results::<PublicationRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let item = validate_publication(tenant, &row)?;
            if item.coordinate.party_id != party_id || item.event_id <= after_publication {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.customer-data-operations.sync-outbound-publication",
                    RecordId::try_new(format!("sync-publication-{}", item.event_id))
                        .map_err(|_| invalid())?,
                    u64::try_from(item.coordinate.party_version).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    sync_retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_publication = item.event_id;
        }
        if terminal {
            break;
        }
    }
    #[derive(Deserialize)]
    struct SavedFile {
        id: String,
        file_id: String,
        reference_state: String,
        content_sha256: String,
        size_bytes: u64,
        erased: i64,
    }
    let mut after_file = String::new();
    loop {
        let files = bind(
            db,
            "SELECT id,file_id,reference_state,content_sha256,size_bytes,payload IS NULL AS erased
             FROM crm_customer_data_privacy_exports WHERE tenant=? AND party_id=?
              AND id>? ORDER BY id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_file),
            ],
        )?
        .all()
        .await?
        .results::<SavedFile>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = files.len() < 100;
        for file in files {
            let reference = crm_customer_privacy::decode_access_export_reference(
                file.reference_state.as_bytes(),
            )
            .map_err(sdk_error)?;
            let artifact = reference.artifact().ok_or_else(invalid)?;
            if reference.export_job_id().as_str() != file.id
                || reference.manifest().tenant_id().as_str() != tenant
                || reference.manifest().canonical_party_id().as_str() != party_id
                || artifact.file_id().as_str() != file.file_id
                || hex(artifact.content_sha256()) != file.content_sha256
                || artifact.size_bytes() != file.size_bytes
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    PRIVACY_DISCLOSURE_ARTIFACT,
                    RecordId::try_new(file.file_id).map_err(|_| invalid())?,
                    if file.erased == 1 { 2 } else { 1 },
                    DataClass::Personal,
                    if file.erased == 1 {
                        EvidenceClass::ImmutableRequiredEvidence
                    } else {
                        EvidenceClass::DestroyableSubjectData
                    },
                    artifact.retention_policy_id().clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_file = file.id;
        }
        if terminal {
            break;
        }
    }
    let count = u64::try_from(resources.len()).map_err(|_| invalid())?;
    let census_after = privacy_data_census(db, tenant).await?;
    if census_before != census_after
        || census_after
            .inbound
            .checked_add(census_after.outbound)
            .and_then(|count| count.checked_add(census_after.publications))
            != Some(census_after.sync_receipts)
    {
        return Err(worker::Error::RustError(
            "CUSTOMER_DATA_PRIVACY_INVENTORY_CHANGED_OR_INCOMPLETE".into(),
        ));
    }
    let complete = !source.unresolved_source_data;
    let digest: [u8; 32] = Sha256::digest(
        serde_json::to_vec(&(
            "customer-data-subject-reference-preview-v7",
            tenant,
            party_id,
            import_cursor,
            source.digest,
            source.unresolved_source_data,
            receipt_digest,
            selection_cursor,
            after_job,
            (inbound_after_source, inbound_after_sequence),
            (after_source, after_external, after_version),
            after_file,
            pages,
            count,
        ))
        .map_err(|_| invalid())?,
    )
    .into();
    let proof = ContributionCompletenessProof::new(complete, pages, count, count, digest)
        .map_err(|_| invalid())?;
    Ok((resources, proof))
}

// Source-scoped synchronization journals. Existing import jobs retain all
// row/conflict outcomes; acknowledgements never mutate original Parties.
use super::d1_write::{Confirmation, OwnerFailure, Receipt};
mod sync_contract;
pub(super) use sync_contract::{
    ChangeInput, Contract, change_contract, read_contract, reconcile, require_contract,
};

// One bounded counter per tenant, shared by new inbound commits and outbound
// acknowledgements. Reads, receipt replays and failed writes do not consume it.
pub(super) const SYNC_COMMIT_LIMIT: u32 = 120;

#[derive(Deserialize)]
pub(super) struct SyncQuota {
    pub(super) used: u32,
    pub(super) reset_at_unix_seconds: i64,
}

pub(super) async fn sync_quota(db: &D1Database, tenant: &str) -> Result<SyncQuota> {
    bind(
        db,
        "SELECT COALESCE((SELECT used FROM crm_customer_data_sync_quota
         WHERE tenant=? AND minute=unixepoch()/60),0) used,
         (unixepoch()/60+1)*60 reset_at_unix_seconds",
        &[JsValue::from_str(tenant)],
    )?
    .first::<SyncQuota>(None)
    .await?
    .ok_or_else(sync_invalid)
}

fn sync_quota_exhausted() -> OwnerFailure {
    OwnerFailure::domain(
        "CUSTOMER_DATA_SYNC_QUOTA_EXHAUSTED",
        ErrorCode::ResourceExhausted,
    )
}

#[derive(Clone, Debug, serde::Serialize, Deserialize)]
pub(super) struct InboundCheckpoint {
    pub(super) source_id: String,
    pub(super) sequence: i64,
    pub(super) cursor_sha256: String,
    pub(super) import_job_id: String,
    pub(super) import_job_version: i64,
    pub(super) mapping_version_id: String,
    pub(super) artifact_sha256: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
pub(super) struct OutboundAcknowledgement {
    pub(super) source_id: String,
    pub(super) external_id_sha256: String,
    pub(super) party_id: String,
    pub(super) party_version: i64,
    pub(super) envelope_sha256: String,
}

#[derive(Deserialize)]
struct OutboundEvidenceRow {
    source_id: String,
    contract_revision: i64,
    external_id_sha256: String,
    party_id: String,
    party_version: i64,
    envelope_sha256: String,
    idem_digest: String,
    request_id: String,
    receipt_state: Option<String>,
    receipt_digest: Option<String>,
    receipt_trace: Option<String>,
}

// The same immutable proof is used for Privacy inventory and consumer recovery.
fn validate_outbound_evidence(row: &OutboundEvidenceRow) -> Result<()> {
    let evidence: OutboundAcknowledgement =
        serde_json::from_str(row.receipt_state.as_deref().ok_or_else(sync_invalid)?)
            .map_err(|_| sync_invalid())?;
    let legacy_digest = digest(&json!(["sync-outbound-ack-v1", &evidence]).to_string());
    let expected_digest = sync_contract::operation_digest(&legacy_digest, row.contract_revision);
    if row.contract_revision < 0
        || row.idem_digest != expected_digest
        || row.receipt_digest.as_deref() != Some(row.idem_digest.as_str())
        || row.receipt_trace.as_deref() != Some(row.request_id.as_str())
        || evidence.source_id != row.source_id
        || evidence.external_id_sha256 != row.external_id_sha256
        || evidence.party_id != row.party_id
        || evidence.party_version != row.party_version
        || evidence.envelope_sha256 != row.envelope_sha256
        || row.party_version <= 0
        || row.request_id.trim().is_empty()
        || ExternalPartyIdentifierDigest::try_from_sha256(&row.external_id_sha256).is_err()
        || ExternalPartyIdentifierDigest::try_from_sha256(&row.envelope_sha256).is_err()
    {
        return Err(sync_invalid());
    }
    Ok(())
}

pub(super) struct SyncSaved<T> {
    pub(super) evidence: T,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}

pub(super) struct InboundSyncInput {
    pub(super) source_id: SourceSystemId,
    pub(super) expected_sequence: i64,
    pub(super) previous_cursor: String,
    pub(super) next_cursor: ExternalPartyIdentifierDigest,
    pub(super) import_job_id: ImportJobId,
    pub(super) import_job_version: i64,
    pub(super) mapping_version: MappingVersionId,
    pub(super) artifact_sha256: ExternalPartyIdentifierDigest,
    pub(super) contract_revision: i64,
}

pub(super) struct OutboundSyncRecord {
    pub(super) identity: OutboundAcknowledgement,
    pub(super) kind: DomainPartyKind,
    pub(super) display_name: String,
    pub(super) blocked_reason: Option<&'static str>,
    pub(super) publication_event_id: Option<String>,
}

#[derive(Deserialize)]
struct SyncBinding {
    external_id_sha256: String,
    party_id: String,
    party_version: i64,
}

fn sync_invalid() -> worker::Error {
    worker::Error::RustError("CUSTOMER_DATA_SYNC_EVIDENCE_INVALID".into())
}

async fn sync_replay<T: serde::de::DeserializeOwned>(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<SyncSaved<T>, OwnerFailure>>> {
    let row = bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_customer_data_sync_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await?;
    row.map(|row| {
        if row.digest != hash {
            return Ok(Err(OwnerFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let evidence = serde_json::from_str(&row.state).map_err(|_| sync_invalid())?;
        let original_request_id = row.original_request_id.ok_or_else(sync_invalid)?;
        Ok(Ok(SyncSaved {
            evidence,
            replayed: true,
            original_request_id,
        }))
    })
    .transpose()
}

#[derive(Deserialize)]
pub(super) struct SyncReceiptProof {
    pub(super) resource_version: i64,
    pub(super) original_request_id: String,
}

// Both selectors read the same original outbound journal and receipt.
// LEFT JOIN deliberately distinguishes missing/corrupt evidence from no event.
const OUTBOUND_PROOF_SELECT: &str =
    "SELECT 'outbound' AS proof_kind,o.party_version AS resource_version,
       o.request_id AS original_request_id,o.source_id,o.contract_revision,
       o.external_id_sha256,o.party_id,o.party_version,o.envelope_sha256,
       o.idem_digest,o.request_id,r.state AS receipt_state,r.digest AS receipt_digest,
       r.original_request_id AS receipt_trace
     FROM crm_customer_data_sync_outbound o
     LEFT JOIN crm_customer_data_sync_receipts r ON r.tenant=o.tenant AND r.key=o.idem_key";

#[derive(Deserialize)]
#[serde(tag = "proof_kind", rename_all = "snake_case")]
enum SyncReceiptCandidate {
    Plain {
        resource_version: i64,
        original_request_id: String,
    },
    Outbound(Box<OutboundEvidenceRow>),
}

fn confirm_sync_receipt_candidates(
    rows: Vec<SyncReceiptCandidate>,
) -> Result<Option<SyncReceiptProof>> {
    let mut rows = rows.into_iter();
    let proof = match rows.next() {
        None => return Ok(None),
        Some(SyncReceiptCandidate::Plain {
            resource_version,
            original_request_id,
        }) => SyncReceiptProof {
            resource_version,
            original_request_id,
        },
        Some(SyncReceiptCandidate::Outbound(row)) => {
            validate_outbound_evidence(&row)?;
            SyncReceiptProof {
                resource_version: row.party_version,
                original_request_id: row.request_id,
            }
        }
    };
    if rows.next().is_some()
        || proof.resource_version <= 0
        || proof.original_request_id.trim().is_empty()
    {
        return Err(sync_invalid());
    }
    Ok(Some(proof))
}

// Recover the original committed coordinate, not the latest source cursor.
pub(super) async fn sync_receipt_proof(
    db: &D1Database,
    tenant: &str,
    source: &str,
    key: &str,
) -> Result<Option<SyncReceiptProof>> {
    if let Some(row) = publication_by_key(db, tenant, key).await? {
        let item = validate_publication(tenant, &row)?;
        return Ok(
            (item.coordinate.source_id == source).then_some(SyncReceiptProof {
                resource_version: item.coordinate.party_version,
                original_request_id: row.original_request_id,
            }),
        );
    }
    let sql = format!(
        "SELECT 'plain' AS proof_kind,i.sequence AS resource_version,r.original_request_id,
           NULL AS source_id,NULL AS contract_revision,NULL AS external_id_sha256,NULL AS party_id,
           NULL AS party_version,NULL AS envelope_sha256,NULL AS idem_digest,NULL AS request_id,
           NULL AS receipt_state,NULL AS receipt_digest,NULL AS receipt_trace
         FROM crm_customer_data_sync_receipts r JOIN crm_customer_data_sync_inbound i
           ON i.tenant=r.tenant AND i.source_id=json_extract(r.state,'$.source_id')
           AND i.sequence=json_extract(r.state,'$.sequence')
           AND i.idem_key=r.key AND i.idem_digest=r.digest
           AND i.request_id=r.original_request_id
         WHERE r.tenant=? AND r.key=? AND i.source_id=?
         UNION ALL
         {OUTBOUND_PROOF_SELECT} WHERE o.tenant=? AND o.idem_key=? AND o.source_id=?
         UNION ALL
         SELECT 'plain',revision,request_id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL
         FROM crm_customer_data_sync_contract_events WHERE tenant=? AND idem_key=? AND source_id=?
         LIMIT 2"
    );
    let rows = bind(
        db,
        &sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(source),
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(source),
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(source),
        ],
    )?
    .all()
    .await?
    .results::<SyncReceiptCandidate>()?;
    confirm_sync_receipt_candidates(rows)
}

/// Recover a consumer's exact original acknowledgement without requiring the
/// original RPC key. Only immutable journal/receipt pairs qualify.
pub(super) async fn outbound_receipt_proof(
    db: &D1Database,
    tenant: &str,
    source: &str,
    envelope: &ExternalPartyIdentifierDigest,
) -> Result<Option<SyncReceiptProof>> {
    let sql = format!(
        "{OUTBOUND_PROOF_SELECT} WHERE o.tenant=? AND o.source_id=? AND o.envelope_sha256=? LIMIT 2"
    );
    let rows = bind(
        db,
        &sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(source),
            JsValue::from_str(envelope.as_str()),
        ],
    )?
    .all()
    .await?
    .results::<SyncReceiptCandidate>()?;
    confirm_sync_receipt_candidates(rows)
}

pub(super) async fn inbound_checkpoint(
    db: &D1Database,
    tenant: &str,
    source: &str,
) -> Result<Option<InboundCheckpoint>> {
    if !parties::import_source_exists(db, tenant, source).await? {
        return Ok(None);
    }
    let row = bind(
        db,
        "SELECT source_id,sequence,cursor_sha256,import_job_id,import_job_version,mapping_version_id,artifact_sha256
         FROM crm_customer_data_sync_inbound WHERE tenant=? AND source_id=? ORDER BY sequence DESC LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(source)],
    )?
    .first::<InboundCheckpoint>(None)
    .await?;
    Ok(Some(row.unwrap_or_else(|| InboundCheckpoint {
        source_id: source.to_owned(),
        sequence: 0,
        cursor_sha256: String::new(),
        import_job_id: String::new(),
        import_job_version: 0,
        mapping_version_id: String::new(),
        artifact_sha256: String::new(),
    })))
}

pub(super) async fn commit_inbound_sync(
    db: &D1Database,
    actor: &access::Actor,
    input: InboundSyncInput,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<SyncSaved<InboundCheckpoint>, OwnerFailure>> {
    let tenant = actor.tenant.as_str();
    let source = input.source_id.as_str();
    let next = input.next_cursor.as_str();
    let legacy_hash = digest(
        &json!([
            "sync-inbound-v1",
            source,
            input.expected_sequence,
            input.previous_cursor,
            next,
            input.import_job_id.as_str(),
            input.import_job_version,
            input.mapping_version.as_str(),
            input.artifact_sha256.as_str()
        ])
        .to_string(),
    );
    let hash = sync_contract::operation_digest(&legacy_hash, input.contract_revision);
    if let Some(saved) = sync_replay(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    if let Err(failure) = require_contract(db, tenant, source, input.contract_revision).await? {
        return Ok(Err(failure));
    }
    if input.expected_sequence < 0
        || input.expected_sequence >= 9_007_199_254_740_991
        || input.import_job_version <= 0
        || input.previous_cursor == next
        || (input.expected_sequence == 0 && !input.previous_cursor.is_empty())
        || (input.expected_sequence > 0
            && ExternalPartyIdentifierDigest::try_from_sha256(&input.previous_cursor).is_err())
    {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_CURSOR_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let Some(current) = inbound_checkpoint(db, tenant, source).await? else {
        return Ok(Err(OwnerFailure::domain(
            "IMPORT_SOURCE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if current.sequence != input.expected_sequence || current.cursor_sha256 != input.previous_cursor
    {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_CURSOR_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some((job, _, indexed_source)) =
        get_import_job_details(db, tenant, input.import_job_id.as_str()).await?
    else {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_IMPORT_JOB_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if indexed_source != source
        || !job.can_checkpoint_sync(
            &input.source_id,
            input.import_job_version,
            &input.mapping_version,
            input.artifact_sha256.as_str(),
        )
    {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_IMPORT_INCOMPLETE_OR_CONFLICT",
            ErrorCode::FailedPrecondition,
        )));
    }
    let evidence = InboundCheckpoint {
        source_id: source.to_owned(),
        sequence: input.expected_sequence + 1,
        cursor_sha256: next.to_owned(),
        import_job_id: input.import_job_id.as_str().to_owned(),
        import_job_version: input.import_job_version,
        mapping_version_id: input.mapping_version.as_str().to_owned(),
        artifact_sha256: input.artifact_sha256.as_str().to_owned(),
    };
    let result = bind(
        db,
        "INSERT INTO crm_customer_data_sync_inbound(tenant,source_id,sequence,cursor_sha256,previous_cursor_sha256,import_job_id,import_job_version,mapping_version_id,artifact_sha256,idem_key,idem_digest,request_id,actor,contract_revision)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,CAST(? AS INTEGER) WHERE
           COALESCE((SELECT MAX(sequence) FROM crm_customer_data_sync_inbound WHERE tenant=? AND source_id=?),0)=?
           AND COALESCE((SELECT cursor_sha256 FROM crm_customer_data_sync_inbound WHERE tenant=? AND source_id=? ORDER BY sequence DESC LIMIT 1),'')=?
           AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_quota WHERE tenant=?1 AND minute=unixepoch()/60 AND used>=120)
         ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant), JsValue::from_str(source),
            JsValue::from_f64(evidence.sequence as f64), JsValue::from_str(next),
            JsValue::from_str(&input.previous_cursor), JsValue::from_str(&evidence.import_job_id),
            JsValue::from_f64(evidence.import_job_version as f64), JsValue::from_str(&evidence.mapping_version_id),
            JsValue::from_str(&evidence.artifact_sha256), JsValue::from_str(key), JsValue::from_str(&hash),
            JsValue::from_str(trace), JsValue::from_str(&actor.identity),
            JsValue::from_str(&input.contract_revision.to_string()),
            JsValue::from_str(tenant), JsValue::from_str(source), JsValue::from_f64(input.expected_sequence as f64),
            JsValue::from_str(tenant), JsValue::from_str(source), JsValue::from_str(&input.previous_cursor),
        ],
    )?.run().await;
    match super::d1_write::confirm(
        result,
        sync_replay(db, tenant, key, &hash),
        "CUSTOMER_DATA_SYNC_CURSOR_CONFLICT",
        "CUSTOMER_DATA_SYNC_INBOUND_UNCONFIRMED",
    )
    .await
    {
        Ok(Confirmation::Applied) => Ok(Ok(SyncSaved {
            evidence,
            replayed: false,
            original_request_id: trace.to_owned(),
        })),
        Ok(Confirmation::Replayed(saved)) => Ok(saved),
        Err(failure) => {
            if matches!(&failure, crate::diagnostics::MutationFailure::Rejected(_))
                && sync_quota(db, tenant).await?.used >= SYNC_COMMIT_LIMIT
            {
                return Ok(Err(sync_quota_exhausted()));
            }
            Ok(Err(OwnerFailure::Write(failure)))
        }
    }
}

async fn outbound_envelope(
    db: &D1Database,
    tenant: &str,
    source: &str,
    binding: SyncBinding,
) -> Result<OutboundSyncRecord> {
    let external = ExternalPartyIdentifierDigest::try_from_sha256(&binding.external_id_sha256)
        .map_err(sdk_error)?;
    let Some((party, version)) = parties::stored_versioned(db, tenant, &binding.party_id).await?
    else {
        return Err(sync_invalid());
    };
    if party.party_id().as_str() != binding.party_id
        || party.version() != version
        || version != binding.party_version
        || parties::source_identity(db, tenant, source, external.as_str())
            .await?
            .as_deref()
            != Some(binding.party_id.as_str())
    {
        return Err(sync_invalid());
    }
    let blocked_reason =
        if super::customer_privacy::active_processing_restriction(db, tenant, &binding.party_id)
            .await?
        {
            Some("PRIVACY_PROCESSING_RESTRICTED")
        } else if super::identity_resolution::has_active_lineage(db, tenant, &binding.party_id)
            .await?
        {
            Some("CUSTOMER_DATA_SYNC_CANONICAL_REDIRECT_REQUIRED")
        } else {
            None
        };
    let blocked = blocked_reason.is_some();
    let kind = match party.kind() {
        DomainPartyKind::Person => "person",
        DomainPartyKind::Organization => "organization",
    };
    let envelope_sha256 = if blocked {
        String::new()
    } else {
        digest(
            &json!([
                "sync-outbound-v1",
                tenant,
                source,
                external.as_str(),
                binding.party_id,
                version,
                kind,
                party.display_name()
            ])
            .to_string(),
        )
    };
    Ok(OutboundSyncRecord {
        identity: OutboundAcknowledgement {
            source_id: source.to_owned(),
            external_id_sha256: binding.external_id_sha256,
            party_id: binding.party_id,
            party_version: version,
            envelope_sha256,
        },
        kind: party.kind(),
        display_name: if blocked {
            String::new()
        } else {
            party.display_name().to_owned()
        },
        blocked_reason,
        publication_event_id: None,
    })
}

pub(super) enum OutboundSelection<'a> {
    Page { after: &'a str, size: usize },
    Exact(&'a OutboundAcknowledgement),
}

pub(super) async fn list_outbound_sync(
    db: &D1Database,
    tenant: &str,
    source: &str,
    selection: OutboundSelection<'_>,
) -> Result<(Vec<OutboundSyncRecord>, String)> {
    let mut sql = String::from(
        "SELECT b.external_id_sha256,b.party_id,p.version AS party_version
         FROM crm_party_source_identities b
         JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
         WHERE b.tenant=? AND b.source_id=?
          AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_outbound a
            WHERE a.tenant=b.tenant AND a.source_id=b.source_id AND a.external_id_sha256=b.external_id_sha256
              AND a.party_version=p.version)",
    );
    let mut bindings = vec![JsValue::from_str(tenant), JsValue::from_str(source)];
    let (size, exact) = match selection {
        OutboundSelection::Page { after, size } => {
            sql.push_str(" AND b.external_id_sha256>? ORDER BY b.external_id_sha256 LIMIT ?");
            bindings.extend([
                JsValue::from_str(after),
                JsValue::from_f64((size + 1) as f64),
            ]);
            (size, None)
        }
        OutboundSelection::Exact(expected) => {
            if expected.source_id != source {
                return Err(sync_invalid());
            }
            sql.push_str(
                " AND b.external_id_sha256=? AND b.party_id=? AND p.version=CAST(? AS INTEGER) LIMIT 2",
            );
            bindings.extend([
                JsValue::from_str(&expected.external_id_sha256),
                JsValue::from_str(&expected.party_id),
                JsValue::from_str(&expected.party_version.to_string()),
            ]);
            (1, Some(expected))
        }
    };
    let mut rows = bind(db, &sql, &bindings)?
        .all()
        .await?
        .results::<SyncBinding>()?;
    let next = if rows.len() > size {
        if exact.is_some() {
            return Err(sync_invalid());
        }
        rows.truncate(size);
        rows.last()
            .map(|row| row.external_id_sha256.clone())
            .unwrap_or_default()
    } else {
        String::new()
    };
    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        let record = outbound_envelope(db, tenant, source, row).await?;
        if let Some(expected) = exact
            && record.blocked_reason.is_none()
            && record.identity.envelope_sha256 != expected.envelope_sha256
        {
            continue;
        }
        records.push(record);
    }
    Ok((records, next))
}

// Concrete producer event for the existing source-bound Party sync protocol.
// Store only immutable coordinates in the original sync receipt journal; the
// consumer payload is reconstructed by Parties and checked against its hash.
// This is deliberately separate from a consumer acknowledgement.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum PublicationKind {
    OutboundPublicationV1,
}
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OutboundPublication {
    kind: PublicationKind,
    pub(super) event_id: String,
    pub(super) coordinate: OutboundAcknowledgement,
    pub(super) contract_revision: i64,
    actor: String,
}
#[derive(Deserialize)]
struct PublicationRow {
    key: String,
    digest: String,
    state: String,
    original_request_id: String,
    audit_count: i64,
}
const PUBLICATION_SELECT: &str = "SELECT r.key,r.digest,r.state,r.original_request_id,
    (SELECT COUNT(*) FROM crm_audit a WHERE a.tenant_id=r.tenant AND a.action='customer_data.sync.outbound.publish' AND a.subject_id=json_extract(r.state,'$.event_id') AND a.request_id=r.original_request_id AND a.actor=json_extract(r.state,'$.actor')) AS audit_count
    FROM crm_customer_data_sync_receipts r";

fn publication_id(tenant: &str, coordinate: &OutboundAcknowledgement, revision: i64) -> String {
    digest(&json!(["sync-publication-v1", tenant, coordinate, revision]).to_string())
}
fn publication_digest(item: &OutboundPublication) -> String {
    digest(&json!(["sync-publication-command-v1", item]).to_string())
}
fn validate_publication(tenant: &str, row: &PublicationRow) -> Result<OutboundPublication> {
    let item: OutboundPublication = serde_json::from_str(&row.state).map_err(|_| sync_invalid())?;
    if item.kind != PublicationKind::OutboundPublicationV1
        || item.coordinate.party_version <= 0
        || item.contract_revision < 0
        || item.event_id != publication_id(tenant, &item.coordinate, item.contract_revision)
        || row.digest != publication_digest(&item)
        || row.audit_count != 1
        || row.original_request_id.trim().is_empty()
        || !(8..=120).contains(&row.key.len())
        || SourceSystemId::try_new(&item.coordinate.source_id).is_err()
        || TargetPartyId::try_new(&item.coordinate.party_id).is_err()
        || ExternalPartyIdentifierDigest::try_from_sha256(&item.coordinate.external_id_sha256)
            .is_err()
        || ExternalPartyIdentifierDigest::try_from_sha256(&item.coordinate.envelope_sha256).is_err()
        || item.actor.is_empty()
    {
        return Err(sync_invalid());
    }
    Ok(item)
}
async fn publication_by_key(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<PublicationRow>> {
    bind(
        db,
        &format!("{PUBLICATION_SELECT} WHERE r.tenant=? AND r.key=? AND json_extract(r.state,'$.kind')='outbound_publication_v1'"),
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<PublicationRow>(None)
    .await
}
async fn publication_replay(
    db: &D1Database,
    tenant: &str,
    key: &str,
    expected: &OutboundPublication,
) -> Result<Option<std::result::Result<SyncSaved<OutboundPublication>, OwnerFailure>>> {
    if let Some(row) = publication_by_key(db, tenant, key).await? {
        let item = validate_publication(tenant, &row)?;
        return Ok(Some(if item == *expected {
            Ok(SyncSaved {
                evidence: item,
                replayed: true,
                original_request_id: row.original_request_id,
            })
        } else {
            Err(OwnerFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            ))
        }));
    }
    let collision = bind(
        db,
        "SELECT EXISTS(SELECT 1 FROM crm_customer_data_sync_receipts WHERE tenant=?1 AND key=?2) OR EXISTS(SELECT 1 FROM crm_customer_data_sync_contract_events WHERE tenant=?1 AND idem_key=?2) AS present",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<i64>(Some("present"))
    .await?;
    Ok(if collision == Some(1) {
        Some(Err(OwnerFailure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        )))
    } else {
        None
    })
}
pub(super) async fn publish_outbound_sync(
    db: &D1Database,
    actor: &access::Actor,
    coordinate: OutboundAcknowledgement,
    key: &str,
    trace: &str,
    contract_revision: i64,
) -> Result<std::result::Result<SyncSaved<OutboundPublication>, OwnerFailure>> {
    let tenant = actor.tenant.as_str();
    if key.starts_with("automation-") {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_PUBLICATION_RESERVED_KEY",
            ErrorCode::InvalidArgument,
        )));
    }
    let member = super::access_members::get(db, tenant, &actor.identity).await?;
    let Some(member) = member.filter(|m| {
        m.active == 1
            && m.role == "admin"
            && actor.role == "admin"
            && !actor.identity.starts_with("service:")
    }) else {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_PUBLICATION_NOT_AUTHORIZED",
            ErrorCode::PermissionDenied,
        )));
    };
    let item = OutboundPublication {
        kind: PublicationKind::OutboundPublicationV1,
        event_id: publication_id(tenant, &coordinate, contract_revision),
        coordinate,
        contract_revision,
        actor: actor.identity.clone(),
    };
    commit_publication(db, tenant, key, trace, item, Some(member.version)).await
}

async fn commit_publication(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
    item: OutboundPublication,
    human_member_version: Option<i64>,
) -> Result<std::result::Result<SyncSaved<OutboundPublication>, OwnerFailure>> {
    if let Some(saved) = publication_replay(db, tenant, key, &item).await? {
        return Ok(saved);
    }
    let source = item.coordinate.source_id.as_str();
    if let Err(failure) = require_contract(db, tenant, source, item.contract_revision).await? {
        return Ok(Err(failure));
    }
    let (live, _) = list_outbound_sync(
        db,
        tenant,
        source,
        OutboundSelection::Exact(&item.coordinate),
    )
    .await?;
    if live.len() != 1 || live[0].blocked_reason.is_some() {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_PUBLICATION_NOT_PENDING",
            ErrorCode::FailedPrecondition,
        )));
    }
    let state = serde_json::to_string(&item).map_err(|_| sync_invalid())?;
    let hash = publication_digest(&item);
    // The trigger rechecks the exact source, Party version, current contract,
    // recipient-independent privacy and lineage, and writes the paired audit.
    let result = bind(
        db,
        "INSERT INTO crm_customer_data_sync_receipts(tenant,key,digest,state,original_request_id)
         SELECT ?1,?2,?3,?4,?5 WHERE (
          (?7 IS NOT NULL AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=?1 AND u.email=?6 AND u.active=1 AND u.role='admin' AND u.version=CAST(?7 AS INTEGER)))
          OR (?7 IS NULL AND ?6='service:crm-automation' AND EXISTS(SELECT 1 FROM crm_activity_automation_live_owner_admission l WHERE l.tenant=?1 AND l.effect_key=?2 AND l.actor=?6 AND l.request_id=?5 AND l.action_kind='publish_outbound' AND l.source_schedule_millis>0)))
         AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_contract_events WHERE tenant=?1 AND idem_key=?2)
         ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant), JsValue::from_str(key), JsValue::from_str(&hash),
            JsValue::from_str(&state), JsValue::from_str(trace), JsValue::from_str(&item.actor),
            human_member_version.map_or(JsValue::NULL, |version| JsValue::from_str(&version.to_string())),
        ],
    )?.run().await;
    match super::d1_write::confirm(
        result,
        publication_replay(db, tenant, key, &item),
        "CUSTOMER_DATA_SYNC_PUBLICATION_CONFLICT",
        "CUSTOMER_DATA_SYNC_PUBLICATION_UNCONFIRMED",
    )
    .await
    {
        Ok(Confirmation::Applied) => Ok(super::d1_write::require_receipt(
            async {
                match publication_replay(db, tenant, key, &item).await? {
                    Some(Ok(mut saved)) if saved.original_request_id == trace => {
                        saved.replayed = false;
                        Ok(Some(saved))
                    }
                    None => Ok(None),
                    _ => Err(sync_invalid()),
                }
            },
            "CUSTOMER_DATA_SYNC_PUBLICATION_UNCONFIRMED",
        )
        .await),
        Ok(Confirmation::Replayed(saved)) => Ok(saved),
        Err(failure) => Ok(Err(OwnerFailure::Write(failure))),
    }
}

type PublicationTarget = crm_activities::automation::PublishOutboundAction;

fn workflow_coordinate(target: &PublicationTarget) -> OutboundAcknowledgement {
    OutboundAcknowledgement {
        source_id: target.source_id.clone(),
        external_id_sha256: target.external_id_sha256.clone(),
        party_id: target.party_id.clone(),
        party_version: target.party_version,
        envelope_sha256: target.envelope_sha256.clone(),
    }
}

pub(super) async fn validate_workflow_publication(
    db: &D1Database,
    tenant: &str,
    target: &PublicationTarget,
) -> std::result::Result<(), connectrpc::ConnectError> {
    let unavailable =
        |_| connectrpc::ConnectError::unavailable("CUSTOMER_DATA_SYNC_PUBLICATION_UNAVAILABLE");
    target
        .validate()
        .map_err(|error| connectrpc::ConnectError::invalid_argument(error.code))?;
    let account = super::accounts::load(db, tenant, &target.account_id)
        .await
        .map_err(unavailable)?
        .ok_or_else(|| {
            connectrpc::ConnectError::not_found("CUSTOMER_DATA_SYNC_PUBLICATION_ACCOUNT_NOT_FOUND")
        })?;
    if account.status() != crm_customer_accounts::AccountStatus::Active
        || !account
            .party_associations()
            .iter()
            .any(|entry| entry.party().as_str() == target.party_id)
    {
        return Err(connectrpc::ConnectError::permission_denied(
            "CUSTOMER_DATA_SYNC_PUBLICATION_ACCOUNT_SCOPE",
        ));
    }
    require_contract(db, tenant, &target.source_id, target.contract_revision)
        .await
        .map_err(unavailable)?
        .map_err(|failure| failure.connect("PublishOutboundSyncRecord", "workflow-validation"))?;
    let coordinate = workflow_coordinate(target);
    let (records, _) = list_outbound_sync(
        db,
        tenant,
        &target.source_id,
        OutboundSelection::Exact(&coordinate),
    )
    .await
    .map_err(unavailable)?;
    if records.len() != 1 || records[0].blocked_reason.is_some() {
        return Err(connectrpc::ConnectError::failed_precondition(
            "CUSTOMER_DATA_SYNC_PUBLICATION_NOT_PENDING",
        ));
    }
    Ok(())
}

/// Execute only a persisted, admitted Workflow command. The source contract
/// and exact Party envelope are the same ones used by the human owner route.
/// No Actor is synthesized; the real service actor is recorded in the audit.
pub(super) async fn publish_workflow(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> std::result::Result<SyncSaved<OutboundPublication>, connectrpc::ConnectError> {
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        publish_outbound: PublicationTarget,
    }
    let unavailable =
        |_| connectrpc::ConnectError::unavailable("CUSTOMER_DATA_SYNC_PUBLICATION_UNCONFIRMED");
    let raw = bind(
        db,
        "SELECT i.intent_json FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='publish_outbound' AND i.capability_version=2 AND a.source_schedule_millis>0 AND a.manual_initiator_version=0",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    ).map_err(unavailable)?
    .first::<String>(Some("intent_json"))
    .await
    .map_err(unavailable)?
    .ok_or_else(|| connectrpc::ConnectError::permission_denied("AUTOMATION_PUBLICATION_ADMISSION_REQUIRED"))?;
    let intent: Intent = serde_json::from_str(&raw).map_err(|_| {
        connectrpc::ConnectError::unavailable("AUTOMATION_PUBLICATION_INTENT_INVALID")
    })?;
    let target = intent.publish_outbound;
    if !key.starts_with("automation-")
        || intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != target.account_id
    {
        return Err(connectrpc::ConnectError::permission_denied(
            "AUTOMATION_PUBLICATION_ADMISSION_REQUIRED",
        ));
    }
    let coordinate = workflow_coordinate(&target);
    let item = OutboundPublication {
        kind: PublicationKind::OutboundPublicationV1,
        event_id: publication_id(tenant, &coordinate, target.contract_revision),
        coordinate,
        contract_revision: target.contract_revision,
        actor: super::activity_automation::AUTOMATION_ACTOR.to_owned(),
    };
    if let Some(saved) = publication_replay(db, tenant, key, &item)
        .await
        .map_err(unavailable)?
    {
        return saved.map_err(|failure| failure.connect("PublishOutboundSyncRecord", trace));
    }
    validate_workflow_publication(db, tenant, &target).await?;
    commit_publication(db, tenant, key, trace, item, None)
        .await
        .map_err(unavailable)?
        .map_err(|failure| failure.connect("PublishOutboundSyncRecord", trace))
}

/// The existing registered source is the concrete pull consumer. A published
/// coordinate is never replaced with a newer Party revision. Only a live,
/// unacknowledged, permitted exact envelope can be returned.
pub(super) async fn list_published_outbound_sync(
    db: &D1Database,
    tenant: &str,
    source: &str,
    revision: i64,
    after: &str,
    size: usize,
    exact_event: Option<&str>,
) -> Result<(Vec<OutboundSyncRecord>, String)> {
    let sql = format!(
        "{PUBLICATION_SELECT} WHERE r.tenant=?1 AND json_extract(r.state,'$.kind')='outbound_publication_v1'
         AND json_extract(r.state,'$.coordinate.source_id')=?2 AND json_extract(r.state,'$.contract_revision')=CAST(?3 AS INTEGER)
         AND ((?4 IS NULL AND json_extract(r.state,'$.event_id')>?5) OR json_extract(r.state,'$.event_id')=?4)
         ORDER BY json_extract(r.state,'$.event_id') LIMIT ?6"
    );
    let mut rows = bind(
        db,
        &sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(source),
            JsValue::from_str(&revision.to_string()),
            exact_event.map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_str(after),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<PublicationRow>()?;
    let more = rows.len() > size;
    rows.truncate(size);
    let mut next = String::new();
    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        let item = validate_publication(tenant, &row)?;
        if item.coordinate.source_id != source || item.contract_revision != revision {
            return Err(sync_invalid());
        }
        next = item.event_id.clone();
        let (mut pending, _) = list_outbound_sync(
            db,
            tenant,
            source,
            OutboundSelection::Exact(&item.coordinate),
        )
        .await?;
        if let Some(mut record) = pending.pop()
            && record.blocked_reason.is_none()
        {
            record.publication_event_id = Some(item.event_id);
            records.push(record);
        }
    }
    if !more {
        next.clear();
    }
    Ok((records, next))
}

// The mutation response, lost-ack reconciliation and historical readback must
// agree on one original immutable journal/receipt pair. A receipt alone is
// insufficient evidence of this exact outbound acknowledgement.
async fn outbound_replay(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
    expected: &OutboundAcknowledgement,
) -> Result<Option<std::result::Result<SyncSaved<OutboundAcknowledgement>, OwnerFailure>>> {
    // Resolve the original journal even if its receipt is absent. Otherwise
    // an incomplete commit would look like an unused idempotency key.
    let sql = format!("{OUTBOUND_PROOF_SELECT} WHERE o.tenant=? AND o.idem_key=? LIMIT 2");
    let rows = bind(
        db,
        &sql,
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .all()
    .await?
    .results::<OutboundEvidenceRow>()?;
    let mut rows = rows.into_iter();
    let Some(row) = rows.next() else {
        return match sync_replay::<OutboundAcknowledgement>(db, tenant, key, hash).await? {
            None => Ok(None),
            Some(Err(failure)) => Ok(Some(Err(failure))),
            Some(Ok(_)) => Err(sync_invalid()),
        };
    };
    if rows.next().is_some() {
        return Err(sync_invalid());
    }
    validate_outbound_evidence(&row)?;
    if row.idem_digest != hash {
        return Ok(Some(Err(OwnerFailure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        ))));
    }
    let evidence: OutboundAcknowledgement =
        serde_json::from_str(row.receipt_state.as_deref().ok_or_else(sync_invalid)?)
            .map_err(|_| sync_invalid())?;
    if evidence != *expected {
        return Err(sync_invalid());
    }
    Ok(Some(Ok(SyncSaved {
        evidence,
        replayed: true,
        original_request_id: row.request_id,
    })))
}

pub(super) async fn acknowledge_outbound_sync(
    db: &D1Database,
    actor: &access::Actor,
    evidence: OutboundAcknowledgement,
    key: &str,
    trace: &str,
    contract_revision: i64,
) -> Result<std::result::Result<SyncSaved<OutboundAcknowledgement>, OwnerFailure>> {
    let tenant = actor.tenant.as_str();
    let legacy_hash = digest(&json!(["sync-outbound-ack-v1", &evidence]).to_string());
    let hash = sync_contract::operation_digest(&legacy_hash, contract_revision);
    match outbound_replay(db, tenant, key, &hash, &evidence).await {
        Ok(Some(saved)) => return Ok(saved),
        Ok(None) => {}
        Err(_) => {
            return Ok(Err(OwnerFailure::Write(
                crate::diagnostics::MutationFailure::CommitUnconfirmed {
                    code: "CUSTOMER_DATA_SYNC_OUTBOUND_UNCONFIRMED",
                    reason: crate::diagnostics::ReceiptUncertainty::ReadFailed,
                },
            )));
        }
    }
    let source = evidence.source_id.as_str();
    if let Err(failure) = require_contract(db, tenant, source, contract_revision).await? {
        return Ok(Err(failure));
    }
    let external = evidence.external_id_sha256.as_str();
    let row = bind(
        db,
        "SELECT b.external_id_sha256,b.party_id,p.version AS party_version
         FROM crm_party_source_identities b JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
         WHERE b.tenant=? AND b.source_id=? AND b.external_id_sha256=?",
        &[JsValue::from_str(tenant), JsValue::from_str(source), JsValue::from_str(external)],
    )?.first::<SyncBinding>(None).await?;
    let Some(row) = row else {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_BINDING_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if row.party_id != evidence.party_id || row.party_version != evidence.party_version {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_OUTBOUND_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let live = outbound_envelope(db, tenant, source, row).await?;
    if let Some(reason) = live.blocked_reason {
        return Ok(Err(OwnerFailure::domain(
            reason,
            ErrorCode::FailedPrecondition,
        )));
    }
    if live.identity.envelope_sha256 != evidence.envelope_sha256 {
        return Ok(Err(OwnerFailure::domain(
            "CUSTOMER_DATA_SYNC_ENVELOPE_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let result = bind(
        db,
        "INSERT INTO crm_customer_data_sync_outbound(tenant,source_id,external_id_sha256,party_id,party_version,envelope_sha256,idem_key,idem_digest,request_id,actor,contract_revision)
         SELECT ?,?,?,?,?,?,?,?,?,?,CAST(? AS INTEGER) WHERE EXISTS(
          SELECT 1 FROM crm_party_source_identities b JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
          WHERE b.tenant=? AND b.source_id=? AND b.external_id_sha256=? AND b.party_id=? AND p.version=?
            AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=b.tenant AND m.status='active'
             AND (m.source_party=b.party_id OR m.survivor_party=b.party_id))
            AND NOT EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions p
             WHERE p.tenant=b.tenant AND p.party_id=b.party_id AND p.status='active'
             AND json_extract(p.state,'$.scope')='processing_and_communication'))
         AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_quota WHERE tenant=?1 AND minute=unixepoch()/60 AND used>=120)
         ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant), JsValue::from_str(source), JsValue::from_str(external),
            JsValue::from_str(&evidence.party_id), JsValue::from_f64(evidence.party_version as f64),
            JsValue::from_str(&evidence.envelope_sha256), JsValue::from_str(key), JsValue::from_str(&hash),
            JsValue::from_str(trace), JsValue::from_str(&actor.identity),
            JsValue::from_str(&contract_revision.to_string()),
            JsValue::from_str(tenant), JsValue::from_str(source), JsValue::from_str(external),
            JsValue::from_str(&evidence.party_id), JsValue::from_f64(evidence.party_version as f64),
        ],
    )?.run().await;
    match super::d1_write::confirm(
        result,
        outbound_replay(db, tenant, key, &hash, &evidence),
        "CUSTOMER_DATA_SYNC_OUTBOUND_VERSION_CONFLICT",
        "CUSTOMER_DATA_SYNC_OUTBOUND_UNCONFIRMED",
    )
    .await
    {
        Ok(Confirmation::Applied) => {
            let verified = super::d1_write::require_receipt(
                async {
                    match outbound_replay(db, tenant, key, &hash, &evidence).await? {
                        Some(Ok(mut saved)) if saved.original_request_id == trace => {
                            saved.replayed = false;
                            Ok(Some(saved))
                        }
                        None => Ok(None),
                        _ => Err(sync_invalid()),
                    }
                },
                "CUSTOMER_DATA_SYNC_OUTBOUND_UNCONFIRMED",
            )
            .await;
            Ok(verified)
        }
        Ok(Confirmation::Replayed(saved)) => Ok(saved),
        Err(failure) => {
            if matches!(&failure, crate::diagnostics::MutationFailure::Rejected(_))
                && sync_quota(db, tenant).await?.used >= SYNC_COMMIT_LIMIT
            {
                return Ok(Err(sync_quota_exhausted()));
            }
            Ok(Err(OwnerFailure::Write(failure)))
        }
    }
}
