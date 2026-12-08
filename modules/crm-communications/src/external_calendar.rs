//! External calendar exchange, not an internal scheduling/availability owner.
//! An authenticated source adapter must establish provider provenance before
//! an observation is passed here. A local intent never establishes delivery.
use crate::{ObservationDisposition, TenantId};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use jiff::{Timestamp, tz::TimeZone};
use std::collections::BTreeSet;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid external calendar value.",
    )
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ExternalCalendarKey {
    tenant: TenantId,
    source: String,
    event: String,
}

impl ExternalCalendarKey {
    pub fn try_new(tenant: TenantId, source: &str, event: &str) -> Result<Self, SdkError> {
        if source.trim() != source
            || event.is_empty()
            || event.len() > 512
            || event.trim() != event
            || event.chars().any(char::is_control)
        {
            return Err(invalid("COMMUNICATIONS_CALENDAR_ID_INVALID"));
        }
        RecordId::try_new(source.to_owned())
            .map_err(|_| invalid("COMMUNICATIONS_CALENDAR_SOURCE_INVALID"))?;
        Ok(Self {
            tenant,
            source: source.to_owned(),
            event: event.to_owned(),
        })
    }

    pub fn tenant(&self) -> &TenantId {
        &self.tenant
    }

    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn event(&self) -> &str {
        &self.event
    }
}

/// Preserve both the absolute instant and the provider's civil-time offset.
/// A timezone label alone cannot distinguish the two instants in a DST fold.
/// The existing bundled IANA timezone database verifies the reported offset
/// at the exact UTC instant; a nonexistent local time is never invented.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExternalCalendarInstant {
    utc_seconds: i64,
    offset_minutes: i32,
    timezone: String,
}

impl ExternalCalendarInstant {
    pub fn try_new(
        utc_seconds: i64,
        offset_minutes: i32,
        timezone: &str,
    ) -> Result<Self, SdkError> {
        if !(0..=253_402_300_799).contains(&utc_seconds)
            || !(-1080..=1080).contains(&offset_minutes)
            || timezone.is_empty()
            || timezone.len() > 128
            || timezone.split('/').any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || !part.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || b"_+-".contains(&byte)
                    })
            })
        {
            return Err(invalid("COMMUNICATIONS_CALENDAR_TIME_INVALID"));
        }
        let instant = Timestamp::from_second(utc_seconds)
            .map_err(|_| invalid("COMMUNICATIONS_CALENDAR_TIME_INVALID"))?;
        let zone = TimeZone::get(timezone)
            .map_err(|_| invalid("COMMUNICATIONS_CALENDAR_TIMEZONE_INVALID"))?;
        if zone.to_offset(instant).seconds() != offset_minutes * 60 {
            return Err(invalid("COMMUNICATIONS_CALENDAR_OFFSET_MISMATCH"));
        }
        Ok(Self {
            utc_seconds,
            offset_minutes,
            timezone: timezone.to_owned(),
        })
    }

    pub const fn utc_seconds(&self) -> i64 {
        self.utc_seconds
    }

    pub const fn offset_minutes(&self) -> i32 {
        self.offset_minutes
    }

    pub fn timezone(&self) -> &str {
        &self.timezone
    }

    pub fn local_epoch_seconds(&self) -> i64 {
        self.utc_seconds + i64::from(self.offset_minutes) * 60
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalCalendarLinkKind {
    Task,
    Interaction,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ExternalCalendarLink {
    kind: ExternalCalendarLinkKind,
    id: String,
}

impl ExternalCalendarLink {
    pub fn task(id: &str) -> Result<Self, SdkError> {
        Ok(Self {
            kind: ExternalCalendarLinkKind::Task,
            id: Self::validate(id)?,
        })
    }

    pub fn interaction(id: &str) -> Result<Self, SdkError> {
        Ok(Self {
            kind: ExternalCalendarLinkKind::Interaction,
            id: Self::validate(id)?,
        })
    }

    pub const fn kind(&self) -> ExternalCalendarLinkKind {
        self.kind
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    fn validate(id: &str) -> Result<String, SdkError> {
        if id.trim() != id {
            return Err(invalid("COMMUNICATIONS_CALENDAR_LINK_INVALID"));
        }
        RecordId::try_new(id.to_owned())
            .map_err(|_| invalid("COMMUNICATIONS_CALENDAR_LINK_INVALID"))?;
        Ok(id.to_owned())
    }
}

/// Participant source IDs are opaque and do not establish CRM Party identity.
#[derive(Clone, PartialEq, Eq)]
pub struct ExternalCalendarInterval {
    start: ExternalCalendarInstant,
    end: ExternalCalendarInstant,
    participants: BTreeSet<String>,
}

impl ExternalCalendarInterval {
    pub fn try_new(
        start: ExternalCalendarInstant,
        end: ExternalCalendarInstant,
        participants: Vec<String>,
    ) -> Result<Self, SdkError> {
        if end.utc_seconds() <= start.utc_seconds()
            || participants.len() > 256
            || participants.iter().any(|id| {
                id.is_empty()
                    || id.len() > 512
                    || id.trim() != id
                    || id.chars().any(char::is_control)
            })
        {
            return Err(invalid("COMMUNICATIONS_CALENDAR_INTERVAL_INVALID"));
        }
        let count = participants.len();
        let participants: BTreeSet<_> = participants.into_iter().collect();
        if participants.len() != count {
            return Err(invalid("COMMUNICATIONS_CALENDAR_PARTICIPANT_DUPLICATE"));
        }
        Ok(Self {
            start,
            end,
            participants,
        })
    }

    pub fn start(&self) -> &ExternalCalendarInstant {
        &self.start
    }

    pub fn end(&self) -> &ExternalCalendarInstant {
        &self.end
    }

    pub fn participants(&self) -> &BTreeSet<String> {
        &self.participants
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum ExternalCalendarValue {
    Scheduled(ExternalCalendarInterval),
    Cancelled,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ExternalCalendarObservation {
    key: ExternalCalendarKey,
    revision: i64,
    value: ExternalCalendarValue,
}

impl ExternalCalendarObservation {
    pub fn try_new(
        key: ExternalCalendarKey,
        revision: i64,
        value: ExternalCalendarValue,
    ) -> Result<Self, SdkError> {
        if revision <= 0 {
            return Err(invalid("COMMUNICATIONS_CALENDAR_REVISION_INVALID"));
        }
        Ok(Self {
            key,
            revision,
            value,
        })
    }

    pub fn key(&self) -> &ExternalCalendarKey {
        &self.key
    }

    pub const fn revision(&self) -> i64 {
        self.revision
    }

    pub fn value(&self) -> &ExternalCalendarValue {
        &self.value
    }

    /// A cancelled observation remains a tombstone; a later restoration must
    /// be explicitly reconciled instead of silently resurrecting an event.
    pub fn classify(&self, next: &Self) -> ObservationDisposition {
        use ObservationDisposition as D;
        if self.key != next.key {
            return D::Conflict;
        }
        if next.revision < self.revision {
            return D::Older;
        }
        if next.revision == self.revision {
            return if self.value == next.value {
                D::Replay
            } else {
                D::Conflict
            };
        }
        if matches!(self.value, ExternalCalendarValue::Cancelled)
            && matches!(next.value, ExternalCalendarValue::Scheduled(_))
        {
            return D::Conflict;
        }
        D::Advance
    }
}

/// The local operator's intent is based on the exact observed external
/// revision. A differing later event is a conflict, not an acknowledgement.
#[derive(Clone, PartialEq, Eq)]
pub struct ExternalCalendarIntent {
    base: ExternalCalendarObservation,
    desired: ExternalCalendarValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CalendarIntentObservation {
    NotAdvanced,
    MatchesDesired,
    Conflict,
}

impl ExternalCalendarIntent {
    pub fn try_new(
        base: ExternalCalendarObservation,
        desired: ExternalCalendarValue,
    ) -> Result<Self, SdkError> {
        if base.value == desired || matches!(base.value, ExternalCalendarValue::Cancelled) {
            return Err(invalid("COMMUNICATIONS_CALENDAR_INTENT_INVALID"));
        }
        Ok(Self { base, desired })
    }

    pub fn base(&self) -> &ExternalCalendarObservation {
        &self.base
    }

    pub fn desired(&self) -> &ExternalCalendarValue {
        &self.desired
    }

    /// Matching content is not a provider receipt. The runtime keeps the
    /// intent unknown until its original operation is explicitly reconciled.
    pub fn classify_observation(
        &self,
        next: &ExternalCalendarObservation,
    ) -> CalendarIntentObservation {
        use CalendarIntentObservation as I;
        use ObservationDisposition as D;
        match self.base.classify(next) {
            D::Older | D::Replay => I::NotAdvanced,
            D::Advance if self.desired == next.value => I::MatchesDesired,
            D::Advance | D::Conflict => I::Conflict,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(tenant: &str, source: &str) -> ExternalCalendarKey {
        ExternalCalendarKey::try_new(TenantId::try_new(tenant).unwrap(), source, "event-1")
            .unwrap()
    }

    fn interval(start: i64, offset: i32) -> ExternalCalendarValue {
        ExternalCalendarValue::Scheduled(
            ExternalCalendarInterval::try_new(
                ExternalCalendarInstant::try_new(start, offset, "Europe/Warsaw").unwrap(),
                ExternalCalendarInstant::try_new(start + 900, offset, "Europe/Warsaw")
                    .unwrap(),
                vec!["participant-1".to_owned()],
            )
            .unwrap(),
        )
    }

    #[test]
    fn dst_fold_keeps_distinct_absolute_instants() {
        // 2026-10-25 02:30 local, first CEST and then CET in Warsaw.
        let a = ExternalCalendarInstant::try_new(1_792_888_200, 120, "Europe/Warsaw").unwrap();
        let b = ExternalCalendarInstant::try_new(1_792_891_800, 60, "Europe/Warsaw").unwrap();
        assert_eq!(a.local_epoch_seconds(), b.local_epoch_seconds());
        assert_ne!(a.utc_seconds(), b.utc_seconds());
        assert_ne!(a, b);
        assert!(ExternalCalendarInstant::try_new(1_792_888_200, 60, "Europe/Warsaw").is_err());
        assert!(ExternalCalendarInstant::try_new(1_792_891_800, 120, "Europe/Warsaw").is_err());
        assert!(ExternalCalendarInstant::try_new(1_792_891_800, 60, "Unknown/Zone").is_err());
    }

    #[test]
    fn revision_conflicts_and_tombstone_are_explicit() {
        use ExternalCalendarValue as V;
        use ObservationDisposition as D;
        let key = key("tenant-a", "source-a");
        let observation = |revision, value| {
            ExternalCalendarObservation::try_new(key.clone(), revision, value).unwrap()
        };
        let original = observation(2, interval(1_792_888_200, 120));
        assert_eq!(original.classify(&original), D::Replay);
        assert_eq!(original.classify(&observation(1, V::Cancelled)), D::Older);
        assert_eq!(original.classify(&observation(2, V::Cancelled)), D::Conflict);
        let cancelled = observation(3, V::Cancelled);
        assert_eq!(original.classify(&cancelled), D::Advance);
        assert_eq!(
            cancelled.classify(&observation(4, interval(1_792_891_800, 60))),
            D::Conflict
        );
    }

    #[test]
    fn intent_never_confuses_unrelated_or_matching_observation_with_receipt() {
        use CalendarIntentObservation as I;
        use ExternalCalendarValue as V;
        let a = key("tenant-a", "source-a");
        let b = key("tenant-b", "source-a");
        let original = ExternalCalendarObservation::try_new(
            a.clone(),
            1,
            interval(1_792_888_200, 120),
        )
        .unwrap();
        let intent = ExternalCalendarIntent::try_new(original.clone(), V::Cancelled).unwrap();
        assert_eq!(intent.classify_observation(&original), I::NotAdvanced);
        assert_eq!(
            intent.classify_observation(
                &ExternalCalendarObservation::try_new(a.clone(), 2, V::Cancelled).unwrap()
            ),
            I::MatchesDesired
        );
        assert_eq!(
            intent.classify_observation(
                &ExternalCalendarObservation::try_new(b, 2, V::Cancelled).unwrap()
            ),
            I::Conflict
        );
        assert_eq!(
            intent.classify_observation(
                &ExternalCalendarObservation::try_new(a, 2, interval(1_792_891_800, 60))
                    .unwrap()
            ),
            I::Conflict
        );
    }
}
