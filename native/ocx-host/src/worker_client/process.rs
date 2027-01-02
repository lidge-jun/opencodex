//! Designated OS subprocess spawning & orphan-zero teardown for the on-demand
//! NDJSON stdio file-editor worker.
//!
//! Spawns a fresh worker process per request (0 idle processes when no op runs),
//! drains stderr concurrently with a strict byte ceiling (no pipe deadlock),
//! enforces bounded NDJSON stdout reads (`<= MAX_WORKER_LINE_BYTES`), and kills
//! + reaps the child synchronously on cancel, timeout, or future drop.

use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::protocol::{
    MAX_WORKER_LINE_BYTES, ProtocolParseError, WorkerRequest, WorkerResponse,
    parse_worker_response_line, sanitize_worker_text,
};

pub const MAX_STDERR_CAPTURE_BYTES: usize = 32 * 1024;
const EXIT_REAP_POLL_INTERVAL: Duration = Duration::from_millis(5);
const EXIT_GRACE_AFTER_REPLY: Duration = Duration::from_millis(250);

const PHASE_PRE_WRITE: u8 = 0;
const PHASE_DISPATCHED: u8 = 1;
const PHASE_REPLIED: u8 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DispatchPhase {
    PreWrite,
    Dispatched,
    Replied,
}

impl DispatchPhase {
    fn from_u8(raw: u8) -> Self {
        match raw {
            PHASE_DISPATCHED => Self::Dispatched,
            PHASE_REPLIED => Self::Replied,
            _ => Self::PreWrite,
        }
    }

    pub const fn was_dispatched(self) -> bool {
        !matches!(self, Self::PreWrite)
    }
}

#[derive(Debug, Clone)]
pub struct WorkerProcessSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub clear_env: bool,
}

impl WorkerProcessSpec {
    pub fn for_ts_worker(bun_binary: PathBuf, worker_script: PathBuf) -> Self {
        Self {
            program: bun_binary,
            args: vec![worker_script.to_string_lossy().into_owned()],
            cwd: None,
            env: BTreeMap::new(),
            clear_env: false,
        }
    }

    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn with_cwd(mut self, cwd: PathBuf) -> Self {
        self.cwd = Some(cwd);
        self
    }
}

#[derive(Debug)]
pub struct SubprocessResult {
    pub response: WorkerResponse,
    pub pid: u32,
    pub stderr_excerpt: String,
    pub exit_code: Option<i32>,
}

#[derive(Debug)]
pub enum SubprocessFailure {
    SpawnFailed {
        message: String,
    },
    WriteFailed {
        phase: DispatchPhase,
        pid: u32,
        message: String,
        stderr_excerpt: String,
    },
    ReadFailed {
        phase: DispatchPhase,
        pid: u32,
        message: String,
        stderr_excerpt: String,
    },
    ProtocolError {
        phase: DispatchPhase,
        pid: u32,
        error: ProtocolParseError,
        stderr_excerpt: String,
    },
    Timeout {
        phase: DispatchPhase,
        pid: u32,
        timeout: Duration,
    },
    Cancelled {
        phase: DispatchPhase,
        pid: u32,
    },
}

/// Shared handle that guarantees the child is killed & reaped at most once
/// across timeout, cancellation, normal completion, and Drop.
struct ChildGuard {
    pid: u32,
    child: Mutex<Option<Child>>,
    terminated: AtomicBool,
    counted_down: AtomicBool,
    active_counter: Arc<AtomicUsize>,
}

impl ChildGuard {
    fn new(child: Child, active_counter: Arc<AtomicUsize>) -> Arc<Self> {
        let pid = child.id();
        active_counter.fetch_add(1, Ordering::SeqCst);
        Arc::new(Self {
            pid,
            child: Mutex::new(Some(child)),
            terminated: AtomicBool::new(false),
            counted_down: AtomicBool::new(false),
            active_counter,
        })
    }

    fn pid(&self) -> u32 {
        self.pid
    }

    fn mark_reaped(&self) {
        if !self.counted_down.swap(true, Ordering::SeqCst) {
            self.active_counter.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// Wait briefly for a clean exit after receiving a valid reply; releases the mutex
    /// between polls so `kill_and_reap` on timeout/cancel never blocks on sleep.
    fn finish_clean_or_kill(&self) -> Option<i32> {
        let deadline = std::time::Instant::now() + EXIT_GRACE_AFTER_REPLY;
        loop {
            if self.terminated.load(Ordering::SeqCst) {
                return None;
            }
            {
                let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
                let child = slot.as_mut()?;
                match child.try_wait() {
                    Ok(Some(status)) => {
                        *slot = None;
                        self.terminated.store(true, Ordering::SeqCst);
                        self.mark_reaped();
                        return status.code();
                    }
                    Ok(None) if std::time::Instant::now() < deadline => {}
                    _ => {
                        let _ = child.kill();
                        let code = child.wait().ok().and_then(|s| s.code());
                        *slot = None;
                        self.terminated.store(true, Ordering::SeqCst);
                        self.mark_reaped();
                        return code;
                    }
                }
            }
            thread::sleep(EXIT_REAP_POLL_INTERVAL);
        }
    }

    fn kill_and_reap(&self) {
        if self.terminated.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.mark_reaped();
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if !self.terminated.swap(true, Ordering::SeqCst) {
            let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        self.mark_reaped();
    }
}

/// Ensures an abrupt future drop (e.g. parent `tokio::select!`) immediately kills
/// and reaps the spawned worker so stdout closes and the OS reader thread exits.
struct AsyncCallDropGuard {
    child: Arc<ChildGuard>,
    disarmed: bool,
}

impl AsyncCallDropGuard {
    fn new(child: Arc<ChildGuard>) -> Self {
        Self {
            child,
            disarmed: false,
        }
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for AsyncCallDropGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            self.child.kill_and_reap();
        }
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "worker_client::process is the designated process-spawning boundary for on-demand workers"
)]
fn build_command(spec: &WorkerProcessSpec) -> Command {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = &spec.cwd {
        cmd.current_dir(cwd);
    }
    if spec.clear_env {
        cmd.env_clear();
    }
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub async fn run_one_shot_worker(
    spec: &WorkerProcessSpec,
    request: &WorkerRequest,
    timeout: Duration,
    cancel: &CancellationToken,
    active_counter: Arc<AtomicUsize>,
) -> Result<SubprocessResult, SubprocessFailure> {
    if cancel.is_cancelled() {
        return Err(SubprocessFailure::Cancelled {
            phase: DispatchPhase::PreWrite,
            pid: 0,
        });
    }
    let payload = request
        .serialize_bounded_line()
        .map_err(|message| SubprocessFailure::SpawnFailed { message })?;

    let mut cmd = build_command(spec);
    let mut child = cmd.spawn().map_err(|err| SubprocessFailure::SpawnFailed {
        message: sanitize_worker_text(&format!("failed to spawn worker process: {err}")),
    })?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| SubprocessFailure::SpawnFailed {
            message: "worker stdin pipe unavailable".to_owned(),
        })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| SubprocessFailure::SpawnFailed {
            message: "worker stdout pipe unavailable".to_owned(),
        })?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| SubprocessFailure::SpawnFailed {
            message: "worker stderr pipe unavailable".to_owned(),
        })?;

    let guard = ChildGuard::new(child, active_counter);
    let pid = guard.pid();
    let phase = Arc::new(AtomicU8::new(PHASE_PRE_WRITE));
    let expected_id = request.id.clone();

    let (tx, rx) = oneshot::channel::<Result<SubprocessResult, SubprocessFailure>>();
    let io_guard = Arc::clone(&guard);
    let io_phase = Arc::clone(&phase);

    let spawn_thread = thread::Builder::new()
        .name(format!("ocx-worker-{pid}"))
        .spawn(move || {
            let outcome = execute_stdio_exchange(
                io_guard,
                io_phase,
                stdin,
                stdout,
                stderr,
                payload,
                &expected_id,
            );
            let _ = tx.send(outcome);
        });

    if let Err(err) = spawn_thread {
        guard.kill_and_reap();
        return Err(SubprocessFailure::SpawnFailed {
            message: format!("failed to spawn worker I/O thread: {err}"),
        });
    }

    let mut drop_guard = AsyncCallDropGuard::new(Arc::clone(&guard));
    let wait_res = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            guard.kill_and_reap();
            let current_phase = DispatchPhase::from_u8(phase.load(Ordering::SeqCst));
            Err(SubprocessFailure::Cancelled { phase: current_phase, pid })
        }
        res = tokio::time::timeout(timeout, rx) => {
            match res {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(_closed)) => {
                    guard.kill_and_reap();
                    let current_phase = DispatchPhase::from_u8(phase.load(Ordering::SeqCst));
                    Err(SubprocessFailure::ReadFailed {
                        phase: current_phase,
                        pid,
                        message: "worker I/O thread exited unexpectedly".to_owned(),
                        stderr_excerpt: String::new(),
                    })
                }
                Err(_elapsed) => {
                    guard.kill_and_reap();
                    let current_phase = DispatchPhase::from_u8(phase.load(Ordering::SeqCst));
                    Err(SubprocessFailure::Timeout {
                        phase: current_phase,
                        pid,
                        timeout,
                    })
                }
            }
        }
    };
    drop_guard.disarm();
    wait_res
}

fn execute_stdio_exchange(
    guard: Arc<ChildGuard>,
    phase: Arc<AtomicU8>,
    mut stdin: std::process::ChildStdin,
    stdout: std::process::ChildStdout,
    stderr: std::process::ChildStderr,
    payload: Vec<u8>,
    expected_id: &str,
) -> Result<SubprocessResult, SubprocessFailure> {
    let pid = guard.pid();

    // Drain stderr concurrently with a hard byte cap so noisy workers never deadlock pipes.
    let stderr_handle = thread::Builder::new()
        .name(format!("ocx-worker-err-{pid}"))
        .spawn(move || drain_bounded_stderr(stderr))
        .ok();

    // Mark Dispatched BEFORE writing the first byte so any subsequent failure on a
    // mutating op is classified conservatively as Uncertain rather than blindly retried.
    phase.store(PHASE_DISPATCHED, Ordering::SeqCst);
    let write_res = stdin.write_all(&payload).and_then(|()| stdin.flush());
    drop(stdin);

    if let Err(err) = write_res {
        guard.kill_and_reap();
        let stderr_excerpt = join_stderr(stderr_handle);
        return Err(SubprocessFailure::WriteFailed {
            phase: DispatchPhase::Dispatched,
            pid,
            message: sanitize_worker_text(&format!("failed writing worker request: {err}")),
            stderr_excerpt,
        });
    }

    let read_res = read_single_bounded_line(stdout);
    match read_res {
        Err(ReadLineError::TooLarge) => {
            guard.kill_and_reap();
            let stderr_excerpt = join_stderr(stderr_handle);
            Err(SubprocessFailure::ProtocolError {
                phase: DispatchPhase::Dispatched,
                pid,
                error: ProtocolParseError::FrameTooLarge {
                    limit: MAX_WORKER_LINE_BYTES,
                },
                stderr_excerpt,
            })
        }
        Err(ReadLineError::Unterminated) => {
            guard.kill_and_reap();
            let stderr_excerpt = join_stderr(stderr_handle);
            Err(SubprocessFailure::ProtocolError {
                phase: DispatchPhase::Dispatched,
                pid,
                error: ProtocolParseError::UnterminatedFrame,
                stderr_excerpt,
            })
        }
        Err(ReadLineError::TrailingData) => {
            guard.kill_and_reap();
            let stderr_excerpt = join_stderr(stderr_handle);
            Err(SubprocessFailure::ProtocolError {
                phase: DispatchPhase::Dispatched,
                pid,
                error: ProtocolParseError::TrailingData,
                stderr_excerpt,
            })
        }
        Err(ReadLineError::Io(err)) => {
            guard.kill_and_reap();
            let stderr_excerpt = join_stderr(stderr_handle);
            Err(SubprocessFailure::ReadFailed {
                phase: DispatchPhase::Dispatched,
                pid,
                message: sanitize_worker_text(&format!("failed reading worker stdout: {err}")),
                stderr_excerpt,
            })
        }
        Ok(line_bytes) => {
            let parsed = parse_worker_response_line(&line_bytes, expected_id);
            match parsed {
                Ok(response) => {
                    phase.store(PHASE_REPLIED, Ordering::SeqCst);
                    let exit_code = guard.finish_clean_or_kill();
                    let stderr_excerpt = join_stderr(stderr_handle);
                    Ok(SubprocessResult {
                        response,
                        pid,
                        stderr_excerpt,
                        exit_code,
                    })
                }
                Err(error) => {
                    guard.kill_and_reap();
                    let stderr_excerpt = join_stderr(stderr_handle);
                    Err(SubprocessFailure::ProtocolError {
                        phase: DispatchPhase::Dispatched,
                        pid,
                        error,
                        stderr_excerpt,
                    })
                }
            }
        }
    }
}

enum ReadLineError {
    TooLarge,
    Unterminated,
    TrailingData,
    Io(io::Error),
}

fn read_single_bounded_line(stdout: std::process::ChildStdout) -> Result<Vec<u8>, ReadLineError> {
    // Allow MAX_WORKER_LINE_BYTES payload + CRLF (`\r\n`) while enforcing strict cap.
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();
    let max_with_crlf = MAX_WORKER_LINE_BYTES + 2;
    let n = {
        let mut bounded = (&mut reader).take((max_with_crlf + 1) as u64);
        bounded
            .read_until(b'\n', &mut buf)
            .map_err(ReadLineError::Io)?
    };
    if n == 0 {
        return Ok(buf);
    }
    if !buf.ends_with(b"\n") {
        return if n > MAX_WORKER_LINE_BYTES {
            Err(ReadLineError::TooLarge)
        } else {
            Err(ReadLineError::Unterminated)
        };
    }
    let payload_len = if buf.ends_with(b"\r\n") {
        buf.len() - 2
    } else {
        buf.len() - 1
    };
    if payload_len > MAX_WORKER_LINE_BYTES {
        return Err(ReadLineError::TooLarge);
    }
    // Reject unexpected trailing non-whitespace bytes (protocol desync / extra frames).
    let mut extra = Vec::new();
    let _ = reader.take(4096).read_to_end(&mut extra);
    if extra.iter().any(|b| !b.is_ascii_whitespace()) {
        return Err(ReadLineError::TrailingData);
    }
    Ok(buf)
}

fn drain_bounded_stderr(mut stderr: std::process::ChildStderr) -> String {
    let mut captured = Vec::new();
    let mut scratch = [0u8; 4096];
    loop {
        match stderr.read(&mut scratch) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if captured.len() < MAX_STDERR_CAPTURE_BYTES {
                    let room = MAX_STDERR_CAPTURE_BYTES - captured.len();
                    captured.extend_from_slice(&scratch[..n.min(room)]);
                }
            }
        }
    }
    sanitize_worker_text(&String::from_utf8_lossy(&captured))
}

fn join_stderr(handle: Option<thread::JoinHandle<String>>) -> String {
    handle.and_then(|h| h.join().ok()).unwrap_or_default()
}
