//! Exact original-source CSV disposition. Persist only safe patch bytes and
//! immutable attribution/approval evidence, never a second personal payload.
use super::*;
use crm_customer_privacy::{
    PlannedPrivacyAction, PrivacyOwnerActionAttempt, PrivacyOwnerActionOutcome,
    PrivacyOwnerOutcomeStatus, PrivacyRetentionDecisionSet, encode_owner_action_attempt_state,
    encode_owner_action_outcome_state,
};

fn invalid() -> worker::Error {
    worker::Error::RustError("CUSTOMER_DATA_SOURCE_PRIVACY_EVIDENCE_INVALID".into())
}

#[derive(Deserialize)]
struct CurrentSource {
    revision: u32,
    result_sha256: String,
}

async fn current(
    db: &D1Database,
    tenant: &str,
    original_sha: &str,
    size: u64,
) -> Result<Option<CurrentSource>> {
    bind(
        db,
        "SELECT revision,json_extract(state,'$.result_sha256') AS result_sha256
         FROM crm_privacy_source_dispositions WHERE tenant=? AND original_sha256=? AND size_bytes=?
         ORDER BY revision DESC LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(original_sha),
            JsValue::from_f64(size as f64),
        ],
    )?
    .first::<CurrentSource>(None)
    .await
}

pub(super) async fn current_digest(
    db: &D1Database,
    tenant: &str,
    artifact: &SourceArtifactSnapshot,
) -> Result<Option<String>> {
    Ok(current(
        db,
        tenant,
        &artifact.expected_sha256_hex,
        artifact.expected_size_bytes,
    )
    .await?
    .map(|state| state.result_sha256))
}

pub(super) fn row_id(tenant: &str, job_id: &str, position: u32) -> String {
    format!(
        "import-source-row-{}",
        digest(
            &json!([
                "customer-data-import-source-row/v1",
                tenant,
                job_id,
                position
            ])
            .to_string()
        )
    )
}

#[derive(Deserialize)]
struct DisposedRow {
    row_position: u32,
    row_id: String,
    party_id: String,
}

pub(super) async fn disposed_rows(
    db: &D1Database,
    tenant: &str,
    job: &ImportJob,
) -> Result<BTreeMap<u32, String>> {
    let rows = bind(
        db,
        "SELECT m.row_position,m.row_id,m.party_id FROM crm_privacy_source_row_dispositions m
         WHERE m.tenant=? AND m.job_id=? ORDER BY m.row_position",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(job.job_id().as_str()),
        ],
    )?
    .all()
    .await?
    .results::<DisposedRow>()?;
    let mut result = BTreeMap::new();
    for row in rows {
        if row.row_position == 0
            || row.row_position > job.source().row_count()
            || row.row_id != row_id(tenant, job.job_id().as_str(), row.row_position)
            || row.party_id.is_empty()
            || result.insert(row.row_position, row.party_id).is_some()
        {
            return Err(invalid());
        }
    }
    Ok(result)
}

#[derive(Deserialize)]
struct JobRow {
    id: String,
    artifact_id: String,
    source_id: String,
    version: i64,
    status: String,
    state: String,
    expected_sha256: String,
    expected_size_bytes: u64,
}

#[derive(serde::Serialize)]
struct Patch {
    start: usize,
    end: usize,
    hex: String,
}

fn patches(before: &[u8], after: &[u8], delimiter: u8) -> Result<Vec<Patch>> {
    if before.len() != after.len() {
        return Err(invalid());
    }
    let mut result = Vec::new();
    let mut i = 0;
    while i < before.len() {
        if before[i] == after[i] {
            i += 1;
            continue;
        }
        let start = i;
        while i < before.len() && before[i] != after[i] {
            if after[i] != b' ' && after[i] != delimiter {
                return Err(invalid());
            }
            i += 1;
        }
        result.push(Patch {
            start,
            end: i,
            hex: hex(&after[start..i]),
        });
    }
    Ok(result)
}

type Prepared = (serde_json::Value, BTreeSet<u32>);

/// A group can be settled only where every original bound job attributes
/// the exact same physical row to this subject and has approved that row.
/// Different parser profiles or live import jobs are conservatively left open.
async fn prepare_group(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    key: &(String, u64),
    rows: &[JobRow],
    retention: &PrivacyRetentionDecisionSet,
    at: i64,
) -> Result<Option<Prepared>> {
    let (original_sha, size) = key;
    let first = rows.first().ok_or_else(invalid)?;
    let first_job = decode_import_job_state(first.state.as_bytes()).map_err(sdk_error)?;
    let profile = first_job.source().parser_profile();
    let original = source_bytes(db, tenant, &first.artifact_id, true).await?;
    if original.len() as u64 != *size {
        return Err(invalid());
    }
    let prior = current(db, tenant, original_sha, *size).await?;
    let before_sha = hex(Sha256::digest(&original));
    if before_sha
        != prior
            .as_ref()
            .map_or(original_sha.as_str(), |p| p.result_sha256.as_str())
    {
        return Err(invalid());
    }
    let parsed = parse_import_source(&original, profile).map_err(sdk_error)?;
    let mut candidates = Vec::new();
    let mut common: Option<BTreeSet<u32>> = None;
    for row in rows {
        let job = decode_import_job_state(row.state.as_bytes()).map_err(sdk_error)?;
        if job.job_id().as_str() != row.id
            || job.version() != row.version
            || import_job_status_text(job.status()) != row.status
            || job.source().content_sha256() != original_sha.as_str()
            || job.source().source_system_id().as_str() != row.source_id
            || job
                .source()
                .source_artifact_id()
                .is_none_or(|id| id.as_str() != row.artifact_id)
        {
            return Err(invalid());
        }
        if !matches!(
            job.status(),
            ImportJobStatus::Completed | ImportJobStatus::Cancelled
        ) || job.source().parser_profile() != profile
        {
            return Ok(None);
        }
        if job.source().row_count() != parsed.row_count() {
            return Err(invalid());
        }
        let disposed = disposed_rows(db, tenant, &job).await?;
        let mut approved = BTreeMap::new();
        let mut digests = BTreeSet::new();
        for source_row in parsed.rows() {
            let position = source_row.row_position;
            if disposed.contains_key(&position) {
                continue;
            }
            let id = row_id(tenant, &row.id, position);
            let Some(entry) = retention.items().iter().find(|entry| {
                entry.owner_module_id().as_str() == MODULE_ID
                    && entry.resource_type() == "crm.customer-data-operations.import-source-row"
                    && entry.resource_id().as_str() == id
                    && entry.resource_version() == 1
                    && entry.final_action() == PlannedPrivacyAction::Anonymize
                    && entry.legal_hold().is_none()
            }) else {
                continue;
            };
            let Some(external) = job
                .mapping()
                .source_external_id_column()
                .and_then(|column| source_row.columns.get(column))
                .and_then(|value| ExternalPartyIdentifierDigest::for_identifier(value).ok())
            else {
                continue;
            };
            let external = external.as_str().to_owned();
            digests.insert(external.clone());
            approved.insert(position, (external, entry));
        }
        let identities = parties::source_identities_for_privacy(
            db,
            tenant,
            &row.source_id,
            &digests.into_iter().collect::<Vec<_>>(),
        )
        .await?;
        approved.retain(|_, (external, _)| {
            identities
                .get(external)
                .is_some_and(|owner| owner == party_id)
        });
        let positions = approved.keys().copied().collect::<BTreeSet<_>>();
        common = Some(match common {
            None => positions,
            Some(previous) => previous.intersection(&positions).copied().collect(),
        });
        candidates.push(approved);
    }
    let positions = common.ok_or_else(invalid)?;
    if positions.is_empty() {
        return Ok(None);
    }
    let minimized = match minimize_import_source_rows(&original, profile, &positions) {
        Ok(value) => value,
        // A nonrepresentable record is not a successful owner effect.
        Err(_) => return Ok(None),
    };
    if minimized == original {
        return Ok(None);
    }
    let result_sha = hex(Sha256::digest(&minimized));
    let mut aliases = Vec::new();
    let mut after = String::new();
    loop {
        let artifacts = bind(
            db,
            "SELECT id,expected_size_bytes,expected_sha256,received_size_bytes,next_chunk_index,finalized
             FROM crm_customer_data_source_artifacts WHERE tenant=? AND expected_sha256=?
              AND expected_size_bytes=? AND id>? ORDER BY id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(original_sha),
                JsValue::from_f64(*size as f64),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<SourceArtifactRow>()?;
        let terminal = artifacts.len() < 100;
        for artifact in artifacts {
            let alias = artifact_snapshot(artifact)?;
            if alias.id <= after {
                return Err(invalid());
            }
            after = alias.id.clone();
            if alias.received_size_bytes != *size || alias.next_chunk_index <= 1 {
                return Ok(None);
            }
            if source_bytes(db, tenant, &alias.id, false).await? != original {
                return Ok(None);
            }
            let mut offset = 0usize;
            let mut chunks = Vec::new();
            for index in 1..alias.next_chunk_index {
                let chunk = source_chunk(db, tenant, &alias.id, index)
                    .await?
                    .ok_or_else(invalid)?;
                let bytes = unhex(&chunk.chunk_hex)?;
                let end = offset.checked_add(bytes.len()).ok_or_else(invalid)?;
                let old = original.get(offset..end).ok_or_else(invalid)?;
                let new = minimized.get(offset..end).ok_or_else(invalid)?;
                if bytes != old || chunk.chunk_sha256 != hex(Sha256::digest(old)) {
                    return Err(invalid());
                }
                if old != new {
                    chunks.push(json!({
                        "index": index,
                        "size": bytes.len(),
                        "before_sha256": chunk.chunk_sha256,
                        "result_sha256": hex(Sha256::digest(new)),
                        "patches": patches(old,new,profile.delimiter())?
                    }));
                }
                offset = end;
            }
            if offset != original.len() || chunks.is_empty() {
                return Err(invalid());
            }
            aliases.push(json!({
                "artifact_id": alias.id,
                "finalized": alias.finalized,
                "next_chunk_index": alias.next_chunk_index,
                "chunks": chunks
            }));
        }
        if terminal {
            break;
        }
    }
    let mut jobs = Vec::new();
    let mut settled = BTreeSet::new();
    for (row, approved) in rows.iter().zip(candidates) {
        let mut effects = Vec::new();
        for position in &positions {
            let (external, entry) = approved.get(position).ok_or_else(invalid)?;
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
            if !settled.insert(entry.sequence()) {
                return Err(invalid());
            }
            effects.push(json!({
                "position": position,
                "row_id": entry.resource_id().as_str(),
                "external_id_sha256": external,
                "attempt_state": String::from_utf8(encode_owner_action_attempt_state(&attempt).map_err(sdk_error)?).map_err(|_| invalid())?,
                "outcome_state": String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(sdk_error)?).map_err(|_| invalid())?
            }));
        }
        jobs.push(json!({
            "job_id": row.id,
            "source_id": row.source_id,
            "version": row.version,
            "rows": effects
        }));
    }
    let revision = match prior {
        Some(state) => state.revision.checked_add(1).ok_or_else(invalid)?,
        None => 1,
    };
    Ok(Some((
        json!({
            "original_sha256": original_sha,
            "size_bytes": size,
            "revision": revision,
            "before_sha256": before_sha,
            "result_sha256": result_sha,
            "delimiter_hex": hex([profile.delimiter()]),
            "positions": positions,
            "jobs": jobs,
            "aliases": aliases
        }),
        settled,
    )))
}

pub(super) async fn prepare(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    retention: &PrivacyRetentionDecisionSet,
    at: i64,
) -> Result<(Vec<serde_json::Value>, BTreeSet<u32>)> {
    if !retention.items().iter().any(|entry| {
        entry.resource_type() == "crm.customer-data-operations.import-source-row"
            && entry.final_action() == PlannedPrivacyAction::Anonymize
            && entry.legal_hold().is_none()
    }) {
        return Ok((Vec::new(), BTreeSet::new()));
    }
    let mut groups = BTreeMap::<(String, u64), Vec<JobRow>>::new();
    let mut after = String::new();
    loop {
        let rows = bind(
            db,
            "SELECT j.id,j.artifact_id,j.source_id,j.version,j.status,j.state,a.expected_sha256,a.expected_size_bytes
             FROM crm_customer_data_import_jobs j JOIN crm_customer_data_source_artifacts a
              ON a.tenant=j.tenant AND a.id=j.artifact_id
             WHERE j.tenant=? AND j.id>? ORDER BY j.id LIMIT 100",
            &[JsValue::from_str(tenant), JsValue::from_str(&after)],
        )?
        .all()
        .await?
        .results::<JobRow>()?;
        let terminal = rows.len() < 100;
        for row in rows {
            if row.id <= after {
                return Err(invalid());
            }
            after = row.id.clone();
            groups
                .entry((row.expected_sha256.clone(), row.expected_size_bytes))
                .or_default()
                .push(row);
        }
        if terminal {
            break;
        }
    }
    let mut states = Vec::new();
    let mut settled = BTreeSet::new();
    let mut proof_bytes = 0usize;
    for (key, rows) in groups {
        if let Some((state, sequences)) =
            prepare_group(db, tenant, party_id, &key, &rows, retention, at).await?
        {
            // Bound the completion evidence, not the discovery inventory.
            // Over-limit groups remain explicitly unresolved, never partly changed.
            let size = state.to_string().len();
            if proof_bytes.saturating_add(size) > 512 * 1024 {
                continue;
            }
            proof_bytes += size;
            states.push(state);
            for sequence in sequences {
                if !settled.insert(sequence) {
                    return Err(invalid());
                }
            }
        }
    }
    Ok((states, settled))
}
