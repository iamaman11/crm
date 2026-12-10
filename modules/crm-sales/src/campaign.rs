//! Marketing campaign editions and stable audience allocation.
use crate::marketing::{SegmentMember, SegmentSnapshot};
use crm_core_contracts::CurrencyCode;
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid marketing campaign.",
    )
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CampaignStatus {
    Draft,
    Active,
    Paused,
    Completed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditionRef {
    pub id: String,
    pub version: i64,
}
impl EditionRef {
    pub fn validate(&self) -> Result<(), SdkError> {
        crate::territories::check_id(&self.id)?;
        if self.version <= 0 {
            return Err(invalid("SALES_CAMPAIGN_REFERENCE_INVALID"));
        }
        Ok(())
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    pub currency: String,
    pub minor_units: i64,
}
impl Budget {
    pub fn validate(&self) -> Result<(), SdkError> {
        CurrencyCode::try_new(self.currency.clone())
            .map_err(|_| invalid("SALES_CAMPAIGN_CURRENCY_INVALID"))?;
        if self.minor_units < 0 {
            return Err(invalid("SALES_CAMPAIGN_AMOUNT_INVALID"));
        }
        Ok(())
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CampaignDefinition {
    pub campaign_id: String,
    pub name: String,
    pub goal: String,
    pub parent_id: Option<String>,
    pub segment: EditionRef,
    pub journey: Option<EditionRef>,
    pub status: CampaignStatus,
    pub budget: Budget,
    pub control_bps: u32,
    pub variant_name: String,
    pub suppressed_party_ids: Vec<String>,
}
fn label(v: &str, max: usize) -> bool {
    !v.is_empty() && v == v.trim() && v.chars().count() <= max && !v.chars().any(char::is_control)
}
impl CampaignDefinition {
    pub fn validate(&self) -> Result<(), SdkError> {
        crate::territories::check_id(&self.campaign_id)?;
        if !label(&self.name, 240)
            || !label(&self.goal, 500)
            || !label(&self.variant_name, 120)
            || self.control_bps > 10000
            || self.suppressed_party_ids.len() > crate::marketing::MAX_SEGMENT_MEMBERS
        {
            return Err(invalid("SALES_CAMPAIGN_DEFINITION_INVALID"));
        }
        if let Some(parent) = &self.parent_id {
            crate::territories::check_id(parent)?;
            if parent == &self.campaign_id {
                return Err(invalid("SALES_CAMPAIGN_PARENT_INVALID"));
            }
        }
        self.segment.validate()?;
        if let Some(journey) = &self.journey {
            journey.validate()?;
        }
        self.budget.validate()?;
        for id in &self.suppressed_party_ids {
            crate::territories::check_id(id)?;
        }
        if self.suppressed_party_ids.windows(2).any(|p| p[0] >= p[1]) {
            return Err(invalid("SALES_CAMPAIGN_SUPPRESSION_INVALID"));
        }
        Ok(())
    }
    pub fn canonical(mut self) -> Result<Self, SdkError> {
        self.suppressed_party_ids.sort();
        self.validate()?;
        Ok(self)
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CampaignCohort {
    Control,
    Treatment,
    Suppressed,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CampaignMember {
    pub source: SegmentMember,
    pub cohort: CampaignCohort,
}
fn cohort(d: &CampaignDefinition, party: &str) -> CampaignCohort {
    if d.suppressed_party_ids
        .binary_search_by(|id| id.as_str().cmp(party))
        .is_ok()
    {
        return CampaignCohort::Suppressed;
    }
    let mut hash = Sha256::new();
    for part in [d.campaign_id.as_str(), party] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    let bytes = hash.finalize();
    if u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 10000 < d.control_bps {
        CampaignCohort::Control
    } else {
        CampaignCohort::Treatment
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CampaignVersion {
    pub definition: CampaignDefinition,
    pub version: i64,
    pub members: Vec<CampaignMember>,
}
impl CampaignVersion {
    pub fn validate(&self) -> Result<(), SdkError> {
        self.definition.validate()?;
        if self.version <= 0
            || self.members.len() > crate::marketing::MAX_SEGMENT_MEMBERS
            || self
                .members
                .windows(2)
                .any(|p| p[0].source.account_id >= p[1].source.account_id)
        {
            return Err(invalid("SALES_CAMPAIGN_EDITION_INVALID"));
        }
        for m in &self.members {
            crate::territories::check_id(&m.source.account_id)?;
            crate::territories::check_id(&m.source.party_id)?;
            if m.source.account_version <= 0
                || m.cohort != cohort(&self.definition, &m.source.party_id)
            {
                return Err(invalid("SALES_CAMPAIGN_MEMBER_INVALID"));
            }
        }
        Ok(())
    }
    pub fn publish(
        d: CampaignDefinition,
        previous: Option<&Self>,
        expected: Option<i64>,
        segment: &SegmentSnapshot,
    ) -> Result<Self, SdkError> {
        let d = d.canonical()?;
        segment.validate()?;
        if d.segment.id != segment.segment_id || d.segment.version != segment.version {
            return Err(invalid("SALES_CAMPAIGN_SEGMENT_MISMATCH"));
        }
        if let Some(old) = previous {
            let before = &old.definition;
            if before.campaign_id != d.campaign_id
                || before.parent_id != d.parent_id
                || before.control_bps != d.control_bps
                || before.variant_name != d.variant_name
                || before.status == CampaignStatus::Completed
                || (before.status != CampaignStatus::Draft && d.status == CampaignStatus::Draft)
            {
                return Err(invalid("SALES_CAMPAIGN_TRANSITION_INVALID"));
            }
        }
        if d.suppressed_party_ids
            .iter()
            .any(|id| !segment.members.iter().any(|m| &m.party_id == id))
        {
            return Err(invalid("SALES_CAMPAIGN_SUPPRESSION_OUTSIDE_SEGMENT"));
        }
        let version = crate::territories::next_version(previous.map(|v| v.version), expected)?;
        let members = segment
            .members
            .iter()
            .map(|source| CampaignMember {
                source: source.clone(),
                cohort: cohort(&d, &source.party_id),
            })
            .collect();
        let value = Self {
            definition: d,
            version,
            members,
        };
        value.validate()?;
        Ok(value)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::marketing::SegmentSelection;
    #[test]
    fn stable_cohort_suppression_and_revision() {
        let segment = SegmentSnapshot {
            segment_id: "segment-a".into(),
            name: "Audience".into(),
            version: 1,
            captured_at: 1,
            selection: SegmentSelection::static_accounts(vec![
                "account-a".into(),
                "account-b".into(),
            ])
            .unwrap(),
            members: vec![
                SegmentMember {
                    account_id: "account-a".into(),
                    account_version: 1,
                    party_id: "party-a".into(),
                },
                SegmentMember {
                    account_id: "account-b".into(),
                    account_version: 2,
                    party_id: "party-b".into(),
                },
            ],
        };
        let draft = CampaignDefinition {
            campaign_id: "campaign-a".into(),
            name: "Launch".into(),
            goal: "Qualified account".into(),
            parent_id: None,
            segment: EditionRef {
                id: segment.segment_id.clone(),
                version: 1,
            },
            journey: None,
            status: CampaignStatus::Active,
            budget: Budget {
                currency: "EUR".into(),
                minor_units: 12500,
            },
            control_bps: 5000,
            variant_name: "B".into(),
            suppressed_party_ids: vec!["party-a".into()],
        };
        let first = CampaignVersion::publish(draft.clone(), None, None, &segment).unwrap();
        assert_eq!(first.members[0].cohort, CampaignCohort::Suppressed);
        let mut next = draft.clone();
        next.status = CampaignStatus::Paused;
        next.budget.minor_units = 13000;
        let second = CampaignVersion::publish(next, Some(&first), Some(1), &segment).unwrap();
        assert_eq!(first.members, second.members);
        assert_eq!(first.definition.budget.minor_units, 12500);
        let mut wrong = draft;
        wrong.control_bps = 0;
        assert!(CampaignVersion::publish(wrong, Some(&first), Some(1), &segment).is_err());
    }
}
