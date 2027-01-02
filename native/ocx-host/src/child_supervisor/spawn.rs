use std::collections::BTreeMap;
use std::io::{BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::OwnedSemaphorePermit;

pub use super::bun_adapter::read_bounded_line;
use super::cleanup::{
    ShutdownOutcome, SignalKind, signal_owned_process_group, terminate_live_child,
};
use super::registry::{ChildKind, ChildRecord, ChildRegistry, RegisterParams, start_identity_of};
use super::{ChildSupervisor, SupervisorError};

pub const DEFAULT_MAX_FRAME_BYTES: usize = 1024 * 1024;
pub const DEFAULT_MAX_STDERR_BYTES: usize = 64 * 1024;
pub const DEFAULT_GRACE_TIMEOUT: Duration = Duration::from_secs(3);
pub const DEFAULT_KILL_REAP_TIMEOUT: Duration = Duration::from_millis(1_500);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ManagedChildProfile {
    ClaudeCli,
    AntigravityAcp,
    MistralVibeAcp,
    CodeBuddy,
    Qoder,
    StepCli,
    BunAdapterCursor,
    BunAdapterDevin,
    BunAdapterM365Copilot,
}

impl ManagedChildProfile {
    pub const ALL: [Self; 9] = [
        Self::ClaudeCli,
        Self::AntigravityAcp,
        Self::MistralVibeAcp,
        Self::CodeBuddy,
        Self::Qoder,
        Self::StepCli,
        Self::BunAdapterCursor,
        Self::BunAdapterDevin,
        Self::BunAdapterM365Copilot,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCli => "claude-cli",
            Self::AntigravityAcp => "antigravity-acp",
            Self::MistralVibeAcp => "mistral-vibe-acp",
            Self::CodeBuddy => "codebuddy",
            Self::Qoder => "qoder",
            Self::StepCli => "step-cli",
            Self::BunAdapterCursor => "bun-adapter-cursor",
            Self::BunAdapterDevin => "bun-adapter-devin",
            Self::BunAdapterM365Copilot => "bun-adapter-m365-copilot",
        }
    }

    pub fn registry_kind(self) -> ChildKind {
        match self {
            Self::AntigravityAcp | Self::MistralVibeAcp => ChildKind::Acp,
            Self::ClaudeCli
            | Self::CodeBuddy
            | Self::Qoder
            | Self::StepCli
            | Self::BunAdapterCursor
            | Self::BunAdapterDevin
            | Self::BunAdapterM365Copilot => ChildKind::Cli,
        }
    }

    pub fn is_bun_adapter(self) -> bool {
        matches!(
            self,
            Self::BunAdapterCursor | Self::BunAdapterDevin | Self::BunAdapterM365Copilot
        )
    }

    pub fn is_official_cli(self) -> bool {
        !self.is_bun_adapter()
    }
}

#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub profile: ManagedChildProfile,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub key: Option<String>,
    pub max_frame_bytes: usize,
    pub max_stderr_bytes: usize,
    pub grace_timeout: Duration,
}

impl SpawnSpec {
    pub fn new(
        profile: ManagedChildProfile,
        program: impl Into<PathBuf>,
        cwd: impl Into<PathBuf>,
    ) -> Self {
        Self {
            profile,
            program: program.into(),
            args: Vec::new(),
            cwd: cwd.into(),
            env: BTreeMap::new(),
            key: None,
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
            grace_timeout: DEFAULT_GRACE_TIMEOUT,
        }
    }

    pub fn validate(&self) -> Result<(), SupervisorError> {
        if self.program.as_os_str().is_empty() {
            return Err(SupervisorError::InvalidConfig(
                "spawn program path must not be empty".to_owned(),
            ));
        }
        if self.max_frame_bytes == 0 || self.max_frame_bytes > 16 * 1024 * 1024 {
            return Err(SupervisorError::InvalidConfig(
                "max_frame_bytes must be within 1..=16 MiB".to_owned(),
            ));
        }
        for arg in &self.args {
            if arg.contains('\0') {
                return Err(SupervisorError::InvalidConfig(
                    "child argument must not contain NUL byte".to_owned(),
                ));
            }
        }
        for (k, v) in &self.env {
            if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
                return Err(SupervisorError::InvalidConfig(
                    "invalid scoped child environment entry".to_owned(),
                ));
            }
        }
        Ok(())
    }
}

#[expect(
    clippy::disallowed_methods,
    reason = "designated supervised child command constructor with isolated env and process group"
)]
fn build_managed_command(spec: &SpawnSpec) -> Command {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd
}

pub(crate) enum ChildHandleState {
    Live(Child),
    Exited(ExitStatus),
    ReapTimedOut,
}

pub(crate) struct LiveChildEntry {
    pub id: u64,
    pub pid: u32,
    pub profile: ManagedChildProfile,
    pub record: Option<ChildRecord>,
    pub in_own_process_group: bool,
    pub grace_timeout: Duration,
    pub stdin: Mutex<Option<ChildStdin>>,
    pub state: Mutex<ChildHandleState>,
    pub permit: Mutex<Option<OwnedSemaphorePermit>>,
}

pub(crate) enum ExitPoll {
    StillRunning,
    ExitedNow,
    AlreadyDone,
    ReapTimedOut,
}

impl LiveChildEntry {
    pub(crate) fn close_stdin(&self) {
        if let Ok(mut guard) = self.stdin.lock() {
            let _ = guard.take();
        }
    }

    pub(crate) fn is_live(&self) -> bool {
        self.state
            .lock()
            .ok()
            .is_some_and(|guard| matches!(*guard, ChildHandleState::Live(_)))
    }

    pub(crate) fn send_signal(&self, signal: SignalKind) {
        if !self.is_live() {
            return;
        }
        if self.in_own_process_group {
            let _ = signal_owned_process_group(self.pid, signal);
        } else {
            let _ = super::cleanup::signal_verified_pid(self.pid, signal);
        }
    }

    pub(crate) fn send_kill_signal(&self) {
        self.send_signal(SignalKind::Kill);
        if let Ok(mut guard) = self.state.lock()
            && let ChildHandleState::Live(ref mut child) = *guard
        {
            let _ = child.kill();
        }
    }

    pub(crate) fn poll_exit_and_unregister(&self, registry: &Mutex<ChildRegistry>) -> ExitPoll {
        let Ok(mut guard) = self.state.lock() else {
            return ExitPoll::ReapTimedOut;
        };
        let status = match *guard {
            ChildHandleState::Exited(_) => return ExitPoll::AlreadyDone,
            ChildHandleState::ReapTimedOut => return ExitPoll::ReapTimedOut,
            ChildHandleState::Live(ref mut child) => {
                #[cfg(target_os = "linux")]
                if self.in_own_process_group && super::identity::is_process_defunct_linux(self.pid)
                {
                    super::cleanup::kill_pinned_group_before_reap(self.pid);
                }
                match child.try_wait().ok().flatten() {
                    Some(st) => st,
                    None => return ExitPoll::StillRunning,
                }
            }
        };
        *guard = ChildHandleState::Exited(status);
        drop(guard);
        self.finish_confirmed_exit(registry);
        ExitPoll::ExitedNow
    }

    pub(crate) fn finish_confirmed_exit(&self, registry: &Mutex<ChildRegistry>) {
        self.close_stdin();
        if let Some(ref record) = self.record
            && let Ok(mut reg) = registry.lock()
        {
            let _ = reg.unregister_child(record);
        }
        if let Ok(mut permit_guard) = self.permit.lock() {
            let _ = permit_guard.take();
        }
    }

    pub(crate) fn terminate_and_unregister(
        &self,
        registry: &Mutex<ChildRegistry>,
        grace_override: Option<Duration>,
        kill_reap_budget: Duration,
    ) -> ShutdownOutcome {
        self.close_stdin();
        let Ok(mut guard) = self.state.lock() else {
            return ShutdownOutcome::ReapTimeout;
        };
        let outcome = match *guard {
            ChildHandleState::Exited(_) => return ShutdownOutcome::AlreadyExited,
            ChildHandleState::ReapTimedOut => return ShutdownOutcome::ReapTimeout,
            ChildHandleState::Live(ref mut child) => terminate_live_child(
                child,
                self.in_own_process_group,
                grace_override.unwrap_or(self.grace_timeout),
                kill_reap_budget,
            ),
        };
        match outcome {
            ShutdownOutcome::GracefulExit(status) | ShutdownOutcome::KilledAfterGrace(status) => {
                *guard = ChildHandleState::Exited(status);
                drop(guard);
                self.finish_confirmed_exit(registry);
            }
            ShutdownOutcome::AlreadyExited => {
                drop(guard);
            }
            ShutdownOutcome::ReapTimeout => {
                *guard = ChildHandleState::ReapTimedOut;
                drop(guard);
                if let Ok(mut reg) = registry.lock() {
                    reg.block();
                }
            }
        }
        outcome
    }
}

pub(crate) fn spawn_and_register(
    supervisor: &Arc<ChildSupervisor>,
    spec: SpawnSpec,
    permit: OwnedSemaphorePermit,
) -> Result<SupervisedChild, SupervisorError> {
    spec.validate()?;

    {
        let mut reg = supervisor.lock_registry()?;
        reg.admit(spec.key.as_deref())?;
    }

    let mut cmd = build_managed_command(&spec);
    let mut child = cmd.spawn().map_err(|e| {
        SupervisorError::SpawnFailed(format!("spawn {}: {e}", spec.profile.as_str()))
    })?;

    let pid = child.id();
    let in_own_process_group = cfg!(unix);
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let mut initial_exit = child.try_wait().ok().flatten();
    let record = if initial_exit.is_some() {
        None
    } else {
        let start_id = match start_identity_of(pid) {
            Some(id) => Some(id),
            None => {
                if let Some(status) = child.try_wait().ok().flatten() {
                    initial_exit = Some(status);
                    None
                } else {
                    kill_unregistered_child(&mut child, in_own_process_group);
                    if let Ok(mut reg) = supervisor.lock_registry() {
                        reg.block();
                    }
                    return Err(SupervisorError::IdentityUnavailable);
                }
            }
        };

        if let Some(start_id) = start_id {
            let reg_res = {
                let mut reg = supervisor.lock_registry()?;
                reg.register_child(RegisterParams {
                    pid,
                    start_id,
                    kind: spec.profile.registry_kind(),
                    key: spec.key.clone(),
                    adapter_kind: Some(spec.profile.as_str().to_owned()),
                })
            };
            match reg_res {
                Ok(rec) => Some(rec),
                Err(cause) => {
                    kill_unregistered_child(&mut child, in_own_process_group);
                    return match cause {
                        SupervisorError::DuplicateLiveKey(_)
                        | SupervisorError::CleanupUnconfirmed => Err(cause),
                        other => {
                            if let Ok(mut reg) = supervisor.lock_registry() {
                                reg.block();
                            }
                            Err(SupervisorError::RegistrationFailed(other.to_string()))
                        }
                    };
                }
            }
        } else {
            None
        }
    };

    let entry_id = supervisor.next_entry_id();
    let (initial_state, still_running) = match initial_exit {
        Some(status) => (ChildHandleState::Exited(status), false),
        None => (ChildHandleState::Live(child), true),
    };
    let entry = Arc::new(LiveChildEntry {
        id: entry_id,
        pid,
        profile: spec.profile,
        record: record.clone(),
        in_own_process_group,
        grace_timeout: spec.grace_timeout,
        stdin: Mutex::new(stdin),
        state: Mutex::new(initial_state),
        permit: Mutex::new(still_running.then_some(permit)),
    });
    if still_running && let Err(err) = supervisor.insert_live_entry(Arc::clone(&entry)) {
        let _ = entry.terminate_and_unregister(
            &supervisor.registry,
            Some(Duration::ZERO),
            DEFAULT_KILL_REAP_TIMEOUT,
        );
        return Err(err);
    }

    Ok(SupervisedChild {
        supervisor: Arc::clone(supervisor),
        entry,
        stdout: stdout.map(BufReader::new),
        stderr,
        max_frame_bytes: spec.max_frame_bytes,
        max_stderr_bytes: spec.max_stderr_bytes,
    })
}

fn kill_unregistered_child(child: &mut Child, in_own_process_group: bool) {
    let _ = terminate_live_child(
        child,
        in_own_process_group,
        Duration::ZERO,
        DEFAULT_KILL_REAP_TIMEOUT,
    );
}

pub struct SupervisedChild {
    supervisor: Arc<ChildSupervisor>,
    entry: Arc<LiveChildEntry>,
    stdout: Option<BufReader<ChildStdout>>,
    stderr: Option<ChildStderr>,
    max_frame_bytes: usize,
    max_stderr_bytes: usize,
}

impl SupervisedChild {
    pub fn pid(&self) -> u32 {
        self.entry.pid
    }

    pub(crate) fn entry_id(&self) -> u64 {
        self.entry.id
    }

    pub(crate) fn supervisor(&self) -> &Arc<ChildSupervisor> {
        &self.supervisor
    }

    pub fn profile(&self) -> ManagedChildProfile {
        self.entry.profile
    }

    pub fn record(&self) -> Option<&ChildRecord> {
        self.entry.record.as_ref()
    }

    pub fn write_ndjson_line(&mut self, line: &str) -> Result<(), SupervisorError> {
        if line.len() > self.max_frame_bytes {
            return Err(SupervisorError::FrameTooLarge {
                limit: self.max_frame_bytes,
            });
        }
        if line.bytes().any(|b| matches!(b, b'\n' | b'\r' | 0)) {
            return Err(SupervisorError::InvalidFrame(
                "NDJSON frame must not contain newline, CR, or NUL bytes".to_owned(),
            ));
        }
        let mut guard = self
            .entry
            .stdin
            .lock()
            .map_err(|_| SupervisorError::Io("stdin lock poisoned".to_owned()))?;
        let Some(stdin) = guard.as_mut() else {
            return Err(SupervisorError::Io("child stdin already closed".to_owned()));
        };
        stdin
            .write_all(line.as_bytes())
            .and_then(|()| stdin.write_all(b"\n"))
            .and_then(|()| stdin.flush())
            .map_err(|e| SupervisorError::Io(format!("write child stdin: {e}")))
    }

    pub fn close_stdin(&self) {
        self.entry.close_stdin();
    }

    /// Reads one newline-delimited frame from stdout with a strict byte ceiling.
    /// Prevents OOM from malformed or unbounded output without newlines.
    pub fn read_ndjson_line(&mut self) -> Result<Option<String>, SupervisorError> {
        let Some(reader) = self.stdout.as_mut() else {
            return Ok(None);
        };
        read_bounded_line(reader, self.max_frame_bytes)
    }

    pub fn read_stderr_bounded(&mut self) -> Result<String, SupervisorError> {
        let Some(stderr) = self.stderr.as_mut() else {
            return Ok(String::new());
        };
        let mut buf = Vec::new();
        stderr
            .take(self.max_stderr_bytes as u64)
            .read_to_end(&mut buf)
            .map_err(|e| SupervisorError::Io(format!("read child stderr: {e}")))?;
        Ok(String::from_utf8_lossy(&buf).into_owned())
    }

    pub fn has_live_handle(&self) -> bool {
        self.entry.is_live()
    }

    pub fn try_wait(&mut self) -> Result<Option<ExitStatus>, SupervisorError> {
        let mut guard = self
            .entry
            .state
            .lock()
            .map_err(|_| SupervisorError::Io("child state lock poisoned".to_owned()))?;
        match *guard {
            ChildHandleState::Exited(status) => Ok(Some(status)),
            ChildHandleState::ReapTimedOut => Ok(None),
            ChildHandleState::Live(ref mut child) => {
                #[cfg(target_os = "linux")]
                if self.entry.in_own_process_group
                    && super::identity::is_process_defunct_linux(self.entry.pid)
                {
                    super::cleanup::kill_pinned_group_before_reap(self.entry.pid);
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        *guard = ChildHandleState::Exited(status);
                        drop(guard);
                        self.supervisor.remove_live_entry(self.entry.id);
                        self.entry.finish_confirmed_exit(&self.supervisor.registry);
                        Ok(Some(status))
                    }
                    Ok(None) => Ok(None),
                    Err(err) => Err(SupervisorError::Io(format!("try_wait child: {err}"))),
                }
            }
        }
    }

    pub fn shutdown(self, grace_override: Option<Duration>) -> ShutdownOutcome {
        self.supervisor.remove_live_entry(self.entry.id);
        self.entry.terminate_and_unregister(
            &self.supervisor.registry,
            grace_override,
            DEFAULT_KILL_REAP_TIMEOUT,
        )
    }
}

impl Drop for SupervisedChild {
    fn drop(&mut self) {
        if self.has_live_handle() {
            self.supervisor.remove_live_entry(self.entry.id);
            let _ = self.entry.terminate_and_unregister(
                &self.supervisor.registry,
                Some(Duration::ZERO),
                DEFAULT_KILL_REAP_TIMEOUT,
            );
        }
    }
}
