pub mod install_id;
pub mod scheduler;
pub mod state;

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::security::generate_csprng_hex_token;

pub const DAY_MS: i64 = 86_400_000;

pub fn now_epoch_ms() -> i64 {
    system_time_to_epoch_ms(SystemTime::now())
}

pub fn system_time_to_epoch_ms(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(dur) => i64::try_from(dur.as_millis()).unwrap_or(i64::MAX),
        Err(err) => {
            let ms = i64::try_from(err.duration().as_millis()).unwrap_or(i64::MAX);
            ms.saturating_neg()
        }
    }
}

pub fn utc_midnight_ms(epoch_ms: i64) -> i64 {
    epoch_ms.div_euclid(DAY_MS) * DAY_MS
}

pub fn format_utc_day(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

pub fn format_iso_utc_ms(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(DAY_MS);
    let ms_of_day = epoch_ms.rem_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    let total_secs = ms_of_day / 1_000;
    let ms = ms_of_day % 1_000;
    let hour = total_secs / 3_600;
    let minute = (total_secs % 3_600) / 60;
    let second = total_secs % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

pub fn parse_calendar_utc_day_ms(day: &str) -> Option<i64> {
    let bytes = day.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year = parse_ascii_u32(&bytes[0..4])? as i64;
    let month = parse_ascii_u32(&bytes[5..7])?;
    let date = parse_ascii_u32(&bytes[8..10])?;
    if !(1..=12).contains(&month) || date < 1 || date > days_in_month(year, month) {
        return None;
    }
    days_from_civil(year, month, date).checked_mul(DAY_MS)
}

pub fn parse_iso_timestamp_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if !trimmed.is_ascii() {
        return None;
    }
    if trimmed.len() == 10 {
        return parse_calendar_utc_day_ms(trimmed);
    }
    if trimmed.len() < 16 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let day_ms = parse_calendar_utc_day_ms(&trimmed[0..10])?;
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let time_part = &trimmed[11..];
    let (clock, offset_ms) = split_timezone(time_part)?;
    let time_ms = parse_clock_ms(clock)?;
    day_ms.checked_add(time_ms)?.checked_sub(offset_ms)
}

fn split_timezone(time_part: &str) -> Option<(&str, i64)> {
    let bytes = time_part.as_bytes();
    let last = *bytes.last()?;
    if matches!(last, b'Z' | b'z') {
        return Some((&time_part[..time_part.len() - 1], 0));
    }
    if let Some(pos) = time_part.rfind(['+', '-']) {
        let sign: i64 = if bytes[pos] == b'+' { 1 } else { -1 };
        let tz = &time_part[pos + 1..];
        let tz_bytes = tz.as_bytes();
        let (hours, minutes) = if tz_bytes.len() == 5 && tz_bytes[2] == b':' {
            (
                parse_ascii_u32(&tz_bytes[0..2])?,
                parse_ascii_u32(&tz_bytes[3..5])?,
            )
        } else if tz_bytes.len() == 4 {
            (
                parse_ascii_u32(&tz_bytes[0..2])?,
                parse_ascii_u32(&tz_bytes[2..4])?,
            )
        } else {
            return None;
        };
        if hours > 23 || minutes > 59 {
            return None;
        }
        let offset_ms = sign * ((hours as i64) * 3_600_000 + (minutes as i64) * 60_000);
        return Some((&time_part[..pos], offset_ms));
    }
    None
}

fn parse_clock_ms(clock: &str) -> Option<i64> {
    let (hms, frac_ms) = match clock.split_once('.') {
        Some((left, frac)) => {
            if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let ms = parse_fractional_ms(frac.as_bytes());
            (left, ms)
        }
        None => (clock, 0),
    };
    let bytes = hms.as_bytes();
    let (hour, minute, second) = if bytes.len() == 8 && bytes[2] == b':' && bytes[5] == b':' {
        (
            parse_ascii_u32(&bytes[0..2])?,
            parse_ascii_u32(&bytes[3..5])?,
            parse_ascii_u32(&bytes[6..8])?,
        )
    } else if bytes.len() == 5 && bytes[2] == b':' {
        (
            parse_ascii_u32(&bytes[0..2])?,
            parse_ascii_u32(&bytes[3..5])?,
            0,
        )
    } else {
        return None;
    };
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some((hour as i64) * 3_600_000 + (minute as i64) * 60_000 + (second as i64) * 1_000 + frac_ms)
}

fn parse_fractional_ms(digits: &[u8]) -> i64 {
    let d0 = (digits[0] - b'0') as i64;
    let d1 = digits.get(1).map_or(0, |b| (b - b'0') as i64);
    let d2 = digits.get(2).map_or(0, |b| (b - b'0') as i64);
    d0 * 100 + d1 * 10 + d2
}

fn parse_ascii_u32(bytes: &[u8]) -> Option<u32> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let mut acc: u32 = 0;
    for &b in bytes {
        acc = acc.checked_mul(10)?.checked_add((b - b'0') as u32)?;
    }
    Some(acc)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

// Howard Hinnant's civil calendar algorithm (proleptic Gregorian, exact for all signed years).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + (day as i64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

pub(crate) fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub(crate) fn read_regular_file_no_follow(
    path: &Path,
    max_bytes: u64,
) -> io::Result<Option<(String, SystemTime)>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err),
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file is not a valid bounded regular file",
        ));
    }
    let file = File::open(path)?;
    let fd_meta = file.metadata()?;
    if !fd_meta.file_type().is_file() || fd_meta.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file changed or exceeded byte limit during open",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "file identity changed during open",
            ));
        }
    }
    let mut raw = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut raw)?;
    if raw.len() as u64 > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "file exceeded maximum allowed size",
        ));
    }
    let text = String::from_utf8(raw)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "file is not valid UTF-8"))?;
    let mtime = fd_meta.modified().unwrap_or(SystemTime::now());
    Ok(Some((text, mtime)))
}

pub(crate) fn create_private_file_exclusive(path: &Path, content: &str) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(content.as_bytes())?;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        file.sync_all()?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut file = OpenOptions::new().create_new(true).write(true).open(path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    }
}

pub(crate) fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent()
        && let Ok(dir) = File::open(parent)
    {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub(crate) fn atomic_write_no_follow(
    config_dir: &Path,
    target: &Path,
    content: &str,
) -> io::Result<()> {
    ensure_target_not_symlink_or_dir(target)?;
    ensure_private_dir(config_dir)?;
    let suffix = generate_csprng_hex_token()?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("telemetry");
    let tmp = config_dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        &suffix[..12]
    ));
    if let Err(err) = create_private_file_exclusive(&tmp, content) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = ensure_target_not_symlink_or_dir(target) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    sync_parent_dir(target);
    Ok(())
}

fn ensure_target_not_symlink_or_dir(target: &Path) -> io::Result<()> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "refusing to write through symlink or non-regular path",
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        format_iso_utc_ms, format_utc_day, parse_calendar_utc_day_ms, parse_iso_timestamp_ms,
        utc_midnight_ms,
    };

    #[test]
    fn calendar_and_iso_round_trip_match_js_date() {
        let ms = parse_calendar_utc_day_ms("2026-02-28").unwrap();
        assert_eq!(format_utc_day(ms), "2026-02-28");
        assert_eq!(format_iso_utc_ms(ms), "2026-02-28T00:00:00.000Z");
        assert!(parse_calendar_utc_day_ms("2026-02-29").is_none());
        assert!(parse_calendar_utc_day_ms("2024-02-29").is_some());
        assert!(parse_calendar_utc_day_ms("2026-02-30").is_none());
        assert!(parse_calendar_utc_day_ms("not-a-day").is_none());

        let ts = parse_iso_timestamp_ms("2026-06-15T14:30:45.123Z").unwrap();
        assert_eq!(format_iso_utc_ms(ts), "2026-06-15T14:30:45.123Z");
        assert_eq!(format_utc_day(utc_midnight_ms(ts)), "2026-06-15");

        let with_offset = parse_iso_timestamp_ms("2026-06-15T23:30:45.123+09:00").unwrap();
        assert_eq!(with_offset, ts);
        let neg_offset = parse_iso_timestamp_ms("2026-06-14T20:00:00-05:00").unwrap();
        assert_eq!(format_utc_day(neg_offset), "2026-06-15");

        // Multi-byte UTF-8 crossing byte indices 10/11 must return None, never panic.
        assert!(parse_iso_timestamp_ms("2026-06-1éT00:00:00Z").is_none());
        assert!(parse_iso_timestamp_ms(&"é".repeat(12)).is_none());
        // Timezone-less datetime strings are ambiguous local time in JS and must be rejected.
        assert!(parse_iso_timestamp_ms("2026-06-15T12:00:00").is_none());
    }
}
