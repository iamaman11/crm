//! Deterministic owner-side codecs and idempotency helpers. D1 access is
//! deliberately kept in the Worker adapter; this module has no SQL client.

use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{de::DeserializeOwned, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MutationReceipt {
    pub key: String,
    pub digest: String,
    pub resource_kind: String,
    pub resource_id: String,
    pub version: i64,
    pub state: String,
    pub original_request_id: String,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Customer Success persistence input.",
    )
}

pub fn validate_idempotency_key(key: &str) -> Result<(), SdkError> {
    if !(8..=120).contains(&key.len()) || key.trim() != key {
        return Err(invalid("CUSTOMER_SUCCESS_IDEMPOTENCY_KEY_INVALID"));
    }
    Ok(())
}

pub fn mutation_digest<T: Serialize>(
    operation: &str,
    resource_id: &str,
    actor: &str,
    command: &T,
) -> Result<String, SdkError> {
    if operation.trim().is_empty() || resource_id.trim().is_empty() || actor.trim().is_empty() {
        return Err(invalid("CUSTOMER_SUCCESS_DIGEST_INPUT_INVALID"));
    }
    let bytes = serde_json::to_vec(&(operation, resource_id, actor, command))
        .map_err(|_| invalid("CUSTOMER_SUCCESS_DIGEST_ENCODE_FAILED"))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

pub fn encode_snapshot<T: Serialize>(value: &T) -> Result<String, SdkError> {
    serde_json::to_string(value).map_err(|_| invalid("CUSTOMER_SUCCESS_SNAPSHOT_ENCODE_FAILED"))
}

pub fn decode_snapshot<T: DeserializeOwned>(value: &str) -> Result<T, SdkError> {
    serde_json::from_str(value).map_err(|_| invalid("CUSTOMER_SUCCESS_SNAPSHOT_DECODE_FAILED"))
}

pub fn replay<T: DeserializeOwned>(
    receipt: &MutationReceipt,
    expected_digest: &str,
    expected_kind: &str,
    expected_id: &str,
) -> Result<T, SdkError> {
    if receipt.digest != expected_digest
        || receipt.resource_kind != expected_kind
        || receipt.resource_id != expected_id
        || receipt.version <= 0
    {
        return Err(SdkError::new(
            "CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
            false,
            "The idempotency key was already used for a different command.",
        ));
    }
    decode_snapshot(&receipt.state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
    struct State {
        id: String,
        version: i64,
    }

    #[test]
    fn snapshot_round_trip_is_typed_and_deterministic() {
        let value = State {
            id: "plan-a".into(),
            version: 2,
        };
        let encoded = encode_snapshot(&value).unwrap();
        assert_eq!(decode_snapshot::<State>(&encoded).unwrap(), value);
        assert_eq!(encoded, encode_snapshot(&value).unwrap());
    }

    #[test]
    fn idempotency_digest_binds_operation_resource_actor_and_payload() {
        let command = State {
            id: "plan-a".into(),
            version: 1,
        };
        let digest = mutation_digest("create", "plan-a", "admin@example.test", &command).unwrap();
        assert_eq!(
            digest,
            mutation_digest("create", "plan-a", "admin@example.test", &command).unwrap()
        );
        assert_ne!(
            digest,
            mutation_digest("update", "plan-a", "admin@example.test", &command).unwrap()
        );
        assert_ne!(
            digest,
            mutation_digest("create", "plan-a", "viewer@example.test", &command).unwrap()
        );
    }

    #[test]
    fn receipt_replay_requires_exact_command_identity() {
        let value = State {
            id: "plan-a".into(),
            version: 1,
        };
        let encoded = encode_snapshot(&value).unwrap();
        let receipt = MutationReceipt {
            key: "idempotency-1".into(),
            digest: "digest".into(),
            resource_kind: "plan".into(),
            resource_id: "plan-a".into(),
            version: 1,
            state: encoded,
            original_request_id: "request-1".into(),
        };
        assert_eq!(
            replay::<State>(&receipt, "digest", "plan", "plan-a").unwrap(),
            value
        );
        assert!(replay::<State>(&receipt, "other", "plan", "plan-a").is_err());
    }
}
