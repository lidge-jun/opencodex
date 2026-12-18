//! Safe child process launch, spawn-guard serialization, private workspaces, and group reaping.
//!
//! Incorporates GOAT 2's macOS/Unix regression fixes without any `unsafe` code:
//! - No `pre_exec` hook (prevents macOS `_os_once_gate_corruption_abort` under parallel load).
//! - Absolute program pre-resolution against child `PATH` and `cwd` so Rust std uses `posix_spawn`.
//! - Process-wide `spawn_locked` mutex closing the macOS `pipe` + `O_CLOEXEC` FD leak race.
//! - Unix `process_group(0)` placing each child in its own process group (`pgid == pid`).
//! - Safe Unix process-group termination and verification via `rustix::process`.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;

use crate::stderr::{StderrFailureAction, StderrScanner, StderrStats};

const TEXT_BUSY_PAUSES: [Duration; 2] = [Duration::ZERO, Duration::from_millis(5)];
const GROUP_POLL_INTERVAL: Duration = Duration::from_millis(20);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static SPAWN_LOCK: Mutex<()> = Mutex::new(());
static WORKSPACE_SEQ: AtomicU64 = AtomicU64::new(1);

thread_local! {
    static SPAWN_HELD: Cell<bool> = const { Cell::new(false) };
}

struct SpawnHeldGuard;

impl SpawnHeldGuard {
    fn enter() -> Self {
        if SPAWN_HELD.with(|held| held.replace(true)) {
            panic!("ocx-acp spawn_locked: nested spawn call on the same thread");
        }
        Self
    }
}

impl Drop for SpawnHeldGuard {
    fn drop(&mut self) {
        SPAWN_HELD.with(|held| held.set(false));
    }
}

/// Run a single child spawn under the crate-wide spawn lock to prevent macOS CLOEXEC FD leaks.
pub fn spawn_locked<T>(spawn: impl FnOnce() -> T) -> T {
    let _mark = SpawnHeldGuard::enter();
    let _guard = SPAWN_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
    spawn()
}

/// Pre-resolve `program` to an absolute path on Unix so std stays on `posix_spawn`
/// even when child `PATH` differs or `cwd` is set.
pub fn resolve_program(
    program: &Path,
    child_path: Option<&OsStr>,
    cwd: Option<&Path>,
) -> io::Result<PathBuf> {
    let text = program.as_os_str();
    if !cfg!(unix) || program.is_absolute() || text.is_empty() {
        return Ok(program.to_path_buf());
    }
    let child_cwd = || -> io::Result<PathBuf> {
        match cwd {
            Some(dir) if dir.is_absolute() => Ok(dir.to_path_buf()),
            Some(dir) => Ok(std::env::current_dir()?.join(dir)),
            None => std::env::current_dir(),
        }
    };
    if text.to_string_lossy().contains('/') {
        return Ok(child_cwd()?.join(program));
    }
    let default_path = OsString::from("/usr/bin:/bin");
    let search = child_path.unwrap_or(default_path.as_os_str());
    let mut denied = false;
    for entry in std::env::split_paths(search) {
        let dir = if entry.as_os_str().is_empty() {
            child_cwd()?
        } else if entry.is_relative() {
            child_cwd()?.join(entry)
        } else {
            entry
        };
        let candidate = dir.join(program);
        match check_executable(&candidate) {
            Candidate::Runs => return Ok(candidate),
            Candidate::Denied => denied = true,
            Candidate::Missing => {}
        }
    }
    Err(if denied {
        io::Error::new(io::ErrorKind::PermissionDenied, "program is not executable")
    } else {
        io::Error::new(io::ErrorKind::NotFound, "program not found on PATH")
    })
}

enum Candidate {
    Runs,
    Denied,
    Missing,
}

fn check_executable(path: &Path) -> Candidate {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => return Candidate::Denied,
        Err(_) => return Candidate::Missing,
    };
    if !meta.is_file() {
        return Candidate::Denied;
    }
    #[cfg(unix)]
    {
        match rustix::fs::access(path, rustix::fs::Access::EXEC_OK) {
            Ok(()) => Candidate::Runs,
            Err(_) => Candidate::Denied,
        }
    }
    #[cfg(not(unix))]
    {
        Candidate::Runs
    }
}

fn is_text_busy(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::ExecutableFileBusy
}

fn spawn_retrying_text_busy(cmd: &mut Command) -> io::Result<Child> {
    for pause in TEXT_BUSY_PAUSES {
        match spawn_locked(|| cmd.spawn()) {
            Err(err) if is_text_busy(&err) => {
                if pause.is_zero() {
                    std::thread::yield_now();
                } else {
                    std::thread::sleep(pause);
                }
            }
            done => return done,
        }
    }
    spawn_locked(|| cmd.spawn())
}

fn is_inside(child: &Path, parent: &Path) -> bool {
    child == parent || child.starts_with(parent)
}

/// Private per-turn workspace guaranteed to live outside `opencodex_home` with `0700` mode on Unix.
#[derive(Debug, Clone)]
pub struct TurnWorkspace {
    pub dir: PathBuf,
    pub tmp: PathBuf,
}

impl TurnWorkspace {
    pub fn create(opencodex_home: &Path, temp_root: Option<&Path>) -> io::Result<Self> {
        let base_raw = temp_root
            .map(Path::to_path_buf)
            .unwrap_or_else(std::env::temp_dir);
        let root = std::fs::canonicalize(&base_raw)?;
        let home_real = std::fs::canonicalize(opencodex_home).unwrap_or_else(|_| opencodex_home.to_path_buf());
        if is_inside(&root, &home_real) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "agy acp workspace would be inside the OpenCodex home",
            ));
        }

        let seq = WORKSPACE_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let created = root.join(format!("ocx-agy-acp-{pid}-{seq}-{nanos}"));
        std::fs::create_dir(&created)?;

        let result = (|| -> io::Result<Self> {
            let dir = std::fs::canonicalize(&created)?;
            if is_inside(&dir, &home_real) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "agy acp workspace would be inside the OpenCodex home",
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
            }
            let tmp = dir.join(".tmp");
            std::fs::create_dir(&tmp)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(Self { dir, tmp })
        })();

        if result.is_err() {
            let _ = std::fs::remove_dir_all(&created);
        }
        result
    }

    pub fn remove(&self) -> io::Result<()> {
        if !self.dir.exists() {
            return Ok(());
        }
        let mut last_err = None;
        for attempt in 0..3 {
            match std::fs::remove_dir_all(&self.dir) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(err) => {
                    last_err = Some(err);
                    if attempt < 2 {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
            }
        }
        Err(last_err.unwrap_or_else(|| io::Error::other("workspace cleanup failed")))
    }
}

#[derive(Debug, Clone)]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy)]
pub struct ReapOptions {
    pub grace: Duration,
    pub timeout: Duration,
}

impl Default for ReapOptions {
    fn default() -> Self {
        Self {
            grace: Duration::from_secs(2),
            timeout: Duration::from_secs(5),
        }
    }
}

#[derive(Debug, Default)]
struct GroupState {
    reaped: Option<ExitStatus>,
    gone: bool,
}

/// Running ACP child owning a dedicated Unix process group and bounded 32 KiB stderr drain.
pub struct ManagedChild {
    pid: u32,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr_rx: Option<mpsc::UnboundedReceiver<StderrFailureAction>>,
    stderr_stats: Arc<Mutex<StderrStats>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    group: Arc<Mutex<GroupState>>,
}

impl ManagedChild {
    pub fn spawn(spec: &LaunchSpec) -> io::Result<Self> {
        let child_path = spec.env.get("PATH").map(OsStr::new);
        let program = resolve_program(&spec.program, child_path, Some(&spec.cwd))?;

        let mut cmd = Command::new(&program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .env_clear()
            .envs(&spec.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(unix)]
        cmd.process_group(0);

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = spawn_retrying_text_busy(&mut cmd)?;
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("child exited before its pid was read"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let (stderr_tx, stderr_rx) = mpsc::unbounded_channel();
        let stderr_stats = Arc::new(Mutex::new(StderrStats::default()));
        let stats_clone = Arc::clone(&stderr_stats);
        let stderr_task = stderr.map(|mut pipe| {
            tokio::spawn(async move {
                let mut scanner = StderrScanner::new();
                let mut buf = [0u8; 8192];
                loop {
                    match pipe.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            scanner.push_chunk(&buf[..n], |action| {
                                let _ = stderr_tx.send(action);
                            });
                            if let Ok(mut guard) = stats_clone.lock() {
                                *guard = scanner.stats();
                            }
                        }
                    }
                }
                if let Ok(mut guard) = stats_clone.lock() {
                    *guard = scanner.stats();
                }
            })
        });

        Ok(Self {
            pid,
            child,
            stdin,
            stdout,
            stderr_rx: Some(stderr_rx),
            stderr_stats,
            stderr_task,
            group: Arc::default(),
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    pub fn put_stdin(&mut self, stdin: ChildStdin) {
        self.stdin = Some(stdin);
    }

    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    pub fn put_stdout(&mut self, stdout: ChildStdout) {
        self.stdout = Some(stdout);
    }

    pub fn take_stderr_rx(&mut self) -> Option<mpsc::UnboundedReceiver<StderrFailureAction>> {
        self.stderr_rx.take()
    }

    pub fn put_stderr_rx(&mut self, rx: mpsc::UnboundedReceiver<StderrFailureAction>) {
        self.stderr_rx = Some(rx);
    }

    pub fn stderr_stats(&self) -> StderrStats {
        self.stderr_stats
            .lock()
            .map(|g| *g)
            .unwrap_or_default()
    }

    /// Non-blocking check for any fatal stderr action emitted while idle.
    pub fn drain_stderr_failure(&mut self) -> Option<StderrFailureAction> {
        let rx = self.stderr_rx.as_mut()?;
        let mut worst: Option<StderrFailureAction> = None;
        while let Ok(action) = rx.try_recv() {
            if action == StderrFailureAction::FailAndRetire || worst.is_none() {
                worst = Some(action);
            }
        }
        worst
    }

    /// Observe whether the leader has exited WITHOUT reaping it on Unix (`waitid(WNOWAIT)`),
    /// keeping the zombie leader to pin the PGID until group signaling finishes.
    pub fn has_leader_exited(&mut self) -> bool {
        if self.reaped_status().is_some() {
            return true;
        }
        #[cfg(unix)]
        {
            let Some(pid) = i32::try_from(self.pid)
                .ok()
                .and_then(rustix::process::Pid::from_raw)
            else {
                return true;
            };
            let opts = rustix::process::WaitIdOptions::EXITED
                | rustix::process::WaitIdOptions::NOWAIT
                | rustix::process::WaitIdOptions::NOHANG;
            loop {
                match rustix::process::waitid(rustix::process::WaitId::Pid(pid), opts) {
                    Ok(Some(_)) => return true,
                    Ok(None) => return false,
                    Err(rustix::io::Errno::INTR) => continue,
                    Err(_) => return true,
                }
            }
        }
        #[cfg(not(unix))]
        {
            let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
            if state.reaped.is_none()
                && let Ok(Some(status)) = self.child.try_wait()
            {
                state.reaped = Some(status);
            }
            state.reaped.is_some()
        }
    }

    /// Terminate and reap the leader and its entire Unix process group, confirming disappearance.
    /// On Unix, signals `-pgid` strictly BEFORE reaping the leader so a reused PID is never signalled.
    pub async fn reap_process_tree(&mut self, options: ReapOptions) -> io::Result<Option<ExitStatus>> {
        self.stdin.take();
        self.stdout.take();
        let deadline = tokio::time::Instant::now() + options.timeout;
        let grace_until = (tokio::time::Instant::now() + options.grace).min(deadline);

        #[cfg(unix)]
        {
            let already_exited = self.has_leader_exited();
            if !already_exited && !options.grace.is_zero() {
                self.signal_group_unix(rustix::process::Signal::TERM);
                while tokio::time::Instant::now() < grace_until {
                    if self.has_leader_exited() {
                        break;
                    }
                    tokio::time::sleep(GROUP_POLL_INTERVAL).await;
                }
            }
            // Leader is still unreaped here (PGID pinned): SIGKILL the whole process group once
            // before reaping so every grandchild is killed without risking PID reuse.
            self.signal_group_unix(rustix::process::Signal::KILL);
            if self.reaped_status().is_none() {
                let wait_rem = deadline.saturating_duration_since(tokio::time::Instant::now());
                if !wait_rem.is_zero()
                    && let Ok(Ok(status)) = tokio::time::timeout(wait_rem, self.child.wait()).await
                {
                    let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
                    state.reaped = Some(status);
                }
            }
            // After reaping the leader, NEVER signal `-pgid` again; only poll read-only existence.
            while is_process_group_alive(self.pid) && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(GROUP_POLL_INTERVAL).await;
            }
            let reaped = self.reaped_status();
            let group_alive = is_process_group_alive(self.pid);
            if reaped.is_some() && !group_alive {
                {
                    let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
                    state.gone = true;
                }
                if let Some(task) = self.stderr_task.take() {
                    let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
                }
                return Ok(reaped);
            }
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Antigravity ACP could not confirm POSIX process tree cleanup.",
            ))
        }

        #[cfg(not(unix))]
        {
            let _ = grace_until;
            let _ = self.child.start_kill();
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            if let Ok(Ok(status)) = tokio::time::timeout(rem, self.child.wait()).await {
                {
                    let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
                    state.reaped = Some(status);
                    state.gone = true;
                }
                if let Some(task) = self.stderr_task.take() {
                    let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
                }
                return Ok(Some(status));
            }
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Antigravity ACP could not confirm process cleanup.",
            ))
        }
    }

    fn reaped_status(&self) -> Option<ExitStatus> {
        self.group
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .reaped
    }

    #[cfg(unix)]
    fn signal_group_unix(&self, signal: rustix::process::Signal) {
        let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
        if state.gone || state.reaped.is_some() {
            return;
        }
        let Some(pgid) = i32::try_from(self.pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return;
        };
        if let Err(err) = rustix::process::kill_process_group(pgid, signal)
            && err == rustix::io::Errno::SRCH
        {
            state.gone = true;
        }
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            self.signal_group_unix(rustix::process::Signal::KILL);
            let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
            state.gone = true;
        }
        let _ = self.child.start_kill();
        if let Some(task) = self.stderr_task.take() {
            task.abort();
        }
    }
}

/// True when any process in Unix process group `pgid` still exists.
pub fn is_process_group_alive(pgid: u32) -> bool {
    #[cfg(unix)]
    {
        let Some(pid) = i32::try_from(pgid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return false;
        };
        match rustix::process::test_kill_process_group(pid) {
            Ok(()) => true,
            Err(rustix::io::Errno::PERM) => true,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pgid;
        false
    }
}

/// True when Unix process `pid` still exists.
pub fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Some(raw) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return false;
        };
        match rustix::process::test_kill_process(raw) {
            Ok(()) => true,
            Err(rustix::io::Errno::PERM) => true,
            Err(_) => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}
