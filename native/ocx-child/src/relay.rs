use crate::build_identity::RunningIdentity;
use crate::journal::validate_existing_journal_paths;
use crate::parity::LinkChildParityReport;
#[cfg(test)]
use crate::platform::random_hex;
use crate::platform::{FileLock, SecretBytes, format_iso8601_utc, now_epoch_ms};
use crate::state::{ChildPaths, StateReadOutcome, read_child_state, read_verified_link_key};
use std::io::{BufRead, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

mod capabilities;
mod ingress;
pub(crate) mod persistent;
mod response_cancel;
mod upstream;

pub(crate) use ingress::write_required_refusal;
use ingress::{ConnectionMode, handle_client_connection};
use upstream::post_parity_with;
pub use upstream::{
    AuthenticatedUpstream, fetch_home_authenticated, open_authenticated_upstream,
    post_child_parity_report,
};
pub(crate) use upstream::{open_link_ws_upstream, token_request_head};

const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
/// Whole-request bound for one-shot Home calls made by lifecycle commands.
const FETCH_DEADLINE: Duration = Duration::from_secs(60);
/// Whole-request bound for a parity report; per-read timeouts alone never end a trickle.
const PARITY_DEADLINE: Duration = Duration::from_secs(10);
const FETCH_READ_TIMEOUT: Duration = Duration::from_secs(15);
/// Per-read and per-write timeout for a control connection handled while every worker is busy.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(1);
/// Deadline for every request head a control connection reads, so a sender that trickles
/// bytes inside `CONTROL_TIMEOUT` still releases its control slot.
const CONTROL_DEADLINE: Duration = Duration::from_secs(2);
/// Connect bound for a request that shutdown can cancel: a socket can be registered for
/// cancellation only once connected, so this bounds how long shutdown can wait on a connect.
const CANCELLABLE_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const HEADER_AND_SSE_TIMEOUT: Duration = Duration::from_secs(300);
/// Wait for the answer of a Home that stopped reading the request body.
const EARLY_ANSWER_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CONCURRENT_WORKERS: usize = 32;
const MAX_CONTROL_CONNECTIONS: usize = 256;
const PEER_FEATURES: &str = "relay-auth/2,link-management-relay,link-peer-report/1";

#[derive(Debug)]
pub enum UpstreamError {
    HomeUnreachable(String),
    RelayAuthFailed(String),
    UnsupportedRequired,
    ResponseHeadersTooLarge,
    ResponseBodyTooLarge,
    BadUpstreamResponse(String),
}

pub struct RelayCredentials {
    pub api_key_id: String,
    pub link_id: String,
    pub token_fingerprint: String,
    pub raw_token: SecretBytes,
}

impl RelayCredentials {
    pub(crate) fn requirement_refused(&self) -> bool {
        capabilities::refused(&self.link_id, &self.api_key_id)
    }
}

/// Upstream socket reader that enforces an optional whole-request deadline: each read is
/// bounded by the time left, so a peer trickling bytes cannot extend the request.
pub struct DeadlineStream {
    stream: TcpStream,
    deadline: Option<Instant>,
    per_read: Duration,
}

impl DeadlineStream {
    pub(crate) fn new(stream: TcpStream, deadline: Option<Instant>, per_read: Duration) -> Self {
        Self {
            stream,
            deadline,
            per_read,
        }
    }

    pub fn get_ref(&self) -> &TcpStream {
        &self.stream
    }
}

impl Read for DeadlineStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if let Some(deadline) = self.deadline {
            let now = Instant::now();
            if now >= deadline {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "request deadline exceeded",
                ));
            }
            let wait = (deadline - now)
                .min(self.per_read)
                .max(Duration::from_millis(1));
            self.stream.set_read_timeout(Some(wait))?;
        }
        self.stream.read(buf)
    }
}

/// Holds the socket of an in-flight request so another thread can abort it. Registration
/// and cancellation share one mutex, so a request either sees the cancellation before it
/// registers or is registered when cancellation shuts its socket down.
#[derive(Default)]
pub struct CancelSlot {
    inner: Mutex<(bool, Option<TcpStream>)>,
}

impl CancelSlot {
    fn register(&self, stream: &TcpStream) -> Result<(), UpstreamError> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.0 {
            return Err(UpstreamError::HomeUnreachable(
                "request cancelled by shutdown".to_owned(),
            ));
        }
        guard.1 =
            Some(stream.try_clone().map_err(|e| {
                UpstreamError::HomeUnreachable(format!("socket clone failed: {e}"))
            })?);
        Ok(())
    }

    fn is_cancelled(&self) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).0
    }

    fn clear(&self) {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).1 = None;
    }

    /// Abort the registered request, if any, and refuse every later registration.
    pub fn cancel(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.0 = true;
        if let Some(stream) = guard.1.take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

/// Bounds for one upstream request.
#[derive(Clone, Copy, Default)]
pub struct RequestLimits<'a> {
    pub deadline: Option<Instant>,
    pub cancel: Option<&'a CancelSlot>,
}

impl RequestLimits<'_> {
    fn remaining(&self, cap: Duration) -> Result<Duration, UpstreamError> {
        if self.cancel.is_some_and(CancelSlot::is_cancelled) {
            return Err(UpstreamError::HomeUnreachable(
                "request cancelled by shutdown".to_owned(),
            ));
        }
        match self.deadline {
            None => Ok(cap),
            Some(deadline) => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    Err(UpstreamError::HomeUnreachable(
                        "request deadline exceeded".to_owned(),
                    ))
                } else {
                    Ok(left.min(cap))
                }
            }
        }
    }
}

/// A writer whose next write call can be given its own timeout.
pub(crate) trait TimedWrite: Write {
    fn set_write_timeout_left(&mut self, left: Duration) -> std::io::Result<()>;
}

impl TimedWrite for TcpStream {
    fn set_write_timeout_left(&mut self, left: Duration) -> std::io::Result<()> {
        self.set_write_timeout(Some(left))
    }
}

/// Write all of `buf` before `deadline`: every write call gets only the time left (at most `cap`), so
/// a peer draining a little at a time cannot stretch the whole write past the deadline.
pub(crate) fn write_all_before<W: TimedWrite>(
    w: &mut W,
    mut buf: &[u8],
    deadline: Instant,
    cap: Duration,
    now: &dyn Fn() -> Instant,
) -> std::io::Result<()> {
    while !buf.is_empty() {
        let left = deadline.saturating_duration_since(now()).min(cap);
        if left.is_zero() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "write deadline exceeded",
            ));
        }
        w.set_write_timeout_left(left)?;
        match w.write(buf) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => buf = &buf[n..],
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    w.flush()
}

struct SharedServerState {
    paths: ChildPaths,
    listen_port: u16,
    started_instant: Instant,
    started_at_ms: u64,
    started_at_iso: String,
    stop_flag: AtomicBool,
    stop_cv: (Mutex<bool>, Condvar),
    last_generation: Mutex<Option<String>>,
    /// False until the lifecycle parent commits this generation; only `/healthz` is
    /// answered before that.
    committed: Arc<AtomicBool>,
    /// In-flight parity request, aborted by shutdown so the parity thread ends promptly.
    parity_cancel: CancelSlot,
    /// The image this relay runs, captured before it served anything.
    identity: RunningIdentity,
    /// Relayed data-plane requests and link sockets currently in flight.
    relay_in_flight: AtomicUsize,
    /// Set while an idle-only shutdown decides; no relayed request is admitted meanwhile.
    draining: AtomicBool,
}

/// One admitted relayed request; returns its count however the handler ends.
struct RelayTurn<'a>(&'a AtomicUsize);

impl Drop for RelayTurn<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl SharedServerState {
    /// Admit one relayed request unless an idle-only shutdown is deciding or has decided.
    /// With `try_begin_idle_drain` this is a store-then-load pair on both sides (SeqCst), so a
    /// shutdown that saw zero in flight is never followed by an admitted request.
    fn admit_relay(&self) -> Option<RelayTurn<'_>> {
        if self.draining.load(Ordering::SeqCst) {
            return None;
        }
        self.relay_in_flight.fetch_add(1, Ordering::SeqCst);
        if self.draining.load(Ordering::SeqCst) {
            self.relay_in_flight.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(RelayTurn(&self.relay_in_flight))
    }

    /// Start draining only when nothing is in flight; Err carries the in-flight count.
    fn try_begin_idle_drain(&self) -> Result<(), usize> {
        self.draining.store(true, Ordering::SeqCst);
        let in_flight = self.relay_in_flight.load(Ordering::SeqCst);
        if in_flight > 0 {
            self.draining.store(false, Ordering::SeqCst);
            return Err(in_flight);
        }
        Ok(())
    }

    fn load_live_creds(&self) -> Result<RelayCredentials, &'static str> {
        let state = match read_child_state(&self.paths.state_file) {
            StateReadOutcome::Valid(s) => s,
            _ => return Err("link_credential_unavailable"),
        };
        let raw_token = read_verified_link_key(&self.paths.key_file, &state.token_fingerprint)
            .map_err(|_| "link_credential_unavailable")?;
        Ok(RelayCredentials {
            api_key_id: state.api_key_id,
            link_id: state.link_id,
            token_fingerprint: state.token_fingerprint,
            raw_token,
        })
    }

    fn signal_shutdown(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.parity_cancel.cancel();
        if let Ok(mut guard) = self.stop_cv.0.lock() {
            *guard = true;
            self.stop_cv.1.notify_all();
        }
        // Wake blocking TcpListener::accept()
        let _ = TcpStream::connect_timeout(
            &SocketAddr::from(([127, 0, 0, 1], self.listen_port)),
            Duration::from_millis(100),
        );
    }
}

/// Watch stdin for the parent's commit line. Before the commit, EOF, a read error, or any
/// other line means the parent died or abandoned this generation: exit without serving.
pub fn spawn_commit_watcher(generation: String) -> Arc<AtomicBool> {
    let committed = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&committed);
    thread::spawn(move || {
        let expected = format!("commit {generation}\n");
        let mut line = Vec::with_capacity(expected.len());
        let read = std::io::stdin()
            .lock()
            .take(expected.len() as u64 + 1)
            .read_until(b'\n', &mut line);
        if read.is_ok() && line == expected.as_bytes() {
            flag.store(true, Ordering::SeqCst);
            return;
        }
        #[expect(
            clippy::disallowed_methods,
            reason = "Only the watcher can terminate an uncommitted generation on parent EOF"
        )]
        std::process::exit(3);
    });
    committed
}

/// Serve a direct foreground relay started by the operator (no lifecycle parent).
pub fn serve_foreground(paths: ChildPaths, listen_port: u16) -> Result<(), String> {
    serve_foreground_inner(paths, listen_port, None)
}

/// Serve a relay started by a lifecycle parent: refuse unless state still records
/// `generation`, and answer only `/healthz` until `committed` is set.
pub fn serve_foreground_lifecycle(
    paths: ChildPaths,
    listen_port: u16,
    generation: &str,
    committed: Arc<AtomicBool>,
) -> Result<(), String> {
    serve_foreground_inner(paths, listen_port, Some((generation, committed)))
}

fn serve_foreground_inner(
    paths: ChildPaths,
    listen_port: u16,
    lifecycle: Option<(&str, Arc<AtomicBool>)>,
) -> Result<(), String> {
    let identity = RunningIdentity::capture();
    let startup_gate = FileLock::acquire_blocking(&paths.child_dir.join("daemon-start.lock"))
        .map_err(|_| "serve refused: daemon startup gate unavailable".to_owned())?;
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], listen_port)))
        .map_err(|e| format!("failed to bind 127.0.0.1:{listen_port}: {e}"))?;
    let state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(state)
            if state.pending_operation.is_none() && state.listen_port == listen_port =>
        {
            state
        }
        _ => return Err("serve refused: child state changed during startup".to_owned()),
    };
    if let Some((generation, _)) = &lifecycle
        && state.daemon_generation.as_deref() != Some(*generation)
    {
        return Err("serve refused: this daemon generation is not the recorded one".to_owned());
    }
    let committed = match lifecycle {
        Some((_, committed)) => committed,
        None => Arc::new(AtomicBool::new(true)),
    };
    if !matches!(validate_existing_journal_paths(&paths), Ok(true))
        || read_verified_link_key(&paths.key_file, &state.token_fingerprint).is_err()
    {
        return Err("serve refused: child recovery state changed during startup".to_owned());
    }
    drop(startup_gate);
    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("local_addr failed: {e}"))?
        .port();
    let started_at_ms = now_epoch_ms();
    let shared = Arc::new(SharedServerState {
        paths,
        listen_port: actual_port,
        started_instant: Instant::now(),
        started_at_ms,
        started_at_iso: format_iso8601_utc(started_at_ms),
        stop_flag: AtomicBool::new(false),
        stop_cv: (Mutex::new(false), Condvar::new()),
        last_generation: Mutex::new(None),
        committed,
        parity_cancel: CancelSlot::default(),
        identity,
        relay_in_flight: AtomicUsize::new(0),
        draining: AtomicBool::new(false),
    });

    let parity_shared = Arc::clone(&shared);
    let parity_handle = thread::spawn(move || run_parity_loop(parity_shared));
    let acp_quota = crate::acp_quota::start_collector(&shared.paths.opencodex_home);
    let sem = Arc::new((Mutex::new(0usize), Condvar::new()));
    let control_active = Arc::new(AtomicUsize::new(0));

    for incoming in listener.incoming() {
        if shared.stop_flag.load(Ordering::SeqCst) {
            break;
        }
        let Ok(client_stream) = incoming else {
            continue;
        };
        if shared.stop_flag.load(Ordering::SeqCst) {
            break;
        }
        let sem_clone = Arc::clone(&sem);
        let admitted = {
            let (lock, _) = &*sem_clone;
            let mut active = lock.lock().unwrap_or_else(|e| e.into_inner());
            if *active < MAX_CONCURRENT_WORKERS {
                *active += 1;
                true
            } else {
                false
            }
        };
        if !admitted {
            // Every worker is busy. Health checks and the authenticated shutdown still get a
            // short-lived control thread, so a full worker pool cannot keep the shutdown
            // connection from being handled. A control connection holds its slot for at most
            // `CONTROL_DEADLINE` per request head; past `MAX_CONTROL_CONNECTIONS` concurrent
            // ones, a new connection is closed unanswered.
            if control_active.fetch_add(1, Ordering::SeqCst) >= MAX_CONTROL_CONNECTIONS {
                control_active.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let control_shared = Arc::clone(&shared);
            let control_slot = ControlSlot(Arc::clone(&control_active));
            thread::spawn(move || {
                // Returned however the thread ends, a panic included.
                let _slot = control_slot;
                let _ = handle_client_connection(
                    client_stream,
                    &control_shared,
                    ConnectionMode::ControlOnly,
                );
            });
            continue;
        }
        let worker_shared = Arc::clone(&shared);
        let permit = WorkerPermit(sem_clone);
        thread::spawn(move || {
            // Returned however the worker ends, a panic included, so a panic never shrinks the pool.
            let _permit = permit;
            let _ = handle_client_connection(client_stream, &worker_shared, ConnectionMode::Full);
        });
    }

    shared.signal_shutdown();
    acp_quota.stop();
    // Link WebSocket sockets close (1001, best effort) and are shut down within the close bound.
    crate::link_ws::stop_all();
    let _ = parity_handle.join();
    Ok(())
}

/// One of the `MAX_CONCURRENT_WORKERS` admissions, returned when the worker thread ends.
struct WorkerPermit(Arc<(Mutex<usize>, Condvar)>);

impl Drop for WorkerPermit {
    fn drop(&mut self) {
        let (lock, cv) = &*self.0;
        let mut active = lock.lock().unwrap_or_else(|e| e.into_inner());
        *active = active.saturating_sub(1);
        cv.notify_one();
    }
}

/// One of the `MAX_CONTROL_CONNECTIONS` control slots, returned when the control thread ends.
struct ControlSlot(Arc<AtomicUsize>);

impl Drop for ControlSlot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

mod parity_wait;

fn run_parity_loop(shared: Arc<SharedServerState>) {
    let backoffs_ms: [u64; 5] = [2_000, 5_000, 15_000, 30_000, 60_000];
    let mut failures = 0usize;
    let mut local_seq: u64 = 0;
    // Immediate initial attempt after short 250ms settle so Home sees parity quickly
    let mut wait_ms = 250u64;
    loop {
        if parity_wait::stopped(&shared.stop_cv, &shared.stop_flag, wait_ms) {
            return;
        }
        if !shared.committed.load(Ordering::SeqCst) {
            wait_ms = 50;
            continue;
        }
        let StateReadOutcome::Valid(st) = read_child_state(&shared.paths.state_file) else {
            wait_ms = 5_000;
            continue;
        };
        let Ok(creds) = shared.load_live_creds() else {
            wait_ms = 5_000;
            continue;
        };
        local_seq = local_seq.max(st.parity_sequence).saturating_add(1);
        let (last_apply_at, digest) = match &st.applied_settings {
            Some(rec) => (Some(rec.applied_at_ms), Some(rec.digest.clone())),
            None => (None, None),
        };
        let report = LinkChildParityReport {
            applied_codex_routing_digest: crate::codex_routing::applied_digest(
                &shared.paths,
                &st.link_id,
            ),
            link_id: st.link_id,
            last_apply_at,
            // The lifecycle parent timestamps the start after readiness. Home sorts
            // reports by this timestamp before sequence, so use its committed value.
            runtime_started_at: if st.daemon_pid == Some(std::process::id()) {
                st.daemon_started_at_ms.unwrap_or(shared.started_at_ms)
            } else {
                shared.started_at_ms
            },
            applied_codex_settings_digest: digest,
            sequence: local_seq,
        };
        match post_parity_with(st.tunnel_port, &creds, &report, Some(&shared.parity_cancel)) {
            Ok(204) => {
                failures = 0;
                wait_ms = 60_000;
                #[cfg(debug_assertions)]
                if std::env::var_os("OCX_CHILD_TEST_FAST_PARITY").is_some() {
                    wait_ms = 100;
                }
            }
            Ok(404) => return, // Home does not support child-parity
            _ => {
                let idx = failures.min(backoffs_ms.len() - 1);
                wait_ms = backoffs_ms[idx];
                failures += 1;
            }
        }
    }
}

#[cfg(test)]
mod listener_tests;

#[cfg(test)]
mod worker_permit_tests {
    use super::*;

    #[test]
    fn a_worker_that_panics_still_returns_its_admission_permit() {
        let sem = Arc::new((Mutex::new(1usize), Condvar::new()));
        let permit = WorkerPermit(Arc::clone(&sem));
        let joined = thread::spawn(move || {
            let _permit = permit;
            panic!("panic injected by a test");
        })
        .join();
        assert!(joined.is_err());
        assert_eq!(*sem.0.lock().unwrap_or_else(|e| e.into_inner()), 0);
    }

    #[test]
    fn a_control_thread_that_panics_still_returns_its_slot() {
        let count = Arc::new(AtomicUsize::new(1));
        let slot = ControlSlot(Arc::clone(&count));
        let joined = thread::spawn(move || {
            let _slot = slot;
            panic!("panic injected by a test");
        })
        .join();
        assert!(joined.is_err());
        assert_eq!(count.load(Ordering::SeqCst), 0);
    }
}
