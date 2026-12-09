//! Exact issued artifact distribution and signature observations. No provider
//! calls or inferred signature, payment, contract or subscription transitions.
use super::{DomainResult, required, valid_id};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignatureState {
    NotRequested,
    Requested,
    Pending,
    Confirmed,
    Rejected,
    Expired,
    Cancelled,
    Unknown,
}

impl SignatureState {
    pub fn open(self) -> bool {
        matches!(self, Self::Requested | Self::Pending | Self::Unknown)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceOrigin {
    Manual,
    Fixture,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub state: SignatureState,
    pub origin: EvidenceOrigin,
    pub signer: String,
    pub artifact_sha256: String,
    pub envelope_reference: String,
    pub event_reference: String,
    pub sequence: i64,
}

fn human(value: &str) -> bool {
    value == value.trim()
        && value == value.to_lowercase()
        && value.len() <= 254
        && value.contains('@')
        && !value.starts_with("service:")
        && !value.starts_with('@')
        && !value.ends_with('@')
        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delivery {
    pub id: String,
    pub document_id: String,
    pub document_version: i64,
    pub artifact_sha256: String,
    pub recipient: String,
    pub expires_at_ms: i64,
    pub version: i64,
    pub revoked: bool,
    pub signature_state: SignatureState,
    pub observation: Option<Observation>,
}

#[derive(Clone, Debug, Serialize)]
pub enum Change {
    Revoke,
    Observe(Observation),
    CancelSignature,
    ExpireSignature,
}

impl Delivery {
    pub fn validate_new(&self, now: i64) -> DomainResult<()> {
        if !valid_id(&self.id)
            || !valid_id(&self.document_id)
            || self.document_version < 1
            || !digest(&self.artifact_sha256)
            || !human(&self.recipient)
            || self.expires_at_ms <= now
            || self.version != 1
            || self.revoked
            || self.observation.is_some()
            || !matches!(
                self.signature_state,
                SignatureState::NotRequested | SignatureState::Requested
            )
        {
            return Err("DOCUMENT_DELIVERY_INVALID");
        }
        Ok(())
    }

    pub fn change(&self, command: Change, now: i64) -> DomainResult<Self> {
        let mut next = self.clone();
        next.version = self
            .version
            .checked_add(1)
            .ok_or("DOCUMENT_DELIVERY_VERSION_CONFLICT")?;
        match command {
            Change::Revoke if !self.revoked => next.revoked = true,
            Change::CancelSignature if self.signature_state.open() => {
                next.signature_state = SignatureState::Cancelled;
            }
            Change::ExpireSignature if self.signature_state.open() && now >= self.expires_at_ms => {
                next.signature_state = SignatureState::Expired;
            }
            Change::Observe(value) if self.signature_state.open() => {
                if value.signer != self.recipient
                    || value.artifact_sha256 != self.artifact_sha256
                    || !matches!(
                        value.state,
                        SignatureState::Pending
                            | SignatureState::Unknown
                            | SignatureState::Confirmed
                            | SignatureState::Rejected
                            | SignatureState::Cancelled
                            | SignatureState::Expired
                    )
                    || value.sequence <= 0
                    || !valid_id(&value.envelope_reference)
                    || !valid_id(&value.event_reference)
                    || (value.origin == EvidenceOrigin::Fixture
                        && !value.envelope_reference.starts_with("fixture:"))
                    || self.observation.as_ref().is_some_and(|prior| {
                        prior.origin != value.origin
                            || prior.envelope_reference != value.envelope_reference
                            || prior.sequence >= value.sequence
                    })
                {
                    return Err("DOCUMENT_SIGNATURE_OBSERVATION_INVALID");
                }
                next.signature_state = value.state;
                next.observation = Some(value);
            }
            _ => return Err("DOCUMENT_DELIVERY_TRANSITION_CONFLICT"),
        }
        Ok(next)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArtifactPolicy {
    pub document_id: String,
    pub document_version: i64,
    pub artifact_sha256: String,
    pub version: i64,
    pub retain_until_ms: Option<i64>,
    pub legal_hold: bool,
    pub quarantined: bool,
    pub reason: String,
}

impl ArtifactPolicy {
    pub fn validate(&self, prior: Option<&Self>) -> DomainResult<()> {
        if !valid_id(&self.document_id)
            || self.document_version < 1
            || self.version != prior.map_or(1, |p| p.version.saturating_add(1))
            || !digest(&self.artifact_sha256)
            || self.retain_until_ms.is_some_and(|time| time <= 0)
        {
            return Err("DOCUMENT_ARTIFACT_POLICY_INVALID");
        }
        required(&self.reason, 2000)?;
        if let Some(p) = prior {
            if p.document_id != self.document_id
                || p.document_version != self.document_version
                || p.artifact_sha256 != self.artifact_sha256
                || ((p.legal_hold || self.legal_hold)
                    && self.retain_until_ms.unwrap_or(i64::MAX)
                        < p.retain_until_ms.unwrap_or(i64::MAX))
            {
                return Err("DOCUMENT_ARTIFACT_POLICY_CONFLICT");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legal_hold_cannot_be_released_or_enabled_with_shorter_retention() {
        let held = ArtifactPolicy {
            document_id: "document".into(),
            document_version: 1,
            artifact_sha256: "a".repeat(64),
            version: 1,
            retain_until_ms: Some(10_000),
            legal_hold: true,
            quarantined: false,
            reason: "Active legal hold".into(),
        };
        let release_and_shorten = ArtifactPolicy {
            version: 2,
            retain_until_ms: Some(5_000),
            legal_hold: false,
            reason: "Attempt to release and shorten".into(),
            ..held.clone()
        };
        assert!(release_and_shorten.validate(Some(&held)).is_err());

        let unheld = ArtifactPolicy {
            legal_hold: false,
            reason: "Ordinary retention".into(),
            ..held.clone()
        };
        let enable_and_shorten = ArtifactPolicy {
            version: 2,
            retain_until_ms: Some(5_000),
            legal_hold: true,
            reason: "Attempt to enable hold after shortening".into(),
            ..unheld.clone()
        };
        assert!(enable_and_shorten.validate(Some(&unheld)).is_err());

        let release_without_shortening = ArtifactPolicy {
            version: 2,
            legal_hold: false,
            reason: "Release after retaining the protected period".into(),
            ..held.clone()
        };
        assert!(release_without_shortening.validate(Some(&held)).is_ok());
    }

    #[test]
    fn exact_signature_observations_and_terminal_state() {
        let delivery = Delivery {
            id: "delivery".into(),
            document_id: "document".into(),
            document_version: 2,
            artifact_sha256: "a".repeat(64),
            recipient: "buyer@example.test".into(),
            expires_at_ms: 100,
            version: 1,
            revoked: false,
            signature_state: SignatureState::Requested,
            observation: None,
        };
        delivery.validate_new(10).unwrap();
        let value = Observation {
            state: SignatureState::Unknown,
            origin: EvidenceOrigin::Fixture,
            signer: delivery.recipient.clone(),
            artifact_sha256: delivery.artifact_sha256.clone(),
            envelope_reference: "fixture:envelope".into(),
            event_reference: "fixture-event-1".into(),
            sequence: 1,
        };
        let unknown = delivery.change(Change::Observe(value.clone()), 11).unwrap();
        assert_eq!(unknown.signature_state, SignatureState::Unknown);
        let mut confirmed = value;
        confirmed.state = SignatureState::Confirmed;
        assert!(
            unknown
                .change(Change::Observe(confirmed.clone()), 12)
                .is_err()
        );
        confirmed.sequence = 2;
        confirmed.event_reference = "fixture-event-2".into();
        let signed = unknown.change(Change::Observe(confirmed), 12).unwrap();
        assert_eq!(signed.signature_state, SignatureState::Confirmed);
        assert!(signed.change(Change::CancelSignature, 13).is_err());
        assert!(signed.change(Change::Revoke, 13).unwrap().revoked);
        assert!(delivery.change(Change::ExpireSignature, 99).is_err());
        assert_eq!(
            delivery
                .change(Change::ExpireSignature, 100)
                .unwrap()
                .signature_state,
            SignatureState::Expired
        );
    }
}
