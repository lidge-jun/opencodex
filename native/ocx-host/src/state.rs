use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::combo_cooldown::ComboCooldowns;
use crate::config::HostConfig;
use crate::diagnostics;
use crate::drain::ConnectionTracker;
use crate::errors::HostError;
use crate::identity::{RuntimePortRecord, remove_runtime_port_if_owned, write_runtime_port};
use crate::lease::WriterLease;
use crate::lifecycle::{LifecyclePhase, LifecycleState};
use crate::peer_scope::ProxyDeclaration;
use crate::secret::{
    REDACTED, SecretString, register_redacted_secret, register_url_userinfo_secret,
};
use crate::usage_store::{LoadedHistory, LogStore, UsageLoadStats, UsageRange};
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
/// P1-H2: MSB bit in `turn_state` atomically marks draining alongside active turn count.
const DRAINING_BIT: usize = 1usize << (usize::BITS - 1);

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl<'de> Deserialize<'de> for UsageTotals {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RawUsageTotals {
            #[serde(default)]
            input_tokens: u64,
            #[serde(default)]
            output_tokens: u64,
            #[serde(default)]
            total_tokens: Option<u64>,
            #[serde(flatten)]
            extra: BTreeMap<String, Value>,
        }

        let raw = RawUsageTotals::deserialize(deserializer)?;
        let base = raw.input_tokens.saturating_add(raw.output_tokens);
        let total_tokens = raw.total_tokens.map_or(base, |explicit| explicit.max(base));
        Ok(Self {
            input_tokens: raw.input_tokens,
            output_tokens: raw.output_tokens,
            total_tokens,
            extra: raw.extra,
        })
    }
}

impl UsageTotals {
    pub fn from_counts(input: u64, output: u64, total: Option<u64>) -> Self {
        let base = input.saturating_add(output);
        let total_tokens = total.map_or(base, |explicit| explicit.max(base));
        Self {
            input_tokens: input,
            output_tokens: output,
            total_tokens,
            extra: BTreeMap::new(),
        }
    }

    pub fn effective_total_tokens(&self, stored_total: Option<u64>) -> u64 {
        let base = self.input_tokens.saturating_add(self.output_tokens);
        let explicit = self.total_tokens.max(stored_total.unwrap_or(0));
        explicit.max(base)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptLog {
    pub ordinal: usize,
    pub provider: String,
    pub model: String,
    pub adapter: String,
    pub status: u16,
    pub duration_ms: u64,
    pub send_count: u32,
    #[serde(default)]
    pub recovery_kinds: Vec<String>,
    pub usage_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub stream_aborted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing, default)]
    pub settled: bool,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpendSummary {
    pub sends: u64,
    pub settled: u64,
    pub unresolved: u64,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
}

impl SpendSummary {
    pub fn new(sends: u64, settled: u64, unresolved: u64) -> Self {
        Self {
            sends,
            settled,
            unresolved,
            extra: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestLogEntry {
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logical_request_id: Option<String>,
    #[serde(deserialize_with = "crate::usage_store::deserialize_timestamp_ms")]
    pub timestamp: i64,
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_model: Option<String>,
    pub status: u16,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_source: Option<String>,
    pub usage_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTotals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default)]
    pub attempts: Vec<AttemptLog>,
    /// Absent (`null` to readers) for a turn that never reached an attempt, such as a
    /// combo refused while every target cools, as TypeScript records it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spend: Option<SpendSummary>,
    #[serde(flatten, default, skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, Value>,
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
struct UsageWriterQueue {
    lines: VecDeque<(String, String)>,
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
/// and Drop cleanup all enforce strict wall-clock deadlines so a stalled or
/// full filesystem can never hang `/api/logs`, `/api/usage`, active proxy turns,
/// or server shutdown.
pub struct UsageLogWriter {
    shared: Arc<UsageWriterShared>,
    worker: Mutex<Option<JoinHandle<()>>>,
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
            let mut file = match crate::usage_store::open_usage_log(&path) {
                Ok(file) => file,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    dir_created = false;
                    fs::create_dir_all(&home_dir).map_err(|dir_err| {
                        format!(
                            "failed to recreate usage.jsonl dir for request_id={request_id}: {dir_err}"
                        )
                    })?;
                    dir_created = true;
                    crate::usage_store::open_usage_log(&path).map_err(|retry_err| {
                        format!(
                            "failed to open usage.jsonl for request_id={request_id}: {retry_err}"
                        )
                    })?
                }
                Err(err) => {
                    return Err(format!(
                        "failed to open usage.jsonl for request_id={request_id}: {err}"
                    ));
                }
            };
            // Frame an unterminated tail before every append, through the handle that
            // appends: a partial earlier write or a replaced file can leave one at any
            // time. If framing fails nothing is appended.
            crate::usage_store::terminate_unterminated_tail(&mut file).map_err(|err| {
                format!("failed to frame usage.jsonl tail for request_id={request_id}: {err}")
            })?;
            writeln!(file, "{line}").map_err(|err| {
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
                    if let Err(msg) = sink(&item.0, &item.1) {
                        worker_shared.write_failures.fetch_add(1, Ordering::Relaxed);
                        diagnostics::emit(msg);
                    }
                    let mut q = worker_shared
                        .queue
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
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
        {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            if !(q.shutdown || q.worker_exited || q.lines.len() >= USAGE_WRITER_QUEUE_CAP) {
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
    /// Seal the queue (rejecting any subsequent enqueues), optionally discard
    /// unstarted queued lines, and wait boundedly for the writer thread to finish
    /// any in-flight write and exit before `WriterLease` is released.
    pub fn close_bounded(&self, timeout: Duration, discard_queued: bool) -> bool {
        let deadline = Instant::now() + timeout;
        let mut timed_out_unconfirmed = 0u64;
        let exited = {
            let mut q = self.shared.queue.lock().unwrap_or_else(|e| e.into_inner());
            q.shutdown = true;
            if discard_queued {
                q.lines.clear();
            }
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
        if !exited {
            if !discard_queued {
                self.shared.write_failures.fetch_add(1, Ordering::Relaxed);
            }
            diagnostics::emit(format!(
                "usage.jsonl shutdown timed out with {timed_out_unconfirmed} unconfirmed entries"
            ));
        }
        if exited && let Some(handle) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take()
        {
            let _ = handle.join();
        }
        exited
    }
}

impl Drop for UsageLogWriter {
    fn drop(&mut self) {
        let _ = self.close_bounded(USAGE_DROP_TIMEOUT, false);
    }
}

pub struct HostState {
    pub upstream: crate::upstream_http::UpstreamClient,
    pub config: HostConfig,
    pub(crate) request_bytes: Semaphore,
    pub home_dir: PathBuf,
    pub admin_token: SecretString,
    pub bound_port: AtomicUsize,
    bound_hostname: Mutex<String>,
    sse_idle_timeout_ms: AtomicU64,
    turn_state: AtomicUsize,
    lifecycle: LifecycleState,
    drain_notify: Notify,
    conn_cancel: CancellationToken,
    connections: Arc<ConnectionTracker>,
    next_request_seq: AtomicU64,
    logs: Mutex<LogStore>,
    usage_writer: Arc<UsageLogWriter>,
    started_at: Instant,
    /// Non-cloneable cross-engine writer lease (`home-lease.sqlite` + `spend-ledger-owner.sqlite`).
    writer_lease: Mutex<Option<WriterLease>>,
    /// Generated at construction, published into `runtime-port.json` after bind.
    attestation_pending: Mutex<Option<SecretString>>,
    attestation_secret: OnceLock<SecretString>,
    combo_cooldowns: ComboCooldowns,
    combo_write_fence: Option<String>,
    proxy_declaration: ProxyDeclaration,
}

impl fmt::Debug for HostState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HostState")
            .field("config", &self.config)
            .field("home_dir", &self.home_dir)
            .field("admin_token", &self.admin_token)
            .field("bound_port", &self.port())
            .field("lifecycle_phase", &self.lifecycle_phase())
            .field("active_turns", &self.active_turn_count())
            .field("draining", &self.is_draining())
            .field("attestation_secret", &REDACTED)
            .field("proxy_declaration", &self.proxy_declaration)
            .finish()
    }
}

/// Report a `usage.jsonl` read's skipped lines and I/O error, and hand back its store.
fn report_history_load(loaded: LoadedHistory) -> LogStore {
    if loaded.skipped > 0 {
        diagnostics::emit(format!(
            "usage.jsonl reload skipped {} unreadable lines",
            loaded.skipped
        ));
    }
    if let Some(err) = &loaded.read_error {
        diagnostics::emit(format!("usage.jsonl could not be read: {err}"));
    }
    loaded.store
}

fn resolve_sse_idle_timeout_ms() -> u64 {
    crate::config::sse_idle_timeout_from_env()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .unwrap_or(DEFAULT_SSE_IDLE_TIMEOUT.as_millis() as u64)
}

fn register_host_secrets(
    config: &HostConfig,
    admin_token: &SecretString,
    attestation_pending: Option<&SecretString>,
) {
    register_redacted_secret(admin_token);
    if let Some(att) = attestation_pending {
        register_redacted_secret(att);
    }
    for provider in config.providers.values() {
        if let Some(key) = &provider.api_key {
            register_redacted_secret(key);
        }
        register_url_userinfo_secret(&provider.base_url);
    }
    if let Some(proxy) = &config.dashboard_trusted_proxy
        && let Some(origin) = proxy.get("origin").and_then(Value::as_str)
    {
        register_url_userinfo_secret(origin);
    }
}

impl HostState {
    pub fn new(
        config: HostConfig,
        home_dir: PathBuf,
        admin_token: impl Into<SecretString>,
        port: u16,
    ) -> Arc<Self> {
        let usage_writer = Arc::new(UsageLogWriter::spawn(home_dir.clone()));
        Self::new_with_usage_writer(config, home_dir, admin_token, port, usage_writer)
    }

    pub fn new_with_usage_writer(
        config: HostConfig,
        home_dir: PathBuf,
        admin_token: impl Into<SecretString>,
        port: u16,
        usage_writer: Arc<UsageLogWriter>,
    ) -> Arc<Self> {
        let admin_token = admin_token.into();
        // Read history before the writer can append to the same file.
        let usage_path = home_dir.join("usage.jsonl");
        let logs = report_history_load(LogStore::load_jsonl(&usage_path, unix_now_ms()));
        let attestation_pending = match crate::attestation::create_secret() {
            Ok(secret) => Some(SecretString::new(secret)),
            Err(err) => {
                diagnostics::emit(format!("attestation secret unavailable: {err}"));
                None
            }
        };
        register_host_secrets(&config, &admin_token, attestation_pending.as_ref());
        let combo_write_fence = match crate::security::generate_uuid_v4() {
            Ok(fence) => Some(fence),
            Err(err) => {
                diagnostics::emit(format!("combo write fence unavailable: {err}"));
                None
            }
        };
        let proxy_declaration =
            ProxyDeclaration::from_config(config.dashboard_trusted_proxy.as_ref());
        let initial_hostname = config.hostname.clone();
        Arc::new(Self {
            upstream: crate::upstream_http::UpstreamClient::default(),
            config,
            home_dir,
            admin_token,
            bound_port: AtomicUsize::new(port as usize),
            bound_hostname: Mutex::new(initial_hostname),
            request_bytes: Semaphore::new(crate::config::request_body_budget()),
            sse_idle_timeout_ms: AtomicU64::new(resolve_sse_idle_timeout_ms()),
            turn_state: AtomicUsize::new(0),
            lifecycle: LifecycleState::new(),
            drain_notify: Notify::new(),
            conn_cancel: CancellationToken::new(),
            connections: Arc::new(ConnectionTracker::default()),
            next_request_seq: AtomicU64::new(1),
            logs: Mutex::new(logs),
            usage_writer,
            started_at: Instant::now(),
            writer_lease: Mutex::new(None),
            attestation_pending: Mutex::new(attestation_pending),
            attestation_secret: OnceLock::new(),
            combo_cooldowns: ComboCooldowns::default(),
            combo_write_fence,
            proxy_declaration,
        })
    }

    pub fn uptime_secs(&self) -> f64 {
        self.started_at.elapsed().as_secs_f64()
    }

    pub fn attestation_secret(&self) -> Option<&str> {
        self.attestation_secret
            .get()
            .map(SecretString::expose_secret)
    }

    /// The `writeFence` of `GET /api/combos`. A restarted host has a new one, like the
    /// TypeScript proxy (`src/server/management/combo-write-fence.ts`).
    pub fn combo_write_fence(&self) -> Option<&str> {
        self.combo_write_fence.as_deref()
    }

    /// Acquire the cross-engine `WriterLease` (`home-lease.sqlite` then `spend-ledger-owner.sqlite`)
    /// and reload `usage.jsonl` under exclusive ownership.
    pub fn acquire_home_lock(&self) -> Result<(), HostError> {
        let lease = WriterLease::acquire(&self.home_dir)?;
        self.attach_writer_lease(lease);
        Ok(())
    }

    /// Install a `WriterLease` already acquired before token/state initialization
    /// (so a losing startup exits before creating or repairing `admin-api-token`).
    pub fn attach_writer_lease(&self, lease: WriterLease) {
        *self.writer_lease.lock().unwrap_or_else(|e| e.into_inner()) = Some(lease);
        let _ = self.lifecycle.transition(LifecyclePhase::LeaseHeld);
        self.reload_usage_history_owned();
    }

    pub fn has_writer_lease(&self) -> bool {
        self.writer_lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub fn lifecycle_phase(&self) -> LifecyclePhase {
        self.lifecycle.phase()
    }

    pub fn advance_lifecycle(
        &self,
        next: LifecyclePhase,
    ) -> Result<LifecyclePhase, LifecyclePhase> {
        self.lifecycle.transition(next)
    }

    pub fn is_ready(&self) -> bool {
        self.lifecycle.is_ready() && !self.is_draining()
    }

    pub fn mark_ready(&self) -> Result<LifecyclePhase, LifecyclePhase> {
        self.lifecycle.transition(LifecyclePhase::Ready)
    }

    pub fn mark_stopped(&self) {
        if self.lifecycle.phase() == LifecyclePhase::Ready {
            let _ = self.lifecycle.transition(LifecyclePhase::Draining);
        }
        if self.lifecycle.phase() == LifecyclePhase::Draining {
            let _ = self.lifecycle.transition(LifecyclePhase::Flushing);
        }
        let _ = self.lifecycle.transition(LifecyclePhase::Stopped);
    }

    pub fn writer_epoch(&self) -> Option<i64> {
        self.writer_lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(WriterLease::writer_epoch)
    }

    pub fn lease_home_id(&self) -> Option<String> {
        self.writer_lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|l| l.home_id().to_owned())
    }

    /// Re-read `usage.jsonl` now that this host owns the home. The load in `new` can
    /// predate a departing host's last appends (it may still hold the lock and flush its
    /// final requests), so the serving snapshot is taken only after ownership. This
    /// host's own pending lines are flushed first so the reload includes them. The
    /// in-memory store is kept instead when any line this writer was given is not on
    /// disk (unconfirmed flush, or a dropped or failed write at any point, which the
    /// writer counts), or when the file cannot be read back.
    pub(crate) fn reload_usage_history_owned(&self) {
        if !self
            .usage_writer
            .flush_bounded(USAGE_SHUTDOWN_FLUSH_TIMEOUT)
        {
            diagnostics::emit(
                "usage.jsonl reload after home lock skipped: pending lines unconfirmed".to_owned(),
            );
            return;
        }
        let lost = self.usage_writer.failures();
        if lost > 0 {
            diagnostics::emit(format!(
                "usage.jsonl reload after home lock skipped: {lost} lines were not written"
            ));
            return;
        }
        let loaded = LogStore::load_jsonl(&self.home_dir.join("usage.jsonl"), unix_now_ms());
        if loaded.read_error.is_some() {
            report_history_load(loaded);
            diagnostics::emit(
                "usage.jsonl reload after home lock skipped: history unreadable".to_owned(),
            );
            return;
        }
        *self.logs.lock().unwrap_or_else(|e| e.into_inner()) = report_history_load(loaded);
    }

    /// Release the `WriterLease` once this host stops serving.
    pub fn release_home_lock(&self) {
        let held = self
            .writer_lease
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(lease) = held {
            lease.release();
        }
    }

    pub fn set_bound_hostname(&self, hostname: String) {
        *self
            .bound_hostname
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = hostname;
    }

    pub fn bound_hostname(&self) -> String {
        self.bound_hostname
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Write `runtime-port.json` (carrying `attestationSecret` and `RuntimeIdentity`)
    /// for local verifiers once this process holds the lease and owns its listener,
    /// then start signing `/healthz` proofs with it.
    pub fn publish_attestation_secret(&self) {
        let pending = self
            .attestation_pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(secret) = pending else {
            return;
        };
        let record = RuntimePortRecord::for_current_process(
            self.port(),
            &self.bound_hostname(),
            secret.expose_secret().to_owned(),
        );
        match write_runtime_port(&self.home_dir, &record) {
            Ok(()) => {
                let _ = self.attestation_secret.set(secret);
            }
            Err(err) => {
                diagnostics::emit(format!("runtime-port.json publish failed: {err}"));
            }
        }
    }

    /// Remove `runtime-port.json` if it still belongs to this process and secret.
    pub fn remove_runtime_port(&self) {
        if let Some(secret) = self.attestation_secret() {
            remove_runtime_port_if_owned(&self.home_dir, std::process::id(), secret);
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

    pub fn usage_load_stats(&self) -> UsageLoadStats {
        self.logs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .load_stats
    }

    pub fn usage_skipped_lines(&self) -> u64 {
        self.usage_load_stats().skipped_lines
    }

    pub fn usage_malformed_lines(&self) -> u64 {
        self.usage_load_stats().malformed_lines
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
        let _ = self.lifecycle.transition(LifecyclePhase::Draining);
        let prev = self.turn_state.fetch_or(DRAINING_BIT, Ordering::AcqRel);
        self.upstream.shutdown();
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
            tokio::pin!(notified);
            notified.as_mut().enable();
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
    pub fn record_request(&self, mut entry: RequestLogEntry) {
        if let Some(usage) = entry
            .attempts
            .iter()
            .filter_map(|a| a.usage.clone())
            .reduce(|a, b| UsageTotals {
                input_tokens: a.input_tokens.saturating_add(b.input_tokens),
                output_tokens: a.output_tokens.saturating_add(b.output_tokens),
                total_tokens: a.total_tokens.saturating_add(b.total_tokens),
                extra: BTreeMap::new(),
            })
        {
            entry.total_tokens = Some(usage.total_tokens);
            entry.usage = Some(usage);
            let complete = entry
                .attempts
                .iter()
                .all(|a| a.send_count == 0 || a.usage.is_some());
            entry.usage_status = if complete { "reported" } else { "unreported" }.to_owned();
        }
        let req_id = entry.request_id.clone();
        let json_line = serde_json::to_string(&entry);
        {
            let mut store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
            store.record(entry, unix_now_ms());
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

    pub fn conn_cancel(&self) -> &CancellationToken {
        &self.conn_cancel
    }

    pub fn connections(&self) -> &Arc<ConnectionTracker> {
        &self.connections
    }

    pub async fn flush_usage_log_bounded(&self, timeout: Duration) -> bool {
        let writer = Arc::clone(&self.usage_writer);
        tokio::task::spawn_blocking(move || writer.flush_bounded(timeout))
            .await
            .unwrap_or(false)
    }

    pub async fn close_usage_log_bounded(&self, timeout: Duration, discard_queued: bool) -> bool {
        let writer = Arc::clone(&self.usage_writer);
        tokio::task::spawn_blocking(move || writer.close_bounded(timeout, discard_queued))
            .await
            .unwrap_or(false)
    }

    pub fn close_usage_log_sync(&self, timeout: Duration, discard_queued: bool) -> bool {
        self.usage_writer.close_bounded(timeout, discard_queued)
    }

    pub async fn flush_usage_log_async(&self) {
        let _ = self
            .flush_usage_log_bounded(USAGE_SHUTDOWN_FLUSH_TIMEOUT)
            .await;
    }

    pub fn snapshot_logs(&self) -> (u64, Vec<RequestLogEntry>) {
        let store = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        (store.total_count, store.entries.iter().cloned().collect())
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
    SpendSummary::new(sends, settled, unresolved)
}
