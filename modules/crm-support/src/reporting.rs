//! Read-only Service reporting over authoritative case and SLA facts.
use crate::{
    CaseStatus, Priority,
    sla::{CALCULATION_VERSION, SlaClock, SlaSnapshot},
};
use crm_module_sdk::SdkError;

pub const MAX_INTERVAL_SECONDS: i64 = 366 * 86_400;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Interval {
    pub from: i64,
    pub to: i64,
}

impl Interval {
    pub fn new(from: i64, to: i64, now: i64) -> Result<Self, SdkError> {
        if from < 0 || to <= from || to > now || to - from > MAX_INTERVAL_SECONDS {
            return Err(crate::invalid("SUPPORT_REPORT_INTERVAL_INVALID"));
        }
        Ok(Self { from, to })
    }

    pub fn contains(self, at: i64) -> bool {
        self.from <= at && at < self.to
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClockState {
    Unknown,
    Running,
    Paused,
    Completed,
}

/// Breach is independent of pause/completion and survives a rebase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClockObservation {
    pub state: ClockState,
    pub breached: Option<bool>,
}

impl ClockObservation {
    pub const UNKNOWN: Self = Self {
        state: ClockState::Unknown,
        breached: None,
    };
}

pub fn observe_clock(snapshot: &SlaSnapshot, clock: &SlaClock, at: i64) -> ClockObservation {
    if snapshot.calculation_version != CALCULATION_VERSION {
        return ClockObservation::UNKNOWN;
    }
    let Ok(remaining) = clock.remaining(&snapshot.policy.calendar, at) else {
        return ClockObservation::UNKNOWN;
    };
    let state = if clock.completed_at.is_some() {
        ClockState::Completed
    } else if clock.paused_at.is_some() {
        ClockState::Paused
    } else if clock.running_since.is_some() {
        ClockState::Running
    } else {
        return ClockObservation::UNKNOWN;
    };
    ClockObservation {
        state,
        breached: Some(clock.breached_deadline(remaining).is_some()),
    }
}

/// A completed SLA clock from the exact event, not today's policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompletedSla {
    pub business_seconds: i64,
    pub breached: bool,
}

pub fn completed_sla(
    snapshot: &SlaSnapshot,
    clock: &SlaClock,
    event_at: i64,
) -> Option<CompletedSla> {
    if clock.completed_at != Some(event_at) || clock.consumed_seconds < 0 {
        return None;
    }
    Some(CompletedSla {
        business_seconds: clock.consumed_seconds,
        breached: observe_clock(snapshot, clock, event_at).breached?,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Observation {
    Recorded {
        at: i64,
        wall_seconds: i64,
        sla: Option<CompletedSla>,
    },
    OutsideInterval,
    Unknown,
    NotApplicable,
}

/// One lifetime first-response observation and one first-resolution
/// observation per case. Later reopen/resolution events never duplicate
/// either sample. Wall-clock time starts at the original case creation.
pub fn milestone(
    interval: Interval,
    created: i64,
    completed: Option<i64>,
    sla: Option<CompletedSla>,
) -> Observation {
    if created >= interval.to {
        return Observation::NotApplicable;
    }
    match completed {
        Some(at) if created >= 0 && at >= created => {
            if interval.contains(at) {
                Observation::Recorded {
                    at,
                    wall_seconds: at - created,
                    sla,
                }
            } else {
                Observation::OutsideInterval
            }
        }
        _ => Observation::Unknown,
    }
}

pub fn backlog_age(status: CaseStatus, created: i64, captured: i64) -> Option<i64> {
    if status == CaseStatus::Resolved || created < 0 || captured < created {
        None
    } else {
        Some(captured - created)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MilestoneSummary {
    pub samples: u32,
    pub wall_total_seconds: i64,
    pub sla_samples: u32,
    pub sla_business_total_seconds: i64,
    pub sla_breached: u32,
    pub sla_unknown: u32,
    pub unknown: u32,
    pub outside_interval: u32,
    pub not_applicable: u32,
}

fn add_total(total: &mut i64, value: i64) -> Result<(), SdkError> {
    *total = total
        .checked_add(value)
        .ok_or_else(|| crate::invalid("SUPPORT_REPORT_TOTAL_OVERFLOW"))?;
    Ok(())
}

// Fixed-point mean for the integer-only CRM wire contract. Intermediate
// multiplication uses i128 so the recorded total cannot overflow it.
fn mean_millis(total_seconds: i64, samples: u32) -> Option<i64> {
    if samples == 0 {
        return None;
    }
    i64::try_from(i128::from(total_seconds) * 1000 / i128::from(samples)).ok()
}

impl MilestoneSummary {
    fn record(&mut self, value: Observation) -> Result<(), SdkError> {
        match value {
            Observation::Recorded {
                wall_seconds, sla, ..
            } => {
                self.samples += 1;
                add_total(&mut self.wall_total_seconds, wall_seconds)?;
                if let Some(sla) = sla {
                    self.sla_samples += 1;
                    add_total(&mut self.sla_business_total_seconds, sla.business_seconds)?;
                    self.sla_breached += u32::from(sla.breached);
                } else {
                    self.sla_unknown += 1;
                }
            }
            Observation::OutsideInterval => self.outside_interval += 1,
            Observation::Unknown => self.unknown += 1,
            Observation::NotApplicable => self.not_applicable += 1,
        }
        Ok(())
    }

    pub fn wall_mean_millis(&self) -> Option<i64> {
        mean_millis(self.wall_total_seconds, self.samples)
    }

    pub fn business_mean_millis(&self) -> Option<i64> {
        mean_millis(self.sla_business_total_seconds, self.sla_samples)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClockSummary {
    pub unknown: u32,
    pub running: u32,
    pub paused: u32,
    pub completed: u32,
    pub breached: u32,
    pub not_breached: u32,
}

impl ClockSummary {
    fn record(&mut self, value: ClockObservation) {
        match value.state {
            ClockState::Unknown => self.unknown += 1,
            ClockState::Running => self.running += 1,
            ClockState::Paused => self.paused += 1,
            ClockState::Completed => self.completed += 1,
        }
        match value.breached {
            Some(true) => self.breached += 1,
            Some(false) => self.not_breached += 1,
            None => (),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseFacts {
    pub queue_id: String,
    pub assignee: Option<String>,
    pub status: CaseStatus,
    pub priority: Priority,
    pub age_seconds: Option<i64>,
    pub first_response: Observation,
    pub first_public_response: Observation,
    pub first_resolution: Observation,
    pub reopened_in_interval: bool,
    pub response_clock: ClockObservation,
    pub resolution_clock: ClockObservation,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BacklogGroup {
    pub queue_id: String,
    pub assignee: Option<String>,
    pub status: CaseStatus,
    pub priority: Priority,
    pub count: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Summary {
    pub cases: u32,
    pub backlog: u32,
    pub resolved: u32,
    pub age_samples: u32,
    pub age_total_seconds: i64,
    pub age_unknown: u32,
    pub reopened_cases: u32,
    pub groups: Vec<BacklogGroup>,
    pub first_response: MilestoneSummary,
    pub first_public_response: MilestoneSummary,
    pub first_resolution: MilestoneSummary,
    pub response_clock: ClockSummary,
    pub resolution_clock: ClockSummary,
}

impl Summary {
    /// Summaries cover exactly the selected page, never all matching
    /// cases unless the caller proves that there is no previous/next page.
    pub fn record(&mut self, facts: &CaseFacts) -> Result<(), SdkError> {
        self.cases += 1;
        if facts.status == CaseStatus::Resolved {
            self.resolved += 1;
        } else {
            self.backlog += 1;
            if let Some(age) = facts.age_seconds {
                self.age_samples += 1;
                add_total(&mut self.age_total_seconds, age)?;
            } else {
                self.age_unknown += 1;
            }
            if let Some(group) = self.groups.iter_mut().find(|group| {
                group.queue_id == facts.queue_id
                    && group.assignee == facts.assignee
                    && group.status == facts.status
                    && group.priority == facts.priority
            }) {
                group.count += 1;
            } else {
                self.groups.push(BacklogGroup {
                    queue_id: facts.queue_id.clone(),
                    assignee: facts.assignee.clone(),
                    status: facts.status,
                    priority: facts.priority,
                    count: 1,
                });
            }
        }
        self.reopened_cases += u32::from(facts.reopened_in_interval);
        self.first_response.record(facts.first_response)?;
        self.first_public_response
            .record(facts.first_public_response)?;
        self.first_resolution.record(facts.first_resolution)?;
        self.response_clock.record(facts.response_clock);
        self.resolution_clock.record(facts.resolution_clock);
        Ok(())
    }

    pub fn age_mean_millis(&self) -> Option<i64> {
        mean_millis(self.age_total_seconds, self.age_samples)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_is_half_open_and_bounded() {
        assert!(Interval::new(-1, 200, 200).is_err());
        assert!(Interval::new(100, 100, 200).is_err());
        assert!(Interval::new(100, 201, 200).is_err());
        assert!(Interval::new(0, MAX_INTERVAL_SECONDS + 1, MAX_INTERVAL_SECONDS + 1).is_err());
        let range = Interval::new(100, 200, 200).unwrap();
        assert!(range.contains(100));
        assert!(range.contains(199));
        assert!(!range.contains(200));
        assert!(!range.contains(99));
        assert_eq!(
            milestone(range, 200, None, None),
            Observation::NotApplicable
        );
        assert_eq!(
            milestone(range, 20, Some(200), None),
            Observation::OutsideInterval
        );
        assert_eq!(milestone(range, 20, None, None), Observation::Unknown);
        assert_eq!(milestone(range, 20, Some(19), None), Observation::Unknown);
    }

    #[test]
    fn populated_report_has_independent_denominators() {
        let range = Interval::new(100, 200, 300).unwrap();
        let mut report = Summary::default();
        for (queue, status, created, response, resolution, reopen, clock) in [
            (
                "a",
                CaseStatus::Open,
                80,
                Some(100),
                Some(120),
                true,
                ClockState::Running,
            ),
            (
                "a",
                CaseStatus::InProgress,
                150,
                Some(190),
                None,
                false,
                ClockState::Paused,
            ),
            (
                "b",
                CaseStatus::Resolved,
                40,
                Some(90),
                Some(130),
                false,
                ClockState::Completed,
            ),
            (
                "b",
                CaseStatus::Open,
                210,
                None,
                None,
                false,
                ClockState::Unknown,
            ),
            (
                "b",
                CaseStatus::Open,
                50,
                None,
                Some(200),
                false,
                ClockState::Unknown,
            ),
        ] {
            let breached = match clock {
                ClockState::Unknown => None,
                ClockState::Running => Some(true),
                _ => Some(false),
            };
            let observation = ClockObservation {
                state: clock,
                breached,
            };
            report
                .record(&CaseFacts {
                    queue_id: queue.to_owned(),
                    assignee: (queue == "a").then(|| "agent".to_owned()),
                    status,
                    priority: Priority::Normal,
                    age_seconds: backlog_age(status, created, 300),
                    first_response: milestone(range, created, response, None),
                    first_public_response: milestone(range, created, None, None),
                    first_resolution: milestone(
                        range,
                        created,
                        resolution,
                        (queue == "a").then_some(CompletedSla {
                            business_seconds: 10,
                            breached: true,
                        }),
                    ),
                    reopened_in_interval: reopen,
                    response_clock: observation,
                    resolution_clock: observation,
                })
                .unwrap();
        }
        assert_eq!(report.cases, 5);
        assert_eq!(report.backlog, 4);
        assert_eq!(report.resolved, 1);
        assert_eq!(report.age_samples, 4);
        assert_eq!(report.age_total_seconds, 710);
        assert_eq!(report.groups.iter().map(|g| g.count).sum::<u32>(), 4);
        assert_eq!(report.reopened_cases, 1);
        assert_eq!(report.first_response.samples, 2);
        assert_eq!(report.first_response.wall_mean_millis(), Some(30_000));
        assert_eq!(report.first_response.unknown, 1);
        assert_eq!(report.first_response.outside_interval, 1);
        assert_eq!(report.first_response.not_applicable, 1);
        assert_eq!(report.first_resolution.samples, 2);
        assert_eq!(report.first_resolution.wall_mean_millis(), Some(65_000));
        assert_eq!(report.first_resolution.sla_samples, 1);
        assert_eq!(report.first_resolution.sla_breached, 1);
        assert_eq!(report.first_resolution.sla_unknown, 1);
        assert_eq!(report.first_resolution.business_mean_millis(), Some(10_000));
        assert_eq!(report.response_clock.breached, 1);
        assert_eq!(report.response_clock.not_breached, 2);
        assert_eq!(report.response_clock.paused, 1);
        assert_eq!(report.response_clock.unknown, 2);
    }

    #[test]
    fn actual_sla_snapshot_preserves_breach_and_paused_time() {
        use crate::sla::{BusinessCalendar, SlaPolicy, WorkingWindow};
        let policy = SlaPolicy {
            id: "p".into(),
            version: 1,
            queue_id: "q".into(),
            priority: Priority::Normal,
            first_response_seconds: 1800,
            resolution_seconds: 3600,
            calendar: BusinessCalendar {
                id: "c".into(),
                version: 1,
                active: true,
                timezone: "Europe/Warsaw".into(),
                weekly: std::array::from_fn(|_| {
                    vec![WorkingWindow {
                        start_minute: 0,
                        end_minute: 1440,
                    }]
                }),
                exceptions: Default::default(),
            },
            contractual_only: false,
        };
        // Across the Warsaw spring DST transition, elapsed real time is one
        // hour, not two local wall-clock hours.
        let start = 1_774_744_200;
        let mut snapshot = SlaSnapshot::start(policy, start).unwrap();
        snapshot.respond(start + 3600).unwrap();
        assert_eq!(
            completed_sla(&snapshot, &snapshot.first_response, start + 3600),
            Some(CompletedSla {
                business_seconds: 3600,
                breached: true,
            })
        );
        snapshot
            .resolution
            .pause(&snapshot.policy.calendar, start + 3600)
            .unwrap();
        let state = observe_clock(&snapshot, &snapshot.resolution, start + 7200);
        assert_eq!(state.state, ClockState::Paused);
        assert_eq!(state.breached, Some(false));
        snapshot
            .resolution
            .resume(&snapshot.policy.calendar, start + 7200)
            .unwrap();
        snapshot
            .resolution
            .complete(&snapshot.policy.calendar, start + 7201)
            .unwrap();
        assert_eq!(
            completed_sla(&snapshot, &snapshot.resolution, start + 7201),
            Some(CompletedSla {
                business_seconds: 3601,
                breached: true,
            })
        );
    }

    #[test]
    fn empty_means_unknown_not_zero() {
        let report = Summary::default();
        assert_eq!(report.age_mean_millis(), None);
        assert_eq!(report.first_response.wall_mean_millis(), None);
        assert_eq!(report.first_resolution.business_mean_millis(), None);
    }
}
