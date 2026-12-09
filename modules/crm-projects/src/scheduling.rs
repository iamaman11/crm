//! Internal scheduling: explicitly resolved civil time and half-open UTC
//! windows. The D1 reservation guard must recheck overlap at the write.
use crate::{DomainResult, identity, instant, label, next_version, valid_id};
use jiff::{Timestamp, civil::DateTime, tz::TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalTime {
    pub civil: String,
    pub offset_seconds: i32,
}

impl LocalTime {
    /// Explicit offset identifies one of the two instants in a repeated local
    /// time. A nonexistent local time or an incorrect offset fails closed.
    pub fn resolve(&self, zone: &TimeZone) -> DomainResult<i64> {
        let civil: DateTime = self
            .civil
            .parse()
            .map_err(|_| "PROJECTS_LOCAL_TIME_INVALID")?;
        if civil.to_string() != self.civil || civil.subsec_nanosecond() != 0 {
            return Err("PROJECTS_LOCAL_TIME_INVALID");
        }
        let wall = TimeZone::UTC
            .to_timestamp(civil)
            .map_err(|_| "PROJECTS_LOCAL_TIME_INVALID")?
            .as_second();
        let utc = wall
            .checked_sub(i64::from(self.offset_seconds))
            .ok_or("PROJECTS_LOCAL_TIME_INVALID")?;
        if !instant(utc) {
            return Err("PROJECTS_LOCAL_TIME_INVALID");
        }
        let stamp = Timestamp::from_second(utc).map_err(|_| "PROJECTS_LOCAL_TIME_INVALID")?;
        if zone.to_offset(stamp).seconds() != self.offset_seconds
            || stamp.to_zoned(zone.clone()).datetime() != civil
        {
            return Err("PROJECTS_LOCAL_TIME_OFFSET_MISMATCH");
        }
        Ok(utc)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Window {
    pub timezone: String,
    pub local_start: LocalTime,
    pub local_end: LocalTime,
    pub start: i64,
    pub end: i64,
}

impl Window {
    pub fn new(
        timezone: String,
        local_start: LocalTime,
        local_end: LocalTime,
    ) -> DomainResult<Self> {
        if timezone.trim() != timezone || timezone.is_empty() || timezone.len() > 100 {
            return Err("PROJECTS_TIMEZONE_INVALID");
        }
        let zone = TimeZone::get(&timezone).map_err(|_| "PROJECTS_TIMEZONE_INVALID")?;
        let start = local_start.resolve(&zone)?;
        let end = local_end.resolve(&zone)?;
        if end <= start || end - start > 31 * 86_400 {
            return Err("PROJECTS_WINDOW_INVALID");
        }
        Ok(Self {
            timezone,
            local_start,
            local_end,
            start,
            end,
        })
    }

    pub fn validate(&self) -> DomainResult<()> {
        let resolved = Self::new(
            self.timezone.clone(),
            self.local_start.clone(),
            self.local_end.clone(),
        )?;
        if resolved != *self {
            return Err("PROJECTS_WINDOW_INVALID");
        }
        Ok(())
    }

    pub fn overlaps(&self, other: &Self) -> bool {
        self.start < other.end && other.start < self.end
    }

    pub fn contains(&self, other: &Self) -> bool {
        self.start <= other.start && other.end <= self.end
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillRef {
    pub id: String,
    pub version: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceProfile {
    pub member: String,
    pub version: i64,
    pub active: bool,
    pub territories: Vec<String>,
    pub availability: Vec<Window>,
    /// Maximum assigned elapsed minutes inside any one availability window.
    pub capacity_minutes: u32,
}

impl ResourceProfile {
    pub fn validate(&self) -> DomainResult<()> {
        let unique: BTreeSet<_> = self.territories.iter().collect();
        if !identity(&self.member)
            || self.version <= 0
            || self.territories.len() > 64
            || unique.len() != self.territories.len()
            || self.territories.iter().any(|t| !label(t, 120))
            || self.availability.len() > 128
            || !(1..=44_640).contains(&self.capacity_minutes)
            || (self.active && self.availability.is_empty())
        {
            return Err("PROJECTS_RESOURCE_INVALID");
        }
        for (i, w) in self.availability.iter().enumerate() {
            w.validate()?;
            if self.availability[..i].iter().any(|p| p.overlaps(w)) {
                return Err("PROJECTS_AVAILABILITY_OVERLAP");
            }
        }
        Ok(())
    }

    /// Exact skill revisions are read from the frozen Support owner, not
    /// writable duplicates in the resource profile.
    pub fn check_assignment(
        &self,
        window: &Window,
        territory: &str,
        required: &[SkillRef],
        available_skills: &[SkillRef],
        existing: &[Window],
    ) -> DomainResult<()> {
        self.validate()?;
        window.validate()?;
        if !self.active
            || (!territory.is_empty() && !self.territories.iter().any(|t| t == territory))
        {
            return Err("PROJECTS_TERRITORY_MISMATCH");
        }
        if required.iter().any(|r| !available_skills.contains(r)) {
            return Err("PROJECTS_SKILL_MISMATCH");
        }
        let period = self
            .availability
            .iter()
            .find(|w| w.contains(window))
            .ok_or("PROJECTS_RESOURCE_UNAVAILABLE")?;
        if existing.iter().any(|w| w.overlaps(window)) {
            return Err("PROJECTS_SLOT_CONFLICT");
        }
        let occupied = existing
            .iter()
            .map(|w| (w.end.min(period.end) - w.start.max(period.start)).max(0))
            .sum::<i64>();
        if occupied + window.end - window.start > i64::from(self.capacity_minutes) * 60 {
            return Err("PROJECTS_CAPACITY_EXCEEDED");
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppointmentStatus {
    Reserved,
    Cancelled,
    Finished,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reservation {
    pub member: String,
    pub profile_version: i64,
    pub territory: String,
    pub skills: Vec<SkillRef>,
    pub window: Window,
}

impl Reservation {
    fn validate(&self) -> DomainResult<()> {
        let ids: BTreeSet<_> = self.skills.iter().map(|s| s.id.as_str()).collect();
        if !identity(&self.member)
            || self.profile_version <= 0
            || self.territory.len() > 120
            || self.skills.len() > 64
            || ids.len() != self.skills.len()
            || self
                .skills
                .iter()
                .any(|s| !valid_id(&s.id) || s.version <= 0)
        {
            return Err("PROJECTS_RESERVATION_INVALID");
        }
        self.window.validate()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Appointment {
    pub id: String,
    pub version: i64,
    pub title: String,
    pub account_id: String,
    pub work_order_id: Option<String>,
    pub status: AppointmentStatus,
    pub reservation: Reservation,
}

impl Appointment {
    pub fn create(
        id: String,
        title: String,
        account_id: String,
        work_order_id: Option<String>,
        reservation: Reservation,
    ) -> DomainResult<Self> {
        if !valid_id(&id)
            || !valid_id(&account_id)
            || !label(&title, 240)
            || work_order_id.as_ref().is_some_and(|id| !valid_id(id))
        {
            return Err("PROJECTS_APPOINTMENT_INVALID");
        }
        reservation.validate()?;
        Ok(Self {
            id,
            version: 1,
            title,
            account_id,
            work_order_id,
            status: AppointmentStatus::Reserved,
            reservation,
        })
    }

    pub fn reschedule(&self, reservation: Reservation) -> DomainResult<Self> {
        if self.status != AppointmentStatus::Reserved {
            return Err("PROJECTS_APPOINTMENT_TERMINAL");
        }
        reservation.validate()?;
        let mut next = self.clone();
        next.version = next_version(self.version)?;
        next.reservation = reservation;
        Ok(next)
    }

    pub fn finish(&self, status: AppointmentStatus) -> DomainResult<Self> {
        if self.status != AppointmentStatus::Reserved || status == AppointmentStatus::Reserved {
            return Err("PROJECTS_APPOINTMENT_TRANSITION_INVALID");
        }
        let mut next = self.clone();
        next.version = next_version(self.version)?;
        next.status = status;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn local(civil: &str, offset_seconds: i32) -> LocalTime {
        LocalTime {
            civil: civil.into(),
            offset_seconds,
        }
    }

    fn window(a: &str, b: &str) -> Window {
        Window::new("UTC".into(), local(a, 0), local(b, 0)).unwrap()
    }

    #[test]
    fn explicit_fold_and_gap() {
        let zone = TimeZone::get("Europe/Warsaw").unwrap();
        let first = local("2026-10-25T02:30:00", 7200).resolve(&zone).unwrap();
        let second = local("2026-10-25T02:30:00", 3600).resolve(&zone).unwrap();
        assert_eq!(second - first, 3600);
        assert!(local("2026-03-29T02:30:00", 3600).resolve(&zone).is_err());
        assert!(local("2026-03-29T02:30:00", 7200).resolve(&zone).is_err());
    }

    #[test]
    fn half_open_capacity_and_skills() {
        let period = window("2026-12-08T08:00:00", "2026-12-08T18:00:00");
        let morning = window("2026-12-08T08:00:00", "2026-12-08T09:00:00");
        let next = window("2026-12-08T09:00:00", "2026-12-08T10:00:00");
        let profile = ResourceProfile {
            member: "tech@example.test".into(),
            version: 1,
            active: true,
            territories: vec!["north".into()],
            availability: vec![period],
            capacity_minutes: 120,
        };
        assert!(!morning.overlaps(&next));
        assert!(
            profile
                .check_assignment(&next, "north", &[], &[], std::slice::from_ref(&morning))
                .is_ok()
        );
        assert_eq!(
            profile.check_assignment(&morning, "north", &[], &[], std::slice::from_ref(&morning)),
            Err("PROJECTS_SLOT_CONFLICT")
        );
        assert_eq!(
            profile.check_assignment(&next, "south", &[], &[], &[]),
            Err("PROJECTS_TERRITORY_MISMATCH")
        );
        assert_eq!(
            profile.check_assignment(
                &next,
                "north",
                &[SkillRef {
                    id: "s".into(),
                    version: 2
                }],
                &[SkillRef {
                    id: "s".into(),
                    version: 1
                }],
                &[]
            ),
            Err("PROJECTS_SKILL_MISMATCH")
        );
        assert_eq!(
            profile.check_assignment(
                &window("2026-12-08T10:00:00", "2026-12-08T12:00:00"),
                "north",
                &[],
                &[],
                &[morning]
            ),
            Err("PROJECTS_CAPACITY_EXCEEDED")
        );
    }
}
