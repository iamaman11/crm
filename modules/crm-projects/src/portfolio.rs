//! Exact portfolio observations: never mix currencies or treat unknown as zero.
use crate::project::{Project, ProjectStatus};
use crate::{DomainResult, instant};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Deserialize)]
pub struct Portfolio {
    pub project_count: i64,
    pub active_count: i64,
    pub completed_count: i64,
    pub overdue_count: i64,
    pub milestone_count: i64,
    pub completed_milestone_count: i64,
    pub observation_count: i64,
    pub observed_seconds: Option<i64>,
    pub unknown_duration_count: i64,
    pub unknown_cost_count: i64,
    // Currency -> (minor units, observed count).
    pub costs: BTreeMap<String, (i64, i64)>,
}

fn add(a: &mut i64, b: i64) -> DomainResult<()> {
    *a = a.checked_add(b).ok_or("PROJECTS_PORTFOLIO_OVERFLOW")?;
    Ok(())
}

impl Portfolio {
    pub fn observe(&mut self, project: &Project, now: i64) -> DomainResult<()> {
        if !instant(now) {
            return Err("PROJECTS_TIME_INVALID");
        }
        add(&mut self.project_count, 1)?;
        if project.status == ProjectStatus::Active {
            add(&mut self.active_count, 1)?;
        }
        if project.status == ProjectStatus::Completed {
            add(&mut self.completed_count, 1)?;
        }
        if !matches!(
            project.status,
            ProjectStatus::Completed | ProjectStatus::Cancelled
        ) && project.details.deadline.is_some_and(|t| t < now)
        {
            add(&mut self.overdue_count, 1)?;
        }
        for m in &project.milestones {
            add(&mut self.milestone_count, 1)?;
            if m.completed_at.is_some() {
                add(&mut self.completed_milestone_count, 1)?;
            }
        }
        for o in &project.observations {
            add(&mut self.observation_count, 1)?;
            if let Some(seconds) = o.seconds {
                add(self.observed_seconds.get_or_insert(0), seconds)?;
            } else {
                add(&mut self.unknown_duration_count, 1)?;
            }
            if let Some(cost) = &o.cost {
                let (amount, count) = self.costs.entry(cost.currency_code.clone()).or_default();
                add(amount, cost.minor_units)?;
                add(count, 1)?;
            } else {
                add(&mut self.unknown_cost_count, 1)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Owner;
    use crate::project::{Cost, Observation, ProjectDetails, ProjectKind};

    #[test]
    fn unknown_and_currency_separation() {
        let mut p = Project::create(
            "p".into(),
            "a".into(),
            ProjectKind::InternalOperations,
            ProjectDetails {
                title: "Test".into(),
                description: String::new(),
                owner: Owner::Team("team".into()),
                deadline: Some(5),
                customer_visible: false,
            },
            1,
        )
        .unwrap();
        let mut report = Portfolio::default();
        report.observe(&p, 6).unwrap();
        assert_eq!(report.observed_seconds, None);
        for (id, currency, seconds) in [("1", "EUR", Some(0)), ("2", "USD", None)] {
            p.observations.push(Observation {
                id: id.into(),
                milestone_id: "m".into(),
                source_reference: id.into(),
                seconds,
                cost: Some(Cost {
                    minor_units: 100,
                    currency_code: currency.into(),
                }),
                recorded_at: 4,
            });
        }
        report = Portfolio::default();
        report.observe(&p, 6).unwrap();
        assert_eq!(report.observed_seconds, Some(0));
        assert_eq!(report.unknown_duration_count, 1);
        assert_eq!(report.costs["EUR"], (100, 1));
        assert_eq!(report.costs["USD"], (100, 1));
        assert_eq!(report.overdue_count, 1);
    }
}
