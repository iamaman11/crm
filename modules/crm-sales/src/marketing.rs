//! Sales-owned marketing membership; source Accounts stay in the Account owner.
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};

pub const MAX_SEGMENT_MEMBERS: usize = 500;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid marketing segment.",
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SegmentAccountStatus {
    Active,
    Inactive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SegmentSelection {
    Static {
        account_ids: Vec<String>,
    },
    Dynamic {
        search: String,
        search_key: String,
        status: Option<SegmentAccountStatus>,
    },
}

impl SegmentSelection {
    pub fn static_accounts(mut account_ids: Vec<String>) -> Result<Self, SdkError> {
        if account_ids.len() > MAX_SEGMENT_MEMBERS {
            return Err(invalid("SALES_SEGMENT_TOO_LARGE"));
        }
        for id in &account_ids {
            crate::territories::check_id(id)?;
        }
        account_ids.sort();
        if account_ids.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(invalid("SALES_SEGMENT_DUPLICATE_ACCOUNT"));
        }
        Ok(Self::Static { account_ids })
    }

    pub fn dynamic(
        search: String,
        status: Option<SegmentAccountStatus>,
    ) -> Result<Self, SdkError> {
        if search.trim() != search
            || search.chars().count() > 200
            || search.chars().any(char::is_control)
        {
            return Err(invalid("SALES_SEGMENT_SEARCH_INVALID"));
        }
        let search_key = crm_core_contracts::nfc_text_key(&search);
        Ok(Self::Dynamic {
            search,
            search_key,
            status,
        })
    }

    pub fn validate(&self) -> Result<(), SdkError> {
        let canonical = match self {
            Self::Static { account_ids } => Self::static_accounts(account_ids.clone())?,
            Self::Dynamic { search, status, .. } => Self::dynamic(search.clone(), *status)?,
        };
        if canonical != *self {
            return Err(invalid("SALES_SEGMENT_SELECTION_NOT_CANONICAL"));
        }
        Ok(())
    }
}

/// No copied contact value, profile or synthetic delivery fact. The source
/// account revision and primary Party identify the membership decision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SegmentMember {
    pub account_id: String,
    pub account_version: i64,
    pub party_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SegmentSnapshot {
    pub segment_id: String,
    pub name: String,
    pub version: i64,
    pub captured_at: i64,
    pub selection: SegmentSelection,
    pub members: Vec<SegmentMember>,
}

impl SegmentSnapshot {
    pub fn validate(&self) -> Result<(), SdkError> {
        crate::territories::check_id(&self.segment_id)?;
        if self.name.is_empty()
            || self.name != self.name.trim()
            || self.name.chars().count() > 240
            || self.name.chars().any(char::is_control)
            || self.version <= 0
            || self.captured_at <= 0
            || self.members.len() > MAX_SEGMENT_MEMBERS
        {
            return Err(invalid("SALES_SEGMENT_INVALID"));
        }
        self.selection.validate()?;
        for member in &self.members {
            crate::territories::check_id(&member.account_id)?;
            crate::territories::check_id(&member.party_id)?;
            if member.account_version <= 0 {
                return Err(invalid("SALES_SEGMENT_SOURCE_VERSION_INVALID"));
            }
        }
        if self
            .members
            .windows(2)
            .any(|pair| pair[0].account_id >= pair[1].account_id)
        {
            return Err(invalid("SALES_SEGMENT_MEMBERS_NOT_CANONICAL"));
        }
        if let SegmentSelection::Static { account_ids } = &self.selection
            && !account_ids
                .iter()
                .map(String::as_str)
                .eq(self.members.iter().map(|member| member.account_id.as_str()))
        {
            return Err(invalid("SALES_SEGMENT_STATIC_MEMBERSHIP_MISMATCH"));
        }
        Ok(())
    }

    pub fn revise(
        mut self,
        previous: Option<&Self>,
        expected: Option<i64>,
    ) -> Result<Self, SdkError> {
        if previous.is_some_and(|old| {
            old.segment_id != self.segment_id || old.captured_at > self.captured_at
        }) {
            return Err(invalid("SALES_SEGMENT_REVISION_INVALID"));
        }
        self.version = crate::territories::next_version(previous.map(|old| old.version), expected)?;
        self.members.sort_by(|a, b| a.account_id.cmp(&b.account_id));
        self.validate()?;
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(id: &str, version: i64) -> SegmentMember {
        SegmentMember {
            account_id: id.into(),
            account_version: version,
            party_id: format!("party-{id}"),
        }
    }

    #[test]
    fn static_membership_is_canonical_and_duplicate_free() {
        let selection = SegmentSelection::static_accounts(vec!["b".into(), "a".into()]).unwrap();
        let initial = SegmentSnapshot {
            segment_id: "segment".into(),
            name: "Accounts".into(),
            version: 1,
            captured_at: 10,
            selection,
            members: vec![member("b", 1), member("a", 1)],
        }
        .revise(None, None)
        .unwrap();
        assert_eq!(initial.members[0].account_id, "a");
        let mut wrong = initial.clone();
        wrong.members.pop();
        assert!(wrong.revise(Some(&initial), Some(1)).is_err());
        assert!(SegmentSelection::static_accounts(vec!["a".into(), "a".into()]).is_err());
    }

    #[test]
    fn dynamic_snapshot_revisions_retain_source_versions() {
        let initial = SegmentSnapshot {
            segment_id: "dynamic".into(),
            name: "Active".into(),
            version: 1,
            captured_at: 10,
            selection: SegmentSelection::dynamic(
                "test".into(),
                Some(SegmentAccountStatus::Active),
            )
            .unwrap(),
            members: vec![member("a", 2)],
        }
        .revise(None, None)
        .unwrap();
        let mut updated = initial.clone();
        updated.captured_at = 20;
        updated.members = vec![member("b", 3)];
        assert!(updated.clone().revise(Some(&initial), Some(2)).is_err());
        let next = updated.revise(Some(&initial), Some(1)).unwrap();
        assert_eq!(next.version, 2);
        assert_eq!(initial.members[0].account_version, 2);
        assert_eq!(next.members[0].account_id, "b");
    }
}
