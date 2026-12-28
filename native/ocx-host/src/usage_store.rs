//! Request log ring, usage summaries, and restart persistence.
//!
//! The writer thread appends replayable requests to `usage.jsonl`. At
//! startup the file is read back so `/api/logs` and `/api/usage` survive a restart.
//! Usage is also kept per UTC day for the last 30 days, which answers `range=today`,
//! `7d` and `30d` exactly: like `rangeWindow` in `src/usage/summary.ts`, a window
//! starts at the beginning of the day 0, 6 or 29 days back (this host reports UTC).
//!
//! Before an upgrade, stop older writers and confirm they have exited or flushed.
//! Only cooperating writers honor the append lock. At the 128 MiB ceiling, stop
//! the host, archive the complete ledger outside the active path and verify the
//! archive before starting a fresh ledger. Existing rows are never truncated.
//! The new ledger reports only its own history. Missing rows cannot be restored
//! from a warning, and a permanently unavailable sink cannot store that warning.

use std::collections::{BTreeMap, VecDeque};
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::combo_cooldown::days_from_civil;
use crate::state::{MAX_IN_MEMORY_LOGS, RequestLogEntry, UsageSummary};

const DAY_MS: i64 = 86_400_000;
const RETAINED_DAYS: i64 = 30;
/// Serialized UTF-8 bytes per request, excluding the LF, on both write and replay.
pub(crate) const MAX_RELOAD_LINE_BYTES: usize = 4 * 1024 * 1024;
/// A best-effort warning in the ledger, never a request or a usage estimate.
pub(crate) const PERSISTENCE_GAP: &str = r#"{"usagePersistenceWarning":true}"#;

/// Internal writer metadata only. A policy rejection can have attempts but no sends.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum UsageKind {
    ZeroSend,
    Accounting,
    Gap,
}

impl UsageKind {
    pub(crate) fn for_entry(entry: &RequestLogEntry) -> Self {
        if entry.spend.as_ref().is_some_and(|s| s.sends > 0)
            || entry.usage.is_some()
            || entry.total_tokens.is_some()
            || entry
                .attempts
                .iter()
                .any(|a| a.send_count > 0 || a.usage.is_some() || a.total_tokens.is_some())
        {
            Self::Accounting
        } else {
            Self::ZeroSend
        }
    }
}

/// Count escaped bytes for the live ring even when the row cannot be persisted.
/// Never build an unbounded JSON string from a large field or attempt list.
#[derive(Default)]
struct UsageEncoder {
    bytes: usize,
    json: Vec<u8>,
}

impl Write for UsageEncoder {
    fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
        self.bytes = self.bytes.saturating_add(chunk.len());
        if self.bytes <= MAX_RELOAD_LINE_BYTES {
            self.json.extend_from_slice(chunk);
        }
        Ok(chunk.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn encode_usage_entry(entry: &RequestLogEntry) -> (usize, Option<String>) {
    let mut encoder = UsageEncoder::default();
    if serde_json::to_writer(&mut encoder, entry).is_err() {
        return (usize::MAX, None);
    }
    let line = (encoder.bytes <= MAX_RELOAD_LINE_BYTES).then(|| {
        // Admission charges retained capacity, including the in-flight write.
        // Drop growth slack even below the replay limit so it cannot displace
        // other settled requests while the writer is stalled.
        let json = encoder.json.into_boxed_slice().into_vec();
        String::from_utf8(json).expect("serde_json emits UTF-8")
    });
    (encoder.bytes, line)
}

/// Owned by the sole writer. A failed marker holds no lock while idle.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum GapState {
    Clean,
    Pending,
    Persisted,
}

impl GapState {
    pub(crate) fn append(
        &mut self,
        sink: &mut impl FnMut(&str, &str, UsageKind) -> Result<(), String>,
        request: Option<(&str, &str, UsageKind)>,
        last_queued: bool,
    ) -> Result<(), String> {
        if let Some((id, line, kind)) = request {
            if let Err(err) = sink(id, line, kind) {
                if *self != Self::Persisted {
                    // Give the last queued settlement one chance to mark a
                    // gap if storage recovered during a run of failures.
                    // The row still holds the home lock and flush slot. Skip
                    // intermediate accounting failures and never replay a row.
                    let first_loss = *self == Self::Clean;
                    *self = Self::Pending;
                    if (first_loss || last_queued || kind == UsageKind::ZeroSend)
                        && sink("gap", PERSISTENCE_GAP, UsageKind::Gap).is_ok()
                    {
                        *self = Self::Persisted;
                    }
                }
                return Err(err);
            }
            if *self != Self::Pending {
                return Ok(());
            }
        } else if *self == Self::Persisted {
            // An ordinary append can recover a gap while a marker waits in the queue.
            return Ok(());
        }

        // Each successful row can recover a missing marker once. Only an
        // explicit gap gets a delayed retry. Requests are never sent twice.
        *self = Self::Pending;
        let mut result = sink("gap", PERSISTENCE_GAP, UsageKind::Gap);
        if result.is_err() && request.is_none() {
            std::thread::sleep(std::time::Duration::from_millis(25));
            result = sink("gap", PERSISTENCE_GAP, UsageKind::Gap);
        }
        if result.is_ok() {
            *self = Self::Persisted;
        }
        result
    }
}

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

#[derive(Default)]
pub(crate) struct LogStore {
    pub(crate) entries: VecDeque<(RequestLogEntry, usize)>,
    pub(crate) retained_bytes: usize,
    pub(crate) persistence_warning: bool,
    pub(crate) has_local_records: bool,
    pub(crate) total_count: u64,
    pub(crate) summary: UsageSummary,
    days: BTreeMap<i64, UsageSummary>,
}

impl LogStore {
    pub(crate) fn record(
        &mut self,
        entry: RequestLogEntry,
        now_ms: i64,
        bytes: usize,
        limit: usize,
    ) {
        accumulate_usage(&mut self.summary, &entry);
        if let Some(day) = parse_iso8601_ms(&entry.timestamp).map(|ms| ms.div_euclid(DAY_MS)) {
            accumulate_usage(self.days.entry(day).or_default(), &entry);
        }
        let oldest = now_ms.div_euclid(DAY_MS) - (RETAINED_DAYS - 1);
        self.days = self.days.split_off(&oldest);
        self.total_count = self.total_count.saturating_add(1);
        if bytes > limit {
            return;
        }
        while self.entries.len() >= MAX_IN_MEMORY_LOGS || self.retained_bytes > limit - bytes {
            let Some((_, evicted)) = self.entries.pop_front() else {
                break;
            };
            self.retained_bytes -= evicted;
        }
        self.retained_bytes += bytes;
        self.entries.push_back((entry, bytes));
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

    /// A missing ledger is empty. Skip malformed rows, but propagate I/O
    /// errors so the caller can never install a partially read history.
    pub(crate) fn load_jsonl(path: &Path, now_ms: i64) -> io::Result<(Self, u64)> {
        Self::load_jsonl_with_limit(path, now_ms, crate::state::MAX_RETAINED_LOG_BYTES)
    }

    pub(crate) fn load_jsonl_with_limit(
        path: &Path,
        now_ms: i64,
        limit: usize,
    ) -> io::Result<(Self, u64)> {
        let mut store = Self::default();
        let file = match File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((store, 0)),
            Err(e) => return Err(e),
        };
        // Hosts now retain ownership through the drain. Check for a busy file
        // as well, e.g. when upgrading from a writer without that guarantee.
        file.try_lock_shared()?;
        // A refused row may leave no marker when its region is full.
        store.persistence_warning = crate::state::usage_near_limit(file.metadata()?.len());
        store.read_history(BufReader::new(file), now_ms, limit)
    }

    fn read_history(
        mut self,
        mut reader: impl BufRead,
        now_ms: i64,
        limit: usize,
    ) -> io::Result<(Self, u64)> {
        let mut skipped = 0u64;
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader
                .by_ref()
                .take(MAX_RELOAD_LINE_BYTES as u64 + 1)
                .read_until(b'\n', &mut line)?
                == 0
            {
                break;
            }
            if line.len() > MAX_RELOAD_LINE_BYTES && line.last() != Some(&b'\n') {
                // Over-long line: skip the rest of it one buffer at a time.
                skipped += 1;
                discard_through_newline(&mut reader)?;
                continue;
            }
            let text = line.trim_ascii();
            if text == PERSISTENCE_GAP.as_bytes() {
                self.persistence_warning = true;
                continue;
            }
            if text.is_empty() {
                continue;
            }
            match serde_json::from_slice::<RequestLogEntry>(text) {
                Ok(entry) => {
                    // Omitted fields and whitespace can change length on replay.
                    // Charge the same representation as HostState::record_request.
                    let bytes = serde_json::to_string(&entry)?.len();
                    self.record(entry, now_ms, bytes, limit);
                }
                Err(_) => skipped += 1,
            }
        }
        Ok((self, skipped))
    }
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
    if entry.usage_status == "reported" {
        summary.reported_requests = summary.reported_requests.saturating_add(1);
        summary.measured_requests = summary.measured_requests.saturating_add(1);
        if let Some(usage) = &entry.usage {
            summary.input_tokens = summary.input_tokens.saturating_add(usage.input_tokens);
            summary.output_tokens = summary.output_tokens.saturating_add(usage.output_tokens);
            summary.total_tokens = summary.total_tokens.saturating_add(usage.total_tokens);
        }
    } else {
        summary.unreported_requests = summary.unreported_requests.saturating_add(1);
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

/// `YYYY-MM-DDTHH:MM:SS[.fff]Z` (the form `now_iso8601_utc` writes) to Unix ms.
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

    #[test]
    fn only_the_gap_retries_and_replay_still_reports_the_omission() {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        let calls = Arc::new(Mutex::new(Vec::new()));
        let observed = Arc::clone(&calls);
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |_, line, _| {
            let mut seen = observed.lock().unwrap();
            seen.push(line.to_owned());
            if seen.len() == 1 {
                return Err("temporary marker failure".to_owned());
            }
            Ok(())
        });
        let case: serde_json::Value =
            serde_json::from_str(include_str!("../tests/usage-retention-case.json")).unwrap();
        let row = serde_json::to_string(&case["ledger"][0]).unwrap();
        writer.enqueue_line(
            "dropped".into(),
            String::with_capacity(16 * 1024 * 1024 + 1),
        );
        writer.enqueue_line("first".into(), row.clone());
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        let seen = calls.lock().unwrap();
        assert_eq!(
            seen.as_slice(),
            [super::PERSISTENCE_GAP, super::PERSISTENCE_GAP, &row]
        );
        let persisted = seen[1..].join("\n");
        let (replayed, skipped) = super::LogStore::default()
            .read_history(persisted.as_bytes(), 0, 4096)
            .unwrap();
        assert_eq!((replayed.total_count, skipped), (1, 0));
        assert!(replayed.persistence_warning);
    }

    #[test]
    fn deferred_gap_recovers_on_a_later_success_without_another_overflow() {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&calls);
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |_, line, _| {
            let mut events = seen.lock().unwrap();
            events.push(line.to_owned());
            if events.len() <= 2 {
                return Err("temporarily unavailable".to_owned());
            }
            Ok(())
        });
        let deadline = Duration::from_secs(2);
        writer.enqueue_line(
            "dropped".into(),
            String::with_capacity(16 * 1024 * 1024 + 1),
        );
        assert!(writer.flush_bounded(deadline));
        assert_eq!(calls.lock().unwrap().len(), 2);
        let case: serde_json::Value =
            serde_json::from_str(include_str!("../tests/usage-retention-case.json")).unwrap();
        let row = serde_json::to_string(&case["ledger"][0]).unwrap();
        writer.enqueue_line("first".into(), row.clone());
        writer.enqueue_line(
            "next".into(),
            serde_json::to_string(&case["ledger"][2]).unwrap(),
        );
        assert!(writer.flush_bounded(deadline));
        let events = calls.lock().unwrap();
        assert_eq!(events.len(), 5);
        assert_eq!(events[2], row);
        assert_eq!(events[3], super::PERSISTENCE_GAP);
        let ledger = events[2..].join("\n");
        let (store, skipped) = super::LogStore::default()
            .read_history(ledger.as_bytes(), 0, 4096)
            .unwrap();
        assert_eq!((store.total_count, skipped), (2, 0));
        assert!(store.persistence_warning);
    }

    #[test]
    fn final_accounting_failure_warns_on_replay_without_another_request() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (sent, seen) = mpsc::channel();
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |id, line, kind| {
            sent.send((id.to_owned(), line.to_owned())).unwrap();
            if kind == super::UsageKind::Accounting {
                return Err("temporary append failure".to_owned());
            }
            Ok(())
        });
        writer.enqueue_line("lost".into(), "{}".into());
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        assert_eq!(writer.failures(), 1);
        assert_eq!(seen.try_recv().unwrap().0, "lost");
        let (id, marker) = seen.try_recv().unwrap();
        assert_eq!(id, "gap");
        assert_eq!(marker, super::PERSISTENCE_GAP);
        drop(writer);
        assert!(seen.try_recv().is_err());
        let (replayed, skipped) = super::LogStore::default()
            .read_history(marker.as_bytes(), 0, 4096)
            .unwrap();
        assert_eq!((replayed.total_count, skipped), (0, 0));
        assert!(replayed.persistence_warning);
    }

    #[test]
    fn lost_request_marks_recovery_without_resending_or_duplicate_markers() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (sent, seen) = mpsc::channel();
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |id, _, _| {
            sent.send(id.to_owned()).unwrap();
            if id == "lost" {
                return Err("append failed".to_owned());
            }
            Ok(())
        });
        for id in ["lost", "recovered", "next"] {
            writer.enqueue_line(id.into(), "{}".into());
        }
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        assert_eq!(writer.failures(), 1);
        let calls = seen.try_iter().collect::<Vec<_>>();
        assert_eq!(calls, ["lost", "gap", "recovered", "next"]);
    }

    #[test]
    fn later_refusal_rearms_a_failed_marker_without_any_ordinary_row() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (sent, seen) = mpsc::channel();
        let mut attempts = 0;
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |_, line, _| {
            sent.send(line.to_owned()).unwrap();
            attempts += 1;
            if attempts <= 2 {
                return Err("marker unavailable".to_owned());
            }
            Ok(())
        });
        for _ in 0..3 {
            writer.enqueue_line("lost".into(), String::with_capacity(16 * 1024 * 1024 + 1));
            assert!(writer.flush_bounded(Duration::from_secs(2)));
        }
        assert_eq!(
            seen.try_iter().collect::<Vec<_>>(),
            [super::PERSISTENCE_GAP; 3]
        );
        assert_eq!(writer.failures(), 4);
    }

    #[test]
    fn failed_marker_stops_after_two_attempts_and_does_not_retry_requests() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (sent, seen) = mpsc::channel();
        let writer = crate::state::UsageLogWriter::spawn_with_typed_sink(move |id, _, _| {
            sent.send(id.to_owned()).unwrap();
            Err("unwritable ledger".to_owned())
        });
        writer.enqueue_line(
            "dropped".into(),
            String::with_capacity(16 * 1024 * 1024 + 1),
        );
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        assert_eq!(seen.try_iter().collect::<Vec<_>>(), ["gap", "gap"]);
        // A new settlement gets one marker attempt of its own at the tail.
        writer.enqueue_line("ordinary".into(), "{}".into());
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        assert_eq!(seen.try_iter().collect::<Vec<_>>(), ["ordinary", "gap"]);
    }

    #[test]
    fn io_errors_never_publish_a_prefix_of_history() {
        use super::{LogStore, MAX_RELOAD_LINE_BYTES};
        use std::io::{self, BufReader, Read};

        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("test read error"))
            }
        }

        let row = br#"{"requestId":"one","logicalRequestId":"one","timestamp":"2024-01-01T00:00:00Z","provider":"p","model":"m","requestedModel":"m","status":429,"closeReason":"cooldown","usageStatus":"unreported","attempts":[]}
"#;
        let read = |suffix_len: usize| {
            let prefix = row
                .as_slice()
                .chain(io::repeat(b'x').take(suffix_len as u64));
            LogStore::default().read_history(BufReader::new(prefix.chain(Broken)), 0, 4096)
        };
        assert!(read(0).is_err());
        assert!(read(MAX_RELOAD_LINE_BYTES + 1).is_err());
        let (recovered, skipped) = LogStore::default()
            .read_history(row.as_slice(), 0, 4096)
            .unwrap();
        assert_eq!((recovered.total_count, skipped), (1, 0));
        assert!(recovered.entries[0].0.spend.is_none());
        assert_eq!(recovered.summary.sends, 0);

        // The input omitted nullable fields. Replay must charge the same
        // serialized size as a live request even if the wire row is smaller.
        let entry = &recovered.entries[0].0;
        let bytes = serde_json::to_string(entry).unwrap().len();
        assert!(bytes > row.len());
        assert_eq!(recovered.retained_bytes, bytes);
        let (tight, _) = LogStore::default()
            .read_history(row.as_slice(), 0, bytes - 1)
            .unwrap();
        assert!(tight.entries.is_empty());
        assert_eq!(tight.summary.requests, 1);
    }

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
}
