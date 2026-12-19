use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::Notify;

use crate::combo_cooldown::ComboCooldowns;
use crate::config::HostConfig;
use crate::diagnostics;
use crate::peer_scope::ProxyDeclaration;
use crate::usage_store::{LogStore, UsageRange};
pub use crate::usage_store::{now_iso8601_utc, unix_now_ms};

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
pub(crate) const MAX_RETAINED_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_LOG_BYTES: usize = 16 * 1024 * 1024;
const MAX_USAGE_FILE_BYTES: u64 = 128 * 1024 * 1024;

pub(crate) fn usage_near_limit(length: u64) -> bool {
    MAX_USAGE_FILE_BYTES.saturating_sub(length) <= MAX_PENDING_LOG_BYTES as u64
}
/// Held exclusively by the host serving a home directory.
pub const HOME_LOCK_FILE: &str = "ocx-host.lock";
/// P1-H2: MSB bit in `turn_state` atomically marks draining alongside active turn count.
const DRAINING_BIT: usize = 1usize << (usize::BITS - 1);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    #[serde(skip_serializing, default)]
    pub settled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendSummary {
    pub sends: u64,
    pub settled: u64,
    pub unresolved: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    /// Absent (`null` to readers) for a turn that never reached an attempt, such as a
    /// combo refused while every target cools, as TypeScript records it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend: Option<SpendSummary>,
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

// Drop the last reference only after the sink returns, even when the host's
// bounded shutdown flush timed out. No file handle is duplicated per row.
enum UsageLine {
    Request(String, String),
    Gap,
}

#[derive(Default)]
struct UsageWriterQueue {
    lines: VecDeque<(UsageLine, Option<Arc<fs::File>>)>,
    gap_admitted: bool,
    home: Option<Arc<fs::File>>,
    retired: bool,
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

/// Keep the lock across framing, the size check and append. An older writer may
/// ignore advisory locks, so never truncate to a previously observed file length.
fn append_usage_line(file: &mut fs::File, line: &str, limit: u64) -> std::io::Result<()> {
    // The worker opens a fresh handle per write. Closing it releases this lock on all paths.
    acquire_usage_lock(|| file.try_lock())?;
    if file.metadata()?.len() >= limit {
        return Err(std::io::Error::other("usage log byte limit reached"));
    }
    crate::usage_store::terminate_unterminated_tail(file)?;
    let available = limit.saturating_sub(file.metadata()?.len());
    if line.len() as u64 >= available {
        return Err(std::io::Error::other("usage log byte limit reached"));
    }
    writeln!(file, "{line}")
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
            let mut file = crate::usage_store::open_usage_log(&path).map_err(|err| {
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
                let marker = crate::usage_store::PERSISTENCE_GAP;
                let mut gap_pending = false;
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
                    let (bytes, result) = match &item.0 {
                        UsageLine::Request(id, line) => {
                            let mut result = sink(id, line);
                            // Recovery is driven by progress, never by an idle timer.
                            if gap_pending && result.is_ok() {
                                result = sink("gap", marker);
                                gap_pending = result.is_err();
                            }
                            (id.capacity() + line.capacity(), result)
                        }
                        UsageLine::Gap => {
                            // Only this idempotent marker gets one delayed retry.
                            // Keep its home handle and flush sequence until done.
                            let result = sink("gap", marker).or_else(|_| {
                                thread::sleep(Duration::from_millis(25));
                                sink("gap", marker)
                            });
                            gap_pending = result.is_err();
                            (0, result)
                        }
                    };
                    if let Err(msg) = result {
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

    fn set_home(&self, file: Option<fs::File>) {
        let previous = {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            q.retired = file.is_none();
            std::mem::replace(&mut q.home, file.map(Arc::new))
        };
        drop(previous);
    }

    pub fn enqueue_line(&self, request_id: String, line: String) {
        let bytes = request_id.capacity().saturating_add(line.capacity());
        {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            let active = !q.shutdown && !q.retired && !q.worker_exited;
            let room = bytes <= MAX_PENDING_LOG_BYTES.saturating_sub(q.pending_bytes);
            if active && q.lines.len() < USAGE_WRITER_QUEUE_CAP && room {
                q.pending_bytes += bytes;
                let home = q.home.clone();
                q.lines.push_back((UsageLine::Request(request_id, line), home));
                q.enqueued_seq = q.enqueued_seq.saturating_add(1);
                self.shared.work_cv.notify_one();
                return;
            }
            // Reserve one metadata slot beyond the request limit. A gap owns
            // no strings, but participates in the flush barrier and home lock.
            if active && !q.gap_admitted {
                let home = q.home.clone();
                q.lines.push_back((UsageLine::Gap, home));
                q.gap_admitted = true;
                q.enqueued_seq = q.enqueued_seq.saturating_add(1);
                self.shared.work_cv.notify_one();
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
    release_pending: AtomicBool,
    drain_notify: Notify,
    next_request_seq: AtomicU64,
    logs: Mutex<LogStore>,
    usage_writer: Arc<UsageLogWriter>,
    started_at: Instant,
    /// Generated at construction, published by `publish_attestation_secret` after bind.
    attestation_pending: Mutex<Option<String>>,
    attestation_secret: OnceLock<String>,
    combo_cooldowns: ComboCooldowns,
    proxy_declaration: ProxyDeclaration,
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
        // Without a stored secret /healthz omits the proof, as TS does for an invalid secret.
        let attestation_pending = match crate::attestation::create_secret() {
            Ok(secret) => Some(secret),
            Err(err) => {
                diagnostics::emit(format!("attestation secret unavailable: {err}"));
                None
            }
        };
        let proxy_declaration =
            ProxyDeclaration::from_config(config.dashboard_trusted_proxy.as_ref());
        let usage_writer = Arc::new(UsageLogWriter::spawn(home_dir.clone()));
        Arc::new(Self {
            config,
            home_dir,
            admin_token,
            bound_port: AtomicUsize::new(port as usize),
            sse_idle_timeout_ms: AtomicU64::new(resolve_sse_idle_timeout_ms()),
            turn_state: AtomicUsize::new(0),
            release_pending: AtomicBool::new(false),
            drain_notify: Notify::new(),
            next_request_seq: AtomicU64::new(1),
            logs: Mutex::new(LogStore::default()),
            usage_writer,
            started_at: Instant::now(),
            attestation_pending: Mutex::new(attestation_pending),
            attestation_secret: OnceLock::new(),
            combo_cooldowns: ComboCooldowns::default(),
            proxy_declaration,
        })
    }

    pub fn uptime_secs(&self) -> f64 {
        self.started_at.elapsed().as_secs_f64()
    }

    pub fn attestation_secret(&self) -> Option<&str> {
        self.attestation_secret.get().map(String::as_str)
    }

    /// Take exclusive ownership of the home directory for as long as this host serves.
    /// A second host on the same home, on any port, is refused before it binds or
    /// publishes anything, so it cannot replace a running host's attestation secret.
    /// Before switching from direct recording, stop producers, confirm a bounded
    /// flush and check write failures. A fresh state only recovers persisted rows.
    pub fn acquire_home_lock(&self) -> std::io::Result<()> {
        fs::create_dir_all(&self.home_dir)?;
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.home_dir.join(HOME_LOCK_FILE))?;
        match file.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => {
                return Err(std::io::Error::other(
                    "another ocx-host is already serving this home directory",
                ));
            }
            Err(fs::TryLockError::Error(err)) => return Err(err),
        }
        // A predecessor can still be appending when this state is constructed.
        // Reload only after ownership transfers, and before accepting requests.
        // On failure the local file drops, leaving the home free for a retry.
        let usage_path = self.home_dir.join("usage.jsonl");
        let (mut logs, skipped) = match LogStore::load_jsonl(&usage_path, unix_now_ms()) {
            Ok(history) => history,
            // A directory in place of the ledger has no rows to recover.
            // Keep the existing degraded-service behavior on this path.
            Err(_) if usage_path.is_dir() => (LogStore::default(), 1),
            Err(error) => {
                return Err(std::io::Error::new(
                    error.kind(),
                    format!("cannot restore usage.jsonl, check read access and file locks before restarting: {error}"),
                ));
            }
        };
        if skipped > 0 {
            logs.persistence_warning = true;
            diagnostics::emit(format!(
                "usage.jsonl reload skipped {skipped} unreadable lines"
            ));
        }
        // Check under the same mutex used by record_request, including writes
        // that raced replay. Never overwrite or double count local history.
        let mut current = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        if current.has_local_records {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "requests already recorded; use a fresh HostState to start serving",
            ));
        }
        *current = logs;
        self.usage_writer.set_home(Some(file));
        Ok(())
    }

    /// Do not wait past the shutdown deadline. The last admitted turn can
    /// still enqueue its settlement, then queued rows keep the lock through I/O.
    pub fn release_home_lock(&self) {
        if self.is_draining() {
            self.release_pending.store(true, Ordering::SeqCst);
            self.release_if_drained();
        } else {
            self.usage_writer.set_home(None);
        }
    }

    fn release_if_drained(&self) {
        // Pair the release request with the last guard's decrement in one
        // total order. Whichever arrives second retires the writer exactly once.
        if self.turn_state.load(Ordering::SeqCst) == DRAINING_BIT
            && self.release_pending.swap(false, Ordering::SeqCst)
        {
            self.usage_writer.set_home(None);
        }
    }

    /// Write the attestation secret for local verifiers once this process owns its
    /// listener, then start signing `/healthz` proofs with it. Until then, and if the
    /// write fails, no proof is served, so a verifier never sees a proof it cannot check.
    pub fn publish_attestation_secret(&self) {
        let pending = self
            .attestation_pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(secret) = pending else {
            return;
        };
        match crate::attestation::store_secret(&self.home_dir, &secret) {
            Ok(()) => {
                let _ = self.attestation_secret.set(secret);
            }
            Err(err) => {
                diagnostics::emit(format!("attestation secret unavailable: {err}"));
            }
        }
    }

    pub fn combo_cooldowns(&self) -> &ComboCooldowns {
        &self.combo_cooldowns
    }

    pub fn proxy_declaration(&self) -> &ProxyDeclaration {
        &self.proxy_declaration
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

    pub fn usage_persistence_warning(&self) -> bool {
        self.usage_write_failures() != 0
            || self
                .logs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .persistence_warning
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
            store.has_local_records = true;
            let bytes = json_line.as_ref().map_or(usize::MAX, String::len);
            store.record(entry, unix_now_ms(), bytes, MAX_RETAINED_LOG_BYTES);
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

    /// Usage for `range` and the window start in Unix ms (`None` for `all`).
    pub fn summarize_usage_range(&self, range: UsageRange) -> (UsageSummary, Option<i64>) {
        let store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        store.summary_for(range, unix_now_ms())
    }
}

pub struct ActiveTurnGuard {
    state: Arc<HostState>,
}

impl Drop for ActiveTurnGuard {
    fn drop(&mut self) {
        let prev = self.state.turn_state.fetch_sub(1, Ordering::SeqCst);
        if (prev & !DRAINING_BIT) == 1 {
            if prev & DRAINING_BIT != 0 {
                self.state.release_if_drained();
            }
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
            spend: None,
        }
    }

    #[test]
    fn byte_eviction_retains_newest_rows_and_all_usage_totals() {
        let mut store = LogStore::default();
        for (id, bytes) in [("a", 3), ("b", 4), ("c", 7), ("d", 3), ("oversize", 11)] {
            store.record(row(id), unix_now_ms(), bytes, 10);
        }
        assert_eq!(store.retained_bytes, 10);
        assert_eq!(store.entries.len(), 2);
        assert_eq!(store.entries[0].0.request_id, "c");
        assert_eq!(store.entries[1].0.request_id, "d");
        assert_eq!(store.total_count, 5);
        assert_eq!(store.summary.total_tokens, 15);
    }

    #[test]
    fn reloaded_rows_obey_the_same_byte_budget_and_keep_all_usage() {
        let path = std::env::temp_dir().join(format!(
            "reload-{}-{}.jsonl",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut file = fs::File::create_new(&path).unwrap();
        let mut last_len = 0;
        let case: serde_json::Value =
            serde_json::from_str(include_str!("../tests/usage-retention-case.json")).unwrap();
        let ids = case["ids"].as_array().unwrap();
        for value in case["ledger"].as_array().unwrap() {
            let line = serde_json::to_string(value).unwrap();
            writeln!(file, "{line}").unwrap();
            if line == crate::usage_store::PERSISTENCE_GAP {
                continue;
            }
            let entry: RequestLogEntry = serde_json::from_value(value.clone()).unwrap();
            let usage = entry.usage.as_ref().unwrap();
            assert_eq!(usage.input_tokens, case["inputTokens"]);
            assert_eq!(usage.output_tokens, case["outputTokens"]);
            last_len = serde_json::to_string(&entry).unwrap().len();
        }
        drop(file);
        let (store, skipped) =
            LogStore::load_jsonl_with_limit(&path, unix_now_ms(), last_len).unwrap();
        fs::remove_file(path).unwrap();
        assert_eq!(skipped, 0);
        assert!(store.persistence_warning);
        assert_eq!(store.retained_bytes, last_len);
        let retained: Vec<_> = store
            .entries
            .iter()
            .map(|(row, _)| &row.request_id)
            .collect();
        assert_eq!(
            serde_json::json!(retained),
            case["rustRetainedAtLastRowBudget"]
        );
        assert_eq!(store.total_count, ids.len() as u64);
        assert_eq!(store.summary.total_tokens, case["totalTokens"]);
    }

    #[test]
    fn retiring_a_writer_keeps_ownership_until_the_last_admitted_write() {
        let path = std::env::temp_dir().join(format!("usage-drain-{}.lock", std::process::id()));
        let file = fs::File::create_new(&path).unwrap();
        file.try_lock().unwrap();
        let next = fs::File::options().write(true).open(&path).unwrap();
        let (started, ready) = std::sync::mpsc::channel();
        let (advance, resume) = std::sync::mpsc::channel();
        let writer = UsageLogWriter::spawn_with_sink(move |id, _| {
            started.send(id.to_owned()).unwrap();
            resume.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(())
        });
        writer.set_home(Some(file));
        writer.enqueue_line("first".into(), "{}".into());
        writer.enqueue_line("last".into(), "{}".into());
        let timeout = Duration::from_secs(2);
        assert_eq!(ready.recv_timeout(timeout).unwrap(), "first");
        assert!(!writer.flush_bounded(Duration::ZERO));
        writer.set_home(None);
        writer.enqueue_line("late".into(), "{}".into());
        assert_eq!(writer.failures(), 2); // flush timeout and late admission
        assert!(matches!(next.try_lock(), Err(fs::TryLockError::WouldBlock)));
        advance.send(()).unwrap();
        assert_eq!(ready.recv_timeout(timeout).unwrap(), "last");
        assert!(matches!(next.try_lock(), Err(fs::TryLockError::WouldBlock)));
        advance.send(()).unwrap();
        assert!(writer.flush_bounded(timeout));
        next.try_lock().unwrap();
        drop(next);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn disk_warning_covers_a_refused_row_before_the_file_is_full() {
        let boundary = MAX_USAGE_FILE_BYTES - MAX_PENDING_LOG_BYTES as u64;
        assert!(!usage_near_limit(boundary - 1));
        assert!(usage_near_limit(boundary));
        assert!(usage_near_limit(MAX_USAGE_FILE_BYTES));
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
        let open = || crate::usage_store::open_usage_log(&path).unwrap();
        fs::File::create_new(&path).unwrap();
        append_usage_line(&mut open(), "{}", 6).unwrap();
        append_usage_line(&mut open(), "{}", 6).unwrap();
        assert!(append_usage_line(&mut open(), "{}", 6).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n{}\n");
        // Simulate a short write, followed by a complete row missing its newline.
        open().write_all(b"{").unwrap();
        assert!(append_usage_line(&mut open(), "{}", 10).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{}\n{}\n{\n");
        append_usage_line(&mut open(), "{}", 11).unwrap();
        open().write_all(b"{}").unwrap();
        append_usage_line(&mut open(), "{}", 17).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "{}\n{}\n{\n{}\n{}\n{}\n"
        );
        fs::remove_file(path).unwrap();
    }
}
