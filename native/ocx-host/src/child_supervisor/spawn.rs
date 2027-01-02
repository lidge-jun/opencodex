use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::OwnedSemaphorePermit;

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

pub(crate) struct LiveChildEntry {
    pub id: u64,
    pub pid: u32,
    pub profile: ManagedChildProfile,
    pub record: Option<ChildRecord>,
    pub in_own_process_group: bool,
    pub grace_timeout: Duration,
    pub stdin: Mutex<Option<ChildStdin>>,
    pub child: Mutex<Option<Child>>,
    pub exited_status: Mutex<Option<ExitStatus>>,
    pub permit: Mutex<Option<OwnedSemaphorePermit>>,
}

impl LiveChildEntry {
    pub(crate) fn close_stdin(&self) {
        if let Ok(mut guard) = self.stdin.lock() {
            let _ = guard.take();
        }
    }

    pub(crate) fn send_signal(&self, signal: SignalKind) {
        let live = self.child.lock().ok().is_some_and(|guard| guard.is_some());
        if !live {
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
        if let Ok(mut guard) = self.child.lock()
            && let Some(child) = guard.as_mut()
        {
            let _ = child.kill();
        }
    }

    pub(crate) fn poll_exit_and_unregister(
        &self,
        registry: &Mutex<ChildRegistry>,
    ) -> Option<ExitStatus> {
        let mut guard = self.child.lock().ok()?;
        let child = guard.as_mut()?;
        #[cfg(target_os = "linux")]
        if self.in_own_process_group && super::identity::is_process_defunct_linux(self.pid) {
            super::cleanup::kill_pinned_group_before_reap(self.pid);
        }
        let status = child.try_wait().ok().flatten()?;
        let _ = guard.take();
        drop(guard);
        self.finish_confirmed_exit(Some(status), registry);
        Some(status)
    }

    pub(crate) fn finish_confirmed_exit(
        &self,
        status: Option<ExitStatus>,
        registry: &Mutex<ChildRegistry>,
    ) {
        if let Some(st) = status
            && let Ok(mut cached) = self.exited_status.lock()
        {
            *cached = Some(st);
        }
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
        let mut child_opt = self.child.lock().ok().and_then(|mut guard| guard.take());
        let outcome = match child_opt.as_mut() {
            Some(child) => terminate_live_child(
                child,
                self.in_own_process_group,
                grace_override.unwrap_or(self.grace_timeout),
                kill_reap_budget,
            ),
            None => ShutdownOutcome::AlreadyExited,
        };
        match outcome {
            ShutdownOutcome::GracefulExit(status) | ShutdownOutcome::KilledAfterGrace(status) => {
                self.finish_confirmed_exit(Some(status), registry);
            }
            ShutdownOutcome::AlreadyExited => {
                self.finish_confirmed_exit(None, registry);
            }
            ShutdownOutcome::ReapTimeout => {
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
    let still_running = initial_exit.is_none() && record.is_some();
    let entry = Arc::new(LiveChildEntry {
        id: entry_id,
        pid,
        profile: spec.profile,
        record: record.clone(),
        in_own_process_group,
        grace_timeout: spec.grace_timeout,
        stdin: Mutex::new(stdin),
        child: Mutex::new(still_running.then_some(child)),
        exited_status: Mutex::new(initial_exit),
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
        self.entry
            .child
            .lock()
            .ok()
            .is_some_and(|guard| guard.is_some())
    }

    pub fn try_wait(&mut self) -> Result<Option<ExitStatus>, SupervisorError> {
        if let Ok(cached) = self.entry.exited_status.lock()
            && let Some(status) = *cached
        {
            return Ok(Some(status));
        }
        let mut guard = self
            .entry
            .child
            .lock()
            .map_err(|_| SupervisorError::Io("child lock poisoned".to_owned()))?;
        let Some(child) = guard.as_mut() else {
            return Ok(self
                .entry
                .exited_status
                .lock()
                .ok()
                .and_then(|cached| *cached));
        };
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = guard.take();
                drop(guard);
                self.supervisor.remove_live_entry(self.entry.id);
                self.entry
                    .finish_confirmed_exit(Some(status), &self.supervisor.registry);
                Ok(Some(status))
            }
            Ok(None) => Ok(None),
            Err(err) => Err(SupervisorError::Io(format!("try_wait child: {err}"))),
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

pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, SupervisorError> {
    let mut line = Vec::new();
    loop {
        let available = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(SupervisorError::Io(format!("read child stdout: {err}"))),
        };
        if available.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            if line.len() + nl_pos > max_bytes {
                reader.consume(nl_pos + 1);
                return Err(SupervisorError::FrameTooLarge { limit: max_bytes });
            }
            line.extend_from_slice(&available[..nl_pos]);
            reader.consume(nl_pos + 1);
            break;
        }
        if line.len() + available.len() > max_bytes {
            let consumed = available.len();
            reader.consume(consumed);
            return Err(SupervisorError::FrameTooLarge { limit: max_bytes });
        }
        line.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
    }
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    if line.contains(&0) {
        return Err(SupervisorError::InvalidFrame(
            "child stdout frame contained NUL byte".to_owned(),
        ));
    }
    let text = String::from_utf8(line).map_err(|_| {
        SupervisorError::InvalidFrame("child stdout frame is not valid UTF-8".into())
    })?;
    Ok(Some(text))
}
