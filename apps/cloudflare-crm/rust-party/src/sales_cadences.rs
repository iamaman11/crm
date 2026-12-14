//! D1 adapter for immutable Sales-owned cadence definitions.
use super::{access::Actor, bind};
use connectrpc::ConnectError;
use crm_sales::cadence::CadenceDefinition;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

type Result<T> = std::result::Result<T, ConnectError>;

fn storage() -> ConnectError {
    ConnectError::unavailable("SALES_CADENCE_STORAGE_UNAVAILABLE")
}
fn conflict() -> ConnectError {
    ConnectError::aborted("SALES_CADENCE_VERSION_CONFLICT")
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_CADENCE_INPUT_INVALID")
}
fn j(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    j(&value.to_string())
}
fn id(value: &str) -> Result<()> {
    crm_module_sdk::RecordId::try_new(value).map_err(|_| invalid())?;
    if value.contains(['/', '\\', '%']) || value != value.trim() {
        return Err(invalid());
    }
    Ok(())
}
#[derive(Deserialize)]
pub(super) struct Saved {
    pub cadence_id: String,
    pub version: String,
    pub request_id: String,
    command_digest: String,
}
impl Saved {
    pub fn resource_version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| storage())
    }
    fn check(self, digest: &str) -> Result<Self> {
        if self.command_digest == digest {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Saved>> {
    bind(
        db,
        "SELECT cadence_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_sales_cadence_versions WHERE tenant=? AND idem_key=?",
        &[j(tenant), j(key)],
    )
    .map_err(|_| storage())?
    .first::<Saved>(None)
    .await
    .map_err(|_| storage())
}
#[derive(Deserialize)]
struct Row {
    state: String,
}
impl Row {
    fn decode(self) -> Result<CadenceDefinition> {
        let value: CadenceDefinition = serde_json::from_str(&self.state).map_err(|_| storage())?;
        value.validate().map_err(|_| storage())?;
        Ok(value)
    }
}
pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    cadence_id: &str,
    version: Option<i64>,
) -> Result<Option<CadenceDefinition>> {
    id(cadence_id)?;
    if version.is_some_and(|v| v <= 0) {
        return Err(invalid());
    }
    bind(
        db,
        "SELECT state FROM crm_sales_cadence_versions WHERE tenant=?1 AND cadence_id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[j(tenant), j(cadence_id), version.map_or(JsValue::NULL, number)],
    )
    .map_err(|_| storage())?
    .first::<Row>(None)
    .await
    .map_err(|_| storage())?
    .map(Row::decode)
    .transpose()
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
    pub expected: Option<i64>,
}
pub(super) async fn publish(
    db: &D1Database,
    op: Mutation<'_>,
    definition: CadenceDefinition,
) -> Result<Saved> {
    if op.actor.role != "admin" || op.actor.identity.starts_with("service:") {
        return Err(ConnectError::permission_denied(
            "SALES_CADENCE_WRITE_REQUIRED",
        ));
    }
    definition
        .validate()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&op.actor.identity, op.expected, &definition))
                .map_err(|_| invalid())?
        )
    );
    let tenant = &op.actor.tenant;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&digest);
    }
    let old = get(db, tenant, &definition.cadence_id, None).await?;
    if old.as_ref().map(|value| value.version) != op.expected {
        return Err(conflict());
    }
    let value = definition
        .revise(old.as_ref(), op.expected)
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    for step in &value.steps {
        if let crm_sales::cadence::CadenceAction::EmailIntent {
            template_id,
            template_version,
        } = &step.action
            && super::message_composition::template_revision(
                db,
                tenant,
                template_id,
                super::message_composition::Channel::Email,
                *template_version,
                false,
            )
            .await
            .map_err(|_| storage())?
            .is_none()
        {
            return Err(ConnectError::invalid_argument(
                "SALES_CADENCE_TEMPLATE_NOT_AVAILABLE",
            ));
        }
    }
    let state = serde_json::to_string(&value).map_err(|_| storage())?;
    let write = bind(
        db,
        "INSERT INTO crm_sales_cadence_versions(tenant,cadence_id,version,state,actor_identity,request_id,idem_key,command_digest) SELECT ?,?,CAST(? AS INTEGER),?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_cadence_versions WHERE tenant=? AND cadence_id=?),0)=CAST(? AS INTEGER)",
        &[
            j(tenant), j(&value.cadence_id), number(value.version), j(&state),
            j(&op.actor.identity), j(op.request_id), j(op.key), j(&digest),
            j(tenant), j(&value.cadence_id), number(op.expected.unwrap_or(0)),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&digest);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable("SALES_CADENCE_WRITE_UNCONFIRMED"))
    }
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    cadence_id: Option<&str>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<CadenceDefinition>, String)> {
    if !(1..=100).contains(&size) || cursor.len() > 180 {
        return Err(invalid());
    }
    let (sql, marker, scope) = if let Some(cadence_id) = cadence_id {
        id(cadence_id)?;
        let version = if cursor.is_empty() {
            0
        } else {
            cursor.parse::<i64>().map_err(|_| invalid())?
        };
        if version < 0 {
            return Err(invalid());
        }
        (
            "SELECT state FROM crm_sales_cadence_versions WHERE tenant=?1 AND cadence_id=?2 AND version>CAST(?3 AS INTEGER) ORDER BY version LIMIT ?4",
            number(version),
            j(cadence_id),
        )
    } else {
        (
            "SELECT v.state FROM crm_sales_cadence_versions v WHERE v.tenant=?1 AND (?2 IS NULL) AND v.cadence_id>?3 AND v.version=(SELECT MAX(x.version) FROM crm_sales_cadence_versions x WHERE x.tenant=v.tenant AND x.cadence_id=v.cadence_id) ORDER BY v.cadence_id LIMIT ?4",
            j(cursor),
            JsValue::NULL,
        )
    };
    let mut values = bind(
        db,
        sql,
        &[
            j(tenant),
            scope,
            marker,
            JsValue::from_f64(f64::from(size + 1)),
        ],
    )
    .map_err(|_| storage())?
    .all()
    .await
    .map_err(|_| storage())?
    .results::<Row>()
    .map_err(|_| storage())?
    .into_iter()
    .map(Row::decode)
    .collect::<Result<Vec<_>>>()?;
    let more = values.len() > size as usize;
    values.truncate(size as usize);
    let next = if more {
        values
            .last()
            .map(|value| {
                if cadence_id.is_some() {
                    value.version.to_string()
                } else {
                    value.cadence_id.clone()
                }
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((values, next))
}
