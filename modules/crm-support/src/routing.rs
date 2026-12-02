//! Deterministic, explainable Support skill and capacity routing.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct SkillRequirement {
    pub skill_id: String,
    pub skill_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileInput {
    pub version: i64,
    pub active: bool,
    pub skill_assignments: Vec<SkillRequirement>,
    pub max_open_cases: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateInput {
    pub member_email: String,
    pub member_active: bool,
    pub member_role: String,
    pub service_identity: bool,
    pub in_queue_team: bool,
    pub queue_active: bool,
    pub team_active: bool,
    pub profile: Option<ProfileInput>,
    pub open_case_count: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExclusionReason {
    QueueInactive,
    TeamInactive,
    ServiceIdentity,
    NotInQueueTeam,
    MemberInactive,
    MemberRoleUnsupported,
    ProfileNotConfigured,
    ProfileInactive,
    CapacityNotConfigured,
    MissingRequiredSkill,
    SkillVersionStale,
    AtCapacity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub member_email: String,
    pub eligible: bool,
    pub open_case_count: i64,
    pub capacity: i64,
    pub remaining_capacity: i64,
    pub matched_skill_ids: Vec<String>,
    pub missing_skill_ids: Vec<String>,
    pub stale_skill_ids: Vec<String>,
    pub exclusion_reason: Option<ExclusionReason>,
    pub profile_version: i64,
}

fn evaluate(input: CandidateInput, required: &[SkillRequirement]) -> Candidate {
    let profile = input.profile;
    let capacity = profile.as_ref().map_or(0, |p| p.max_open_cases.max(0));
    let open = input.open_case_count.max(0);
    let version = profile.as_ref().map_or(0, |p| p.version);
    let assignments = profile
        .as_ref()
        .map_or(&[][..], |p| p.skill_assignments.as_slice());
    let mut matched = Vec::new();
    let mut missing = Vec::new();
    let mut stale = Vec::new();
    for requirement in required {
        if assignments.iter().any(|a| {
            a.skill_id == requirement.skill_id && a.skill_version == requirement.skill_version
        }) {
            matched.push(requirement.skill_id.clone());
        } else if assignments
            .iter()
            .any(|a| a.skill_id == requirement.skill_id)
        {
            stale.push(requirement.skill_id.clone());
        } else {
            missing.push(requirement.skill_id.clone());
        }
    }
    let reason = if !input.queue_active {
        Some(ExclusionReason::QueueInactive)
    } else if !input.team_active {
        Some(ExclusionReason::TeamInactive)
    } else if input.service_identity {
        Some(ExclusionReason::ServiceIdentity)
    } else if !input.in_queue_team {
        Some(ExclusionReason::NotInQueueTeam)
    } else if !input.member_active {
        Some(ExclusionReason::MemberInactive)
    } else if input.member_role != "admin" {
        Some(ExclusionReason::MemberRoleUnsupported)
    } else if profile.is_none() {
        Some(ExclusionReason::ProfileNotConfigured)
    } else if !profile.as_ref().is_some_and(|p| p.active) {
        Some(ExclusionReason::ProfileInactive)
    } else if capacity <= 0 {
        Some(ExclusionReason::CapacityNotConfigured)
    } else if !stale.is_empty() {
        Some(ExclusionReason::SkillVersionStale)
    } else if !missing.is_empty() {
        Some(ExclusionReason::MissingRequiredSkill)
    } else if open >= capacity {
        Some(ExclusionReason::AtCapacity)
    } else {
        None
    };
    matched.sort();
    missing.sort();
    stale.sort();
    Candidate {
        member_email: input.member_email,
        eligible: reason.is_none(),
        open_case_count: open,
        capacity,
        remaining_capacity: capacity.saturating_sub(open),
        matched_skill_ids: matched,
        missing_skill_ids: missing,
        stale_skill_ids: stale,
        exclusion_reason: reason,
        profile_version: version,
    }
}

/// Evaluate all tenant members in stable email order. Access owns membership/team facts.
pub fn evaluate_candidates(
    mut inputs: Vec<CandidateInput>,
    required: &[SkillRequirement],
) -> Vec<Candidate> {
    inputs.sort_by(|a, b| a.member_email.cmp(&b.member_email));
    inputs
        .into_iter()
        .map(|input| evaluate(input, required))
        .collect()
}

/// Compare utilization ratios exactly, without floating point; ties use stable email order.
pub fn select_candidate(candidates: &[Candidate]) -> Option<&Candidate> {
    candidates
        .iter()
        .filter(|candidate| candidate.eligible)
        .min_by(|a, b| {
            let left = (a.open_case_count as u128) * (b.capacity as u128);
            let right = (b.open_case_count as u128) * (a.capacity as u128);
            left.cmp(&right)
                .then_with(|| a.member_email.cmp(&b.member_email))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn profile(skills: &[(&str, i64)], capacity: i64) -> ProfileInput {
        ProfileInput {
            version: 3,
            active: true,
            skill_assignments: skills
                .iter()
                .map(|(id, version)| SkillRequirement {
                    skill_id: (*id).into(),
                    skill_version: *version,
                })
                .collect(),
            max_open_cases: capacity,
        }
    }
    fn input(email: &str, count: i64, capacity: i64) -> CandidateInput {
        CandidateInput {
            member_email: email.into(),
            member_active: true,
            member_role: "admin".into(),
            service_identity: false,
            in_queue_team: true,
            queue_active: true,
            team_active: true,
            profile: Some(profile(&[("billing", 2)], capacity)),
            open_case_count: count,
        }
    }
    #[test]
    fn least_utilized_uses_exact_ratio_and_stable_email_tie_break() {
        let values = evaluate_candidates(
            vec![
                input("z@example.test", 1, 2),
                input("b@example.test", 1, 3),
                input("a@example.test", 1, 3),
            ],
            &[SkillRequirement {
                skill_id: "billing".into(),
                skill_version: 2,
            }],
        );
        assert_eq!(
            select_candidate(&values).map(|c| c.member_email.as_str()),
            Some("a@example.test")
        );
    }
    #[test]
    fn eligibility_explains_each_exclusion_and_capacity_boundary() {
        let mut cross = input("cross@example.test", 0, 3);
        cross.in_queue_team = false;
        let mut inactive = input("inactive@example.test", 0, 3);
        inactive.member_active = false;
        let mut viewer = input("viewer@example.test", 0, 3);
        viewer.member_role = "viewer".into();
        let mut service = input("service:ci@example.test", 0, 3);
        service.service_identity = true;
        let mut none = input("none@example.test", 0, 3);
        none.profile = None;
        let mut missing = input("missing@example.test", 0, 3);
        missing.profile = Some(profile(&[("returns", 1)], 3));
        let full = input("full@example.test", 3, 3);
        let values = evaluate_candidates(
            vec![full, missing, none, service, viewer, inactive, cross],
            &[SkillRequirement {
                skill_id: "billing".into(),
                skill_version: 2,
            }],
        );
        let by_email = values
            .iter()
            .map(|c| (c.member_email.as_str(), c))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(
            by_email["cross@example.test"].exclusion_reason,
            Some(ExclusionReason::NotInQueueTeam)
        );
        assert_eq!(
            by_email["inactive@example.test"].exclusion_reason,
            Some(ExclusionReason::MemberInactive)
        );
        assert_eq!(
            by_email["viewer@example.test"].exclusion_reason,
            Some(ExclusionReason::MemberRoleUnsupported)
        );
        assert_eq!(
            by_email["service:ci@example.test"].exclusion_reason,
            Some(ExclusionReason::ServiceIdentity)
        );
        assert_eq!(
            by_email["none@example.test"].exclusion_reason,
            Some(ExclusionReason::ProfileNotConfigured)
        );
        assert_eq!(
            by_email["missing@example.test"].exclusion_reason,
            Some(ExclusionReason::MissingRequiredSkill)
        );
        assert_eq!(
            by_email["full@example.test"].exclusion_reason,
            Some(ExclusionReason::AtCapacity)
        );
        assert!(select_candidate(&values).is_none());
    }
    #[test]
    fn profile_must_pin_the_same_skill_revision_as_the_policy() {
        let values = evaluate_candidates(
            vec![input("member@example.test", 0, 2)],
            &[SkillRequirement {
                skill_id: "billing".into(),
                skill_version: 3,
            }],
        );
        assert_eq!(
            values[0].exclusion_reason,
            Some(ExclusionReason::SkillVersionStale)
        );
        assert_eq!(values[0].stale_skill_ids, vec!["billing"]);
    }
    #[test]
    fn inactive_queue_or_team_fails_closed() {
        let mut value = input("member@example.test", 0, 2);
        value.queue_active = false;
        assert_eq!(
            evaluate_candidates(vec![value.clone()], &[])[0].exclusion_reason,
            Some(ExclusionReason::QueueInactive)
        );
        value.queue_active = true;
        value.team_active = false;
        assert_eq!(
            evaluate_candidates(vec![value], &[])[0].exclusion_reason,
            Some(ExclusionReason::TeamInactive)
        );
    }
}
