//! Quote-owned, revision-pinned grants for signed human principals.
//! Member version zero denotes explicit external recipient authority; it never enrolls staff.
//! A check is current evidence, not a token authorizing a future write.
use crate::quotes::QuoteStatus;
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteGrantAction {
    ViewQuote,
    AcceptQuote,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteGrantIssue {
    pub quote_revision: i64,
    pub quote_version: i64,
    pub subject: String,
    pub action: QuoteGrantAction,
    pub expires_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuoteGrantAuthority {
    pub tenant: String,
    pub quote_id: String,
    pub quote_revision: i64,
    pub quote_version: i64,
    pub quote_status: QuoteStatus,
    pub quote_expires_at_unix_nanos: i64,
    pub subject: String,
    pub member_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteGrant {
    pub grant_id: String,
    pub tenant: String,
    pub quote_id: String,
    pub quote_revision: i64,
    pub quote_version: i64,
    pub subject: String,
    pub member_version: i64,
    pub action: QuoteGrantAction,
    pub expires_at_unix_nanos: i64,
    pub issued_by: String,
    pub issued_at_unix_nanos: i64,
    pub version: i64,
    pub revoked_by: Option<String>,
    pub revoked_at_unix_nanos: Option<i64>,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid quote grant.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Quote grant state changed.",
    )
}

fn human(value: &str) -> bool {
    value == value.trim()
        && value.len() <= 254
        && value.contains('@')
        && !value.starts_with("service:")
        && !value.starts_with('@')
        && !value.ends_with('@')
        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
}

impl QuoteGrant {
    pub fn issue(
        grant_id: &str,
        input: &QuoteGrantIssue,
        authority: &QuoteGrantAuthority,
        issuer: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        if RecordId::try_new(grant_id).is_err()
            || grant_id != grant_id.trim()
            || grant_id.contains('/')
            || !human(&input.subject)
            || issuer.trim().is_empty()
            || now <= 0
            || input.expires_at_unix_nanos <= now
        {
            return Err(invalid("SALES_QUOTE_GRANT_INVALID"));
        }
        if authority.quote_revision != input.quote_revision
            || authority.quote_version != input.quote_version
            || authority.quote_status != QuoteStatus::Approved
            || authority.quote_expires_at_unix_nanos < input.expires_at_unix_nanos
            || authority.subject != input.subject
            || authority.member_version < 0
        {
            return Err(conflict("SALES_QUOTE_GRANT_AUTHORITY_CHANGED"));
        }
        if input.action == QuoteGrantAction::AcceptQuote && authority.member_version != 0 {
            return Err(invalid("SALES_QUOTE_GRANT_BUYER_REQUIRED"));
        }
        Ok(Self {
            grant_id: grant_id.to_owned(),
            tenant: authority.tenant.clone(),
            quote_id: authority.quote_id.clone(),
            quote_revision: authority.quote_revision,
            quote_version: authority.quote_version,
            subject: authority.subject.clone(),
            member_version: authority.member_version,
            action: input.action,
            expires_at_unix_nanos: input.expires_at_unix_nanos,
            issued_by: issuer.to_owned(),
            issued_at_unix_nanos: now,
            version: 1,
            revoked_by: None,
            revoked_at_unix_nanos: None,
        })
    }

    pub fn revoke(&self, expected: i64, actor: &str, now: i64) -> Result<Self, SdkError> {
        if expected != self.version || self.revoked_at_unix_nanos.is_some() {
            return Err(conflict("SALES_QUOTE_GRANT_VERSION_CONFLICT"));
        }
        if actor.trim().is_empty() || now < self.issued_at_unix_nanos {
            return Err(invalid("SALES_QUOTE_GRANT_INVALID"));
        }
        Ok(Self {
            version: self
                .version
                .checked_add(1)
                .ok_or_else(|| conflict("SALES_QUOTE_GRANT_VERSION_EXHAUSTED"))?,
            revoked_by: Some(actor.to_owned()),
            revoked_at_unix_nanos: Some(now),
            ..self.clone()
        })
    }

    pub fn permits(
        &self,
        expected: i64,
        action: QuoteGrantAction,
        authority: &QuoteGrantAuthority,
        now: i64,
    ) -> bool {
        expected == self.version
            && self.revoked_at_unix_nanos.is_none()
            && self.revoked_by.is_none()
            && self.action == action
            && self.tenant == authority.tenant
            && self.quote_id == authority.quote_id
            && self.quote_version == authority.quote_version
            && self.quote_revision == authority.quote_revision
            && authority.quote_status == QuoteStatus::Approved
            && self.subject == authority.subject
            && self.member_version == authority.member_version
            && authority.member_version >= 0
            && (action != QuoteGrantAction::AcceptQuote || self.member_version == 0)
            && now >= self.issued_at_unix_nanos
            && now < self.expires_at_unix_nanos
            && now < authority.quote_expires_at_unix_nanos
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn authority() -> QuoteGrantAuthority {
        QuoteGrantAuthority {
            tenant: "tenant-a".into(),
            quote_id: "quote-a".into(),
            quote_revision: 2,
            quote_version: 4,
            quote_status: QuoteStatus::Approved,
            quote_expires_at_unix_nanos: 100,
            subject: "buyer@example.test".into(),
            member_version: 3,
        }
    }

    #[test]
    fn external_subject_is_explicit_and_never_uses_member_authority() {
        let mut a = authority();
        a.member_version = 0;
        let input = QuoteGrantIssue {
            quote_revision: 2,
            quote_version: 4,
            subject: a.subject.clone(),
            action: QuoteGrantAction::ViewQuote,
            expires_at_unix_nanos: 80,
        };
        let grant = QuoteGrant::issue("external", &input, &a, "admin@example.test", 10).unwrap();
        assert_eq!(grant.member_version, 0);
        assert!(grant.permits(1, input.action, &a, 11));
        a.member_version = 3;
        assert!(!grant.permits(1, input.action, &a, 11));
        a.member_version = -1;
        assert!(QuoteGrant::issue("external", &input, &a, "admin@example.test", 10).is_err());
    }

    #[test]
    fn internal_member_cannot_be_granted_customer_acceptance() {
        let a = authority();
        let input = QuoteGrantIssue {
            quote_revision: 2,
            quote_version: 4,
            subject: a.subject.clone(),
            action: QuoteGrantAction::AcceptQuote,
            expires_at_unix_nanos: 80,
        };
        assert!(QuoteGrant::issue("member-accept", &input, &a, "admin@example.test", 10).is_err());
    }

    #[test]
    fn exact_subject_scope_revision_expiry_and_revoke() {
        let a = authority();
        let input = QuoteGrantIssue {
            quote_revision: 2,
            quote_version: 4,
            subject: a.subject.clone(),
            action: QuoteGrantAction::ViewQuote,
            expires_at_unix_nanos: 80,
        };
        let grant = QuoteGrant::issue("grant-a", &input, &a, "admin@example.test", 10).unwrap();
        assert!(grant.permits(1, input.action, &a, 79));
        assert!(!grant.permits(1, input.action, &a, 80));
        assert!(!grant.permits(1, QuoteGrantAction::AcceptQuote, &a, 20));
        let mut changed = a.clone();
        changed.member_version += 1;
        assert!(!grant.permits(1, input.action, &changed, 20));
        changed = a.clone();
        changed.tenant = "tenant-b".into();
        assert!(!grant.permits(1, input.action, &changed, 20));
        changed = a.clone();
        changed.quote_version += 1;
        assert!(!grant.permits(1, input.action, &changed, 20));
        changed = a.clone();
        changed.subject = "other@example.test".into();
        assert!(!grant.permits(1, input.action, &changed, 20));
        let revoked = grant.revoke(1, "admin@example.test", 30).unwrap();
        assert!(!revoked.permits(1, input.action, &a, 31));
        assert!(!revoked.permits(2, input.action, &a, 31));
        assert!(revoked.revoke(2, "admin@example.test", 40).is_err());
    }
}
