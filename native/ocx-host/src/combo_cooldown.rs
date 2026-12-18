//! Multi-turn combo target cooldown (Aside X1), a subset of `coolComboTarget` /
//! `isComboTargetInCooldown` in `src/combos/failover.ts`.
//!
//! A combo target that fails before any output is cooled so the next turn starts on
//! the next target instead of paying for the same failure again. A server
//! `Retry-After` (delta-seconds or IMF-fixdate) is authoritative up to one day;
//! otherwise the default is 60 s. The TS quota-reset, request-rate (5 s) and
//! account-window (10 min) refinements are not ported. When every target cools the
//! turn is refused with 503 `combo_unavailable` and `Retry-After` for the earliest
//! recovery, without sending anything upstream.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, Response, StatusCode};
use serde_json::json;

use crate::config::{ResolvedTarget, RoutePlan};
use crate::management::{RespBody, json_response};
use crate::state::HostState;

/// `DEFAULT_COOLDOWN_MS` (`failover.ts:35`).
pub const DEFAULT_COOLDOWN: Duration = Duration::from_secs(60);
/// `MAX_SERVER_DELAY_MS` (`retry-after-delay.ts:4`).
pub const MAX_SERVER_DELAY: Duration = Duration::from_secs(24 * 60 * 60);

/// `(combo id, provider id, model)` kept as separate components: provider ids and
/// models may both contain `/`, so any joined string can collide.
type CooldownKey = (String, String, String);

#[derive(Default)]
pub struct ComboCooldowns {
    until: Mutex<HashMap<CooldownKey, Instant>>,
}

fn key(combo_id: &str, target: &ResolvedTarget) -> CooldownKey {
    (
        combo_id.to_owned(),
        target.provider_id.clone(),
        target.model.clone(),
    )
}

impl ComboCooldowns {
    pub fn is_cooling(&self, combo_id: &str, target: &ResolvedTarget, now: Instant) -> bool {
        let mut map = self.until.lock().unwrap_or_else(|e| e.into_inner());
        let k = key(combo_id, target);
        match map.get(&k) {
            Some(until) if *until > now => true,
            Some(_) => {
                map.remove(&k);
                false
            }
            None => false,
        }
    }

    /// Cool one target after a pre-output failure.
    pub fn cool(
        &self,
        combo_id: &str,
        target: &ResolvedTarget,
        retry_after: Option<&str>,
        now: Instant,
    ) {
        let delay = retry_after
            .and_then(|v| parse_retry_after(v, SystemTime::now()))
            .unwrap_or(DEFAULT_COOLDOWN);
        let mut map = self.until.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, until| *until > now);
        map.insert(key(combo_id, target), now + delay);
    }

    /// Remove cooling targets from a combo plan. `Err` carries the earliest recovery
    /// when every target is cooling.
    pub fn filter_plan(
        &self,
        combo_id: &str,
        plan: &mut RoutePlan,
        now: Instant,
    ) -> Result<(), Duration> {
        let mut earliest: Option<Duration> = None;
        let mut map = self.until.lock().unwrap_or_else(|e| e.into_inner());
        plan.targets
            .retain(|target| match map.get(&key(combo_id, target)) {
                Some(until) if *until > now => {
                    let left = *until - now;
                    earliest = Some(earliest.map_or(left, |e| e.min(left)));
                    false
                }
                _ => true,
            });
        map.retain(|_, until| *until > now);
        match earliest {
            Some(wait) if plan.targets.is_empty() => Err(wait),
            _ => Ok(()),
        }
    }
}

/// Cool `target` of a combo plan after a pre-output failure, honoring the failed
/// attempt's `Retry-After`. Direct (non-combo) plans are never cooled.
pub fn cool_failed_target(
    state: &HostState,
    plan: &RoutePlan,
    target: &ResolvedTarget,
    retry_after: Option<&HeaderValue>,
) {
    cool_combo_target(state, plan.combo_id.as_deref(), target, retry_after);
}

fn cool_combo_target(
    state: &HostState,
    combo_id: Option<&str>,
    target: &ResolvedTarget,
    retry_after: Option<&HeaderValue>,
) {
    if let Some(combo_id) = combo_id {
        let retry_after = retry_after.and_then(|v| v.to_str().ok());
        state
            .combo_cooldowns()
            .cool(combo_id, target, retry_after, Instant::now());
    }
}

/// The live SSE relay's settlement for a combo target it streams without preflight
/// (the final target): a failed turn whose stream carried the retryable pre-output
/// error preflight would have failed over on cools the target. Successful streams,
/// failures after output, transport resets, EOFs, stalls and vetoed or replay-unsafe
/// errors do not.
pub fn cool_relayed_target_after_failure(
    state: &HostState,
    combo_id: Option<&str>,
    target: &ResolvedTarget,
    retry_after: Option<&HeaderValue>,
    terminal_status: Option<&str>,
    retryable_pre_output_error: bool,
) {
    if retryable_pre_output_error && matches!(terminal_status, Some("failed" | "incomplete")) {
        cool_combo_target(state, combo_id, target, retry_after);
    }
}

/// `parseRetryAfterMs(value, now, { preserveImmediate, preserveServerDelay })` for
/// delta-seconds and IMF-fixdate.
pub fn parse_retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    let text = value.trim();
    if text.is_empty() {
        return None;
    }
    let numeric = text.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && text.as_bytes()[0].is_ascii_digit()
        && text.matches('.').count() <= 1
        && !text.ends_with('.');
    if numeric {
        let seconds: f64 = text.parse().ok()?;
        if !seconds.is_finite() || seconds < 0.0 {
            return None;
        }
        let ms = (seconds * 1000.0).ceil().max(1.0);
        let capped = ms.min(MAX_SERVER_DELAY.as_millis() as f64);
        return Some(Duration::from_millis(capped as u64));
    }
    let at = parse_imf_fixdate(text)?;
    let now_secs = now.duration_since(UNIX_EPOCH).ok()?.as_secs_f64();
    let delay = at as f64 - now_secs;
    if delay > 0.0 {
        Some(Duration::from_secs_f64(delay).min(MAX_SERVER_DELAY))
    } else {
        Some(Duration::from_millis(1))
    }
}

/// `Sun, 06 Nov 1994 08:49:37 GMT` to Unix seconds, matching the legacy IMF-fixdate
/// branch of `parseHttpDate` (`src/lib/http-date.ts`) that combo cooldowns use: names
/// are case-insensitive, every numeric field is exactly sized unsigned digits, and the
/// date must exist on the UTC calendar (`Date.UTC` round-trip, so no leap second and
/// no year below 100).
fn parse_imf_fixdate(text: &str) -> Option<i64> {
    let parts: Vec<&str> = text.split(' ').collect();
    let [weekday, day, month, year, time, zone] = parts.as_slice() else {
        return None;
    };
    const WEEKDAYS: [&str; 7] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let weekday = weekday.strip_suffix(',')?;
    if !zone.eq_ignore_ascii_case("GMT")
        || !WEEKDAYS.iter().any(|w| weekday.eq_ignore_ascii_case(w))
    {
        return None;
    }
    let month = MONTHS.iter().position(|m| month.eq_ignore_ascii_case(m))? as i64 + 1;
    let day = fixed_digits(day, 2)?;
    let year = fixed_digits(year, 4)?;
    let clock = time.as_bytes();
    if clock.len() != 8 || clock[2] != b':' || clock[5] != b':' {
        return None;
    }
    let h = fixed_digits(&time[0..2], 2)?;
    let m = fixed_digits(&time[3..5], 2)?;
    let s = fixed_digits(&time[6..8], 2)?;
    if year < 100 || !(1..=days_in_month(year, month)).contains(&day) || h > 23 || m > 59 || s > 59
    {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + h * 3600 + m * 60 + s)
}

/// Exactly `len` ASCII digits (`\d{len}`), with no sign or whitespace.
fn fixed_digits(text: &str, len: usize) -> Option<i64> {
    if text.len() != len || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Howard Hinnant's days-from-civil (UTC Gregorian calendar).
pub fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 503 `combo_unavailable` with the earliest recovery in `Retry-After` (whole seconds, >= 1).
pub fn combo_unavailable_response(wait: Duration, request_id: &str) -> Response<RespBody> {
    let seconds = wait.as_millis().div_ceil(1000).max(1);
    let mut resp = json_response(
        StatusCode::SERVICE_UNAVAILABLE,
        &json!({ "error": {
            "message": "No available targets for combo (cooldown)",
            "type": "server_error",
            "code": "combo_unavailable",
        } }),
    );
    let headers: &mut HeaderMap = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&seconds.to_string()) {
        headers.insert(RETRY_AFTER, v);
    }
    if let Ok(v) = HeaderValue::from_str(request_id) {
        headers.insert("x-request-id", v);
    }
    resp
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, UNIX_EPOCH};

    use super::{MAX_SERVER_DELAY, parse_retry_after};

    #[test]
    fn retry_after_matches_parse_retry_after_ms() {
        let now = UNIX_EPOCH + Duration::from_secs(784_111_777); // Sun, 06 Nov 1994 08:49:37 GMT
        assert_eq!(
            parse_retry_after("120", now),
            Some(Duration::from_secs(120))
        );
        assert_eq!(
            parse_retry_after("1.5", now),
            Some(Duration::from_millis(1500))
        );
        assert_eq!(parse_retry_after("0", now), Some(Duration::from_millis(1)));
        assert_eq!(parse_retry_after("999999", now), Some(MAX_SERVER_DELAY));
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:50:37 GMT", now),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:40:00 GMT", now),
            Some(Duration::from_millis(1))
        );
        for bad in [
            "",
            " ",
            "-1",
            "1e3",
            ".5",
            "5.",
            "soon",
            "Sun, 06 Nov 1994 08:49:37 UTC",
        ] {
            assert_eq!(parse_retry_after(bad, now), None, "{bad:?}");
        }
    }
}
