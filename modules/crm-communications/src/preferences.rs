//! Contact preferences restrict an otherwise authorized communication.
//! Consent, verified identity, actor grants and provider permits remain
//! independent prerequisites. This module never authorizes or sends a message.

use crm_module_sdk::{ErrorCategory, SdkError};
use jiff::{Timestamp, tz::TimeZone};
use std::num::NonZeroU32;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid communication preference.",
    )
}

/// A preference for one channel of an existing, verified Party.
/// Preferred is advisory: it never redirects a reply or grants consent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChannelPreference {
    #[default]
    NoPreference,
    Preferred,
    Avoid,
}

/// A normal reply in the original inbound support conversation is distinct
/// from initiating a new contact. Only explicit settings may restrict it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContactPurpose {
    InboundSupportReply,
    ProactiveContact,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PreferenceScope {
    #[default]
    ProactiveOnly,
    IncludeSupportReplies,
}

/// Local wall-clock minutes, half-open [start, end). A midnight crossing is
/// supported, equal endpoints are rejected rather than silently interpreted.
#[derive(Debug, Clone)]
pub struct QuietHours {
    timezone: TimeZone,
    start_minute: u16,
    end_minute: u16,
}

impl QuietHours {
    pub fn try_new(timezone: &str, start_minute: u16, end_minute: u16) -> Result<Self, SdkError> {
        if start_minute >= 1440
            || end_minute >= 1440
            || start_minute == end_minute
            || timezone.is_empty()
            || timezone.len() > 128
            || timezone.split('/').any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || !part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_+-".contains(&byte))
            })
        {
            return Err(invalid("COMMUNICATIONS_QUIET_HOURS_INVALID"));
        }
        let timezone = TimeZone::get(timezone)
            .map_err(|_| invalid("COMMUNICATIONS_PREFERENCE_TIMEZONE_INVALID"))?;
        Ok(Self {
            timezone,
            start_minute,
            end_minute,
        })
    }

    fn contains(&self, utc_seconds: i64, instant: Timestamp) -> bool {
        // Offset at this exact instant, including both sides of a DST fold.
        let local_seconds = utc_seconds + i64::from(self.timezone.to_offset(instant).seconds());
        let local_minute = local_seconds.rem_euclid(86_400) / 60;
        let start = i64::from(self.start_minute);
        let end = i64::from(self.end_minute);
        if start < end {
            (start..end).contains(&local_minute)
        } else {
            local_minute >= start || local_minute < end
        }
    }
}

/// Rolling 24-hour limit on *started attempts*, not delivered messages.
/// Failed or unknown starts consume capacity; queue/replay/reconciliation
/// do not create a new attempt. The runtime must reserve the start atomically.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DailyContactLimit(NonZeroU32);

impl DailyContactLimit {
    pub fn try_new(value: u32) -> Result<Self, SdkError> {
        NonZeroU32::new(value)
            .map(Self)
            .ok_or_else(|| invalid("COMMUNICATIONS_CONTACT_LIMIT_INVALID"))
    }

    pub const fn get(self) -> u32 {
        self.0.get()
    }

    /// The left boundary is exclusive: an attempt exactly 24h old expires.
    pub fn includes_start(now_seconds: i64, started_seconds: i64) -> bool {
        started_seconds <= now_seconds && now_seconds.abs_diff(started_seconds) < 86_400
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreferenceDecision {
    Unrestricted,
    ChannelAvoided,
    QuietHours,
    FrequencyLimit,
}

#[derive(Debug, Clone, Default)]
pub struct ContactPreferences {
    pub channel: ChannelPreference,
    pub scope: PreferenceScope,
    pub quiet_hours: Option<QuietHours>,
    pub daily_limit: Option<DailyContactLimit>,
}

impl ContactPreferences {
    /// Evaluate only restrictions. Unrestricted does not mean consent granted.
    /// The runtime supplies the authoritative current time and count of
    /// persisted starts for the same tenant, Party and channel.
    pub fn evaluate(
        &self,
        purpose: ContactPurpose,
        utc_seconds: i64,
        recent_starts: u32,
    ) -> Result<PreferenceDecision, SdkError> {
        let instant = Timestamp::from_second(utc_seconds)
            .map_err(|_| invalid("COMMUNICATIONS_PREFERENCE_TIME_INVALID"))?;
        if purpose == ContactPurpose::InboundSupportReply
            && self.scope == PreferenceScope::ProactiveOnly
        {
            return Ok(PreferenceDecision::Unrestricted);
        }
        if self.channel == ChannelPreference::Avoid {
            return Ok(PreferenceDecision::ChannelAvoided);
        }
        if self
            .quiet_hours
            .as_ref()
            .is_some_and(|hours| hours.contains(utc_seconds, instant))
        {
            return Ok(PreferenceDecision::QuietHours);
        }
        if self
            .daily_limit
            .is_some_and(|limit| recent_starts >= limit.get())
        {
            return Ok(PreferenceDecision::FrequencyLimit);
        }
        Ok(PreferenceDecision::Unrestricted)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decision(
        rules: &ContactPreferences,
        purpose: ContactPurpose,
        at: i64,
        count: u32,
    ) -> PreferenceDecision {
        rules
            .evaluate(purpose, at, count)
            .expect("valid evaluation")
    }

    #[test]
    fn default_preserves_existing_support_and_does_not_grant_consent() {
        let rules = ContactPreferences::default();
        for purpose in [
            ContactPurpose::InboundSupportReply,
            ContactPurpose::ProactiveContact,
        ] {
            assert_eq!(
                decision(&rules, purpose, 0, u32::MAX),
                PreferenceDecision::Unrestricted
            );
        }
    }

    #[test]
    fn support_restrictions_require_explicit_scope() {
        let mut rules = ContactPreferences {
            channel: ChannelPreference::Avoid,
            ..ContactPreferences::default()
        };
        assert_eq!(
            decision(&rules, ContactPurpose::ProactiveContact, 0, 0),
            PreferenceDecision::ChannelAvoided
        );
        assert_eq!(
            decision(&rules, ContactPurpose::InboundSupportReply, 0, 0),
            PreferenceDecision::Unrestricted
        );
        rules.scope = PreferenceScope::IncludeSupportReplies;
        assert_eq!(
            decision(&rules, ContactPurpose::InboundSupportReply, 0, 0),
            PreferenceDecision::ChannelAvoided
        );
    }

    #[test]
    fn quiet_hours_are_half_open_and_wrap_at_midnight() {
        let mut rules = ContactPreferences {
            quiet_hours: Some(QuietHours::try_new("UTC", 22 * 60, 7 * 60).unwrap()),
            ..ContactPreferences::default()
        };
        let purpose = ContactPurpose::ProactiveContact;
        for at in [0, 7 * 3600 - 1, 22 * 3600, 86_399] {
            assert_eq!(
                decision(&rules, purpose, at, 0),
                PreferenceDecision::QuietHours
            );
        }
        for at in [7 * 3600, 22 * 3600 - 1] {
            assert_eq!(
                decision(&rules, purpose, at, 0),
                PreferenceDecision::Unrestricted
            );
        }
        rules.quiet_hours = Some(QuietHours::try_new("UTC", 9 * 60, 17 * 60).unwrap());
        assert_eq!(
            decision(&rules, purpose, 9 * 3600, 0),
            PreferenceDecision::QuietHours
        );
        assert_eq!(
            decision(&rules, purpose, 17 * 3600, 0),
            PreferenceDecision::Unrestricted
        );
    }

    #[test]
    fn dst_fold_and_gap_are_evaluated_at_the_actual_instant() {
        let rules = ContactPreferences {
            quiet_hours: Some(QuietHours::try_new("Europe/Warsaw", 2 * 60, 3 * 60).unwrap()),
            ..ContactPreferences::default()
        };
        let purpose = ContactPurpose::ProactiveContact;
        // 2026-10-25 00:30Z and 01:30Z are both local 02:30.
        for at in [1792888200, 1792891800] {
            assert_eq!(
                decision(&rules, purpose, at, 0),
                PreferenceDecision::QuietHours
            );
        }
        // 2026-03-29 jumps from local 01:59 to 03:00.
        for at in [1774745999, 1774746000] {
            assert_eq!(
                decision(&rules, purpose, at, 0),
                PreferenceDecision::Unrestricted
            );
        }
    }

    #[test]
    fn frequency_counts_starts_in_a_rolling_window() {
        let rules = ContactPreferences {
            daily_limit: Some(DailyContactLimit::try_new(2).unwrap()),
            channel: ChannelPreference::Preferred,
            ..ContactPreferences::default()
        };
        let purpose = ContactPurpose::ProactiveContact;
        assert_eq!(
            decision(&rules, purpose, 100_000, 1),
            PreferenceDecision::Unrestricted
        );
        assert_eq!(
            decision(&rules, purpose, 100_000, 2),
            PreferenceDecision::FrequencyLimit
        );
        assert!(!DailyContactLimit::includes_start(100_000, 13_600));
        assert!(DailyContactLimit::includes_start(100_000, 13_601));
        assert!(DailyContactLimit::includes_start(100_000, 100_000));
        assert!(!DailyContactLimit::includes_start(100_000, 100_001));
    }

    #[test]
    fn invalid_settings_are_rejected() {
        assert!(QuietHours::try_new("UTC", 0, 0).is_err());
        assert!(QuietHours::try_new("UTC", 1440, 1).is_err());
        assert!(QuietHours::try_new("Unknown/Zone", 0, 1).is_err());
        assert!(DailyContactLimit::try_new(0).is_err());
        assert!(
            ContactPreferences::default()
                .evaluate(ContactPurpose::ProactiveContact, i64::MAX, 0)
                .is_err()
        );
    }
}
