use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::Notify;

use crate::config::HostConfig;
use crate::diagnostics;

/// P1-S2: Upper bound on retained in-memory request log rows (FIFO eviction).
pub const MAX_IN_MEMORY_LOGS: usize = 2000;
/// CR#7: Default per-chunk SSE idle read timeout across preflight and live relay.
pub const DEFAULT_SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// CR-R2#7: Bounded wait for management reads and shutdown usage.jsonl barriers.
pub const USAGE_READ_FLUSH_TIMEOUT: Duration = Duration::from_millis(150);
pub const USAGE_SHUTDOWN_FLUSH_TIMEOUT: Duration = Duration::from_secs(2);
const USAGE_DROP_TIMEOUT: Duration = Duration::from_millis(500);
const USAGE_WRITER_QUEUE_CAP: usize = 4096;
// The ring counts serialized UTF-8 bytes. The writer charges the capacity of both strings.
const MAX_RETAINED_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_USAGE_FILE_BYTES: u64 = 128 * 1024 * 1024;
/// P1-H2: MSB bit in `turn_state` atomically marks draining alongside active turn count.
const DRAINING_BIT: usize = 1usize << (usize::BITS - 1);

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

impl UsageTotals {
    pub fn from_counts(input: u64, output: u64, total: Option<u64>) -> Self {
        let total_tokens = total.unwrap_or_else(|| input.saturating_add(output));
        Self {
            input_tokens: input,
            output_tokens: output,
            total_tokens,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptLog {
    pub ordinal: usize,
    pub provider: String,
    pub model: String,
    pub adapter: String,
    pub status: u16,
    pub duration_ms: u64,
    pub send_count: u32,
    pub usage_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub stream_aborted: bool,
    pub error_code: Option<String>,
    #[serde(skip_serializing)]
    pub settled: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendSummary {
    pub sends: u64,
    pub settled: u64,
    pub unresolved: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogEntry {
    pub request_id: String,
    pub logical_request_id: String,
    pub timestamp: String,
    pub provider: String,
    pub model: String,
    pub requested_model: String,
    pub status: u16,
    pub terminal_status: Option<String>,
    pub close_reason: String,
    pub error_code: Option<String>,
    pub terminal_source: Option<String>,
    pub usage_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub attempts: Vec<AttemptLog>,
    pub spend: SpendSummary,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub requests: u64,
    pub attempt_count: u64,
    pub sends: u64,
    pub settled_sends: u64,
    pub unresolved_sends: u64,
    pub measured_requests: u64,
    pub reported_requests: u64,
    pub unreported_requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Default)]
struct LogStore {
    entries: VecDeque<(RequestLogEntry, usize)>,
    retained_bytes: usize,
    total_count: u64,
    summary: UsageSummary,
}

impl LogStore {
    fn record(&mut self, entry: RequestLogEntry, bytes: usize, limit: usize) {
        accumulate_usage(&mut self.summary, &entry);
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
}

#[derive(Default)]
struct UsageWriterQueue {
    lines: VecDeque<(String, String)>,
    // Includes the line held by the worker until its sink returns.
    pending_bytes: usize,
    enqueued_seq: u64,
    completed_seq: u64,
    shutdown: bool,
    worker_exited: bool,
}

struct UsageWriterShared {
    queue: Mutex<UsageWriterQueue>,
    work_cv: Condvar,
    done_cv: Condvar,
    write_failures: AtomicU64,
}

/// CR-R2#7: Bounded background usage.jsonl writer whose enqueue, flush barrier,
/// and Drop cleanup all enforce strict wall-clock deadlines so a stalled
/// filesystem can never hang `/api/logs`, `/api/usage`, or server shutdown.
pub struct UsageLogWriter {
    shared: Arc<UsageWriterShared>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

// A second instance can briefly hold the file lock. Back off only on contention and
// only on the background writer, without extending the caller's flush deadline.
fn acquire_usage_lock(
    mut attempt: impl FnMut() -> Result<(), fs::TryLockError>,
) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_millis(32);
    for delay_ms in [1, 2, 4, 8, 16] {
        match attempt() {
            Err(fs::TryLockError::WouldBlock) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                thread::sleep(Duration::from_millis(delay_ms).min(remaining));
            }
            result => return result.map_err(Into::into),
        }
    }
    attempt().map_err(Into::into)
}

fn open_usage_file(path: &Path) -> std::io::Result<fs::File> {
    // A Windows append-only handle can neither lock nor undo a short write.
    // Ask for write access without requesting read access or truncating the file.
    OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .append(!cfg!(windows))
        .open(path)
}

fn append_usage_line(file: &mut fs::File, line: &str, limit: u64) -> std::io::Result<()> {
    append_usage_record(file, line.len(), limit, |out| writeln!(out, "{line}"))
}

/// Only the worker touches disk. Keep the lock across the size check, append and rollback.
fn append_usage_record(
    file: &mut fs::File,
    line_bytes: usize,
    limit: u64,
    write_row: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // The worker opens a fresh handle per write. Closing it releases this lock on all paths.
    acquire_usage_lock(|| file.try_lock())?;
    let start = file.seek(SeekFrom::End(0))?;
    if line_bytes as u64 >= limit.saturating_sub(start) {
        return Err(std::io::Error::other("usage log byte limit reached"));
    }
    if let Err(write_error) = write_row(file) {
        // A partial body or a missing newline would corrupt the following row as well.
        if let Err(rollback) = file.set_len(start) {
            return Err(std::io::Error::other(format!(
                "usage log rollback failed after {write_error}: {rollback}"
            )));
        }
        return Err(write_error);
    }
    Ok(())
}

impl UsageLogWriter {
    fn spawn(home_dir: PathBuf) -> Self {
        let mut dir_created = false;
        Self::spawn_with_sink(move |request_id, line| {
            if !dir_created {
                fs::create_dir_all(&home_dir).map_err(|err| {
                    format!("failed to create usage.jsonl dir for request_id={request_id}: {err}")
                })?;
                dir_created = true;
            }
            let path = home_dir.join("usage.jsonl");
            let mut file = open_usage_file(&path).map_err(|err| {
                format!("failed to open usage.jsonl for request_id={request_id}: {err}")
            })?;
            append_usage_line(&mut file, line, MAX_USAGE_FILE_BYTES).map_err(|err| {
                format!("failed to write usage.jsonl for request_id={request_id}: {err}")
            })
        })
    }

    pub fn spawn_with_sink<F>(mut sink: F) -> Self
    where
        F: FnMut(&str, &str) -> Result<(), String> + Send + 'static,
    {
        let shared = Arc::new(UsageWriterShared {
            queue: Mutex::new(UsageWriterQueue::default()),
            work_cv: Condvar::new(),
            done_cv: Condvar::new(),
            write_failures: AtomicU64::new(0),
        });
        let worker_shared = Arc::clone(&shared);
        let handle = match thread::Builder::new()
            .name("ocx-usage-log".to_owned())
            .spawn(move || {
                loop {
                    let item = {
                        let mut q = worker_shared
                            .queue
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        while q.lines.is_empty() && !q.shutdown {
                            q = worker_shared
                                .work_cv
                                .wait(q)
                                .unwrap_or_else(|e| e.into_inner());
                        }
                        if let Some(entry) = q.lines.pop_front() {
                            entry
                        } else {
                            q.worker_exited = true;
                            worker_shared.done_cv.notify_all();
                            return;
                        }
                    };
                    let bytes = item.0.capacity() + item.1.capacity();
                    if let Err(msg) = sink(&item.0, &item.1) {
                        worker_shared.write_failures.fetch_add(1, Ordering::Relaxed);
                        diagnostics::emit(msg);
                    }
                    drop(item);
                    let mut q = worker_shared
                        .queue
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    q.pending_bytes -= bytes;
                    q.completed_seq = q.completed_seq.saturating_add(1);
                    worker_shared.done_cv.notify_all();
                }
            }) {
            Ok(h) => Some(h),
            Err(err) => {
                shared.write_failures.fetch_add(1, Ordering::Relaxed);
                shared
                    .queue
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .worker_exited = true;
                diagnostics::emit(format!("failed to spawn usage.jsonl writer thread: {err}"));
                None
            }
        };
        Self {
            shared,
            worker: Mutex::new(handle),
        }
    }

    pub fn enqueue_line(&self, request_id: String, line: String) {
        let bytes = request_id.capacity().saturating_add(line.capacity());
        {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            if !q.shutdown
                && !q.worker_exited
                && q.lines.len() < USAGE_WRITER_QUEUE_CAP
                && bytes <= MAX_PENDING_LOG_BYTES.saturating_sub(q.pending_bytes)
            {
                q.pending_bytes += bytes;
                q.lines.push_back((request_id, line));
                q.enqueued_seq = q.enqueued_seq.saturating_add(1);
                self.shared.work_cv.notify_one();
                return;
            }
        }
        // The failure is counted first; the diagnostic is queued after the lock is released.
        self.shared.write_failures.fetch_add(1, Ordering::Relaxed);
        diagnostics::emit(format!(
            "usage.jsonl writer dropped entry for request_id={request_id}"
        ));
    }

    fn record_failure(&self) {
        self.shared.write_failures.fetch_add(1, Ordering::Relaxed);
    }

    pub fn failures(&self) -> u64 {
        self.shared.write_failures.load(Ordering::Relaxed)
    }

    pub fn flush_bounded(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
        let target = q.enqueued_seq;
        while q.completed_seq < target && !q.worker_exited {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                let unconfirmed = target.saturating_sub(q.completed_seq);
                drop(q);
                self.shared.write_failures.fetch_add(1, Ordering::Relaxed);
                diagnostics::emit(format!(
                    "usage.jsonl flush timed out with {unconfirmed} unconfirmed entries"
                ));
                return false;
            };
            let (guard, _) = self
                .shared
                .done_cv
                .wait_timeout(q, remaining)
                .unwrap_or_else(|e| e.into_inner());
            q = guard;
        }
        q.completed_seq >= target
    }
}

impl Drop for UsageLogWriter {
    fn drop(&mut self) {
        let deadline = Instant::now() + USAGE_DROP_TIMEOUT;
        let mut timed_out_unconfirmed = 0;
        let exited = {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            q.shutdown = true;
            self.shared.work_cv.notify_all();
            while !q.worker_exited {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    timed_out_unconfirmed = q.enqueued_seq.saturating_sub(q.completed_seq);
                    break;
                };
                let (guard, _) = self
                    .shared
                    .done_cv
                    .wait_timeout(q, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                q = guard;
            }
            q.worker_exited
        };
        if timed_out_unconfirmed > 0 {
            diagnostics::emit(format!(
                "usage.jsonl shutdown timed out with {timed_out_unconfirmed} unconfirmed entries"
            ));
        }
        if let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take()
            && exited
        {
            let _ = handle.join();
        }
    }
}

pub struct HostState {
    pub config: HostConfig,
    pub home_dir: PathBuf,
    pub admin_token: String,
    pub bound_port: AtomicUsize,
    sse_idle_timeout_ms: AtomicU64,
    turn_state: AtomicUsize,
    drain_notify: Notify,
    next_request_seq: AtomicU64,
    logs: Mutex<LogStore>,
    usage_writer: Arc<UsageLogWriter>,
}

fn resolve_sse_idle_timeout_ms() -> u64 {
    std::env::var("OCX_SSE_IDLE_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .unwrap_or(DEFAULT_SSE_IDLE_TIMEOUT.as_millis() as u64)
}

impl HostState {
    pub fn new(config: HostConfig, home_dir: PathBuf, admin_token: String, port: u16) -> Arc<Self> {
        let usage_writer = Arc::new(UsageLogWriter::spawn(home_dir.clone()));
        Arc::new(Self {
            config,
            home_dir,
            admin_token,
            bound_port: AtomicUsize::new(port as usize),
            sse_idle_timeout_ms: AtomicU64::new(resolve_sse_idle_timeout_ms()),
            turn_state: AtomicUsize::new(0),
            drain_notify: Notify::new(),
            next_request_seq: AtomicU64::new(1),
            logs: Mutex::new(LogStore::default()),
            usage_writer,
        })
    }

    pub fn sse_idle_timeout(&self) -> Duration {
        Duration::from_millis(self.sse_idle_timeout_ms.load(Ordering::Acquire).max(1))
    }

    pub fn set_sse_idle_timeout(&self, timeout: Duration) {
        let ms = (timeout.as_millis() as u64).max(1);
        self.sse_idle_timeout_ms.store(ms, Ordering::Release);
    }

    pub fn usage_write_failures(&self) -> u64 {
        self.usage_writer.failures()
    }

    pub fn port(&self) -> u16 {
        self.bound_port.load(Ordering::Acquire) as u16
    }

    pub fn set_port(&self, port: u16) {
        self.bound_port.store(port as usize, Ordering::Release);
    }

    pub fn is_draining(&self) -> bool {
        (self.turn_state.load(Ordering::Acquire) & DRAINING_BIT) != 0
    }

    pub fn start_draining(&self) {
        let prev = self.turn_state.fetch_or(DRAINING_BIT, Ordering::AcqRel);
        if (prev & !DRAINING_BIT) == 0 {
            self.drain_notify.notify_waiters();
        }
    }

    pub fn active_turn_count(&self) -> usize {
        self.turn_state.load(Ordering::Acquire) & !DRAINING_BIT
    }

    /// P1-H2: Atomically admit a turn ONLY if the server is not draining.
    /// Eliminates TOCTOU between checking `is_draining()` and incrementing `active_turns`.
    pub fn try_enter_turn(self: &Arc<Self>) -> Option<ActiveTurnGuard> {
        loop {
            let cur = self.turn_state.load(Ordering::Acquire);
            if (cur & DRAINING_BIT) != 0 {
                return None;
            }
            let next = cur.checked_add(1)?;
            if (next & DRAINING_BIT) != 0 {
                return None;
            }
            if self
                .turn_state
                .compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return Some(ActiveTurnGuard {
                    state: Arc::clone(self),
                });
            }
        }
    }

    pub async fn wait_until_drained(&self) {
        loop {
            let notified = self.drain_notify.notified();
            if self.active_turn_count() == 0 {
                return;
            }
            notified.await;
        }
    }

    pub fn next_request_id(&self) -> String {
        let seq = self.next_request_seq.fetch_add(1, Ordering::Relaxed);
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        format!("req_{}_{}_{}", std::process::id(), millis, seq)
    }

    /// Records one logical request into the bounded in-memory ring buffer and
    /// enqueues a non-blocking append to `usage.jsonl` on the dedicated writer thread.
    pub fn record_request(&self, entry: RequestLogEntry) {
        let req_id = entry.request_id.clone();
        let json_line = serde_json::to_string(&entry);
        {
            let mut store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
            let bytes = json_line.as_ref().map_or(usize::MAX, String::len);
            store.record(entry, bytes, MAX_RETAINED_LOG_BYTES);
        }
        match json_line {
            Ok(line) => self.usage_writer.enqueue_line(req_id, line),
            Err(err) => {
                self.usage_writer.record_failure();
                diagnostics::emit(format!(
                    "failed to serialize usage.jsonl entry for request_id={req_id}: {err}"
                ));
            }
        }
    }

    pub async fn flush_usage_log_bounded(&self, timeout: Duration) -> bool {
        let writer = Arc::clone(&self.usage_writer);
        tokio::task::spawn_blocking(move || writer.flush_bounded(timeout))
            .await
            .unwrap_or(false)
    }

    pub async fn flush_usage_log_async(&self) {
        let _ = self
            .flush_usage_log_bounded(USAGE_SHUTDOWN_FLUSH_TIMEOUT)
            .await;
    }

    pub fn snapshot_logs(&self) -> (u64, Vec<RequestLogEntry>) {
        let store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        (
            store.total_count,
            store
                .entries
                .iter()
                .map(|(entry, _)| entry.clone())
                .collect(),
        )
    }

    pub fn summarize_usage(&self) -> UsageSummary {
        let store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        store.summary.clone()
    }
}

fn accumulate_usage(summary: &mut UsageSummary, entry: &RequestLogEntry) {
    summary.requests = summary.requests.saturating_add(1);
    summary.attempt_count = summary
        .attempt_count
        .saturating_add(entry.attempts.len() as u64);
    summary.sends = summary.sends.saturating_add(entry.spend.sends);
    summary.settled_sends = summary.settled_sends.saturating_add(entry.spend.settled);
    summary.unresolved_sends = summary
        .unresolved_sends
        .saturating_add(entry.spend.unresolved);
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

pub struct ActiveTurnGuard {
    state: Arc<HostState>,
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        let prev = self.state.turn_state.fetch_sub(1, Ordering::AcqRel);
        if (prev & !DRAINING_BIT) == 1 {
            self.state.drain_notify.notify_waiters();
        }
    }
}

pub fn compute_spend(attempts: &[AttemptLog]) -> SpendSummary {
    let mut sends = 0u64;
    let mut settled = 0u64;
    let mut unresolved = 0u64;
    for attempt in attempts {
        let count = attempt.send_count as u64;
        sends = sends.saturating_add(count);
        if attempt.settled || attempt.status >= 100 {
            settled = settled.saturating_add(count);
        } else {
            unresolved = unresolved.saturating_add(count);
        }
    }
    SpendSummary {
        sends,
        settled,
        unresolved,
    }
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
    use super::*;

    fn row(id: &str) -> RequestLogEntry {
        RequestLogEntry {
            request_id: id.to_owned(),
            logical_request_id: id.to_owned(),
            timestamp: now_iso8601_utc(),
            provider: "provider".into(),
            model: "model".into(),
            requested_model: "model".into(),
            status: 200,
            terminal_status: None,
            close_reason: "terminal".into(),
            error_code: None,
            terminal_source: None,
            usage_status: "reported".into(),
            usage: Some(UsageTotals::from_counts(1, 2, Some(3))),
            total_tokens: Some(3),
            attempts: vec![],
            spend: SpendSummary::default(),
        }
    }

    #[test]
    fn byte_eviction_retains_newest_rows_and_all_usage_totals() {
        let mut store = LogStore::default();
        for (id, bytes) in [("a", 3), ("b", 4), ("c", 7), ("d", 3), ("oversize", 11)] {
            store.record(row(id), bytes, 10);
        }
        assert_eq!(store.retained_bytes, 10);
        assert_eq!(store.entries.len(), 2);
        assert_eq!(store.entries[0].0.request_id, "c");
        assert_eq!(store.entries[1].0.request_id, "d");
        assert_eq!(store.total_count, 5);
        assert_eq!(store.summary.total_tokens, 15);
    }

    #[test]
    fn pending_bytes_include_an_in_flight_write_until_it_finishes() {
        let (started, ready) = std::sync::mpsc::channel();
        let (release, blocked) = std::sync::mpsc::channel();
        let writer = UsageLogWriter::spawn_with_sink(move |id, _| {
            if id == "a" {
                started.send(()).unwrap();
                blocked.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            Ok(())
        });
        let line = || String::with_capacity(MAX_PENDING_LOG_BYTES / 2 + 1);
        writer.enqueue_line("a".into(), line());
        ready.recv_timeout(Duration::from_secs(2)).unwrap();
        writer.enqueue_line("b".into(), line());
        assert_eq!(writer.failures(), 1);
        release.send(()).unwrap();
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        writer.enqueue_line("c".into(), line());
        assert!(writer.flush_bounded(Duration::from_secs(2)));
        assert_eq!(writer.failures(), 1);
    }

    #[test]
    fn writer_retries_only_transient_lock_contention() {
        let mut calls = 0;
        acquire_usage_lock(|| {
            calls += 1;
            if calls == 1 {
                Err(fs::TryLockError::WouldBlock)
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(calls, 2);

        let mut attempts = 0;
        assert!(
            acquire_usage_lock(|| {
                attempts += 1;
                Err(fs::TryLockError::WouldBlock)
            })
            .is_err()
        );
        assert!((2..=6).contains(&attempts));

        let mut errors = 0;
        let err = acquire_usage_lock(|| {
            errors += 1;
            Err(fs::TryLockError::Error(
                std::io::ErrorKind::PermissionDenied.into(),
            ))
        })
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        assert_eq!(errors, 1);
    }

    #[test]
    fn append_budget_counts_the_newline_and_preserves_prior_rows() {
        let path = std::env::temp_dir().join(format!(
            "usage-budget-{}-{}.jsonl",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let open = || open_usage_file(&path).unwrap();
        fs::File::create_new(&path).unwrap();
        append_usage_line(&mut open(), "{}", 6).unwrap();
        for fragment in [b"{".as_slice(), b"{}".as_slice()] {
            let err = append_usage_record(&mut open(), 2, 6, |out| {
                out.write_all(fragment)?;
                Err(std::io::Error::other("injected write failure"))
            })
            .unwrap_err();
            assert_eq!(err.to_string(), "injected write failure");
            assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n");
        }
        append_usage_line(&mut open(), "{}", 6).unwrap();
        assert!(append_usage_line(&mut open(), "{}", 6).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n{}\n");
        fs::remove_file(path).unwrap();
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
