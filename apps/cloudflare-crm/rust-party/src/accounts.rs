//! Native D1 storage/HTTP boundary for the ORIGINAL crm-customer-accounts owner.
//! Account is a commercial entity associated with a Party, never a second Party.
//! The domain crate alone decides normalization, versions and valid transitions.
use super::d1_write::{self, Confirmation, Receipt, WriteResult, rejected};
use super::diagnostics::{MutationFailure, ReceiptUncertainty};
use crm_customer_accounts::{
    Account, AccountFieldEntry, AccountId, AccountPartyAssociation, AccountPartyRole,
    AccountStatus, CreateAccount, PartyReference, UpdateAccount, decode_account_state,
    encode_account_state,
};
use crm_module_sdk::ErrorCategory;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

use super::{access, access_workspace, bind, now_nanos};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateInput {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) party_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) fields: Option<FieldInput>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateInput {
    pub(super) name: String,
    pub(super) status: AccountStatusInput,
    pub(super) expected_version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) fields: Option<FieldInput>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FieldInput {
    pub(super) workspace_version: i64,
    pub(super) values: Vec<AccountFieldEntry>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum AccountStatusInput {
    Active,
    Inactive,
}
#[derive(Deserialize)]
struct Stored {
    state: String,
}

/// Minimal, typed projection of the Account Get capability for dependent
/// modules. It deliberately contains no storage row or D1 handle.
pub(super) struct AccountIdentity {
    pub account_id: String,
    pub version: i64,
    pub status: AccountStatus,
}
#[derive(Deserialize)]
struct Row {
    id: String,
    state: String,
}

fn hash_input<T: Serialize>(operation: &str, id: &str, input: &T) -> Result<String> {
    let bytes = serde_json::to_vec(&json!([operation, id, input]))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn state(account: &Account) -> Result<String> {
    String::from_utf8(encode_account_state(account).map_err(|e| worker::Error::RustError(e.code))?)
        .map_err(|e| worker::Error::RustError(e.to_string()))
}
fn decoded(bytes: &str) -> Result<Account> {
    decode_account_state(bytes.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
}
pub(super) async fn load(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Account>> {
    bind(
        db,
        "SELECT state FROM crm_account_records WHERE tenant = ? AND id = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Stored>(None)
    .await?
    .map(|row| decoded(&row.state))
    .transpose()
}

pub(super) async fn privacy_minimized(db: &D1Database, tenant: &str, id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT account_id AS id FROM crm_privacy_account_minimizations WHERE tenant=? AND account_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Value>(None)
    .await?
    .is_some())
}

// The original Privacy boundary also protects shared accounts from new field
// values after any associated Party is minimized. Ordinary status edits remain
// available without replacing the existing shared business data.
pub(super) async fn field_editing_restricted(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT 1 AS locked FROM crm_account_records a WHERE a.tenant=? AND a.id=?
         AND (EXISTS(SELECT 1 FROM crm_privacy_account_minimizations m WHERE m.tenant=a.tenant AND m.account_id=a.id)
          OR EXISTS(SELECT 1 FROM crm_privacy_case_completions f JOIN json_each(a.state,'$.party_associations') j
           ON json_extract(f.party_state,'$.party_id')=json_extract(j.value,'$.party_id')
           WHERE f.tenant=a.tenant AND f.party_state IS NOT NULL))",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Value>(None)
    .await?
    .is_some())
}

// Only a subject-exclusive account and exclusive historical snapshots may
// have their personal label replaced. Preserve every business reference.
pub(super) async fn prepare_privacy_minimization(
    db: &D1Database,
    tenant: &str,
    subject: &str,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    key: &str,
    at: i64,
) -> Result<Option<Value>> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid = || worker::Error::RustError("ACCOUNT_PRIVACY_MINIMIZATION_INVALID".into());
    let id = attempt.resource_id().as_str();
    let mut account = load(db, tenant, id).await?.ok_or_else(invalid)?;
    let source_version = account.version();
    if u64::try_from(source_version).ok() != Some(attempt.resource_version())
        || attempt.owner_module_id().as_str() != crm_customer_accounts::MODULE_ID
        || attempt.resource_type() != "crm.customer-accounts.account"
        || attempt.action_code() != "anonymize"
        || privacy_minimized(db, tenant, id).await?
    {
        return Err(invalid());
    }
    if account.party_associations().len() != 1
        || account.party_associations()[0].party().as_str() != subject
    {
        return Ok(None);
    }
    let shared = bind(
        db,
        "SELECT 1 AS present FROM crm_account_receipts WHERE tenant=?
         AND json_extract(state,'$.account_id')=?
         AND (json_array_length(state,'$.party_associations') IS NOT 1
          OR json_extract(state,'$.party_associations[0].party_id') IS NOT ?) LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_str(subject),
        ],
    )?
    .first::<Value>(None)
    .await?;
    if shared.is_some() {
        return Ok(None);
    }
    let suffix = format!("{:x}", Sha256::digest(attempt.item_digest()));
    let mut name = format!("minimized account {}", &suffix[..24]);
    if name == account.name() {
        name.push_str("-v");
    }
    account
        .apply_minimization(UpdateAccount {
            expected_version: source_version,
            name,
            status: account.status(),
            party_associations: account.party_associations().to_vec(),
            occurred_at_unix_nanos: at,
        })
        .map_err(|error| worker::Error::RustError(error.code))?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|error| worker::Error::RustError(error.code))?;
    let attempt_state = String::from_utf8(
        encode_owner_action_attempt_state(attempt)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    let outcome_state = String::from_utf8(
        encode_owner_action_outcome_state(&outcome)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    Ok(Some(json!({
        "account_id": id,
        "source_version": source_version,
        "result_version": account.version(),
        "state": state(&account)?,
        "search_name": crm_core_contracts::nfc_text_key(account.name()),
        "attempt_state": attempt_state,
        "outcome_state": outcome_state,
        "idem_key": key,
        "idem_digest": hash_input("privacy-minimize", id, &(source_version, account.name()))?
    })))
}

pub(super) fn prepare_approved_disclosure(
    db: &D1Database,
    actor: &super::access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, u64)],
) -> Result<worker::d1::D1PreparedStatement> {
    let targets = serde_json::to_string(targets)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    bind(
        db,
        "SELECT a.state,w.account_fields AS definitions,
          CASE WHEN json_array_length(a.state,'$.party_associations')=1
           AND json_extract(a.state,'$.party_associations[0].party_id')=v.party_id
           AND NOT EXISTS(SELECT 1 FROM crm_account_receipts r WHERE r.tenant=a.tenant
            AND json_extract(r.state,'$.account_id')=a.id
            AND (json_array_length(r.state,'$.party_associations') IS NOT 1
              OR json_extract(r.state,'$.party_associations[0].party_id') IS NOT v.party_id))
          THEN 1 ELSE 0 END AS subject_exclusive
         FROM crm_account_records a
         JOIN crm_privacy_approved_party_export_target v
           ON v.tenant=a.tenant AND (a.primary_party=v.party_id OR EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=v.party_id))
         JOIN json_each(?) i ON a.id=json_extract(i.value,'$[0]')
           AND a.version=json_extract(i.value,'$[1]')
         LEFT JOIN crm_access_workspace_versions w ON w.tenant=a.tenant
           AND w.version=json_extract(a.state,'$.fields.workspace_version')
         WHERE a.tenant=? AND v.case_id=? AND v.case_version=?
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=a.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')
         ORDER BY a.id",
        &[
            JsValue::from_str(&targets),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) struct ApprovedAccountDisclosure {
    pub account: Account,
    pub subject_keys: std::collections::BTreeSet<String>,
}

pub(super) fn decode_approved_disclosure(
    result: &worker::D1Result,
) -> Result<Vec<ApprovedAccountDisclosure>> {
    #[derive(Deserialize)]
    struct DisclosureRow {
        state: String,
        definitions: Option<String>,
        subject_exclusive: i64,
    }
    result
        .results::<DisclosureRow>()?
        .into_iter()
        .map(|row| {
            let account = decoded(&row.state)?;
            let subject_keys = if row.subject_exclusive == 1 {
                if let Some(fields) = account.fields() {
                    let definitions = row.definitions.ok_or_else(|| {
                        worker::Error::RustError("CUSTOMER_ACCOUNTS_FIELD_SCHEMA_MISSING".into())
                    })?;
                    let definitions: Vec<crm_customer_accounts::AccountField> =
                        serde_json::from_str(&definitions).map_err(|_| {
                            worker::Error::RustError(
                                "CUSTOMER_ACCOUNTS_FIELD_SCHEMA_INVALID".into(),
                            )
                        })?;
                    fields
                        .subject_disclosure_keys(&definitions)
                        .map_err(|code| worker::Error::RustError(code.into()))?
                } else {
                    Default::default()
                }
            } else {
                Default::default()
            };
            Ok(ApprovedAccountDisclosure {
                account,
                subject_keys,
            })
        })
        .collect()
}

/// Typed implementation of accounts.account.get for dependent modules.
pub(super) async fn identity(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<AccountIdentity>> {
    load(db, tenant, id).await.map(|account| {
        account.map(|value| AccountIdentity {
            account_id: value.account_id().as_str().to_owned(),
            version: value.version(),
            status: value.status(),
        })
    })
}
/// Resolve display names from the original Account state for a bounded read page.
/// The caller provides only IDs from an already authorized tenant-scoped page.
pub(super) async fn page_names(
    db: &D1Database,
    tenant: &str,
    ids: &[&str],
) -> Result<Vec<(String, String)>> {
    let unique: std::collections::BTreeSet<_> = ids.iter().copied().collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let encoded =
        serde_json::to_string(&unique).map_err(|e| worker::Error::RustError(e.to_string()))?;
    let rows = bind(
        db,
        "SELECT id,state FROM crm_account_records WHERE tenant=? AND id IN (SELECT value FROM json_each(?))",
        &[JsValue::from_str(tenant), JsValue::from_str(&encoded)],
    )?
    .all()
    .await?
    .results::<Row>()?;
    rows.into_iter()
        .map(|row| Ok((row.id, decoded(&row.state)?.name().to_owned())))
        .collect()
}

async fn prior(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest, state, original_request_id FROM crm_account_receipts WHERE tenant = ? AND key = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}
async fn party_exists(db: &D1Database, tenant: &str, party_id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT id FROM crm_party_records WHERE tenant = ? AND id = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .first::<Value>(None)
    .await?
    .is_some())
}
pub(super) struct MutationOutcome {
    pub(super) account: Account,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}
const UNCONFIRMED: &str = "CUSTOMER_ACCOUNTS_WRITE_UNCONFIRMED";

fn storage_failure(_: worker::Error) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::StorageUnavailable,
    }
}

fn replay(receipt: Receipt, digest: &str, id: &str) -> WriteResult<MutationOutcome> {
    if receipt.digest != digest {
        return Err(rejected("IDEMPOTENCY_CONFLICT", ErrorCategory::Conflict));
    }
    let account = decoded(&receipt.state).map_err(|_| MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::DecodeFailed,
    })?;
    if account.account_id().as_str() != id {
        return Err(rejected("IDEMPOTENCY_CONFLICT", ErrorCategory::Conflict));
    }
    Ok(MutationOutcome {
        account,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}
// Resolve the schema from the signed tenant. The same version is fenced again
// in the original D1 statement, not just checked before an asynchronous write.
async fn field_publication(
    db: &D1Database,
    tenant: &str,
    input: Option<&FieldInput>,
    minimized: bool,
) -> WriteResult<access_workspace::Publication> {
    let publication = access_workspace::read(db, tenant, None)
        .await
        .map_err(storage_failure)?
        .ok_or_else(|| {
            rejected(
                "CUSTOMER_ACCOUNTS_FIELD_SCHEMA_INVALID",
                ErrorCategory::Conflict,
            )
        })?;
    if minimized {
        if input.is_some() {
            return Err(rejected(
                "CUSTOMER_ACCOUNTS_PRIVACY_MINIMIZED",
                ErrorCategory::Conflict,
            ));
        }
    } else if let Some(fields) = input {
        if fields.workspace_version <= 0 || fields.workspace_version != publication.version {
            return Err(rejected(
                "CUSTOMER_ACCOUNTS_FIELD_SCHEMA_CHANGED",
                ErrorCategory::Conflict,
            ));
        }
    } else if !publication.values.account_fields.is_empty() {
        return Err(rejected(
            "CUSTOMER_ACCOUNTS_FIELD_SCHEMA_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    Ok(publication)
}

pub(super) async fn create_typed(
    input: CreateInput,
    key: &str,
    db: &D1Database,
    actor: &access::Actor,
    trace: &str,
) -> WriteResult<MutationOutcome> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&key.len()) {
        return Err(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    let digest = hash_input("create", &input.id, &input).map_err(storage_failure)?;
    if let Some(receipt) = prior(db, tenant, key).await.map_err(storage_failure)? {
        return replay(receipt, &digest, &input.id);
    }
    let id = match AccountId::try_new(&input.id) {
        Ok(v) => v,
        Err(e) => return Err(rejected(e.code, ErrorCategory::InvalidArgument)),
    };
    let party = match PartyReference::try_new(&input.party_id) {
        Ok(v) => v,
        Err(e) => return Err(rejected(e.code, ErrorCategory::InvalidArgument)),
    };
    if !party_exists(db, tenant, party.as_str())
        .await
        .map_err(storage_failure)?
    {
        return Err(rejected(
            "CUSTOMER_ACCOUNTS_PARTY_NOT_FOUND",
            ErrorCategory::InvalidArgument,
        ));
    }
    let publication = field_publication(db, tenant, input.fields.as_ref(), false).await?;
    if input.fields.is_some()
        && super::parties::privacy_minimized(db, tenant, party.as_str())
            .await
            .map_err(storage_failure)?
    {
        return Err(rejected(
            "CUSTOMER_ACCOUNTS_PRIVACY_MINIMIZED",
            ErrorCategory::Conflict,
        ));
    }
    let command = CreateAccount {
        account_id: id,
        name: input.name,
        party_associations: vec![AccountPartyAssociation::new(
            party,
            AccountPartyRole::Primary,
        )],
        occurred_at_unix_nanos: now_nanos(),
    };
    let account = match match input.fields {
        Some(fields) => Account::create_with_fields(
            command,
            publication.version,
            &publication.values.account_fields,
            fields.values,
        ),
        None => Account::create(command),
    } {
        Ok(v) => v,
        Err(e) => return Err(rejected(e.code, ErrorCategory::InvalidArgument)),
    };
    let snapshot = state(&account).map_err(storage_failure)?;
    let stored=bind(db,
        "INSERT INTO crm_account_records(tenant,id,primary_party,state,version,idem_key,idem_digest,request_id,actor,search_name)
         SELECT ?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_access_workspace_versions WHERE tenant=?),0)=?
         AND (?=0 OR NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions WHERE tenant=? AND party_state IS NOT NULL AND json_extract(party_state,'$.party_id')=?))
         ON CONFLICT(tenant,id) DO NOTHING",
        &[JsValue::from_str(tenant),JsValue::from_str(account.account_id().as_str()),
          JsValue::from_str(&input.party_id),JsValue::from_str(&snapshot),
          JsValue::from_f64(account.version() as f64),JsValue::from_str(key),
          JsValue::from_str(&digest),JsValue::from_str(trace),
           JsValue::from_str(&actor.identity),JsValue::from_str(&crm_core_contracts::nfc_text_key(account.name())),
           JsValue::from_str(tenant),JsValue::from_f64(publication.version as f64),
           JsValue::from_f64(if account.fields().is_some() {1.0} else {0.0}),JsValue::from_str(tenant),JsValue::from_str(&input.party_id)]).map_err(storage_failure)?.run().await;
    match d1_write::confirm(
        stored,
        prior(db, tenant, key),
        "CUSTOMER_ACCOUNTS_CREATE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            account,
            replayed: false,
            original_request_id: Some(trace.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, &input.id),
    }
}
pub(super) async fn update_typed(
    input: UpdateInput,
    key: &str,
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    trace: &str,
) -> WriteResult<MutationOutcome> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&key.len()) {
        return Err(rejected(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCategory::InvalidArgument,
        ));
    }
    let digest = hash_input("update", id, &input).map_err(storage_failure)?;
    // Read the receipt after the snapshot so a concurrent replay wins over stale state.
    let current = load(db, tenant, id).await;
    if let Some(receipt) = prior(db, tenant, key).await.map_err(storage_failure)? {
        return replay(receipt, &digest, id);
    }
    let Some(mut account) = current.map_err(storage_failure)? else {
        return Err(rejected("NOT_FOUND", ErrorCategory::NotFound));
    };
    let minimized = privacy_minimized(db, tenant, id)
        .await
        .map_err(storage_failure)?;
    if minimized && input.name != account.name() {
        return Err(rejected(
            "CUSTOMER_ACCOUNTS_PRIVACY_MINIMIZED",
            ErrorCategory::Conflict,
        ));
    }
    let fields_locked = field_editing_restricted(db, tenant, id)
        .await
        .map_err(storage_failure)?;
    let publication = field_publication(db, tenant, input.fields.as_ref(), fields_locked).await?;
    let replacing_fields = input.fields.is_some();
    let status = match input.status {
        AccountStatusInput::Active => AccountStatus::Active,
        AccountStatusInput::Inactive => AccountStatus::Inactive,
    };
    let command = UpdateAccount {
        expected_version: input.expected_version,
        name: input.name,
        status,
        party_associations: account.party_associations().to_vec(),
        occurred_at_unix_nanos: now_nanos(),
    };
    let updated = match input.fields {
        Some(fields) => account.apply_update_with_fields(
            command,
            publication.version,
            &publication.values.account_fields,
            fields.values,
        ),
        None => account.apply_update(command),
    };
    if let Err(e) = updated {
        return Err(rejected(
            e.code.clone(),
            if e.code == "CUSTOMER_ACCOUNTS_VERSION_CONFLICT" {
                ErrorCategory::Conflict
            } else {
                ErrorCategory::InvalidArgument
            },
        ));
    }
    let snapshot = state(&account).map_err(storage_failure)?;
    let changed=bind(db,
        "UPDATE crm_account_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,search_name=?
         WHERE tenant=? AND id=? AND version=?
         AND COALESCE((SELECT MAX(version) FROM crm_access_workspace_versions WHERE tenant=?),0)=?
         AND (?=0 OR (NOT EXISTS(SELECT 1 FROM crm_privacy_account_minimizations WHERE tenant=crm_account_records.tenant AND account_id=crm_account_records.id)
           AND NOT EXISTS(SELECT 1 FROM crm_privacy_case_completions f JOIN json_each(crm_account_records.state,'$.party_associations') a
             ON json_extract(f.party_state,'$.party_id')=json_extract(a.value,'$.party_id') WHERE f.tenant=crm_account_records.tenant AND f.party_state IS NOT NULL)))",
        &[JsValue::from_str(&snapshot),JsValue::from_f64(account.version() as f64),
          JsValue::from_str(key),JsValue::from_str(&digest),JsValue::from_str(trace),
          JsValue::from_str(&actor.identity),JsValue::from_str(&crm_core_contracts::nfc_text_key(account.name())),JsValue::from_str(tenant),JsValue::from_str(id),
          JsValue::from_f64(input.expected_version as f64),
          JsValue::from_str(tenant),JsValue::from_f64(publication.version as f64),
          JsValue::from_f64(if replacing_fields {1.0} else {0.0})]).map_err(storage_failure)?.run().await;
    match d1_write::confirm(
        changed,
        prior(db, tenant, key),
        "CUSTOMER_ACCOUNTS_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => Ok(MutationOutcome {
            account,
            replayed: false,
            original_request_id: Some(trace.to_owned()),
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest, id),
    }
}
pub(super) async fn list_page_typed(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
    status: Option<AccountStatus>,
    search: super::name_search::NameSearch<'_>,
    party_id: Option<&str>,
) -> Result<(Vec<Account>, Option<String>)> {
    // Original Account persisted state has top-level snake_case status.
    // Select and page the filtered rows in the same tenant-scoped D1 query.
    let filter = status.map(|value| match value {
        AccountStatus::Active => "active",
        AccountStatus::Inactive => "inactive",
    });
    let mut query = "SELECT id,state FROM crm_account_records WHERE tenant=? AND id>?".to_owned();
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if let Some(value) = filter {
        query.push_str(" AND json_extract(state,'$.status')=?");
        params.push(JsValue::from_str(value));
    }
    if let Some(party) = party_id {
        query.push_str(
            " AND (primary_party=? OR EXISTS (SELECT 1 FROM json_each(state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=?))",
        );
        params.extend([JsValue::from_str(party), JsValue::from_str(party)]);
    }
    search.append_filter(&mut query, &mut params)?;
    query.push_str(" ORDER BY id LIMIT ?");
    params.push(JsValue::from_f64((size + 1) as f64));
    let rows = bind(db, &query, &params)?.all().await?.results::<Row>()?;
    let has_more = rows.len() > size;
    let next = if has_more {
        rows.get(size - 1).map(|r| r.id.clone())
    } else {
        None
    };
    let mut accounts = Vec::new();
    for row in rows.iter().take(size) {
        let account = decoded(&row.state)?;
        if account.account_id().as_str() != row.id
            || party_id.is_some_and(|party| {
                !account
                    .party_associations()
                    .iter()
                    .any(|association| association.party().as_str() == party)
            })
        {
            return Err(worker::Error::RustError(
                "CUSTOMER_ACCOUNTS_PARTY_INDEX_MISMATCH".into(),
            ));
        }
        accounts.push(account);
    }
    Ok((accounts, next))
}

/// Original Account owner read for a verified Privacy subject. Include any
/// association, not just the primary Party; inactive accounts are retained.
/// The filter is applied before the keyset page and checked against the
/// decoded original owner snapshot.
pub(super) async fn list_by_party_typed(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<Account>, Option<String>)> {
    list_page_typed(
        db,
        tenant,
        after,
        size,
        None,
        super::name_search::NameSearch::default(),
        Some(party_id),
    )
    .await
}
