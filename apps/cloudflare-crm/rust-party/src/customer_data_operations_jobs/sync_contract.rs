//! Original Data Operations source lifecycle and exact journal authority.
use super::{Confirmation, OwnerFailure, SyncSaved, access, bind, digest, parties, sync_invalid};
use connectrpc::ErrorCode;
use crm_customer_data_operations::sync_contract::{
    SCHEMA_VERSION, SyncContractState, next_revision,
};
use serde::Deserialize;
use serde_json::json;
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Contract {
    pub source_id: String,
    pub revision: i64,
    pub state: SyncContractState,
    pub reason: String,
    pub actor: String,
    pub original_request_id: String,
}

#[derive(Deserialize)]
struct Event {
    source_id: String,
    revision: i64,
    state: SyncContractState,
    reason: String,
    actor: String,
    original_request_id: String,
    idem_digest: String,
}

impl From<Event> for Contract {
    fn from(value: Event) -> Self {
        Self {
            source_id: value.source_id,
            revision: value.revision,
            state: value.state,
            reason: value.reason,
            actor: value.actor,
            original_request_id: value.original_request_id,
        }
    }
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn number(value: i64) -> JsValue {
    text(&value.to_string())
}

fn failure(code: &'static str, kind: ErrorCode) -> OwnerFailure {
    OwnerFailure::domain(code, kind)
}

pub(crate) fn operation_digest(legacy: &str, revision: i64) -> String {
    if revision == 0 {
        legacy.to_owned()
    } else {
        digest(&json!(["sync-contract-v1", revision, legacy]).to_string())
    }
}

pub(crate) async fn read_contract(
    db: &D1Database,
    tenant: &str,
    source: &str,
    revision: Option<i64>,
) -> Result<Option<Contract>> {
    if !parties::import_source_exists(db, tenant, source).await? {
        return Ok(None);
    }
    let legacy = || Contract {
        source_id: source.to_owned(),
        revision: 0,
        state: SyncContractState::Active,
        reason: String::new(),
        actor: String::new(),
        original_request_id: String::new(),
    };
    if revision == Some(0) {
        return Ok(Some(legacy()));
    }
    let row = bind(
        db,
        "SELECT source_id,revision,state,reason,actor,request_id AS original_request_id,idem_digest FROM crm_customer_data_sync_contract_events WHERE tenant=?1 AND source_id=?2 AND (?3 IS NULL OR revision=CAST(?3 AS INTEGER)) ORDER BY revision DESC LIMIT 1",
        &[text(tenant), text(source), revision.map_or(JsValue::NULL, number)],
    )?
    .first::<Event>(None)
    .await?;
    Ok(row.map(Contract::from).or_else(|| {
        if revision.is_none() {
            Some(legacy())
        } else {
            None
        }
    }))
}

pub(crate) async fn require_contract(
    db: &D1Database,
    tenant: &str,
    source: &str,
    expected: i64,
) -> Result<std::result::Result<(), OwnerFailure>> {
    let Some(value) = read_contract(db, tenant, source, None).await? else {
        return Ok(Err(failure("IMPORT_SOURCE_NOT_FOUND", ErrorCode::NotFound)));
    };
    if value.revision != expected {
        return Ok(Err(failure(
            "CUSTOMER_DATA_SYNC_CONTRACT_REVISION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    if value.state != SyncContractState::Active {
        return Ok(Err(failure(
            "CUSTOMER_DATA_SYNC_CONTRACT_SUSPENDED",
            ErrorCode::FailedPrecondition,
        )));
    }
    Ok(Ok(()))
}

async fn replay(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<SyncSaved<Contract>, OwnerFailure>>> {
    let row = bind(
        db,
        "SELECT source_id,revision,state,reason,actor,request_id AS original_request_id,idem_digest FROM crm_customer_data_sync_contract_events WHERE tenant=? AND idem_key=?",
        &[text(tenant), text(key)],
    )?
    .first::<Event>(None)
    .await?;
    Ok(row.map(|row| {
        if row.idem_digest != hash {
            return Err(failure("IDEMPOTENCY_CONFLICT", ErrorCode::Aborted));
        }
        let evidence = Contract::from(row);
        Ok(SyncSaved {
            original_request_id: evidence.original_request_id.clone(),
            evidence,
            replayed: true,
        })
    }))
}

#[derive(Deserialize)]
pub(crate) struct Reconciliation {
    pub latest_sequence: String,
    pub latest_revision: String,
    pub acknowledged: String,
    pub pending: String,
    pub privacy_blocked: String,
    pub lineage_blocked: String,
    pub without_indexed_block: String,
}

pub(crate) async fn reconcile(
    db: &D1Database,
    tenant: &str,
    source: &str,
) -> Result<Reconciliation> {
    bind(
        db,
        "WITH pending_bindings AS (
          SELECT CASE WHEN EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions r
             WHERE r.tenant=b.tenant AND r.party_id=b.party_id AND r.status='active'
             AND json_extract(r.state,'$.scope')='processing_and_communication') THEN 'privacy'
           WHEN EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=b.tenant AND m.status='active'
             AND (m.source_party=b.party_id OR m.survivor_party=b.party_id)) THEN 'lineage'
           ELSE 'none' END AS indexed_block
          FROM crm_party_source_identities b JOIN crm_party_records p ON p.tenant=b.tenant AND p.id=b.party_id
          WHERE b.tenant=?1 AND b.source_id=?2 AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_outbound a
            WHERE a.tenant=b.tenant AND a.source_id=b.source_id AND a.external_id_sha256=b.external_id_sha256 AND a.party_version=p.version))
         SELECT CAST(COALESCE((SELECT sequence FROM crm_customer_data_sync_inbound WHERE tenant=?1 AND source_id=?2 ORDER BY sequence DESC LIMIT 1),0) AS TEXT) latest_sequence,
         CAST(COALESCE((SELECT contract_revision FROM crm_customer_data_sync_inbound WHERE tenant=?1 AND source_id=?2 ORDER BY sequence DESC LIMIT 1),0) AS TEXT) latest_revision,
         CAST((SELECT COUNT(*) FROM crm_customer_data_sync_outbound WHERE tenant=?1 AND source_id=?2) AS TEXT) acknowledged,
         CAST(COUNT(*) AS TEXT) pending,
         CAST(COUNT(CASE WHEN indexed_block='privacy' THEN 1 END) AS TEXT) privacy_blocked,
         CAST(COUNT(CASE WHEN indexed_block='lineage' THEN 1 END) AS TEXT) lineage_blocked,
         CAST(COUNT(CASE WHEN indexed_block='none' THEN 1 END) AS TEXT) without_indexed_block
         FROM pending_bindings",
        &[text(tenant), text(source)],
    )?
    .first::<Reconciliation>(None)
    .await?
    .ok_or_else(sync_invalid)
}

pub(crate) struct ChangeInput<'a> {
    pub source: &'a str,
    pub expected: i64,
    pub schema: u32,
    pub desired: SyncContractState,
    pub reason: &'a str,
    pub key: &'a str,
    pub trace: &'a str,
}

pub(crate) async fn change_contract(
    db: &D1Database,
    actor: &access::Actor,
    input: ChangeInput<'_>,
) -> Result<std::result::Result<SyncSaved<Contract>, OwnerFailure>> {
    if actor.role != "admin" {
        return Ok(Err(failure(
            "CUSTOMER_DATA_SYNC_CONTRACT_DENIED",
            ErrorCode::PermissionDenied,
        )));
    }
    let tenant = actor.tenant.as_str();
    let hash = digest(
        &json!([
            "sync-contract-change-v1",
            input.source,
            input.expected,
            input.schema,
            input.desired,
            input.reason,
            actor.identity
        ])
        .to_string(),
    );
    if let Some(saved) = replay(db, tenant, input.key, &hash).await? {
        return Ok(saved);
    }
    let Some(current) = read_contract(db, tenant, input.source, None).await? else {
        return Ok(Err(failure("IMPORT_SOURCE_NOT_FOUND", ErrorCode::NotFound)));
    };
    if current.revision != input.expected {
        return Ok(Err(failure(
            "CUSTOMER_DATA_SYNC_CONTRACT_REVISION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let revision = match next_revision(
        current.revision,
        current.state,
        input.desired,
        input.schema,
        input.reason,
    ) {
        Ok(revision) => revision,
        Err(error) => {
            return Ok(Err(OwnerFailure::domain(
                error.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    if input.schema != SCHEMA_VERSION {
        return Err(sync_invalid());
    }
    let write = bind(
        db,
        "INSERT INTO crm_customer_data_sync_contract_events(tenant,source_id,revision,schema_version,state,reason,actor,request_id,idem_key,idem_digest) SELECT ?1,?2,CAST(?3 AS INTEGER),1,?4,?5,?6,?7,?8,?9 WHERE COALESCE((SELECT MAX(revision) FROM crm_customer_data_sync_contract_events WHERE tenant=?1 AND source_id=?2),0)=CAST(?10 AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_customer_data_sync_receipts WHERE tenant=?1 AND key=?8) ON CONFLICT DO NOTHING",
        &[
            text(tenant), text(input.source), number(revision), text(input.desired.as_str()),
            text(input.reason), text(&actor.identity), text(input.trace), text(input.key),
            text(&hash), number(input.expected),
        ],
    )?
    .run()
    .await;
    match super::super::d1_write::confirm(
        write,
        replay(db, tenant, input.key, &hash),
        "CUSTOMER_DATA_SYNC_CONTRACT_REVISION_CONFLICT",
        "CUSTOMER_DATA_SYNC_CONTRACT_UNCONFIRMED",
    )
    .await
    {
        Ok(Confirmation::Applied) => Ok(Ok(SyncSaved {
            evidence: Contract {
                source_id: input.source.to_owned(),
                revision,
                state: input.desired,
                reason: input.reason.to_owned(),
                actor: actor.identity.clone(),
                original_request_id: input.trace.to_owned(),
            },
            replayed: false,
            original_request_id: input.trace.to_owned(),
        })),
        Ok(Confirmation::Replayed(saved)) => Ok(saved),
        Err(error) => Ok(Err(OwnerFailure::Write(error))),
    }
}
