//! Managed ACP child process group lifecycle, bounded stderr failure monitoring,
//! and PID-reuse-safe Unix process-group reaping via `rustix`.

use std::ffi::OsStr;
use std::io;
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::io::AsyncReadExt;
#[cfg(not(windows))]
use tokio::process::Child;
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::watch;

use crate::launch::spawn_retrying_text_busy;
pub use crate::launch::{LaunchSpec, ReapOptions, TurnWorkspace, resolve_program, spawn_locked};
use crate::stderr::{StderrFailureAction, StderrScanner, StderrStats};

#[cfg(unix)]
const GROUP_POLL_INTERVAL: Duration = Duration::from_millis(20);
#[cfg(windows)]
type Child = Box<dyn process_wrap::tokio::ChildWrapper>;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Bounded O(1) receiver for stderr harness/recovery failure state.
/// Never queues unbounded items; `FailAndRetire` monotonically upgrades `Fail`.
#[derive(Debug, Clone)]
pub struct StderrFailureReceiver {
    rx: watch::Receiver<Option<StderrFailureAction>>,
}

impl StderrFailureReceiver {
    /// Non-blocking read of the strongest failure observed so far.
    pub fn current(&self) -> Option<StderrFailureAction> {
        *self.rx.borrow()
    }

    /// Wait until a failure action is observed, or return `None` if stderr closed cleanly.
    pub async fn wait_failure(&mut self) -> Option<StderrFailureAction> {
        if let Some(action) = *self.rx.borrow() {
            return Some(action);
        }
        while self.rx.changed().await.is_ok() {
            if let Some(action) = *self.rx.borrow() {
                return Some(action);
            }
        }
        *self.rx.borrow()
    }
}

fn upgrade_failure(slot: &mut Option<StderrFailureAction>, incoming: StderrFailureAction) -> bool {
    match (*slot, incoming) {
        (None, act) => {
            *slot = Some(act);
            true
        }
        (Some(StderrFailureAction::Fail), StderrFailureAction::FailAndRetire) => {
            *slot = Some(StderrFailureAction::FailAndRetire);
            true
        }
        _ => false,
    }
}

#[derive(Debug, Default)]
struct GroupState {
    reaped: Option<ExitStatus>,
    gone: bool,
}

/// ACP child owning a Unix process group or Windows job and a bounded 32 KiB stderr drain.
pub struct ManagedChild {
    pub(crate) prompt_capabilities: crate::PromptCapabilities,
    pid: u32,
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    stderr_rx: StderrFailureReceiver,
    stderr_stats: Arc<Mutex<StderrStats>>,
    captured_stderr: Arc<Mutex<Vec<u8>>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    group: Arc<Mutex<GroupState>>,
}

impl ManagedChild {
    pub fn spawn(spec: &LaunchSpec) -> io::Result<Self> {
        Self::spawn_capturing_stderr(spec, 0)
    }

    /// Spawn and keep the first `stderr_limit` bytes of stderr for [`Self::captured_stderr`].
    pub(crate) fn spawn_capturing_stderr(
        spec: &LaunchSpec,
        stderr_limit: usize,
    ) -> io::Result<Self> {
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
        let mut cmd = {
            use process_wrap::tokio::{CommandWrap, CreationFlags, JobObject, KillOnDrop};
            // Assign the suspended child before it can spawn helpers. Refuse launch if
            // setup fails. Only JobObject wraps the child, and its handle lives with it.
            let mut wrapped = CommandWrap::from(cmd);
            wrapped
                .wrap(CreationFlags(CREATE_NO_WINDOW))
                .wrap(KillOnDrop)
                .wrap(JobObject);
            wrapped
        };

        let mut child = spawn_retrying_text_busy(|| cmd.spawn())?;
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("child exited before its pid was read"))?;
        #[cfg(not(windows))]
        let (stdin, stdout, stderr) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take());
        #[cfg(windows)]
        let (stdin, stdout, stderr) = (
            child.stdin().take(),
            child.stdout().take(),
            child.stderr().take(),
        );

        let (stderr_tx, rx) = watch::channel(None);
        let stderr_stats = Arc::new(Mutex::new(StderrStats::default()));
        let stats_clone = Arc::clone(&stderr_stats);
        let captured_stderr = Arc::new(Mutex::new(Vec::new()));
        let capture = Arc::clone(&captured_stderr);
        let stderr_task = stderr.map(|mut pipe| {
            let scan = async move {
                let mut scanner = StderrScanner::new();
                let mut buf = [0u8; 8192];
                loop {
                    match pipe.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut kept) = capture.lock() {
                                let room = stderr_limit.saturating_sub(kept.len()).min(n);
                                kept.extend_from_slice(&buf[..room]);
                            }
                            scanner.push_chunk(&buf[..n], |action| {
                                stderr_tx.send_if_modified(|slot| upgrade_failure(slot, action));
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
            };
            #[expect(
                clippy::disallowed_methods,
                reason = "ManagedChild owns the stderr reader task"
            )]
            let reader = tokio::spawn(scan);
            reader
        });

        Ok(Self {
            prompt_capabilities: Default::default(),
            pid,
            child,
            stdin,
            stdout,
            stderr_rx: StderrFailureReceiver { rx },
            stderr_stats,
            captured_stderr,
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

    pub fn stderr_receiver(&self) -> StderrFailureReceiver {
        self.stderr_rx.clone()
    }

    pub fn stderr_failure(&self) -> Option<StderrFailureAction> {
        self.stderr_rx.current()
    }

    pub fn stderr_stats(&self) -> StderrStats {
        self.stderr_stats.lock().map(|g| *g).unwrap_or_default()
    }

    /// The stderr kept by [`Self::spawn_capturing_stderr`], complete once the tree is reaped.
    pub(crate) fn captured_stderr(&self) -> String {
        self.captured_stderr
            .lock()
            .map(|kept| String::from_utf8_lossy(&kept).into_owned())
            .unwrap_or_default()
    }

    pub(crate) fn stderr_stats_handle(&self) -> Arc<Mutex<StderrStats>> {
        Arc::clone(&self.stderr_stats)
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
            // The pool must notice a dead leader even when a helper still holds the job open.
            // Keep the outer wrapper for the separate tree-wide wait during cleanup.
            #[cfg(windows)]
            let leader = self.child.inner_mut();
            #[cfg(not(windows))]
            let leader = &mut self.child;
            let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
            if state.reaped.is_none()
                && let Ok(Some(status)) = leader.try_wait()
            {
                state.reaped = Some(status);
            }
            state.reaped.is_some()
        }
    }

    /// Confirm the leader and its Unix process group or Windows job have exited.
    /// On Unix, signals `-pgid` strictly BEFORE reaping the leader so a reused PID is never signalled.
    pub async fn reap_process_tree(
        &mut self,
        options: ReapOptions,
    ) -> io::Result<Option<ExitStatus>> {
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
                self.finish_stderr_task().await;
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
            // The Windows wrapper targets the job handle even if the leader has already
            // exited. Only its outer wait confirms both leader status and an empty job.
            if self.child.try_wait()?.is_none() {
                self.child.start_kill()?;
            }
            let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
            let status = tokio::time::timeout(rem, self.child.wait())
                .await
                .map_err(|_| {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "Antigravity ACP could not confirm process cleanup.",
                    )
                })??;
            {
                let mut state = self.group.lock().unwrap_or_else(PoisonError::into_inner);
                state.reaped = Some(status);
                state.gone = true;
            }
            self.finish_stderr_task().await;
            Ok(Some(status))
        }
    }

    async fn finish_stderr_task(&mut self) {
        if let Some(task) = self.stderr_task.as_mut() {
            let _ = tokio::time::timeout(Duration::from_millis(250), task).await;
        }
        if let Some(task) = self.stderr_task.take() {
            // Abort if a descendant outside the process group still holds stderr open.
            task.abort();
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
