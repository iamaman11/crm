use crate::domain::{
    Account, AccountFieldState, AccountId, AccountPartyAssociation, AccountPartyRole,
    AccountSnapshot, AccountStatus, PartyReference,
};
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const ACCOUNT_STATE_SCHEMA_ID: &str = "crm.customer-accounts.account.state";
pub const ACCOUNT_STATE_SCHEMA_VERSION: &str = "1.1.0";
pub const ACCOUNT_STATE_MAXIMUM_BYTES: u64 = 256 * 1024;
pub const ACCOUNT_STATE_RETENTION_POLICY_ID: &str = "crm.customer-accounts.business_record";
const ACCOUNT_STATE_DESCRIPTOR: &[u8] = b"crm.customer-accounts.account.state/v1:account_id,name,status,party_associations[party_id,role],created_at_unix_nanos,updated_at_unix_nanos,version,fields?[workspace_version,values[key,value[kind,value]]]";

pub fn account_state_descriptor_hash() -> [u8; 32] {
    Sha256::digest(ACCOUNT_STATE_DESCRIPTOR).into()
}

pub fn encode_account_state(account: &Account) -> Result<Vec<u8>, SdkError> {
    let bytes = serde_json::to_vec(&AccountState::from(account.snapshot()))
        .map_err(|error| persisted_error(format!("Account state serialization failed: {error}")))?;
    validate_size(&bytes)?;
    Ok(bytes)
}

// Diagnostics only: these trusted literal labels do not define another state schema.
const ACCOUNT_JSON_DIAGNOSTIC_FIELDS: &[&str] = &[
    "account_id",
    "name",
    "status",
    "party_associations",
    "party_id",
    "role",
    "created_at_unix_nanos",
    "updated_at_unix_nanos",
    "version",
    "fields",
    "workspace_version",
    "values",
    "key",
    "value",
    "kind",
];

pub fn decode_account_state(bytes: &[u8]) -> Result<Account, SdkError> {
    validate_size(bytes)?;
    let state: AccountState = crm_module_sdk::decode_json(bytes, ACCOUNT_JSON_DIAGNOSTIC_FIELDS)
        .map_err(|diagnostic| {
            persisted_error(format!("Account state JSON is invalid: {diagnostic}"))
        })?;
    Account::rehydrate(state.try_into()?)
        .map_err(|error| persisted_error(format!("{}: {}", error.code, error.safe_message)))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountState {
    account_id: String,
    name: String,
    status: AccountStatusState,
    party_associations: Vec<AccountPartyAssociationState>,
    created_at_unix_nanos: i64,
    updated_at_unix_nanos: i64,
    version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fields: Option<AccountFieldState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AccountPartyAssociationState {
    party_id: String,
    role: AccountPartyRoleState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum AccountStatusState {
    Active,
    Inactive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum AccountPartyRoleState {
    Primary,
    Member,
}

impl From<AccountSnapshot> for AccountState {
    fn from(value: AccountSnapshot) -> Self {
        Self {
            account_id: value.account_id.as_str().to_owned(),
            name: value.name,
            status: value.status.into(),
            party_associations: value
                .party_associations
                .into_iter()
                .map(AccountPartyAssociationState::from)
                .collect(),
            created_at_unix_nanos: value.created_at_unix_nanos,
            updated_at_unix_nanos: value.updated_at_unix_nanos,
            version: value.version,
            fields: value.fields,
        }
    }
}

impl TryFrom<AccountState> for AccountSnapshot {
    type Error = SdkError;

    fn try_from(value: AccountState) -> Result<Self, Self::Error> {
        Ok(Self {
            account_id: AccountId::try_new(value.account_id)
                .map_err(|error| persisted_error(error.to_string()))?,
            name: value.name,
            status: value.status.into(),
            party_associations: value
                .party_associations
                .into_iter()
                .map(AccountPartyAssociation::try_from)
                .collect::<Result<Vec<_>, _>>()?,
            created_at_unix_nanos: value.created_at_unix_nanos,
            updated_at_unix_nanos: value.updated_at_unix_nanos,
            version: value.version,
            fields: value.fields,
        })
    }
}

impl From<AccountPartyAssociation> for AccountPartyAssociationState {
    fn from(value: AccountPartyAssociation) -> Self {
        Self {
            party_id: value.party().as_str().to_owned(),
            role: value.role().into(),
        }
    }
}

impl TryFrom<AccountPartyAssociationState> for AccountPartyAssociation {
    type Error = SdkError;

    fn try_from(value: AccountPartyAssociationState) -> Result<Self, Self::Error> {
        Ok(AccountPartyAssociation::new(
            PartyReference::try_new(value.party_id)
                .map_err(|error| persisted_error(error.to_string()))?,
            value.role.into(),
        ))
    }
}

impl From<AccountStatus> for AccountStatusState {
    fn from(value: AccountStatus) -> Self {
        match value {
            AccountStatus::Active => Self::Active,
            AccountStatus::Inactive => Self::Inactive,
        }
    }
}

impl From<AccountStatusState> for AccountStatus {
    fn from(value: AccountStatusState) -> Self {
        match value {
            AccountStatusState::Active => Self::Active,
            AccountStatusState::Inactive => Self::Inactive,
        }
    }
}

impl From<AccountPartyRole> for AccountPartyRoleState {
    fn from(value: AccountPartyRole) -> Self {
        match value {
            AccountPartyRole::Primary => Self::Primary,
            AccountPartyRole::Member => Self::Member,
        }
    }
}

impl From<AccountPartyRoleState> for AccountPartyRole {
    fn from(value: AccountPartyRoleState) -> Self {
        match value {
            AccountPartyRoleState::Primary => Self::Primary,
            AccountPartyRoleState::Member => Self::Member,
        }
    }
}

fn validate_size(bytes: &[u8]) -> Result<(), SdkError> {
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > ACCOUNT_STATE_MAXIMUM_BYTES {
        return Err(persisted_error(format!(
            "Account state exceeds the maximum of {ACCOUNT_STATE_MAXIMUM_BYTES} bytes"
        )));
    }
    Ok(())
}

fn persisted_error(message: impl Into<String>) -> SdkError {
    SdkError::new(
        "CUSTOMER_ACCOUNTS_PERSISTED_STATE_INVALID",
        ErrorCategory::Internal,
        false,
        "The persisted Account state is invalid.",
    )
    .with_internal_reference(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn persisted_json_diagnostics_never_echo_private_keys_or_values() {
        let invalid = br#"{"private-471-key":"secret-471-payload","version":"secret-471-value"}"#;
        let error = decode_account_state(invalid).unwrap_err();
        assert_eq!(error.code, "CUSTOMER_ACCOUNTS_PERSISTED_STATE_INVALID");
        let diagnostic = format!("{error:?}");
        for sensitive in ["private-471-key", "secret-471-payload", "secret-471-value"] {
            assert!(!diagnostic.contains(sensitive));
        }
    }

    use crate::domain::CreateAccount;

    fn account() -> Account {
        Account::create(CreateAccount {
            account_id: AccountId::try_new("account-persisted-1").unwrap(),
            name: "Northwind Customer Group".to_owned(),
            party_associations: vec![
                AccountPartyAssociation::new(
                    PartyReference::try_new("party-org-northwind").unwrap(),
                    AccountPartyRole::Primary,
                ),
                AccountPartyAssociation::new(
                    PartyReference::try_new("party-person-buyer").unwrap(),
                    AccountPartyRole::Member,
                ),
            ],
            occurred_at_unix_nanos: 10,
        })
        .unwrap()
    }

    #[test]
    fn round_trip_preserves_exact_state_and_schema_hash() {
        let value = account();
        let encoded = encode_account_state(&value).unwrap();
        let decoded = decode_account_state(&encoded).unwrap();

        assert_eq!(decoded, value);
        assert_ne!(account_state_descriptor_hash(), [0; 32]);
    }

    #[test]
    fn typed_fields_share_original_version_and_persist_exact_publication() {
        use crate::domain::{AccountField, AccountFieldEntry, AccountFieldKind, AccountFieldValue};
        let definitions = [AccountField {
            key: "score".into(),
            label: "Score".into(),
            kind: AccountFieldKind::Integer,
            required: true,
            text_max_length: None,
            integer_min: Some(0),
            integer_max: Some(10),
            calculation: None,
            subject_disclosable: false,
        }];
        let values = |value| {
            vec![AccountFieldEntry {
                key: "score".into(),
                value: AccountFieldValue::Integer(value),
            }]
        };
        let mut record = account();
        let historical = encode_account_state(&record).unwrap();
        assert!(!String::from_utf8_lossy(&historical).contains("\"fields\""));
        let command = |record: &Account, expected_version, at| crate::domain::UpdateAccount {
            expected_version,
            name: record.name().to_owned(),
            status: record.status(),
            party_associations: record.party_associations().to_vec(),
            occurred_at_unix_nanos: at,
        };
        let first = command(&record, 1, 11);
        record
            .apply_update_with_fields(first, 7, &definitions, values(0))
            .unwrap();
        assert_eq!(record.version(), 2);
        assert_eq!(record.fields().unwrap().workspace_version(), 7);
        assert_eq!(record.fields().unwrap().values(), values(0).as_slice());
        let persisted = encode_account_state(&record).unwrap();
        assert_eq!(decode_account_state(&persisted).unwrap(), record);
        assert_eq!(decode_account_state(&historical).unwrap(), account());
        let unchanged = record.clone();
        let invalid = command(&record, 2, 12);
        assert_eq!(
            record
                .apply_update_with_fields(invalid, 8, &definitions, values(11))
                .unwrap_err()
                .code,
            "CUSTOMER_ACCOUNTS_FIELD_VALUE_INVALID"
        );
        let stale = command(&record, 1, 12);
        assert_eq!(
            record
                .apply_update_with_fields(stale, 8, &definitions, values(1))
                .unwrap_err()
                .code,
            "CUSTOMER_ACCOUNTS_VERSION_CONFLICT"
        );
        assert_eq!(record, unchanged);
        let mut ordinary = command(&record, 2, 12);
        ordinary.name = "Renamed account".into();
        record.apply_update(ordinary).unwrap();
        assert_eq!(record.fields(), unchanged.fields());
        let minimized = command(&record, 3, 13);
        record.apply_minimization(minimized).unwrap();
        assert_eq!(record.version(), 4);
        assert!(record.fields().is_none());
        assert_eq!(decode_account_state(&persisted).unwrap(), unchanged);
    }

    #[test]
    fn persisted_field_shape_rejects_invalid_revision_and_duplicate_keys() {
        let record = account();
        let encoded = encode_account_state(&record).unwrap();
        let original: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        for fields in [
            serde_json::json!({"workspace_version": 0, "values": []}),
            serde_json::json!({"workspace_version": 1, "values": [
                {"key":"flag","value":{"kind":"boolean","value":false}},
                {"key":"flag","value":{"kind":"boolean","value":true}}
            ]}),
        ] {
            let mut corrupted = original.clone();
            corrupted["fields"] = fields;
            assert_eq!(
                decode_account_state(&serde_json::to_vec(&corrupted).unwrap())
                    .unwrap_err()
                    .code,
                "CUSTOMER_ACCOUNTS_PERSISTED_STATE_INVALID"
            );
        }
    }

    #[test]
    fn rejects_unknown_persisted_fields_and_invalid_domain_state() {
        let unknown = br#"{"account_id":"account-1","name":"Acme","status":"active","party_associations":[{"party_id":"party-1","role":"primary"}],"created_at_unix_nanos":1,"updated_at_unix_nanos":1,"version":1,"unexpected":true}"#;
        assert_eq!(
            decode_account_state(unknown).unwrap_err().code,
            "CUSTOMER_ACCOUNTS_PERSISTED_STATE_INVALID"
        );

        let no_primary = br#"{"account_id":"account-1","name":"Acme","status":"active","party_associations":[{"party_id":"party-1","role":"member"}],"created_at_unix_nanos":1,"updated_at_unix_nanos":1,"version":1}"#;
        assert_eq!(
            decode_account_state(no_primary).unwrap_err().code,
            "CUSTOMER_ACCOUNTS_PERSISTED_STATE_INVALID"
        );
    }
}
