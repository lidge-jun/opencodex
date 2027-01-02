use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use super::SupervisorError;
use super::registry::{
    ChildRecord, ChildRegistry, ProcessObservation, is_valid_child_pid, observe_process,
    parse_registry, read_registry_raw, start_identity_of,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalKind {
    Term,
    Kill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalOutcome {
    Delivered,
    NotFound,
}

#[derive(Debug, Clone)]
pub struct ReapConfig {
    pub disable_orphan_cleanup: bool,
    pub term_grace: Duration,
    pub total_deadline: Duration,
    pub poll_interval: Duration,
}

impl Default for ReapConfig {
    fn default() -> Self {
        Self {
            disable_orphan_cleanup: false,
            term_grace: Duration::from_millis(250),
            total_deadline: Duration::from_millis(1_500),
            poll_interval: Duration::from_millis(10),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReapReport {
    pub inspected: usize,
    pub already_exited: usize,
    pub terminated: usize,
    pub skipped: usize,
    pub unconfirmed: usize,
    pub disabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShutdownOutcome {
    AlreadyExited,
    GracefulExit(ExitStatus),
    KilledAfterGrace(ExitStatus),
    ReapTimeout,
}

#[expect(
    clippy::disallowed_methods,
    reason = "designated safe OS signal command boundary under forbid(unsafe_code)"
)]
fn build_signal_command(program: &Path) -> Command {
    Command::new(program)
}

#[cfg(unix)]
fn resolve_unix_kill_binary() -> Result<&'static Path, SupervisorError> {
    for candidate in ["/bin/kill", "/usr/bin/kill"] {
        let path = Path::new(candidate);
        if path.is_file() {
            return Ok(path);
        }
    }
    Err(SupervisorError::SignalUnavailable(
        "system kill binary not found at /bin/kill or /usr/bin/kill".to_owned(),
    ))
}

#[cfg(windows)]
fn resolve_windows_taskkill() -> std::path::PathBuf {
    std::path::PathBuf::from(r"C:\Windows\System32\taskkill.exe")
}

/// Signal one verified PID (never a process group). Used by startup orphan recovery
/// where a numeric PGID could outlive its leader and be reused.
pub fn signal_verified_pid(pid: u32, signal: SignalKind) -> Result<SignalOutcome, SupervisorError> {
    if !is_valid_child_pid(pid) || pid == std::process::id() {
        return Err(SupervisorError::InvalidConfig(format!(
            "refusing to signal unsafe PID {pid}"
        )));
    }
    #[cfg(unix)]
    {
        let bin = resolve_unix_kill_binary()?;
        let sig_name = match signal {
            SignalKind::Term => "TERM",
            SignalKind::Kill => "KILL",
        };
        let status = build_signal_command(bin)
            .args(["-s", sig_name, "--", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| SupervisorError::Io(format!("invoke kill for pid {pid}: {e}")))?;
        if status.success() {
            Ok(SignalOutcome::Delivered)
        } else {
            Ok(SignalOutcome::NotFound)
        }
    }
    #[cfg(windows)]
    {
        let bin = resolve_windows_taskkill();
        let pid_str = pid.to_string();
        let args = match signal {
            SignalKind::Term => vec!["/PID", &pid_str],
            SignalKind::Kill => vec!["/PID", &pid_str, "/F"],
        };
        let status = build_signal_command(&bin)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| SupervisorError::Io(format!("invoke taskkill for pid {pid}: {e}")))?;
        if status.success() {
            Ok(SignalOutcome::Delivered)
        } else {
            Ok(SignalOutcome::NotFound)
        }
    }
}

/// Signal an owned child's process group while the live `std::process::Child` handle
/// pins the leader PID in the process table (preventing PID reuse before `wait`).
pub fn signal_owned_process_group(
    leader_pid: u32,
    signal: SignalKind,
) -> Result<SignalOutcome, SupervisorError> {
    if !is_valid_child_pid(leader_pid) || leader_pid == std::process::id() {
        return Err(SupervisorError::InvalidConfig(format!(
            "refusing to signal unsafe process group {leader_pid}"
        )));
    }
    #[cfg(unix)]
    {
        let bin = resolve_unix_kill_binary()?;
        let sig_name = match signal {
            SignalKind::Term => "TERM",
            SignalKind::Kill => "KILL",
        };
        let neg_pgid = format!("-{leader_pid}");
        let status = build_signal_command(bin)
            .args(["-s", sig_name, "--", &neg_pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| SupervisorError::Io(format!("invoke kill for pgid {leader_pid}: {e}")))?;
        if status.success() {
            Ok(SignalOutcome::Delivered)
        } else {
            Ok(SignalOutcome::NotFound)
        }
    }
    #[cfg(windows)]
    {
        let bin = resolve_windows_taskkill();
        let pid_str = leader_pid.to_string();
        let args = match signal {
            SignalKind::Term => vec!["/PID", &pid_str, "/T"],
            SignalKind::Kill => vec!["/PID", &pid_str, "/T", "/F"],
        };
        let status = build_signal_command(&bin)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| {
                SupervisorError::Io(format!("invoke taskkill tree for pid {leader_pid}: {e}"))
            })?;
        if status.success() {
            Ok(SignalOutcome::Delivered)
        } else {
            Ok(SignalOutcome::NotFound)
        }
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn probe_pid_eperm_or_alive_unix(pid: u32) -> bool {
    if !super::identity::is_valid_pid(pid) {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    let Ok(bin) = resolve_unix_kill_binary() else {
        return true;
    };
    let Ok(out) = build_signal_command(bin)
        .env("LC_ALL", "C")
        .args(["-s", "0", "--", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
    else {
        return true;
    };
    if out.status.success() {
        return true;
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
    stderr.contains("not permitted") || stderr.contains("eperm")
}

#[cfg(target_os = "linux")]
fn process_group_is_alive(leader_pid: u32) -> bool {
    if !is_valid_child_pid(leader_pid) || leader_pid == std::process::id() {
        return false;
    }
    let Ok(bin) = resolve_unix_kill_binary() else {
        return false;
    };
    let neg_pgid = format!("-{leader_pid}");
    build_signal_command(bin)
        .args(["-s", "0", "--", &neg_pgid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn owner_is_exited(row: &ChildRecord, registry: &ChildRegistry) -> bool {
    observe_process(
        row.owner_pid,
        &row.owner_start_id,
        &row.owner_scope,
        &registry.own_scope,
    ) == ProcessObservation::Exited
}

/// Startup orphan reaper implementing U-20b crash recovery:
/// - Never sweeps lockless homes.
/// - Never kills a live owner's child, a cross-namespace/other-home record, or a recycled PID.
/// - Re-verifies disk registry identity, owner exit, and child `startId` right before each signal.
/// - Removes only records whose exit is positively confirmed; unconfirmed records suspend launches.
pub fn reap_orphans(
    registry: &mut ChildRegistry,
    config: &ReapConfig,
) -> Result<ReapReport, SupervisorError> {
    let result = reap_orphans_inner(registry, config);
    if result.is_err() {
        registry.block();
    }
    result
}

fn reap_orphans_inner(
    registry: &mut ChildRegistry,
    config: &ReapConfig,
) -> Result<ReapReport, SupervisorError> {
    if registry.lock_unsupported {
        registry.verify_unchanged_on_disk()?;
        return Ok(ReapReport::default());
    }

    let raw = read_registry_raw(&registry.path)?;
    let records = parse_registry(raw.as_deref())?;
    registry.last_written_bytes = raw;
    registry.children = records.clone();

    let mut report = ReapReport {
        inspected: records.len(),
        disabled: config.disable_orphan_cleanup,
        ..ReapReport::default()
    };
    if config.disable_orphan_cleanup || records.is_empty() {
        return Ok(report);
    }

    let mut pending = records.clone();
    let mut signalled: Vec<ChildRecord> = Vec::new();
    let own_pid = std::process::id();

    for row in &records {
        if !registry.may_retire(row) {
            report.skipped += 1;
            continue;
        }
        match observe_process(
            row.pid,
            &row.start_id,
            &row.owner_scope,
            &registry.own_scope,
        ) {
            ProcessObservation::Exited => {
                pending.retain(|p| !p.same_identity(row));
                report.already_exited += 1;
                continue;
            }
            ProcessObservation::Unknown => {
                report.skipped += 1;
                continue;
            }
            ProcessObservation::Running => {}
        }

        if row.pid == own_pid
            || row.boot_id != registry.own_boot_id
            || !owner_is_exited(row, registry)
        {
            report.skipped += 1;
            continue;
        }

        if registry.verify_unchanged_on_disk().is_err() {
            registry.block();
            return Err(SupervisorError::RegistryReplaced);
        }
        if !owner_is_exited(row, registry)
            || start_identity_of(row.pid).as_deref() != Some(row.start_id.as_str())
        {
            continue;
        }

        let initial_signal = if config.term_grace.is_zero() {
            SignalKind::Kill
        } else {
            SignalKind::Term
        };
        let _ = signal_verified_pid(row.pid, initial_signal);
        signalled.push(row.clone());
    }

    let sweep_start = Instant::now();
    let total_deadline = sweep_start + config.total_deadline;
    let poll_step = config.poll_interval.max(Duration::from_millis(5));

    if !config.term_grace.is_zero() && !signalled.is_empty() {
        let grace_deadline = (sweep_start + config.term_grace).min(total_deadline);
        poll_signalled_until(
            &mut signalled,
            &mut pending,
            &mut report,
            registry,
            grace_deadline,
            poll_step,
        );

        for row in &signalled {
            if registry.verify_unchanged_on_disk().is_err() {
                registry.block();
                return Err(SupervisorError::RegistryReplaced);
            }
            if owner_is_exited(row, registry)
                && start_identity_of(row.pid).as_deref() == Some(row.start_id.as_str())
            {
                let _ = signal_verified_pid(row.pid, SignalKind::Kill);
            }
        }
    }

    if !signalled.is_empty() {
        poll_signalled_until(
            &mut signalled,
            &mut pending,
            &mut report,
            registry,
            total_deadline,
            poll_step,
        );
    }

    if !pending.is_empty() {
        registry.unconfirmed = pending.iter().cloned().map(|r| (r, false)).collect();
        report.unconfirmed = registry.unconfirmed.len();
    }

    if pending.len() != registry.children.len() {
        registry.save_children(pending)?;
    }

    Ok(report)
}

fn poll_signalled_until(
    signalled: &mut Vec<ChildRecord>,
    pending: &mut Vec<ChildRecord>,
    report: &mut ReapReport,
    registry: &ChildRegistry,
    deadline: Instant,
    poll_step: Duration,
) {
    loop {
        signalled.retain(|row| {
            let obs = observe_process(
                row.pid,
                &row.start_id,
                &row.owner_scope,
                &registry.own_scope,
            );
            if obs == ProcessObservation::Exited {
                pending.retain(|p| !p.same_identity(row));
                report.terminated += 1;
                false
            } else {
                true
            }
        });
        if signalled.is_empty() || Instant::now() >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        thread::sleep(poll_step.min(remaining));
    }
}

/// Grace-to-kill drain and zombie reap for an owned live `std::process::Child`.
pub fn terminate_live_child(
    child: &mut Child,
    in_own_process_group: bool,
    grace_budget: Duration,
    kill_reap_budget: Duration,
) -> ShutdownOutcome {
    let pid = child.id();
    #[cfg(target_os = "linux")]
    if in_own_process_group && super::identity::is_process_defunct_linux(pid) {
        kill_pinned_group_before_reap(pid);
    }
    if let Ok(Some(status)) = child.try_wait() {
        return ShutdownOutcome::GracefulExit(status);
    }

    let poll_step = Duration::from_millis(10);

    if !grace_budget.is_zero() {
        if in_own_process_group {
            let _ = signal_owned_process_group(pid, SignalKind::Term);
        } else {
            let _ = signal_verified_pid(pid, SignalKind::Term);
        }
        let grace_deadline = Instant::now() + grace_budget;
        loop {
            #[cfg(target_os = "linux")]
            if in_own_process_group && super::identity::is_process_defunct_linux(pid) {
                // Leader zombie still pins `pid` until `try_wait()`, making `-pid` PGID kill reuse-safe.
                let _ = signal_owned_process_group(pid, SignalKind::Kill);
                if let Ok(Some(status)) = child.try_wait() {
                    return ShutdownOutcome::GracefulExit(status);
                }
            }
            if let Ok(Some(status)) = child.try_wait() {
                return ShutdownOutcome::GracefulExit(status);
            }
            if Instant::now() >= grace_deadline {
                break;
            }
            let rem = grace_deadline.saturating_duration_since(Instant::now());
            thread::sleep(poll_step.min(rem));
        }
    }

    if in_own_process_group {
        let _ = signal_owned_process_group(pid, SignalKind::Kill);
    }
    let _ = child.kill();

    let kill_deadline = Instant::now() + kill_reap_budget.max(Duration::from_millis(50));
    let mut final_status = None;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            final_status = Some(status);
            break;
        }
        if Instant::now() >= kill_deadline {
            break;
        }
        let rem = kill_deadline.saturating_duration_since(Instant::now());
        thread::sleep(poll_step.min(rem));
    }

    match final_status {
        Some(status) => ShutdownOutcome::KilledAfterGrace(status),
        None => ShutdownOutcome::ReapTimeout,
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn kill_pinned_group_before_reap(leader_pid: u32) {
    if process_group_is_alive(leader_pid) {
        let _ = signal_owned_process_group(leader_pid, SignalKind::Kill);
    }
}
