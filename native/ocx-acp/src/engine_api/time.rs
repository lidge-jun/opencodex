// Copy of goat-si/goat@9f94716d7c13f57d13e60858cac709c9449e944a crates/goat2-engine-api/src/time.rs (MIT).
//! Shared UTC RFC 3339 timestamp formatting and strict parsing helpers.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Current time in milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Format epoch milliseconds as canonical UTC RFC 3339 with milliseconds
/// (`YYYY-MM-DDTHH:MM:SS.sssZ`), using Euclidean division for pre-epoch values.
pub fn rfc3339_ms(ms: i64) -> String {
    let seconds = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let time = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        time / 3600,
        time % 3600 / 60,
        time % 60
    )
}

/// Current time as canonical UTC RFC 3339 (`YYYY-MM-DDTHH:MM:SS.sssZ`).
pub fn now_rfc3339() -> String {
    rfc3339_ms(now_ms())
}

/// Canonical UTC RFC 3339 time `after` from now.
pub fn rfc3339_after(after: Duration) -> String {
    let delta = i64::try_from(after.as_millis()).unwrap_or(i64::MAX);
    rfc3339_ms(now_ms().saturating_add(delta))
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

// Howard Hinnant's civil calendar algorithms.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_digits(text: &str) -> Option<i64> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// Parse a strict RFC 3339 / ISO-8601 timestamp with timezone (`Z` or `±HH:MM`) into UTC
/// milliseconds since the Unix epoch. Rejects surrounding whitespace, non-digit sign prefixes,
/// trailing junk, and impossible calendar dates.
pub fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    if value.is_empty() || value != value.trim() || !value.is_ascii() {
        return None;
    }
    let bytes = value.as_bytes();
    if bytes.len() < 17 || bytes[4] != b'-' || bytes[7] != b'-' || !matches!(bytes[10], b'T' | b't')
    {
        return None;
    }
    let year = parse_digits(&value[0..4])?;
    let month = parse_digits(&value[5..7])?;
    let day = parse_digits(&value[8..10])?;
    if !(1..=12).contains(&month) || !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    let rest = &value[11..];
    if rest.len() < 6 || rest.as_bytes()[2] != b':' {
        return None;
    }
    let hour = parse_digits(&rest[0..2])?;
    let minute = parse_digits(&rest[3..5])?;
    let mut pos = 5usize;
    let second = if rest.as_bytes().get(pos) == Some(&b':') {
        if rest.len() < pos + 3 {
            return None;
        }
        let sec = parse_digits(&rest[pos + 1..pos + 3])?;
        pos += 3;
        sec
    } else {
        0
    };
    let mut frac_ms: i64 = 0;
    if rest.as_bytes().get(pos) == Some(&b'.') {
        pos += 1;
        let start = pos;
        while pos < rest.len() && rest.as_bytes()[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == start {
            return None;
        }
        let frac = &rest[start..pos];
        let mut digits = [b'0'; 3];
        for (i, b) in frac.bytes().take(3).enumerate() {
            digits[i] = b;
        }
        frac_ms = std::str::from_utf8(&digits).ok()?.parse().ok()?;
    }
    let tz = &rest[pos..];
    let tz_offset_secs: i64 = if tz == "Z" || tz == "z" {
        0
    } else if tz.len() == 6 && matches!(tz.as_bytes()[0], b'+' | b'-') && tz.as_bytes()[3] == b':' {
        let tz_h = parse_digits(&tz[1..3])?;
        let tz_m = parse_digits(&tz[4..6])?;
        if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
            return None;
        }
        let sign = if tz.as_bytes()[0] == b'-' { -1 } else { 1 };
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };
    let (hour_secs, extra_day) = if hour == 24 && minute == 0 && second == 0 && frac_ms == 0 {
        (0, 1)
    } else if (0..=23).contains(&hour) && (0..=59).contains(&minute) && (0..=60).contains(&second) {
        (hour * 3600 + minute * 60 + second.min(59), 0)
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day) + extra_day;
    let total_secs = days
        .checked_mul(86_400)?
        .checked_add(hour_secs)?
        .checked_sub(tz_offset_secs)?;
    total_secs.checked_mul(1000)?.checked_add(frac_ms)
}

/// Normalize a valid RFC 3339 timestamp to canonical UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`).
pub fn normalize_rfc3339(value: &str) -> Option<String> {
    parse_rfc3339_ms(value).map(rfc3339_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_validates_strict_rfc3339() {
        assert_eq!(rfc3339_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(rfc3339_ms(1_795_872_371_052), "2026-11-28T13:26:11.052Z");
        assert_eq!(
            parse_rfc3339_ms("2026-11-28T13:26:11.052Z"),
            Some(1_795_872_371_052)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-11-28T22:26:11.052+09:00"),
            Some(1_795_872_371_052)
        );
        assert_eq!(
            parse_rfc3339_ms("2026-11-28T13:26:11.052123Z"),
            Some(1_795_872_371_052)
        );
        assert_eq!(
            normalize_rfc3339("2024-02-29T00:00:00Z").as_deref(),
            Some("2024-02-29T00:00:00.000Z")
        );
        for bad in [
            "",
            "not a time",
            " 2026-11-28T13:26:11Z",
            "2026-02-30T00:00:00Z",
            "2026-11-28T25:00:00Z",
            "2026-11-28T13:26:11Zjunk",
            "2026-11-28T13:26:11+0900",
            "2026-11-28T13:26:11+24:00",
            "2026-11-28T13:26:11.Z",
            "2026-13-01T00:00:00Z",
            "+026-11-28T13:26:11Z",
        ] {
            assert_eq!(parse_rfc3339_ms(bad), None, "{bad}");
        }
    }
}
