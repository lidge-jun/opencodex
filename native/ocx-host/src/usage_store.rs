//! Request log ring, usage summaries, and restart persistence.
//!
//! Every logical request is appended to `usage.jsonl` by the writer thread with
//! a numeric Unix-millisecond `timestamp` matching `src/usage/log-normalize.ts`.
//! At startup the file is read back so `/api/logs` and `/api/usage` survive a
//! restart, preserving unknown fields written by TypeScript and exposing
//! skipped/malformed line counts.

use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserializer;
use serde::de::{self, Visitor};

use crate::combo_cooldown::days_from_civil;
use crate::state::{MAX_IN_MEMORY_LOGS, RequestLogEntry, UsageSummary};

const DAY_MS: i64 = 86_400_000;
const RETAINED_DAYS: i64 = 30;
/// Longest `usage.jsonl` line read back; longer lines are skipped.
const MAX_RELOAD_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageRange {
    Today,
    Days7,
    Days30,
    All,
}

impl UsageRange {
    /// `parseRange` values. Unknown values are refused by the caller.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "today" | "1d" => Some(Self::Today),
            "7d" => Some(Self::Days7),
            "30d" => Some(Self::Days30),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Today => "today",
            Self::Days7 => "7d",
            Self::Days30 => "30d",
            Self::All => "all",
        }
    }

    fn days(self) -> Option<i64> {
        match self {
            Self::Today => Some(1),
            Self::Days7 => Some(7),
            Self::Days30 => Some(30),
            Self::All => None,
        }
    }
}

/// Counts observed while loading `usage.jsonl` from disk.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UsageLoadStats {
    pub loaded_lines: u64,
    pub skipped_lines: u64,
    pub malformed_lines: u64,
    pub oversized_lines: u64,
    pub had_read_error: bool,
}

/// Result of reading a `usage.jsonl` file directly.
pub struct UsageLoadReport {
    pub entries: Vec<RequestLogEntry>,
    pub stats: UsageLoadStats,
    pub read_error: Option<io::Error>,
}

/// Deserialize a usage row timestamp: accepts numeric Unix ms (integer or finite
/// float, as written by TypeScript `Date.now()`) as well as legacy ISO-8601 UTC
/// strings for backward compatibility with older `ocx-host` logs.
pub fn deserialize_timestamp_ms<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    struct TimestampVisitor;

    impl Visitor<'_> for TimestampVisitor {
        type Value = i64;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a Unix millisecond timestamp number or UTC ISO-8601 string")
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E> {
            Ok(value)
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            i64::try_from(value)
                .map_err(|_| de::Error::custom("timestamp exceeds i64 millisecond range"))
        }

        fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if !value.is_finite() || value < (i64::MIN as f64) || value >= (i64::MAX as f64) {
                return Err(de::Error::custom("non-finite or out-of-range timestamp"));
            }
            Ok(value.trunc() as i64)
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            parse_iso8601_ms(value)
                .ok_or_else(|| de::Error::custom("invalid ISO-8601 UTC timestamp string"))
        }
    }

    deserializer.deserialize_any(TimestampVisitor)
}

#[derive(Default)]
pub(crate) struct LogStore {
    pub(crate) entries: VecDeque<RequestLogEntry>,
    pub(crate) total_count: u64,
    pub(crate) summary: UsageSummary,
    pub(crate) load_stats: UsageLoadStats,
    days: BTreeMap<i64, UsageSummary>,
}

impl LogStore {
    pub(crate) fn record(&mut self, entry: RequestLogEntry, now_ms: i64) {
        accumulate_usage(&mut self.summary, &entry);
        let day = entry.timestamp.div_euclid(DAY_MS);
        accumulate_usage(self.days.entry(day).or_default(), &entry);
        let oldest = now_ms.div_euclid(DAY_MS) - (RETAINED_DAYS - 1);
        self.days = self.days.split_off(&oldest);
        self.total_count = self.total_count.saturating_add(1);
        if self.entries.len() >= MAX_IN_MEMORY_LOGS {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }

    /// Summary for `range` and the window start in Unix ms (`None` for `all`).
    pub(crate) fn summary_for(
        &self,
        range: UsageRange,
        now_ms: i64,
    ) -> (UsageSummary, Option<i64>) {
        let Some(days) = range.days() else {
            return (self.summary.clone(), None);
        };
        let today = now_ms.div_euclid(DAY_MS);
        let first_day = today - (days - 1);
        let mut total = UsageSummary::default();
        // A bucket dated after today (the clock moved back) stays stored for its day but
        // is not part of a window that ends today.
        for summary in self.days.range(first_day..=today).map(|(_, s)| s) {
            merge(&mut total, summary);
        }
        (total, Some(first_day * DAY_MS))
    }

    /// Read `usage.jsonl` back: the store, load/skipped/malformed counts, and any
    /// I/O error that stopped the read. A missing file is an empty history, not an
    /// error; any other open or read failure is reported so a caller holding a known
    /// history can keep it instead of replacing it with what little was read.
    pub(crate) fn load_jsonl(path: &Path, now_ms: i64) -> LoadedHistory {
        let mut store = Self::default();
        let mut stats = UsageLoadStats::default();
        let file = match File::open(path) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return LoadedHistory {
                    store,
                    skipped: 0,
                    stats,
                    read_error: None,
                };
            }
            Err(err) => {
                stats.had_read_error = true;
                store.load_stats = stats;
                return LoadedHistory {
                    store,
                    skipped: 0,
                    stats,
                    read_error: Some(err),
                };
            }
        };
        let mut read_error = None;
        let mut reader = BufReader::new(file);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader
                .by_ref()
                .take(MAX_RELOAD_LINE_BYTES as u64 + 1)
                .read_until(b'\n', &mut line)
            {
                Ok(0) => break,
                Ok(_) => {}
                Err(err) => {
                    stats.skipped_lines = stats.skipped_lines.saturating_add(1);
                    stats.had_read_error = true;
                    read_error = Some(err);
                    break;
                }
            }
            if line.len() > MAX_RELOAD_LINE_BYTES && line.last() != Some(&b'\n') {
                // Over-long line: skip the rest of it one buffer at a time.
                stats.oversized_lines = stats.oversized_lines.saturating_add(1);
                stats.skipped_lines = stats.skipped_lines.saturating_add(1);
                if let Err(err) = discard_through_newline(&mut reader) {
                    stats.had_read_error = true;
                    read_error = Some(err);
                    break;
                }
                continue;
            }
            let text = line.trim_ascii();
            if text.is_empty() {
                continue;
            }
            match serde_json::from_slice::<RequestLogEntry>(text) {
                Ok(entry) => {
                    stats.loaded_lines = stats.loaded_lines.saturating_add(1);
                    store.record(entry, now_ms);
                }
                Err(_) => {
                    stats.malformed_lines = stats.malformed_lines.saturating_add(1);
                    stats.skipped_lines = stats.skipped_lines.saturating_add(1);
                }
            }
        }
        store.load_stats = stats;
        LoadedHistory {
            store,
            skipped: stats.skipped_lines,
            stats,
            read_error,
        }
    }
}

/// Public helper to read `usage.jsonl` with full entry preservation and load stats.
/// Retained `entries` follow the `MAX_IN_MEMORY_LOGS` FIFO ring cap while
/// `stats.loaded_lines` counts every valid row parsed from the file.
pub fn load_usage_jsonl(path: &Path, now_ms: i64) -> UsageLoadReport {
    let loaded = LogStore::load_jsonl(path, now_ms);
    UsageLoadReport {
        entries: loaded.store.entries.into_iter().collect(),
        stats: loaded.stats,
        read_error: loaded.read_error,
    }
}

/// What `LogStore::load_jsonl` read back.
pub(crate) struct LoadedHistory {
    pub store: LogStore,
    pub skipped: u64,
    pub stats: UsageLoadStats,
    pub read_error: Option<io::Error>,
}

/// Consume input through the next newline (or EOF) without collecting it, holding at
/// most one reader buffer. Returns the bytes discarded.
pub fn discard_through_newline<R: BufRead>(reader: &mut R) -> io::Result<u64> {
    let mut discarded = 0u64;
    loop {
        let buf = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };
        if buf.is_empty() {
            return Ok(discarded);
        }
        match buf.iter().position(|&b| b == b'\n') {
            Some(i) => {
                reader.consume(i + 1);
                return Ok(discarded + i as u64 + 1);
            }
            None => {
                let n = buf.len();
                reader.consume(n);
                discarded += n as u64;
            }
        }
    }
}

/// Open `usage.jsonl` for reading and appending, creating it if missing.
pub fn open_usage_log(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(path)
}

/// Give a log that does not end in a newline its missing delimiter, through the same
/// handle the caller then appends with, so the check and the append see one file. A
/// complete final record stays restorable, and a truncated tail becomes its own
/// (skipped) line instead of absorbing the next record. Returns whether a newline was
/// added; an empty file needs none.
pub fn terminate_unterminated_tail(file: &mut File) -> io::Result<bool> {
    if file.metadata()?.len() == 0 {
        return Ok(false);
    }
    file.seek(SeekFrom::End(-1))?;
    let mut last = [0u8; 1];
    file.read_exact(&mut last)?;
    if last[0] == b'\n' {
        return Ok(false);
    }
    file.write_all(b"\n")?;
    Ok(true)
}

fn accumulate_usage(summary: &mut UsageSummary, entry: &RequestLogEntry) {
    summary.requests = summary.requests.saturating_add(1);
    summary.attempt_count = summary
        .attempt_count
        .saturating_add(entry.attempts.len() as u64);
    let spend = entry.spend.clone().unwrap_or_default();
    summary.sends = summary.sends.saturating_add(spend.sends);
    summary.settled_sends = summary.settled_sends.saturating_add(spend.settled);
    summary.unresolved_sends = summary.unresolved_sends.saturating_add(spend.unresolved);
    match entry.usage_status.as_str() {
        "reported" => {
            summary.reported_requests = summary.reported_requests.saturating_add(1);
            summary.measured_requests = summary.measured_requests.saturating_add(1);
        }
        "estimated" => {
            summary.measured_requests = summary.measured_requests.saturating_add(1);
        }
        _ => {
            summary.unreported_requests = summary.unreported_requests.saturating_add(1);
        }
    }
    if let Some(usage) = &entry.usage {
        summary.input_tokens = summary.input_tokens.saturating_add(usage.input_tokens);
        summary.output_tokens = summary.output_tokens.saturating_add(usage.output_tokens);
        summary.total_tokens = summary
            .total_tokens
            .saturating_add(usage.effective_total_tokens(entry.total_tokens));
    } else if let Some(total) = entry.total_tokens {
        summary.total_tokens = summary.total_tokens.saturating_add(total);
    }
}

fn merge(into: &mut UsageSummary, from: &UsageSummary) {
    into.requests = into.requests.saturating_add(from.requests);
    into.attempt_count = into.attempt_count.saturating_add(from.attempt_count);
    into.sends = into.sends.saturating_add(from.sends);
    into.settled_sends = into.settled_sends.saturating_add(from.settled_sends);
    into.unresolved_sends = into.unresolved_sends.saturating_add(from.unresolved_sends);
    into.measured_requests = into
        .measured_requests
        .saturating_add(from.measured_requests);
    into.reported_requests = into
        .reported_requests
        .saturating_add(from.reported_requests);
    into.unreported_requests = into
        .unreported_requests
        .saturating_add(from.unreported_requests);
    into.input_tokens = into.input_tokens.saturating_add(from.input_tokens);
    into.output_tokens = into.output_tokens.saturating_add(from.output_tokens);
    into.total_tokens = into.total_tokens.saturating_add(from.total_tokens);
}

/// `YYYY-MM-DDTHH:MM:SS[.fff]Z` (legacy ISO-8601 UTC string) to Unix ms.
pub fn parse_iso8601_ms(ts: &str) -> Option<i64> {
    let b = ts.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let num = |range: std::ops::Range<usize>| -> Option<i64> {
        let s = ts.get(range)?;
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse().ok())?
    };
    let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let millis = match &ts[19..] {
        "Z" => 0,
        rest => {
            let frac = rest.strip_prefix('.')?.strip_suffix('Z')?;
            if frac.is_empty() || frac.len() > 9 || !frac.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            format!("{frac:0<3}")[..3].parse::<i64>().ok()?
        }
    };
    let secs = days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second;
    Some(secs * 1000 + millis)
}

pub fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn now_iso8601_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (UTC Gregorian calendar).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

#[cfg(test)]
mod tests {
    use super::{UsageRange, civil_from_days, now_iso8601_utc, parse_iso8601_ms};
    use crate::state::RequestLogEntry;

    #[test]
    fn parses_written_timestamps_and_ranges() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            parse_iso8601_ms("2024-10-04T00:00:01.5Z"),
            Some(1_728_000_001_500)
        );
        assert_eq!(
            parse_iso8601_ms("2024-10-04T00:00:01Z"),
            Some(1_728_000_001_000)
        );
        for bad in [
            "",
            "2024-10-04",
            "2024-13-01T00:00:00Z",
            "2024-10-04T00:00:00.Z",
            "2024-10-04T00:00:00+09:00",
        ] {
            assert_eq!(parse_iso8601_ms(bad), None, "{bad}");
        }
        assert_eq!(UsageRange::parse("1d"), Some(UsageRange::Today));
        assert_eq!(UsageRange::parse("7d"), Some(UsageRange::Days7));
        assert_eq!(UsageRange::parse("90d"), None);
    }

    #[test]
    fn formats_iso8601_utc_cleanly() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_000), (2024, 10, 4));
        let ts = now_iso8601_utc();
        assert!(ts.ends_with('Z'));
        assert_eq!(ts.len(), 24);
    }

    #[test]
    fn deserializes_numeric_and_legacy_iso_timestamps_and_preserves_unknown_fields() {
        let ts_row = r#"{"requestId":"r1","timestamp":1798416000000,"provider":"fixture","model":"m1","status":200,"durationMs":12,"usageStatus":"reported","usage":{"inputTokens":7,"outputTokens":3,"cachedInputTokens":2},"client":"codex","customTag":{"v":1}}"#;
        let parsed: RequestLogEntry = serde_json::from_str(ts_row).unwrap();
        assert_eq!(parsed.timestamp, 1_798_416_000_000);
        assert_eq!(parsed.duration_ms, 12);
        assert_eq!(parsed.usage.as_ref().unwrap().total_tokens, 10);
        assert_eq!(
            parsed
                .usage
                .as_ref()
                .unwrap()
                .extra
                .get("cachedInputTokens"),
            Some(&serde_json::json!(2))
        );
        assert_eq!(
            parsed.extra.get("client"),
            Some(&serde_json::json!("codex"))
        );
        assert_eq!(
            parsed.extra.get("customTag"),
            Some(&serde_json::json!({"v": 1}))
        );

        let reserialized: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&parsed).unwrap()).unwrap();
        assert_eq!(
            reserialized["timestamp"],
            serde_json::json!(1_798_416_000_000i64)
        );
        assert_eq!(reserialized["client"], "codex");
        assert_eq!(reserialized["customTag"]["v"], 1);
        assert_eq!(reserialized["usage"]["cachedInputTokens"], 2);

        let legacy_row = r#"{"requestId":"r2","timestamp":"2026-12-19T00:00:00.000Z","provider":"p1","model":"m1","status":200,"usageStatus":"unreported"}"#;
        let parsed_legacy: RequestLogEntry = serde_json::from_str(legacy_row).unwrap();
        assert_eq!(
            parsed_legacy.timestamp,
            parse_iso8601_ms("2026-12-19T00:00:00.000Z").unwrap()
        );

        let total_only = r#"{"requestId":"r3","timestamp":1798416000000,"provider":"p1","model":"m1","status":200,"usageStatus":"reported","totalTokens":42}"#;
        let parsed_total_only: RequestLogEntry = serde_json::from_str(total_only).unwrap();
        let mut store = super::LogStore::default();
        store.record(parsed_total_only, 1_798_416_000_000);
        assert_eq!(store.summary.total_tokens, 42);
    }
}
