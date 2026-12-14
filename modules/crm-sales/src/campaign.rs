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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_journey: Option<EditionRef>,
    pub status: CampaignStatus,
    pub budget: Budget,
    pub control_bps: u32,
    pub variant_name: String,
    pub suppressed_party_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ad_plan: Option<AdPlan>,
}
fn label(v: &str, max: usize) -> bool {
    !v.is_empty() && v == v.trim() && v.chars().count() <= max && !v.chars().any(char::is_control)
}
/// An internal plan only. External account ownership and effective
/// delivery must be established by the future adapter, not by this value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdDesiredStatus {
    Draft,
    Active,
    Paused,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdCreative {
    pub id: String,
    pub version: i64,
    pub title: String,
    pub body: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdPlan {
    pub account_ref: String,
    pub starts_at: i64,
    pub ends_at: i64,
    pub daily_limit_minor: i64,
    pub desired_status: AdDesiredStatus,
    pub creatives: Vec<AdCreative>,
}
impl AdPlan {
    fn validate(&self, budget: &Budget) -> Result<(), SdkError> {
        crate::territories::check_id(&self.account_ref)?;
        if self.starts_at <= 0
            || self.ends_at <= self.starts_at
            || self.daily_limit_minor <= 0
            || self.daily_limit_minor > budget.minor_units
            || !(1..=4).contains(&self.creatives.len())
            || self.creatives.windows(2).any(|p| p[0].id >= p[1].id)
        {
            return Err(invalid("SALES_AD_PLAN_INVALID"));
        }
        for creative in &self.creatives {
            crate::territories::check_id(&creative.id)?;
            if creative.version <= 0 || !label(&creative.title, 120) || !label(&creative.body, 2000)
            {
                return Err(invalid("SALES_AD_CREATIVE_INVALID"));
            }
        }
        Ok(())
    }

    fn validate_revision(&self, old: Option<&Self>) -> Result<(), SdkError> {
        if let Some(old) = old {
            if old.account_ref != self.account_ref || old.creatives.len() != self.creatives.len() {
                return Err(invalid("SALES_AD_SCOPE_IMMUTABLE"));
            }
            for (before, after) in old.creatives.iter().zip(&self.creatives) {
                let changed = before.title != after.title || before.body != after.body;
                let expected = before
                    .version
                    .checked_add(i64::from(changed))
                    .ok_or_else(|| invalid("SALES_AD_CREATIVE_VERSION_INVALID"))?;
                if before.id != after.id || after.version != expected {
                    return Err(invalid("SALES_AD_CREATIVE_VERSION_INVALID"));
                }
            }
        } else if self.creatives.iter().any(|c| c.version != 1) {
            return Err(invalid("SALES_AD_CREATIVE_VERSION_INVALID"));
        }
        Ok(())
    }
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
        if let Some(control) = &self.control_journey {
            control.validate()?;
            if self.journey.as_ref().is_none_or(|j| j.id == control.id)
                || !(1..10000).contains(&self.control_bps)
            {
                return Err(invalid("SALES_CAMPAIGN_EXPERIMENT_INVALID"));
            }
        }
        self.budget.validate()?;
        if let Some(ad) = &self.ad_plan {
            ad.validate(&self.budget)?;
        }
        for id in &self.suppressed_party_ids {
            crate::territories::check_id(id)?;
        }
        if self.suppressed_party_ids.windows(2).any(|p| p[0] >= p[1]) {
            return Err(invalid("SALES_CAMPAIGN_SUPPRESSION_INVALID"));
        }
        Ok(())
    }
    pub fn journey_for(&self, cohort: CampaignCohort) -> Option<&EditionRef> {
        match cohort {
            CampaignCohort::Control => self.control_journey.as_ref(),
            CampaignCohort::Treatment => self.journey.as_ref(),
            CampaignCohort::Suppressed => None,
        }
    }
    pub fn canonical(mut self) -> Result<Self, SdkError> {
        self.suppressed_party_ids.sort();
        if let Some(ad) = &mut self.ad_plan {
            ad.creatives.sort_by(|a, b| a.id.cmp(&b.id));
        }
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creative: Option<EditionRef>,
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
fn creative_for(d: &CampaignDefinition, party: &str) -> Option<EditionRef> {
    let ad = d.ad_plan.as_ref()?;
    if cohort(d, party) != CampaignCohort::Treatment {
        return None;
    }
    let mut hash = Sha256::new();
    for part in ["creative", d.campaign_id.as_str(), party] {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part.as_bytes());
    }
    let b = hash.finalize();
    let index = u32::from_be_bytes([b[0], b[1], b[2], b[3]]) as usize % ad.creatives.len();
    let c = &ad.creatives[index];
    Some(EditionRef {
        id: c.id.clone(),
        version: c.version,
    })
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
                || m.creative != creative_for(&self.definition, &m.source.party_id)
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
                || before.control_journey != d.control_journey
                || (before.control_journey.is_some() && before.journey != d.journey)
                || before.status == CampaignStatus::Completed
                || (before.status != CampaignStatus::Draft && d.status == CampaignStatus::Draft)
            {
                return Err(invalid("SALES_CAMPAIGN_TRANSITION_INVALID"));
            }
        }
        let previous_ad = previous.and_then(|v| v.definition.ad_plan.as_ref());
        if let Some(ad) = &d.ad_plan {
            ad.validate_revision(previous_ad)?;
            if previous_ad.is_some_and(|p| p.account_ref != ad.account_ref)
                || previous.is_some_and(|p| {
                    previous_ad.is_some() && p.definition.budget.currency != d.budget.currency
                })
            {
                return Err(invalid("SALES_AD_SCOPE_IMMUTABLE"));
            }
        } else if previous_ad.is_some() {
            return Err(invalid("SALES_AD_PLAN_RETAINED"));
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
                creative: creative_for(&d, &source.party_id),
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
            control_journey: None,
            status: CampaignStatus::Active,
            budget: Budget {
                currency: "EUR".into(),
                minor_units: 12500,
            },
            control_bps: 5000,
            variant_name: "B".into(),
            suppressed_party_ids: vec!["party-a".into()],
            ad_plan: None,
        };
        let first = CampaignVersion::publish(draft.clone(), None, None, &segment).unwrap();
        assert_eq!(first.members[0].cohort, CampaignCohort::Suppressed);
        let mut next = draft.clone();
        next.status = CampaignStatus::Paused;
        next.budget.minor_units = 13000;
        let second = CampaignVersion::publish(next, Some(&first), Some(1), &segment).unwrap();
        assert_eq!(first.members, second.members);
        assert_eq!(first.definition.budget.minor_units, 12500);
        let mut advertised = draft.clone();
        advertised.control_bps = 0;
        advertised.ad_plan = Some(AdPlan {
            account_ref: "account-meta".into(),
            starts_at: 1,
            ends_at: 2,
            daily_limit_minor: 100,
            desired_status: AdDesiredStatus::Draft,
            creatives: vec![AdCreative {
                id: "creative-a".into(),
                version: 1,
                title: "First title".into(),
                body: "First text".into(),
            }],
        });
        let ad_first = CampaignVersion::publish(advertised.clone(), None, None, &segment).unwrap();
        assert!(ad_first.members[0].creative.is_none());
        assert_eq!(ad_first.members[1].creative.as_ref().unwrap().version, 1);
        let ad = advertised.ad_plan.as_mut().unwrap();
        ad.creatives[0].body = "Revised text".into();
        assert!(
            CampaignVersion::publish(advertised.clone(), Some(&ad_first), Some(1), &segment)
                .is_err()
        );
        advertised.ad_plan.as_mut().unwrap().creatives[0].version = 2;
        let ad_second =
            CampaignVersion::publish(advertised, Some(&ad_first), Some(1), &segment).unwrap();
        assert_eq!(ad_second.members[1].creative.as_ref().unwrap().version, 2);
        let mut experiment = draft.clone();
        experiment.journey = Some(EditionRef {
            id: "variant-b".into(),
            version: 1,
        });
        experiment.control_journey = Some(EditionRef {
            id: "variant-a".into(),
            version: 2,
        });
        let assigned = CampaignVersion::publish(experiment.clone(), None, None, &segment).unwrap();
        assert_eq!(
            assigned.definition.journey_for(CampaignCohort::Control),
            experiment.control_journey.as_ref()
        );
        assert_eq!(
            assigned.definition.journey_for(CampaignCohort::Treatment),
            experiment.journey.as_ref()
        );
        assert!(
            assigned
                .definition
                .journey_for(CampaignCohort::Suppressed)
                .is_none()
        );
        experiment.status = CampaignStatus::Paused;
        let paused =
            CampaignVersion::publish(experiment.clone(), Some(&assigned), Some(1), &segment)
                .unwrap();
        assert_eq!(assigned.members, paused.members);
        experiment.journey.as_mut().unwrap().version = 2;
        assert!(CampaignVersion::publish(experiment, Some(&paused), Some(2), &segment).is_err());
        let mut wrong = draft;
        wrong.control_bps = 0;
        assert!(CampaignVersion::publish(wrong, Some(&first), Some(1), &segment).is_err());
    }
}
