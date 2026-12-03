use std::{collections::HashSet, net::IpAddr, sync::OnceLock};

/// Exact, version-controlled Telegram DC endpoints. Port 443 is mandatory.
/// The same JSON allowlist is consumed by the Cloudflare DO egress gateway.
pub fn is_allowed_telegram_dc(ip: IpAddr, port: u16) -> bool {
    if port != 443 {
        return false;
    }
    static ALLOWED: OnceLock<HashSet<String>> = OnceLock::new();
    let allowed = ALLOWED.get_or_init(|| {
        serde_json::from_str::<Vec<String>>(include_str!(
            "../../telegram-runtime/telegram-dc-allowlist.json"
        ))
        .expect("pinned Telegram DC allowlist must be valid JSON")
        .into_iter()
        .collect()
    });
    allowed.contains(&ip.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_pinned_dc_ips_on_443_are_allowed() {
        assert!(is_allowed_telegram_dc(
            "149.154.167.41".parse().unwrap(),
            443
        ));
        assert!(is_allowed_telegram_dc(
            "2001:b28:f23d:f001::a".parse().unwrap(),
            443
        ));
        assert!(!is_allowed_telegram_dc("1.1.1.1".parse().unwrap(), 443));
        assert!(!is_allowed_telegram_dc(
            "149.154.167.41".parse().unwrap(),
            80
        ));
    }
}
