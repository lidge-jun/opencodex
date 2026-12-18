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

#[derive(Default)]
pub struct ComboCooldowns {
    until: Mutex<HashMap<String, Instant>>,
}

fn key(combo_id: &str, target: &ResolvedTarget) -> String {
    format!("{combo_id}\0{}/{}", target.provider_id, target.model)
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
/// response's `Retry-After`. Direct (non-combo) plans are never cooled.
pub fn cool_failed_target(
    state: &HostState,
    plan: &RoutePlan,
    target: &ResolvedTarget,
    headers: Option<&HeaderMap>,
) {
    if let Some(combo_id) = plan.combo_id.as_deref() {
        let retry_after = headers
            .and_then(|h| h.get(RETRY_AFTER))
            .and_then(|v| v.to_str().ok());
        state
            .combo_cooldowns()
            .cool(combo_id, target, retry_after, Instant::now());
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

/// `Sun, 06 Nov 1994 08:49:37 GMT` to Unix seconds.
fn parse_imf_fixdate(text: &str) -> Option<i64> {
    let parts: Vec<&str> = text.split(' ').collect();
    let [weekday, day, month, year, time, "GMT"] = parts.as_slice() else {
        return None;
    };
    if !weekday.ends_with(',') || day.len() != 2 || year.len() != 4 || time.len() != 8 {
        return None;
    }
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month = MONTHS.iter().position(|m| m == month)? as i64 + 1;
    let day: i64 = day.parse().ok()?;
    let year: i64 = year.parse().ok()?;
    let hms: Vec<i64> = time
        .split(':')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    let [h, m, s] = hms.as_slice() else {
        return None;
    };
    if !(1..=31).contains(&day) || *h > 23 || *m > 59 || *s > 60 {
        return None;
    }
    Some(days_from_civil(year, month, day) * 86_400 + h * 3600 + m * 60 + s)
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
