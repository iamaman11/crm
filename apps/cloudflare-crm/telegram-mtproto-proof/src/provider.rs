//! Redacted MTProto error classification for the bounded transport proof.
use grammers_mtsender::InvocationError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProviderHold {
    FloodWait { seconds: Option<u32> },
    PeerFlood,
    ReauthRequired,
}

impl ProviderHold {
    pub(crate) fn from_error(error: &InvocationError) -> Option<Self> {
        let InvocationError::Rpc(rpc) = error else {
            return None;
        };
        match rpc.name.as_str() {
            "FLOOD_WAIT" | "FLOOD_PREMIUM_WAIT" if rpc.code == 420 => {
                Some(Self::FloodWait { seconds: rpc.value })
            }
            "PEER_FLOOD" => Some(Self::PeerFlood),
            "AUTH_KEY_UNREGISTERED"
            | "AUTH_KEY_INVALID"
            | "AUTH_KEY_DUPLICATED"
            | "SESSION_REVOKED"
            | "SESSION_EXPIRED"
            | "USER_DEACTIVATED" => Some(Self::ReauthRequired),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_mtsender::RpcError;

    fn error(code: i32, name: &str, value: Option<u32>) -> InvocationError {
        InvocationError::Rpc(RpcError {
            code,
            name: name.into(),
            value,
            caused_by: None,
        })
    }

    #[test]
    fn exact_provider_holds_are_redacted_and_fail_closed() {
        assert_eq!(
            ProviderHold::from_error(&error(420, "FLOOD_WAIT", Some(31))),
            Some(ProviderHold::FloodWait { seconds: Some(31) })
        );
        assert_eq!(
            ProviderHold::from_error(&error(420, "FLOOD_WAIT", None)),
            Some(ProviderHold::FloodWait { seconds: None })
        );
        assert_eq!(
            ProviderHold::from_error(&error(400, "PEER_FLOOD", None)),
            Some(ProviderHold::PeerFlood)
        );
        for name in [
            "AUTH_KEY_UNREGISTERED",
            "AUTH_KEY_INVALID",
            "AUTH_KEY_DUPLICATED",
            "SESSION_REVOKED",
            "SESSION_EXPIRED",
            "USER_DEACTIVATED",
        ] {
            assert_eq!(
                ProviderHold::from_error(&error(401, name, None)),
                Some(ProviderHold::ReauthRequired)
            );
        }
        assert_eq!(
            ProviderHold::from_error(&error(500, "INTERNAL", None)),
            None
        );
        assert_eq!(
            ProviderHold::from_error(&error(400, "FLOOD_WAIT", Some(1))),
            None
        );
    }
}
