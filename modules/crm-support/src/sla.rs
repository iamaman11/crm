//! Business-time calculations for the existing Support owner.
//! Version 1 counts real elapsed seconds for every instant whose local wall
//! clock is inside a half-open working window. A DST gap contributes zero;
//! both occurrences of a repeated local time contribute independently.
//! Split UTC time at timezone transitions rather than guessing a local offset.
use jiff::{Timestamp, civil::Date, tz::TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const CALCULATION_VERSION: &str = "business-seconds-v1/jiff-0.2.46/tzdb-0.1.10";
const DAY: i64 = 86_400;
const MAX_DAYS: usize = 3660;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlaError {
    InvalidCalendar,
    InvalidTimezone,
    InvalidPolicy,
    InvalidTime,
    HorizonExceeded,
    InvalidTransition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkingWindow {
    pub start_minute: u16,
    pub end_minute: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BusinessCalendar {
    pub id: String,
    pub version: i64,
    pub active: bool,
    pub timezone: String,
    /// Monday=0, Sunday=6. Empty day is closed.
    pub weekly: [Vec<WorkingWindow>; 7],
    /// ISO date override, including empty holiday closures.
    pub exceptions: BTreeMap<String, Vec<WorkingWindow>>,
}

fn validate_windows(windows: &[WorkingWindow]) -> Result<(), SlaError> {
    let mut end = 0;
    for window in windows {
        if window.start_minute < end
            || window.start_minute >= window.end_minute
            || window.end_minute > 1440
        {
            return Err(SlaError::InvalidCalendar);
        }
        end = window.end_minute;
    }
    Ok(())
}

fn timestamp(seconds: i64) -> Result<Timestamp, SlaError> {
    Timestamp::from_second(seconds).map_err(|_| SlaError::InvalidTime)
}

fn utc_midnight(date: Date) -> Result<i64, SlaError> {
    TimeZone::UTC
        .to_timestamp(date.at(0, 0, 0, 0))
        .map(|ts| ts.as_second())
        .map_err(|_| SlaError::InvalidTime)
}

impl BusinessCalendar {
    pub fn validate(&self) -> Result<(), SlaError> {
        self.zone().map(|_| ())
    }

    fn zone(&self) -> Result<TimeZone, SlaError> {
        if self.id.trim().is_empty()
            || self.version <= 0
            || self.weekly.iter().all(Vec::is_empty)
            || self.exceptions.len() > 3660
        {
            return Err(SlaError::InvalidCalendar);
        }
        for windows in &self.weekly {
            validate_windows(windows)?;
        }
        for (raw, windows) in &self.exceptions {
            let date: Date = raw.parse().map_err(|_| SlaError::InvalidCalendar)?;
            if date.to_string() != *raw {
                return Err(SlaError::InvalidCalendar);
            }
            validate_windows(windows)?;
        }
        if self.timezone.trim() != self.timezone || self.timezone.is_empty() {
            return Err(SlaError::InvalidTimezone);
        }
        TimeZone::get(&self.timezone).map_err(|_| SlaError::InvalidTimezone)
    }

    fn windows(&self, date: Date) -> &[WorkingWindow] {
        self.exceptions
            .get(&date.to_string())
            .map(Vec::as_slice)
            .unwrap_or_else(|| {
                &self.weekly[usize::from(date.weekday().to_monday_zero_offset() as u8)]
            })
    }

    /// UTC pieces in increasing order, clipped to one UTC day. Each piece has
    /// constant offset, so mapping its endpoints to civil seconds is affine.
    fn pieces(&self, zone: &TimeZone, start: i64, end: i64) -> Result<Vec<(i64, i64)>, SlaError> {
        let mut cursor = start;
        let mut result = Vec::new();
        while cursor < end {
            let ts = timestamp(cursor)?;
            let offset = i64::from(zone.to_offset(ts).seconds());
            let stop = zone.following(ts).next().map_or(end, |transition| {
                end.min(transition.timestamp().as_second())
            });
            if stop <= cursor {
                return Err(SlaError::InvalidTime);
            }
            let local_start = cursor.checked_add(offset).ok_or(SlaError::InvalidTime)?;
            let local_end = stop.checked_add(offset).ok_or(SlaError::InvalidTime)?;
            let mut date = timestamp(local_start)?.to_zoned(TimeZone::UTC).date();
            loop {
                let midnight = utc_midnight(date)?;
                if midnight >= local_end {
                    break;
                }
                for window in self.windows(date) {
                    let a = (midnight + i64::from(window.start_minute) * 60).max(local_start);
                    let b = (midnight + i64::from(window.end_minute) * 60).min(local_end);
                    if a < b {
                        result.push((a - offset, b - offset));
                    }
                }
                if midnight + DAY >= local_end {
                    break;
                }
                date = date.tomorrow().map_err(|_| SlaError::InvalidTime)?;
            }
            cursor = stop;
        }
        Ok(result)
    }

    /// Deadline for a nonnegative business-second budget. Zero is the input
    /// instant, even on a holiday. Existing snapshots may use inactive versions.
    pub fn deadline(&self, start: i64, mut remaining: i64) -> Result<i64, SlaError> {
        let zone = self.zone()?;
        timestamp(start)?;
        if remaining < 0 {
            return Err(SlaError::InvalidPolicy);
        }
        if remaining == 0 {
            return Ok(start);
        }
        let mut cursor = start;
        for _ in 0..MAX_DAYS {
            let end = cursor
                .checked_add(DAY - cursor.rem_euclid(DAY))
                .ok_or(SlaError::InvalidTime)?;
            for (a, b) in self.pieces(&zone, cursor, end)? {
                if remaining <= b - a {
                    return Ok(a + remaining);
                }
                remaining -= b - a;
            }
            cursor = end;
        }
        Err(SlaError::HorizonExceeded)
    }

    pub fn elapsed(&self, start: i64, end: i64) -> Result<i64, SlaError> {
        let zone = self.zone()?;
        timestamp(start)?;
        timestamp(end)?;
        if end < start {
            return Err(SlaError::InvalidTime);
        }
        let mut cursor = start;
        let mut total = 0;
        for _ in 0..MAX_DAYS {
            if cursor == end {
                return Ok(total);
            }
            let stop = end.min(
                cursor
                    .checked_add(DAY - cursor.rem_euclid(DAY))
                    .ok_or(SlaError::InvalidTime)?,
            );
            for (a, b) in self.pieces(&zone, cursor, stop)? {
                total += b - a;
            }
            cursor = stop;
        }
        if cursor == end {
            Ok(total)
        } else {
            Err(SlaError::HorizonExceeded)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlaPolicy {
    pub id: String,
    pub version: i64,
    pub queue_id: String,
    pub priority: super::Priority,
    pub first_response_seconds: i64,
    pub resolution_seconds: i64,
    pub calendar: BusinessCalendar,
    #[serde(default, skip_serializing_if = "is_false")]
    pub contractual_only: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl SlaPolicy {
    pub fn validate(&self) -> Result<(), SlaError> {
        self.calendar.validate()?;
        if self.id.trim().is_empty()
            || self.version <= 0
            || self.queue_id.trim().is_empty()
            || !self.calendar.active
            || self.first_response_seconds <= 0
            || self.resolution_seconds < self.first_response_seconds
        {
            return Err(SlaError::InvalidPolicy);
        }
        Ok(())
    }
}

/// A clock stores elapsed business seconds rather than shifting deadlines by
/// wall-clock pause length. A completed clock never accrues additional time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlaClock {
    pub target_seconds: i64,
    pub consumed_seconds: i64,
    pub running_since: Option<i64>,
    pub paused_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub deadline: i64,
    /// Original deadline at the first observed breach; never reset by rebase.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_breached_deadline: Option<i64>,
}

impl SlaClock {
    pub fn start(calendar: &BusinessCalendar, at: i64, target: i64) -> Result<Self, SlaError> {
        if target <= 0 {
            return Err(SlaError::InvalidPolicy);
        }
        Ok(Self {
            target_seconds: target,
            consumed_seconds: 0,
            running_since: Some(at),
            paused_at: None,
            completed_at: None,
            deadline: calendar.deadline(at, target)?,
            first_breached_deadline: None,
        })
    }

    pub fn remaining(&self, calendar: &BusinessCalendar, now: i64) -> Result<i64, SlaError> {
        let active = match self.running_since {
            Some(start) => calendar.elapsed(start, now)?,
            None => 0,
        };
        self.target_seconds
            .checked_sub(self.consumed_seconds)
            .and_then(|v| v.checked_sub(active))
            .ok_or(SlaError::InvalidTime)
    }

    /// A read may observe a breach before a mutation persists it. Keep the
    /// existing strict negative-remaining boundary (zero is not a breach).
    pub fn breached_deadline(&self, remaining: i64) -> Option<i64> {
        self.first_breached_deadline
            .or_else(|| (remaining < 0).then_some(self.deadline))
    }

    fn capture_breach(&mut self, calendar: &BusinessCalendar, at: i64) -> Result<(), SlaError> {
        self.first_breached_deadline = self.breached_deadline(self.remaining(calendar, at)?);
        Ok(())
    }

    pub fn pause(&mut self, calendar: &BusinessCalendar, at: i64) -> Result<(), SlaError> {
        let start = self.running_since.ok_or(SlaError::InvalidTransition)?;
        let consumed = self
            .consumed_seconds
            .checked_add(calendar.elapsed(start, at)?)
            .ok_or(SlaError::InvalidTime)?;
        self.first_breached_deadline = self.breached_deadline(self.target_seconds - consumed);
        self.consumed_seconds = consumed;
        self.running_since = None;
        self.paused_at = Some(at);
        Ok(())
    }

    pub fn resume(&mut self, calendar: &BusinessCalendar, at: i64) -> Result<(), SlaError> {
        let paused = self.paused_at.ok_or(SlaError::InvalidTransition)?;
        if at < paused || self.completed_at.is_some() {
            return Err(SlaError::InvalidTransition);
        }
        let remaining = self.target_seconds - self.consumed_seconds;
        let deadline = if remaining > 0 { calendar.deadline(at, remaining)? } else { self.deadline };
        self.first_breached_deadline = self.breached_deadline(remaining);
        self.deadline = deadline;
        self.paused_at = None;
        self.running_since = Some(at);
        Ok(())
    }

    pub fn complete(&mut self, calendar: &BusinessCalendar, at: i64) -> Result<(), SlaError> {
        if self.completed_at.is_some() {
            return Err(SlaError::InvalidTransition);
        }
        if let Some(paused) = self.paused_at {
            if at < paused {
                return Err(SlaError::InvalidTransition);
            }
        } else {
            self.pause(calendar, at)?;
        }
        self.capture_breach(calendar, at)?;
        self.paused_at = None;
        self.completed_at = Some(at);
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlaSnapshot {
    pub calculation_version: String,
    pub policy: SlaPolicy,
    pub first_response: SlaClock,
    pub resolution: SlaClock,
}

impl SlaSnapshot {
    pub fn start(policy: SlaPolicy, at: i64) -> Result<Self, SlaError> {
        policy.validate()?;
        Ok(Self {
            calculation_version: CALCULATION_VERSION.to_owned(),
            first_response: SlaClock::start(&policy.calendar, at, policy.first_response_seconds)?,
            resolution: SlaClock::start(&policy.calendar, at, policy.resolution_seconds)?,
            policy,
        })
    }
}

impl SlaSnapshot {
    /// Apply an all-or-nothing transition to unfinished clocks.
    pub fn pause(&mut self, at: i64) -> Result<(), SlaError> {
        let mut next = self.clone();
        let mut changed = false;
        for clock in [&mut next.first_response, &mut next.resolution] {
            if clock.completed_at.is_none() {
                clock.pause(&next.policy.calendar, at)?;
                changed = true;
            }
        }
        if !changed {
            return Err(SlaError::InvalidTransition);
        }
        *self = next;
        Ok(())
    }

    pub fn resume(&mut self, at: i64) -> Result<(), SlaError> {
        let mut next = self.clone();
        let mut changed = false;
        for clock in [&mut next.first_response, &mut next.resolution] {
            if clock.completed_at.is_none() {
                clock.resume(&next.policy.calendar, at)?;
                changed = true;
            }
        }
        if !changed {
            return Err(SlaError::InvalidTransition);
        }
        *self = next;
        Ok(())
    }

    /// Manual Service's Start transition is the first-response milestone.
    pub fn respond(&mut self, at: i64) -> Result<(), SlaError> {
        self.first_response.complete(&self.policy.calendar, at)
    }

    pub fn resolve(&mut self, at: i64) -> Result<(), SlaError> {
        let mut next = self.clone();
        if next.first_response.completed_at.is_none() {
            next.respond(at)?;
        }
        next.resolution.complete(&next.policy.calendar, at)?;
        *self = next;
        Ok(())
    }

    /// A reopened case keeps its completed first response and accrued
    /// resolution time. The closed period never consumes business time.
    pub fn reopen(&mut self, at: i64) -> Result<(), SlaError> {
        let completed = self
            .resolution
            .completed_at
            .ok_or(SlaError::InvalidTransition)?;
        if at < completed {
            return Err(SlaError::InvalidTransition);
        }
        let mut clock = self.resolution.clone();
        clock.capture_breach(&self.policy.calendar, at)?;
        let target = self.policy.resolution_seconds;
        let consumed = clock.consumed_seconds;
        if consumed < target {
            clock.deadline = self.policy.calendar.deadline(at, target - consumed)?;
        } else if clock.target_seconds != target {
            clock.deadline = at;
        }
        clock.target_seconds = target;
        clock.completed_at = None;
        clock.running_since = Some(at);
        clock.capture_breach(&self.policy.calendar, at)?;
        self.resolution = clock;
        Ok(())
    }

    /// Persist observed breaches on every new event, including a same-policy
    /// queue move or a correction that otherwise leaves the clocks unchanged.
    pub fn capture_breaches(&mut self, at: i64) -> Result<(), SlaError> {
        let mut next = self.clone();
        next.first_response.capture_breach(&next.policy.calendar, at)?;
        next.resolution.capture_breach(&next.policy.calendar, at)?;
        *self = next;
        Ok(())
    }

    /// A queue/priority change starts a new policy revision but does not erase
    /// already consumed business time or completed milestones.
    pub fn rebase(&mut self, policy: SlaPolicy, at: i64) -> Result<(), SlaError> {
        policy.validate()?;
        let mut next = self.clone();
        for (clock, target) in [
            (&mut next.first_response, policy.first_response_seconds),
            (&mut next.resolution, policy.resolution_seconds),
        ] {
            clock.capture_breach(&self.policy.calendar, at)?;
            if clock.completed_at.is_some() {
                continue;
            }
            if let Some(start) = clock.running_since {
                clock.consumed_seconds = clock
                    .consumed_seconds
                    .checked_add(self.policy.calendar.elapsed(start, at)?)
                    .ok_or(SlaError::InvalidTime)?;
                clock.running_since = Some(at);
            } else if clock.paused_at.is_none_or(|paused| at < paused) {
                return Err(SlaError::InvalidTransition);
            }
            if target > clock.consumed_seconds {
                clock.deadline = policy
                    .calendar
                    .deadline(at, target - clock.consumed_seconds)?;
            } else if clock.consumed_seconds <= clock.target_seconds {
                clock.deadline = at;
            }
            clock.target_seconds = target;
            clock.capture_breach(&policy.calendar, at)?;
        }
        next.policy = policy;
        *self = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(raw: &str) -> i64 {
        raw.parse::<Timestamp>().unwrap().as_second()
    }
    fn window(start_minute: u16, end_minute: u16) -> WorkingWindow {
        WorkingWindow {
            start_minute,
            end_minute,
        }
    }
    fn calendar() -> BusinessCalendar {
        BusinessCalendar {
            id: "business".into(),
            version: 1,
            active: true,
            timezone: "Europe/Warsaw".into(),
            weekly: std::array::from_fn(|i| {
                if i < 5 {
                    vec![window(540, 1020)]
                } else {
                    vec![]
                }
            }),
            exceptions: BTreeMap::new(),
        }
    }

    #[test]
    fn weekend_holiday_and_boundaries() {
        let mut c = calendar();
        c.exceptions.insert("2026-04-06".into(), vec![]);
        let friday = ts("2026-04-03T14:00:00Z");
        let tuesday = ts("2026-04-07T08:00:00Z");
        assert_eq!(c.deadline(friday, 7200), Ok(tuesday));
        assert_eq!(c.elapsed(friday, tuesday), Ok(7200));
        assert_eq!(c.deadline(friday, 3600), Ok(ts("2026-04-03T15:00:00Z")));
        assert_eq!(
            c.deadline(ts("2026-04-03T15:00:00Z"), 1),
            Ok(ts("2026-04-07T07:00:01Z"))
        );
    }

    #[test]
    fn dst_gap_has_no_phantom_work() {
        let mut c = calendar();
        c.exceptions
            .insert("2026-03-29".into(), vec![window(90, 210)]);
        let start = ts("2026-03-29T00:30:00Z");
        let end = ts("2026-03-29T01:30:00Z");
        assert_eq!(c.elapsed(start, end), Ok(3600));
        assert_eq!(c.deadline(start, 3600), Ok(end));
        c.exceptions
            .insert("2026-03-29".into(), vec![window(120, 180)]);
        assert_eq!(c.elapsed(start, end), Ok(0));
    }

    #[test]
    fn dst_overlap_counts_both_occurrences_without_counting_closed_minutes() {
        let mut c = calendar();
        c.exceptions
            .insert("2026-10-25".into(), vec![window(135, 165)]);
        let start = ts("2026-10-25T00:00:00Z");
        let end = ts("2026-10-25T02:00:00Z");
        assert_eq!(c.elapsed(start, end), Ok(3600));
        assert_eq!(c.deadline(start, 1800), Ok(ts("2026-10-25T00:45:00Z")));
        assert_eq!(c.deadline(start, 1801), Ok(ts("2026-10-25T01:15:01Z")));
        assert_eq!(c.deadline(start, 3600), Ok(ts("2026-10-25T01:45:00Z")));
    }

    #[test]
    fn policy_snapshot_and_pause_resume() {
        let policy = SlaPolicy {
            id: "standard".into(),
            version: 1,
            queue_id: "q".into(),
            priority: super::super::Priority::Normal,
            first_response_seconds: 3600,
            resolution_seconds: 7200,
            calendar: calendar(),
            contractual_only: false,
        };
        let start = ts("2026-04-07T07:00:00Z");
        let mut snapshot = SlaSnapshot::start(policy.clone(), start).unwrap();
        let mut revised = policy;
        revised.version = 2;
        revised.resolution_seconds = 14400;
        assert_eq!(snapshot.policy.version, 1);
        assert_eq!(snapshot.resolution.target_seconds, 7200);
        let pause = start + 1800;
        let resume = ts("2026-04-08T07:00:00Z");
        snapshot
            .resolution
            .pause(&snapshot.policy.calendar, pause)
            .unwrap();
        assert_eq!(
            snapshot
                .resolution
                .remaining(&snapshot.policy.calendar, resume),
            Ok(5400)
        );
        assert!(
            snapshot
                .resolution
                .pause(&snapshot.policy.calendar, pause)
                .is_err()
        );
        snapshot
            .resolution
            .resume(&snapshot.policy.calendar, resume)
            .unwrap();
        assert_eq!(snapshot.resolution.deadline, resume + 5400);
        assert_eq!(
            snapshot
                .resolution
                .remaining(&snapshot.policy.calendar, resume + 5401),
            Ok(-1)
        );
        assert_eq!(revised.version, 2);
    }

    #[test]
    fn rebase_and_reopen_preserve_consumed_time() {
        let policy = SlaPolicy {
            id: "standard".into(),
            version: 1,
            queue_id: "q".into(),
            priority: super::super::Priority::Normal,
            first_response_seconds: 3600,
            resolution_seconds: 7200,
            calendar: calendar(),
            contractual_only: false,
        };
        let at = ts("2026-04-07T07:00:00Z");
        let mut snapshot = SlaSnapshot::start(policy.clone(), at).unwrap();
        snapshot.respond(at + 900).unwrap();
        let mut revised = policy;
        revised.version = 2;
        revised.resolution_seconds = 10_800;
        snapshot.rebase(revised, at + 1800).unwrap();
        assert_eq!(snapshot.resolution.consumed_seconds, 1800);
        assert_eq!(snapshot.first_response.consumed_seconds, 900);
        assert_eq!(snapshot.resolution.deadline, at + 10_800);
        snapshot.resolve(at + 3600).unwrap();
        let reopened = ts("2026-04-08T07:00:00Z");
        snapshot.reopen(reopened).unwrap();
        assert_eq!(snapshot.resolution.consumed_seconds, 3600);
        assert_eq!(snapshot.resolution.deadline, reopened + 7200);
        assert_eq!(snapshot.first_response.completed_at, Some(at + 900));
    }

    #[test]
    fn longer_policy_cannot_erase_breach_or_completed_milestone() {
        let policy = SlaPolicy {
            id: "original".into(),
            version: 1,
            queue_id: "q".into(),
            priority: super::super::Priority::Normal,
            first_response_seconds: 900,
            resolution_seconds: 1800,
            calendar: calendar(),
            contractual_only: false,
        };
        let at = ts("2026-04-07T07:00:00Z");
        let mut snapshot = SlaSnapshot::start(policy.clone(), at).unwrap();
        snapshot.respond(at + 901).unwrap();
        assert_eq!(snapshot.first_response.first_breached_deadline, Some(at + 900));
        let mut longer = policy.clone();
        longer.version = 2;
        longer.resolution_seconds = 7200;
        snapshot.rebase(longer.clone(), at + 1801).unwrap();
        assert_eq!(snapshot.resolution.first_breached_deadline, Some(at + 1800));
        assert_eq!(snapshot.resolution.remaining(&longer.calendar, at + 1801), Ok(5399));
        assert_eq!(snapshot.first_response.completed_at, Some(at + 901));
        snapshot.pause(at + 1900).unwrap();
        snapshot.resume(at + 2000).unwrap();
        snapshot.resolve(at + 2100).unwrap();
        snapshot.reopen(at + 2200).unwrap();
        assert_eq!(snapshot.resolution.first_breached_deadline, Some(at + 1800));
        assert_eq!(snapshot.first_response.first_breached_deadline, Some(at + 900));
        let mut legacy = serde_json::to_value(&snapshot).unwrap();
        legacy["resolution"].as_object_mut().unwrap().remove("first_breached_deadline");
        let old: SlaSnapshot = serde_json::from_value(legacy).unwrap();
        assert_eq!(old.resolution.first_breached_deadline, None);
        let mut boundary = SlaSnapshot::start(policy, at).unwrap();
        boundary.rebase(longer, at + 1800).unwrap();
        assert_eq!(boundary.resolution.first_breached_deadline, None);
    }

    #[test]
    fn rejects_invalid_inputs() {
        let mut c = calendar();
        c.timezone = "Not/A_Zone".into();
        assert_eq!(c.validate(), Err(SlaError::InvalidTimezone));
        c.timezone = "UTC".into();
        c.weekly[0] = vec![window(60, 120), window(90, 150)];
        assert_eq!(c.validate(), Err(SlaError::InvalidCalendar));
    }
}
