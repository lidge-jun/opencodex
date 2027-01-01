use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

use super::{LogStore, RequestLogEntry, UsageKind, UsageSummary, unix_now_ms};
use crate::usage_store::{DAY_MS, RETAINED_DAYS, accumulate_usage, parse_iso8601_ms};

pub(super) const FILE: &str = "usage-overflow.json";
const MAX_BYTES: u64 = 32 * 1024;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Totals {
    summary: UsageSummary,
    days: BTreeMap<i64, UsageSummary>,
}

impl Totals {
    fn retain_window(&mut self, today: i64) {
        let oldest = today - (RETAINED_DAYS - 1);
        // Keep future buckets after a clock rollback. Range queries stop at today.
        self.days.retain(|day, _| *day >= oldest);
        while self.days.len() > RETAINED_DAYS as usize {
            self.days.pop_first();
        }
    }

    fn add(&mut self, entry: &RequestLogEntry, today: i64) {
        accumulate_usage(&mut self.summary, entry);
        if let Some(day) = parse_iso8601_ms(&entry.timestamp).map(|ms| ms.div_euclid(DAY_MS)) {
            accumulate_usage(self.days.entry(day).or_default(), entry);
        }
        self.retain_window(today);
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Checkpoint {
    version: u8,
    full: bool,
    totals: Totals,
}

#[derive(Default)]
struct State {
    totals: Totals,
    dirty: bool,
}

/// A bounded aggregate of known omissions. A failed or partial OS write is ambiguous:
/// never count its row here, since replay may still see a complete JSON object.
pub(super) struct Overflow {
    home: PathBuf,
    limit: u64,
    full: AtomicBool,
    state: Mutex<State>,
}

impl Overflow {
    pub(super) fn new(home: PathBuf, limit: u64) -> Self {
        Self {
            home,
            limit,
            full: AtomicBool::new(false),
            state: Mutex::default(),
        }
    }

    fn read(&self) -> io::Result<Option<Checkpoint>> {
        let path = self.home.join(FILE);
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        if !meta.is_file() || meta.len() > MAX_BYTES {
            return Err(io::Error::other("invalid usage-overflow.json file"));
        }
        let mut bytes = Vec::new();
        File::open(path)?
            .take(MAX_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(io::Error::other("oversized usage-overflow.json"));
        }
        let record: Checkpoint = serde_json::from_slice(&bytes)
            .map_err(|_| io::Error::other("cannot restore usage-overflow.json"))?;
        if record.version != 1 || record.totals.days.len() > RETAINED_DAYS as usize {
            return Err(io::Error::other("unsupported usage-overflow.json"));
        }
        Ok(Some(record))
    }

    pub(super) fn restore(&self, logs: &mut LogStore) -> io::Result<()> {
        let mut full = match fs::metadata(self.home.join("usage.jsonl")) {
            Ok(meta) => meta.is_file() && meta.len() >= self.limit,
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        let mut totals = Totals::default();
        if let Some(record) = self.read()? {
            full |= record.full;
            totals = record.totals;
            totals.retain_window(unix_now_ms().div_euclid(DAY_MS));
            logs.restore_summary(&totals.summary, &totals.days);
        }
        logs.persistence_warning |= full;
        self.full.store(full, Ordering::Release);
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = State {
            totals,
            dirty: false,
        };
        Ok(())
    }

    pub(super) fn mark_full(&self) {
        self.full.store(true, Ordering::Release);
    }

    pub(super) fn status(&self) -> (bool, u64) {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        (
            self.full.load(Ordering::Acquire),
            state.totals.summary.requests,
        )
    }

    pub(super) fn record(&self, entry: &RequestLogEntry) -> bool {
        if UsageKind::for_entry(entry) != UsageKind::Accounting {
            return false;
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.totals.add(entry, unix_now_ms().div_euclid(DAY_MS));
        state.dirty = true;
        true
    }

    /// Only the home-owning writer publishes. Never hold the queue or counts mutex across I/O.
    pub(super) fn persist(&self) -> io::Result<()> {
        let totals = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if !state.dirty {
                return Ok(());
            }
            state.dirty = false;
            state.totals.clone()
        };
        let result = self.save(totals);
        if result.is_err() {
            self.state.lock().unwrap_or_else(|e| e.into_inner()).dirty = true;
        }
        result
    }

    fn save(&self, totals: Totals) -> io::Result<()> {
        let record = Checkpoint {
            version: 1,
            full: self.full.load(Ordering::Acquire),
            totals,
        };
        let text = serde_json::to_string(&record)?;
        if text.len() as u64 > MAX_BYTES {
            return Err(io::Error::other(
                "usage overflow checkpoint exceeds size limit",
            ));
        }
        crate::security::write_secret_file_atomic(&self.home, &self.home.join(FILE), &text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_store::UsageRange;

    #[test]
    fn a_clock_rollback_keeps_the_newest_thirty_days_through_replay() {
        let mut totals = Totals::default();
        let mut entry = super::super::tests::row("clock");
        let now = parse_iso8601_ms("2026-01-30T12:00:00Z").unwrap();
        let today = now.div_euclid(DAY_MS);
        // The 31st is already recorded when the clock moves back to the 30th.
        for day in 1..=31 {
            entry.timestamp = format!("2026-01-{day:02}T12:00:00Z");
            totals.add(&entry, today);
        }
        entry.timestamp = "2026-01-30T18:00:00Z".into();
        totals.add(&entry, today);
        let bytes = serde_json::to_vec(&totals).unwrap();
        let mut replay: Totals = serde_json::from_slice(&bytes).unwrap();
        replay.retain_window(today);
        assert_eq!(replay.days.len(), 30);
        assert!(!replay.days.contains_key(&(today - 29)));
        let mut logs = LogStore::default();
        logs.restore_summary(&replay.summary, &replay.days);
        let count = |range, at| logs.summary_for(range, at).0.requests;
        assert_eq!(count(UsageRange::Today, now), 2);
        assert_eq!(count(UsageRange::Today, now + DAY_MS), 1);
        assert_eq!(count(UsageRange::Days7, now + DAY_MS), 8);
        assert_eq!(count(UsageRange::Days30, now + DAY_MS), 31);
        assert_eq!(count(UsageRange::All, now), 32);
    }
}
