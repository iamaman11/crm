//! Historical lifecycle intelligence over original immutable Deal events.
use crate::{DealStatus, QuotaCadence, QuotaDate, QuotaPeriod};
use crm_module_sdk::SdkError;
use serde::Deserialize;
use std::collections::BTreeMap;

// Limits protect a single synchronous Worker invocation, not the browser page.
pub const HISTORY_FORMULA_VERSION: u32 = 1;
pub const MAX_HISTORY_SCAN_ROWS: usize = 65_536;
pub const MAX_HISTORY_DEAL_EVENTS: usize = 4096;
const MAX_HISTORY_DETAIL_FACTS: usize = 8192;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryKind {
    Created,
    Updated,
    Moved,
    Closed,
    Reopened,
}

#[derive(Debug)]
pub struct HistoryEvent {
    pub version: i64,
    pub kind: HistoryKind,
    pub pipeline_id: String,
    pub stage_id: String,
    pub previous_stage_id: Option<String>,
    pub previous_stage_ordinal: Option<i64>,
    pub stage_ordinal: i64,
    pub status: DealStatus,
    pub previous_status: Option<DealStatus>,
    pub reason_code: Option<String>,
    pub at: i64,
    pub catalog_version: Option<i64>,
}

#[derive(Debug)]
pub struct DealHistory {
    pub id: String,
    pub pipeline_id: String,
    pub version: i64,
    pub created_at: i64,
    pub events: Vec<HistoryEvent>,
}

impl DealHistory {
    // Conservative: an incomplete retained stream cannot establish an
    // authoritative historical state. Never fill a hole from current state.
    fn complete(&self) -> bool {
        if self.version <= 0 || self.events.len() as i64 != self.version {
            return false;
        }
        let mut previous: Option<&HistoryEvent> = None;
        for (index, event) in self.events.iter().enumerate() {
            if event.version != index as i64 + 1
                || event.at <= 0
                || event.pipeline_id != self.pipeline_id
                || event.stage_id.is_empty()
                || event.stage_ordinal <= 0
                || event.previous_stage_id.is_some() != event.previous_stage_ordinal.is_some()
            {
                return false;
            }
            let valid = if let Some(old) = previous {
                event.at >= old.at
                    && event.previous_status == Some(old.status)
                    && event.previous_stage_id.as_deref() == Some(old.stage_id.as_str())
                    && event.previous_stage_ordinal == Some(old.stage_ordinal)
                    && match event.kind {
                        HistoryKind::Created => false,
                        HistoryKind::Updated => {
                            old.status == event.status
                                && old.stage_id == event.stage_id
                                && old.stage_ordinal == event.stage_ordinal
                        }
                        HistoryKind::Moved => {
                            old.status == DealStatus::Open
                                && event.status == DealStatus::Open
                                && old.stage_id != event.stage_id
                        }
                        HistoryKind::Closed => {
                            old.status == DealStatus::Open
                                && event.status != DealStatus::Open
                                && old.stage_id == event.stage_id
                                && old.stage_ordinal == event.stage_ordinal
                        }
                        HistoryKind::Reopened => {
                            old.status != DealStatus::Open
                                && event.status == DealStatus::Open
                                && old.stage_id == event.stage_id
                                && old.stage_ordinal == event.stage_ordinal
                        }
                    }
            } else {
                event.kind == HistoryKind::Created
                    && event.at == self.created_at
                    && event.status == DealStatus::Open
                    && event.previous_status.is_none()
                    && event.previous_stage_id.is_none()
                    && event.previous_stage_ordinal.is_none()
            };
            if !valid {
                return false;
            }
            previous = Some(event);
        }
        true
    }
}

pub fn previous_history_period(period: &QuotaPeriod) -> Result<QuotaPeriod, SdkError> {
    let start = period.start_date.calendar()?;
    let end = period.end_date.calendar()?;
    // QuotaPeriod already bounds the inclusive span to 3660 days.
    let days = (start.days_until(end) + 1) as i32;
    let invalid = |_| {
        SdkError::new(
            "SALES_HISTORY_PERIOD_INVALID",
            crm_module_sdk::ErrorCategory::InvalidArgument,
            false,
            "Invalid historical period.",
        )
    };
    let date = |value: crm_core_contracts::CalendarDate| QuotaDate {
        year: value.year(),
        month: value.month(),
        day: value.day(),
    };
    QuotaPeriod::new(
        date(start.checked_add_days(-days).map_err(invalid)?),
        date(start.checked_add_days(-1).map_err(invalid)?),
        period.time_zone.clone(),
        QuotaCadence::Custom,
    )
}

#[derive(Debug, Default)]
pub struct HistoryDuration {
    pub count: u64,
    pub mean_seconds: Option<u64>,
    pub median_seconds: Option<u64>,
    pub p90_seconds: Option<u64>,
}

impl HistoryDuration {
    fn from_nanos(mut values: Vec<i64>) -> Self {
        if values.is_empty() {
            return Self::default();
        }
        values.sort_unstable();
        let len = values.len();
        let total: i128 = values.iter().map(|value| i128::from(*value)).sum();
        let rank = |percent: usize| {
            let index = (len * percent).div_ceil(100) - 1;
            (values[index] / 1_000_000_000) as u64
        };
        Self {
            count: len as u64,
            mean_seconds: Some((total / len as i128 / 1_000_000_000) as u64),
            median_seconds: Some(rank(50)),
            p90_seconds: Some(rank(90)),
        }
    }
}

#[derive(Debug, Default)]
pub struct HistoryOutcomes {
    pub open: u64,
    pub won: u64,
    pub lost: u64,
}

impl HistoryOutcomes {
    fn add(&mut self, status: DealStatus) {
        match status {
            DealStatus::Open => self.open += 1,
            DealStatus::Won => self.won += 1,
            DealStatus::Lost => self.lost += 1,
        }
    }

    pub fn denominator(&self) -> u64 {
        self.won + self.lost
    }

    pub fn win_rate_basis_points(&self) -> Option<u32> {
        let denominator = self.denominator();
        (denominator > 0).then(|| (u128::from(self.won) * 10_000 / u128::from(denominator)) as u32)
    }

    pub fn total(&self) -> u64 {
        self.open + self.won + self.lost
    }

    pub fn cohort_conversion_basis_points(&self) -> Option<u32> {
        let total = self.total();
        (total > 0).then(|| (u128::from(self.won) * 10_000 / u128::from(total)) as u32)
    }
}

#[derive(Debug)]
pub struct HistoryVisit {
    pub stage_id: String,
    pub catalog_version: Option<i64>,
    pub entry_version: i64,
    pub exit_version: i64,
    pub entry_at: i64,
    pub exit_at: i64,
}

impl HistoryVisit {
    pub fn seconds(&self) -> u64 {
        ((self.exit_at - self.entry_at) / 1_000_000_000) as u64
    }
}

#[derive(Debug)]
pub struct HistoricalDeal {
    pub id: String,
    pub pipeline_id: String,
    pub status: Option<DealStatus>,
    pub created_at: Option<i64>,
    pub last_version: Option<i64>,
    pub cohort: bool,
    pub final_close_in_period: bool,
    pub final_close_version: Option<i64>,
    pub final_close_at: Option<i64>,
    pub reason: Option<String>,
    pub cycle_seconds: Option<u64>,
    pub episode_seconds: Option<u64>,
    pub close_versions: Vec<i64>,
    pub reopen_versions: Vec<i64>,
    pub visits: Vec<HistoryVisit>,
}

#[derive(Debug)]
pub struct HistoryReason {
    pub won: bool,
    pub code: Option<String>,
    pub count: u64,
}

#[derive(Debug)]
pub struct HistoryStage {
    pub pipeline_id: String,
    pub stage_id: String,
    pub catalog_version: Option<i64>,
    pub duration: HistoryDuration,
    pub entered: u64,
    pub moved_out: u64,
    pub advanced: u64,
    pub returned: u64,
    pub won: u64,
    pub lost: u64,
    pub open_at_cutoff: u64,
    pub conversion_numerator: u64,
    pub conversion_denominator: u64,
    pub conversion_basis_points: Option<u32>,
    pub loss_basis_points: Option<u32>,
    pub retention_basis_points: Option<u32>,
}

#[derive(Debug)]
pub struct HistoryWindow {
    pub lo: i64,
    pub hi: i64,
    pub cutoff: i64,
    pub complete: bool,
    pub future: bool,
    pub state: HistoryOutcomes,
    pub final_closes: HistoryOutcomes,
    pub cohort: HistoryOutcomes,
    pub unknown_history: u64,
    pub close_events: u64,
    pub reopen_events: u64,
    pub cycle: HistoryDuration,
    pub episode: HistoryDuration,
    pub reasons: Vec<HistoryReason>,
    pub stages: Vec<HistoryStage>,
    pub deals: Vec<HistoricalDeal>,
    pub total_deals: u64,
    pub next_deal_id: String,
}

/// Only complete periods with no detected retained-history gaps are eligible
/// for a rate comparison. A missing denominator is never treated as zero.
pub fn history_comparison(
    current: &HistoryWindow,
    previous: Option<&HistoryWindow>,
) -> (bool, Option<i32>) {
    let Some(previous) = previous else {
        return (false, None);
    };
    let comparable = previous.complete
        && current.complete
        && previous.unknown_history == 0
        && current.unknown_history == 0;
    let delta = if comparable {
        current
            .final_closes
            .win_rate_basis_points()
            .zip(previous.final_closes.win_rate_basis_points())
            .map(|(now, old)| now as i32 - old as i32)
    } else {
        None
    };
    (comparable, delta)
}

/// Per-entry cohort. Each visit beginning in the selected period is one
/// denominator; a move/close resolves that visit once, while an open visit is
/// explicitly retained at the observation cutoff.
#[derive(Debug, Default)]
struct StageStats {
    durations: Vec<i64>,
    entered: u64,
    moved_out: u64,
    advanced: u64,
    returned: u64,
    won: u64,
    lost: u64,
    open_at_cutoff: u64,
}

/// Incremental exact aggregates; only the requested detail page is retained.
pub struct HistoryAccumulator {
    result: HistoryWindow,
    cycles: Vec<i64>,
    episodes: Vec<i64>,
    reasons: BTreeMap<(bool, Option<String>), u64>,
    stages: BTreeMap<(String, String, Option<i64>), StageStats>,
    page_size: usize,
    detail_facts: usize,
}

impl HistoryAccumulator {
    pub fn new(period: &QuotaPeriod, as_of: i64, page_size: usize) -> Result<Self, SdkError> {
        let (lo, hi) = period.bounds()?;
        let cutoff = hi.min(as_of.saturating_add(1));
        let future = cutoff <= lo;
        let result = HistoryWindow {
            lo,
            hi,
            cutoff,
            complete: hi <= as_of.saturating_add(1),
            future,
            state: HistoryOutcomes::default(),
            final_closes: HistoryOutcomes::default(),
            cohort: HistoryOutcomes::default(),
            unknown_history: 0,
            close_events: 0,
            reopen_events: 0,
            cycle: HistoryDuration::default(),
            episode: HistoryDuration::default(),
            reasons: Vec::new(),
            stages: Vec::new(),
            deals: Vec::new(),
            total_deals: 0,
            next_deal_id: String::new(),
        };
        Ok(Self {
            result,
            cycles: Vec::new(),
            episodes: Vec::new(),
            reasons: BTreeMap::new(),
            stages: BTreeMap::new(),
            page_size,
            detail_facts: 0,
        })
    }

    pub fn has_more(&self) -> bool {
        self.result.total_deals > self.result.deals.len() as u64
    }

    fn record_detail(&mut self, detail: HistoricalDeal) {
        let facts =
            detail.visits.len() + detail.close_versions.len() + detail.reopen_versions.len();
        let keep = !self.has_more()
            && self.result.deals.len() < self.page_size
            && self.detail_facts.saturating_add(facts) <= MAX_HISTORY_DETAIL_FACTS;
        self.result.total_deals += 1;
        if keep {
            self.detail_facts += facts;
            self.result.deals.push(detail);
        }
    }

    pub fn add(&mut self, history: &DealHistory) {
        let result = &mut self.result;
        if result.future {
            return;
        }
        let cutoff = result.cutoff;
        let lo = result.lo;
        let in_window = |at: i64| at >= lo && at < cutoff;
        // Immutable creation time establishes membership even when the event
        // stream is incomplete. A Deal not yet created cannot be an unknown
        // historical Deal or contaminate an earlier period comparison.
        if history.created_at >= cutoff {
            return;
        }
        let mut detail = HistoricalDeal {
            id: history.id.clone(),
            pipeline_id: history.pipeline_id.clone(),
            status: None,
            created_at: Some(history.created_at),
            last_version: None,
            cohort: false,
            final_close_in_period: false,
            final_close_version: None,
            final_close_at: None,
            reason: None,
            cycle_seconds: None,
            episode_seconds: None,
            close_versions: Vec::new(),
            reopen_versions: Vec::new(),
            visits: Vec::new(),
        };
        if !history.complete() {
            result.unknown_history += 1;
            self.record_detail(detail);
            return;
        }
        let first = &history.events[0];
        detail.cohort = in_window(first.at);
        let mut entry = Some(first);
        if in_window(first.at) {
            self.stages
                .entry((
                    history.pipeline_id.clone(),
                    first.stage_id.clone(),
                    first.catalog_version,
                ))
                .or_default()
                .entered += 1;
        }
        let mut episode_start = first.at;
        let mut final_close: Option<&HistoryEvent> = None;
        for event in history.events.iter().take_while(|event| event.at < cutoff) {
            detail.status = Some(event.status);
            detail.last_version = Some(event.version);
            match event.kind {
                HistoryKind::Created | HistoryKind::Updated => (),
                HistoryKind::Moved | HistoryKind::Closed => {
                    if let Some(entered) = entry.take() {
                        let stage = self
                            .stages
                            .entry((
                                history.pipeline_id.clone(),
                                entered.stage_id.clone(),
                                entered.catalog_version,
                            ))
                            .or_default();
                        if in_window(event.at) {
                            let duration = event.at - entered.at;
                            stage.durations.push(duration);
                            detail.visits.push(HistoryVisit {
                                stage_id: entered.stage_id.clone(),
                                catalog_version: entered.catalog_version,
                                entry_version: entered.version,
                                exit_version: event.version,
                                entry_at: entered.at,
                                exit_at: event.at,
                            });
                        }
                        if in_window(entered.at) {
                            match event.kind {
                                HistoryKind::Moved => {
                                    stage.moved_out += 1;
                                    if event.stage_ordinal > entered.stage_ordinal {
                                        stage.advanced += 1;
                                    } else if event.stage_ordinal < entered.stage_ordinal {
                                        stage.returned += 1;
                                    }
                                }
                                HistoryKind::Closed => match event.status {
                                    DealStatus::Won => stage.won += 1,
                                    DealStatus::Lost => stage.lost += 1,
                                    DealStatus::Open => (),
                                },
                                _ => (),
                            }
                        }
                    }
                    if event.kind == HistoryKind::Moved {
                        entry = Some(event);
                        if in_window(event.at) {
                            self.stages
                                .entry((
                                    history.pipeline_id.clone(),
                                    event.stage_id.clone(),
                                    event.catalog_version,
                                ))
                                .or_default()
                                .entered += 1;
                        }
                    } else {
                        final_close = Some(event);
                        if in_window(event.at) {
                            result.close_events += 1;
                            detail.close_versions.push(event.version);
                            self.episodes.push(event.at - episode_start);
                        }
                    }
                }
                HistoryKind::Reopened => {
                    final_close = None;
                    entry = Some(event);
                    if in_window(event.at) {
                        self.stages
                            .entry((
                                history.pipeline_id.clone(),
                                event.stage_id.clone(),
                                event.catalog_version,
                            ))
                            .or_default()
                            .entered += 1;
                    }
                    episode_start = event.at;
                    if in_window(event.at) {
                        result.reopen_events += 1;
                        detail.reopen_versions.push(event.version);
                    }
                }
            }
        }
        if let Some(entered) = entry
            && in_window(entered.at)
        {
            self.stages
                .entry((
                    history.pipeline_id.clone(),
                    entered.stage_id.clone(),
                    entered.catalog_version,
                ))
                .or_default()
                .open_at_cutoff += 1;
        }
        if let Some(status) = detail.status {
            result.state.add(status);
            if detail.cohort {
                result.cohort.add(status);
            }
        }
        if let Some(closed) = final_close {
            detail.final_close_version = Some(closed.version);
            detail.final_close_at = Some(closed.at);
            detail.reason = closed.reason_code.clone().filter(|code| !code.is_empty());
            if in_window(closed.at) {
                detail.final_close_in_period = true;
                result.final_closes.add(closed.status);
                let cycle = closed.at - first.at;
                self.cycles.push(cycle);
                detail.cycle_seconds = Some((cycle / 1_000_000_000) as u64);
                detail.episode_seconds = Some(((closed.at - episode_start) / 1_000_000_000) as u64);
                *self
                    .reasons
                    .entry((closed.status == DealStatus::Won, detail.reason.clone()))
                    .or_default() += 1;
            }
        }
        self.record_detail(detail);
    }

    pub fn finish(self) -> HistoryWindow {
        let mut result = self.result;
        result.cycle = HistoryDuration::from_nanos(self.cycles);
        result.episode = HistoryDuration::from_nanos(self.episodes);
        result.reasons = self
            .reasons
            .into_iter()
            .map(|((won, code), count)| HistoryReason { won, code, count })
            .collect();
        result.stages = self
            .stages
            .into_iter()
            .map(|((pipeline_id, stage_id, catalog_version), stats)| {
                let conversion_numerator = stats.advanced + stats.won;
                let conversion_denominator = stats.entered;
                let conversion_basis_points = (conversion_denominator > 0).then(|| {
                    (u128::from(conversion_numerator) * 10_000 / u128::from(conversion_denominator))
                        as u32
                });
                let loss_basis_points = (conversion_denominator > 0).then(|| {
                    (u128::from(stats.lost) * 10_000 / u128::from(conversion_denominator)) as u32
                });
                let retention_basis_points = (conversion_denominator > 0).then(|| {
                    (u128::from(stats.open_at_cutoff) * 10_000 / u128::from(conversion_denominator))
                        as u32
                });
                HistoryStage {
                    pipeline_id,
                    stage_id,
                    catalog_version,
                    duration: HistoryDuration::from_nanos(stats.durations),
                    entered: stats.entered,
                    moved_out: stats.moved_out,
                    advanced: stats.advanced,
                    returned: stats.returned,
                    won: stats.won,
                    lost: stats.lost,
                    open_at_cutoff: stats.open_at_cutoff,
                    conversion_numerator,
                    conversion_denominator,
                    conversion_basis_points,
                    loss_basis_points,
                    retention_basis_points,
                }
            })
            .collect();
        if result.total_deals > result.deals.len() as u64 {
            result.next_deal_id = result
                .deals
                .last()
                .map_or_else(String::new, |deal| deal.id.clone());
        }
        result
    }
}

/// Both windows consume the same retained history; cutoff is exclusive.
pub fn historical_window(
    histories: &[DealHistory],
    period: &QuotaPeriod,
    as_of: i64,
) -> Result<HistoryWindow, SdkError> {
    let mut accumulator = HistoryAccumulator::new(period, as_of, usize::MAX)?;
    for history in histories {
        accumulator.add(history);
    }
    Ok(accumulator.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(
        version: i64,
        kind: HistoryKind,
        at: i64,
        status: DealStatus,
        previous_status: Option<DealStatus>,
        stage: &str,
        previous_stage: Option<&str>,
    ) -> HistoryEvent {
        HistoryEvent {
            version,
            kind,
            pipeline_id: "p".into(),
            stage_id: stage.into(),
            previous_stage_id: previous_stage.map(str::to_owned),
            previous_stage_ordinal: previous_stage
                .map(|value| if value == "offer" { 2 } else { 1 }),
            stage_ordinal: if stage == "offer" { 2 } else { 1 },
            status,
            previous_status,
            reason_code: (kind == HistoryKind::Closed).then(|| "reason".into()),
            at,
            catalog_version: Some(1),
        }
    }

    #[test]
    fn historical_reopen_and_incomplete_history_are_not_current_state() {
        use DealStatus::{Lost, Open, Won};
        use HistoryKind::{Closed, Created, Moved, Reopened, Updated};
        let date = QuotaDate {
            year: 2026,
            month: 11,
            day: 1,
        };
        let period = QuotaPeriod::new(date, date, "UTC".into(), QuotaCadence::Custom).unwrap();
        let (lo, hi) = period.bounds().unwrap();
        let second = 1_000_000_000;
        let histories = [
            DealHistory {
                id: "a".into(),
                pipeline_id: "p".into(),
                version: 6,
                created_at: lo,
                events: vec![
                    event(1, Created, lo, Open, None, "lead", None),
                    event(
                        2,
                        Updated,
                        lo + second,
                        Open,
                        Some(Open),
                        "lead",
                        Some("lead"),
                    ),
                    event(
                        3,
                        Moved,
                        lo + 2 * second,
                        Open,
                        Some(Open),
                        "offer",
                        Some("lead"),
                    ),
                    event(
                        4,
                        Closed,
                        lo + 3 * second,
                        Won,
                        Some(Open),
                        "offer",
                        Some("offer"),
                    ),
                    event(5, Reopened, hi, Open, Some(Won), "offer", Some("offer")),
                    event(
                        6,
                        Closed,
                        hi + second,
                        Lost,
                        Some(Open),
                        "offer",
                        Some("offer"),
                    ),
                ],
            },
            DealHistory {
                id: "legacy".into(),
                pipeline_id: "p".into(),
                version: 2,
                created_at: lo - second,
                events: vec![],
            },
            DealHistory {
                id: "at-cutoff".into(),
                pipeline_id: "p".into(),
                version: 2,
                created_at: hi,
                events: vec![],
            },
            DealHistory {
                id: "after-cutoff".into(),
                pipeline_id: "p".into(),
                version: 1,
                created_at: hi + 2 * second,
                events: vec![],
            },
        ];
        let first = historical_window(&histories, &period, hi + second).unwrap();
        assert_eq!(first.final_closes.won, 1);
        assert_eq!(first.final_closes.lost, 0);
        assert_eq!(first.unknown_history, 1);
        assert_eq!(first.deals.len(), 2);
        let mut paged = HistoryAccumulator::new(&period, hi + second, 1).unwrap();
        for history in &histories {
            paged.add(history);
        }
        let paged = paged.finish();
        assert_eq!(paged.total_deals, 2);
        assert_eq!(paged.next_deal_id, "a");
        assert_eq!(paged.final_closes.won, first.final_closes.won);
        assert_eq!(paged.unknown_history, first.unknown_history);
        assert_eq!(first.deals[1].created_at, Some(lo - second));
        assert_eq!(first.cohort.won, 1);
        assert_eq!(first.cycle.mean_seconds, Some(3));
        assert_eq!(first.deals[0].visits[0].seconds(), 2);
        assert_eq!(first.deals[0].visits[1].seconds(), 1);
        let lead = first
            .stages
            .iter()
            .find(|stage| stage.stage_id == "lead")
            .unwrap();
        assert_eq!(lead.entered, 1);
        assert_eq!(lead.advanced, 1);
        assert_eq!(lead.conversion_numerator, 1);
        assert_eq!(lead.conversion_denominator, 1);
        assert_eq!(lead.conversion_basis_points, Some(10_000));
        let offer = first
            .stages
            .iter()
            .find(|stage| stage.stage_id == "offer")
            .unwrap();
        assert_eq!(offer.entered, 1);
        assert_eq!(offer.won, 1);
        assert_eq!(offer.loss_basis_points, Some(0));
        assert_eq!(first.deals[0].final_close_version, Some(4));
        let next_date = QuotaDate {
            year: 2026,
            month: 11,
            day: 2,
        };
        let next =
            QuotaPeriod::new(next_date, next_date, "UTC".into(), QuotaCadence::Custom).unwrap();
        let later = historical_window(&histories, &next, hi + second).unwrap();
        assert_eq!(later.final_closes.lost, 1);
        assert_eq!(later.unknown_history, 2);
        assert_eq!(later.deals.len(), 3);
        assert_eq!(later.reopen_events, 1);
        assert_eq!(later.episode.mean_seconds, Some(1));
        assert_eq!(later.cohort.total(), 0);
        assert!(!later.complete);
        assert_eq!(previous_history_period(&next).unwrap(), period);
    }

    #[test]
    fn stage_cohort_counts_backward_return_and_open_retention() {
        use DealStatus::Open;
        use HistoryKind::{Created, Moved};
        let date = QuotaDate {
            year: 2026,
            month: 11,
            day: 1,
        };
        let period = QuotaPeriod::new(date, date, "UTC".into(), QuotaCadence::Custom).unwrap();
        let (lo, _) = period.bounds().unwrap();
        let second = 1_000_000_000;
        let history = DealHistory {
            id: "return".into(),
            pipeline_id: "p".into(),
            version: 3,
            created_at: lo,
            events: vec![
                event(1, Created, lo, Open, None, "lead", None),
                event(
                    2,
                    Moved,
                    lo + second,
                    Open,
                    Some(Open),
                    "offer",
                    Some("lead"),
                ),
                event(
                    3,
                    Moved,
                    lo + 2 * second,
                    Open,
                    Some(Open),
                    "lead",
                    Some("offer"),
                ),
            ],
        };
        let mut accumulator = HistoryAccumulator::new(&period, lo + 3 * second, 10).unwrap();
        accumulator.add(&history);
        let result = accumulator.finish();
        assert_eq!(result.total_deals, 1);
        assert_eq!(result.unknown_history, 0);
        let lead = result
            .stages
            .iter()
            .find(|stage| stage.stage_id == "lead")
            .unwrap();
        assert_eq!(lead.entered, 2);
        assert_eq!(lead.moved_out, 1);
        assert_eq!(lead.advanced, 1);
        assert_eq!(lead.open_at_cutoff, 1);
        assert_eq!(lead.retention_basis_points, Some(5_000));
        assert_eq!(lead.conversion_numerator, 1);
        assert_eq!(lead.conversion_denominator, 2);
        assert_eq!(lead.conversion_basis_points, Some(5_000));
        let offer = result
            .stages
            .iter()
            .find(|stage| stage.stage_id == "offer")
            .unwrap();
        assert_eq!(offer.entered, 1);
        assert_eq!(offer.moved_out, 1);
        assert_eq!(offer.returned, 1);
        assert_eq!(offer.advanced, 0);
        assert_eq!(offer.open_at_cutoff, 0);
        assert_eq!(offer.retention_basis_points, Some(0));
        assert_eq!(offer.conversion_numerator, 0);
        assert_eq!(offer.conversion_denominator, 1);
        assert_eq!(offer.conversion_basis_points, Some(0));
    }

    #[test]
    fn immutable_creation_must_match_the_first_event() {
        let date = QuotaDate {
            year: 2026,
            month: 11,
            day: 1,
        };
        let period = QuotaPeriod::new(date, date, "UTC".into(), QuotaCadence::Custom).unwrap();
        let (lo, hi) = period.bounds().unwrap();
        let histories = [DealHistory {
            id: "inconsistent".into(),
            pipeline_id: "p".into(),
            version: 1,
            created_at: lo,
            events: vec![event(
                1,
                HistoryKind::Created,
                lo + 1,
                DealStatus::Open,
                None,
                "lead",
                None,
            )],
        }];
        let result = historical_window(&histories, &period, hi).unwrap();
        assert_eq!(result.unknown_history, 1);
        assert_eq!(result.state.total(), 0);
        assert_eq!(result.cohort.total(), 0);
        assert_eq!(result.deals[0].created_at, Some(lo));
        assert_eq!(result.deals[0].status, None);
    }
}
