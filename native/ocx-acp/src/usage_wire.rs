//! Turns the usage windows of the engine modules into the quota groups of the wire format.

use std::time::{SystemTime, UNIX_EPOCH};

use goat2_usage::time;
use goat2_usage::usage::{ProviderUsageWindow, UsageWindowKind};
use ocx_core_wasm::quota::{ModelFamily, QuotaBucket, QuotaGroup, QuotaWindow};

const FIVE_HOURS_MINS: u64 = 5 * 60;
const WEEK_MINS: u64 = 7 * 24 * 60;
/// Used share shown for a full window that the provider calls open. Providers round to whole
/// percents, so a little is left.
const NEARLY_USED_PERCENT: f64 = 99.5;

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().try_into().unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Epoch milliseconds of an RFC 3339 time. Impossible dates and times before 1970 read as absent.
pub(crate) fn epoch_ms(text: &str) -> Option<u64> {
    u64::try_from(time::parse_rfc3339_ms(text.trim())?).ok()
}

pub(crate) fn reset_ms(window: &ProviderUsageWindow) -> Option<u64> {
    window.resets_at.as_deref().and_then(epoch_ms)
}

/// Sort the windows of one account into groups. `place` names the group of a window and says
/// whether that group is only informational.
pub(crate) fn quota_groups(
    family: ModelFamily,
    windows: &[ProviderUsageWindow],
    place: impl Fn(&ProviderUsageWindow) -> (&'static str, bool),
) -> Vec<QuotaGroup> {
    let mut groups: Vec<QuotaGroup> = Vec::new();
    for window in windows {
        let (name, informational) = place(window);
        let used = match window.exhausted {
            // The provider's verdict is about requests, and an informational limit stops none.
            _ if informational => window.used_percent,
            Some(true) => 100.0,
            Some(false) => window.used_percent.min(NEARLY_USED_PERCENT),
            None => window.used_percent,
        };
        let Some(bucket) =
            QuotaBucket::from_used_percent(&window.id, length_of(window), used, reset_ms(window))
        else {
            continue;
        };
        match groups.iter_mut().find(|group| group.name == name) {
            Some(group) => group.buckets.push(bucket),
            None => groups.push(QuotaGroup {
                family,
                name: name.to_string(),
                informational,
                buckets: vec![bucket],
            }),
        }
    }
    groups
}

/// The stated length decides, and the kind only when there is none. Providers derive the length
/// from seconds, so it can be off by a minute.
fn length_of(window: &ProviderUsageWindow) -> QuotaWindow {
    match (window.window_duration_mins, &window.kind) {
        (Some(mins), _) if mins.abs_diff(FIVE_HOURS_MINS) <= 1 => QuotaWindow::FiveHour,
        (Some(mins), _) if mins.abs_diff(WEEK_MINS) <= 1 => QuotaWindow::Weekly,
        (None, UsageWindowKind::Session) => QuotaWindow::FiveHour,
        (None, UsageWindowKind::Weekly) => QuotaWindow::Weekly,
        _ => QuotaWindow::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(kind: UsageWindowKind, mins: Option<u64>) -> ProviderUsageWindow {
        ProviderUsageWindow {
            id: "w".to_string(),
            kind,
            label: String::new(),
            model_ids: None,
            used_percent: 100.0,
            resets_at: Some("2026-12-01T21:00:00+09:00".to_string()),
            window_duration_mins: mins,
            exhausted: None,
            observed_at: None,
        }
    }

    #[test]
    fn the_stated_length_decides_over_the_kind() {
        for (kind, mins, expected) in [
            (UsageWindowKind::Session, Some(299), QuotaWindow::FiveHour),
            (UsageWindowKind::Session, Some(180), QuotaWindow::Other),
            (UsageWindowKind::Session, None, QuotaWindow::FiveHour),
            (UsageWindowKind::Session, Some(10_079), QuotaWindow::Weekly),
            (UsageWindowKind::Weekly, None, QuotaWindow::Weekly),
            (UsageWindowKind::Weekly, Some(20_160), QuotaWindow::Other),
            (UsageWindowKind::Monthly, None, QuotaWindow::Other),
        ] {
            assert_eq!(length_of(&window(kind, mins)), expected, "{mins:?}");
        }
    }

    #[test]
    fn the_verdict_of_the_provider_counts_only_for_limits_that_stop_requests() {
        let left = |exhausted, used_percent, informational| {
            let window = ProviderUsageWindow {
                exhausted,
                used_percent,
                ..window(UsageWindowKind::Weekly, None)
            };
            let groups = quota_groups(ModelFamily::Grok, &[window], |_| ("g", informational));
            assert_eq!(groups[0].buckets[0].reset_at_ms, Some(1_796_126_400_000));
            groups[0].buckets[0].remaining_fraction
        };
        assert_eq!(left(Some(true), 98.0, false), 0.0);
        assert_eq!(left(Some(false), 100.0, false), 0.005);
        assert_eq!(left(None, 100.0, false), 0.0);
        assert_eq!(left(Some(false), 100.0, true), 0.0);
    }

    #[test]
    fn times_before_1970_are_absent() {
        assert_eq!(epoch_ms("1970-01-01T00:00:00+09:00"), None);
        assert_eq!(epoch_ms(" 1970-01-01T00:00:01Z "), Some(1000));
    }
}
