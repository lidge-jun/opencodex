//! UTC epoch millisecond clock and deterministic filesystem-safe timestamp slugs.
#![forbid(unsafe_code)]

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Format UTC epoch milliseconds as `YYYYMMDDTHHMMSS-mmmZ` without external date crates.
pub fn backup_timestamp_slug(unix_ms: i64) -> String {
    let clamped = unix_ms.max(0);
    let total_secs = clamped / 1000;
    let millis = clamped % 1000;
    let days = total_secs / 86_400;
    let sec_of_day = total_secs % 86_400;
    let hour = sec_of_day / 3600;
    let minute = (sec_of_day % 3600) / 60;
    let second = sec_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}-{millis:03}Z")
}

// Howard Hinnant's civil-from-days calendar algorithm (1970-01-01 = day 0).
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_timestamp_slug_formats_known_epochs() {
        assert_eq!(backup_timestamp_slug(0), "19700101T000000-000Z");
        assert_eq!(
            backup_timestamp_slug(1_735_689_600_123),
            "20250101T000000-123Z"
        );
        assert_eq!(
            backup_timestamp_slug(1_798_892_937_456),
            "20270102T122857-456Z"
        );
    }
}
