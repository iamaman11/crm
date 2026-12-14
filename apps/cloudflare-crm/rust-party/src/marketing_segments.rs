//! Immutable marketing snapshots, from original Accounts typed reads.
use super::{access::Actor, accounts, bind, now_nanos};
use connectrpc::ConnectError;
use crm_customer_accounts::{Account, AccountPartyRole, AccountStatus};
use crm_sales::marketing::{
    MAX_SEGMENT_MEMBERS, SegmentAccountStatus, SegmentMember, SegmentSelection, SegmentSnapshot,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

type Result<T> = std::result::Result<T, ConnectError>;

fn storage() -> ConnectError {
    ConnectError::unavailable("SALES_SEGMENT_STORAGE_UNAVAILABLE")
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_SEGMENT_INPUT_INVALID")
}
fn conflict() -> ConnectError {
    ConnectError::aborted("SALES_SEGMENT_VERSION_CONFLICT")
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
    pub segment_id: String,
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
    bind(db, "SELECT segment_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_sales_marketing_segments WHERE tenant=? AND idem_key=?",
        &[j(tenant),j(key)]).map_err(|_|storage())?.first::<Saved>(None).await.map_err(|_|storage())
}
#[derive(Deserialize)]
struct Row {
    state: String,
}
impl Row {
    fn decode(self) -> Result<SegmentSnapshot> {
        let value: SegmentSnapshot = serde_json::from_str(&self.state).map_err(|_| storage())?;
        value.validate().map_err(|_| storage())?;
        Ok(value)
    }
}
pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    segment_id: &str,
    version: Option<i64>,
) -> Result<Option<SegmentSnapshot>> {
    id(segment_id)?;
    if version.is_some_and(|v| v <= 0) {
        return Err(invalid());
    }
    bind(db,"SELECT state FROM crm_sales_marketing_segments WHERE tenant=?1 AND segment_id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[j(tenant),j(segment_id),version.map_or(JsValue::NULL,number)]).map_err(|_|storage())?.first::<Row>(None).await.map_err(|_|storage())?.map(Row::decode).transpose()
}
#[derive(Serialize)]
pub(super) struct Input {
    pub segment_id: String,
    pub name: String,
    pub selection: SegmentSelection,
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
    pub expected: Option<i64>,
}
fn source(account: &Account) -> Result<SegmentMember> {
    let primary = account
        .party_associations()
        .iter()
        .find(|p| p.role() == AccountPartyRole::Primary)
        .ok_or_else(storage)?;
    Ok(SegmentMember {
        account_id: account.account_id().as_str().to_owned(),
        account_version: account.version(),
        party_id: primary.party().as_str().to_owned(),
    })
}
async fn members(
    db: &D1Database,
    tenant: &str,
    selection: &SegmentSelection,
) -> Result<Vec<SegmentMember>> {
    match selection {
        SegmentSelection::Static { account_ids } => {
            // A single original-owner typed read per explicitly selected account.
            // Bound synchronous capture to avoid partial results or D1 subrequest exhaustion.
            if account_ids.len() > 50 {
                return Err(ConnectError::invalid_argument(
                    "SALES_SEGMENT_STATIC_LIMIT_50",
                ));
            }
            let mut out = Vec::with_capacity(account_ids.len());
            for id in account_ids {
                let account = accounts::load(db, tenant, id)
                    .await
                    .map_err(|_| storage())?
                    .ok_or_else(|| ConnectError::not_found("SALES_SEGMENT_ACCOUNT_NOT_FOUND"))?;
                out.push(source(&account)?);
            }
            Ok(out)
        }
        SegmentSelection::Dynamic { search, status, .. } => {
            let status = status.map(|s| match s {
                SegmentAccountStatus::Active => AccountStatus::Active,
                SegmentAccountStatus::Inactive => AccountStatus::Inactive,
            });
            let (items, next) = accounts::list_page_typed(
                db,
                tenant,
                "",
                MAX_SEGMENT_MEMBERS,
                status,
                super::name_search::NameSearch::new(search, false).map_err(|_| invalid())?,
                None,
            )
            .await
            .map_err(|_| storage())?;
            if next.is_some() {
                return Err(ConnectError::invalid_argument(
                    "SALES_SEGMENT_DYNAMIC_LIMIT_500",
                ));
            }
            items.iter().map(source).collect()
        }
    }
}
pub(super) async fn capture(db: &D1Database, op: Mutation<'_>, input: Input) -> Result<Saved> {
    if op.actor.role != "admin" || op.actor.identity.starts_with("service:") {
        return Err(ConnectError::permission_denied(
            "SALES_SEGMENT_WRITE_REQUIRED",
        ));
    }
    id(&input.segment_id)?;
    input
        .selection
        .validate()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(&op.actor.identity, op.expected, &input)).map_err(|_| invalid())?
        )
    );
    let tenant = &op.actor.tenant;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&digest);
    }
    let old = get(db, tenant, &input.segment_id, None).await?;
    if old.as_ref().map(|v| v.version) != op.expected {
        return Err(conflict());
    }
    let members = members(db, tenant, &input.selection).await?;
    let snapshot = SegmentSnapshot {
        segment_id: input.segment_id,
        name: input.name,
        version: 1,
        captured_at: now_nanos(),
        selection: input.selection,
        members,
    }
    .revise(old.as_ref(), op.expected)
    .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let state = serde_json::to_string(&snapshot).map_err(|_| storage())?;
    let write=bind(db,"INSERT INTO crm_sales_marketing_segments(tenant,segment_id,version,state,actor_identity,request_id,idem_key,command_digest) SELECT ?,?,CAST(? AS INTEGER),?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_marketing_segments WHERE tenant=? AND segment_id=?),0)=CAST(? AS INTEGER)",
        &[j(tenant),j(&snapshot.segment_id),number(snapshot.version),j(&state),j(&op.actor.identity),j(op.request_id),j(op.key),j(&digest),j(tenant),j(&snapshot.segment_id),number(op.expected.unwrap_or(0))]).map_err(|_|storage())?.run().await;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&digest);
    }
    if write.is_ok() {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "SALES_SEGMENT_CAPTURE_UNCONFIRMED",
        ))
    }
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    segment_id: Option<&str>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<SegmentSnapshot>, String)> {
    if !(1..=100).contains(&size) || cursor.len() > 180 {
        return Err(invalid());
    }
    let (sql, scope, marker) = if let Some(segment_id) = segment_id {
        id(segment_id)?;
        let version = if cursor.is_empty() {
            0
        } else {
            cursor.parse::<i64>().map_err(|_| invalid())?
        };
        if version < 0 {
            return Err(invalid());
        }
        (
            "SELECT state FROM crm_sales_marketing_segments WHERE tenant=?1 AND segment_id=?2 AND version>CAST(?3 AS INTEGER) ORDER BY version LIMIT ?4",
            j(segment_id),
            number(version),
        )
    } else {
        (
            "SELECT s.state FROM crm_sales_marketing_segments s WHERE s.tenant=?1 AND (?2 IS NULL) AND s.segment_id>?3 AND s.version=(SELECT MAX(x.version) FROM crm_sales_marketing_segments x WHERE x.tenant=s.tenant AND x.segment_id=s.segment_id) ORDER BY s.segment_id LIMIT ?4",
            JsValue::NULL,
            j(cursor),
        )
    };
    let mut items = bind(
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
    let more = items.len() > size as usize;
    items.truncate(size as usize);
    let next = if more {
        items
            .last()
            .map(|v| {
                if segment_id.is_some() {
                    v.version.to_string()
                } else {
                    v.segment_id.clone()
                }
            })
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok((items, next))
}
