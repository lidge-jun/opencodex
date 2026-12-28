//! \`ocx-child replant\` and \`ocx-child install-plant\`: replace the managed planted binary under one
//! plant-wide protocol.
//!
//! Both run from a verified staged copy beside the plant (\`.ocx-child.staged-<id>\` in the managed
//! directory), written by the Home's staging script, so the build that replaces the plant is the
//! build that does the work and has already proved it runs on this machine. One case differs: an
//! older staged build that does not decide idleness again at the swap (it does not know
//! \`--supports-staged\`) is put in place by the installed plant, with \`--staged <file name>\`.
//!
//! Locks, always in this order: the home's lifecycle lock (replant only), then the plant-wide
//! transaction lock beside the plant (held to the end, so install-plant, purge and another home's
//! replant wait), then the plant in-use lock exclusive and without waiting (Busy: another relay
//! runs from the plant). Purge takes the transaction lock after its own lifecycle lock and never
//! waits on the in-use lock, so no wait cycle exists. The daemon start gate is taken after the
//! transaction lock and before the in-use lock, for the moment a build is activated: a relay
//! started by hand takes neither of the first two, but it cannot bind while the gate is held. Locks are opened by std, which marks them
//! close-on-exec, so the relay replant starts never inherits them.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::build_identity::{BUILD_VERSION, RunningIdentity, file_sha256};
use crate::cli::{RestartError, current_paths, restart_locked, rollback_pending};
use crate::daemon::{
    LocalHealthz, StopError, is_port_bound, probe_local_healthz, stop_owned_daemon_mode,
    stop_replant_daemon,
};
use crate::journal::validate_existing_journal_paths;
use crate::platform::{
    FileLock, LockAcquireError, PLANT_IN_USE_LOCK, PLANT_TRANSACTION_LOCK,
    is_managed_plant_location, process_is_alive, resolve_user_home,
};
use crate::relay_auth::is_valid_link_id;
pub use crate::replant_transaction::TRANSACTION_RECORD;
use crate::replant_transaction::{
    Kept, clear_transaction, pending_swap, read_transaction, record_swap, settle, sync_dir,
};
use crate::state::{ChildPaths, ChildStateV1, StateReadOutcome, read_child_state};

pub const STAGED_PREFIX: &str = ".ocx-child.staged-";
pub const OLD_PREFIX: &str = ".ocx-child.old-";
const SCHEMA: &str = "ocx-child-replant/1";

/// Exit codes (printed outcome in parentheses).
pub const EXIT_OK: u8 = 0; // replanted | restarted | up-to-date | installed
pub const EXIT_FAILED: u8 = 1; // failed
pub const EXIT_USAGE: u8 = 2;
pub const EXIT_UNSAFE: u8 = 3; // refused: not a staged build in the managed directory, or unsupported
pub const EXIT_DIGEST: u8 = 4; // refused: staged-digest-mismatch
pub const EXIT_LINK: u8 = 5; // refused: child-link-mismatch
pub const EXIT_BUSY: u8 = 6; // refused: relay-busy | activity-unknown | plant-in-use
pub const EXIT_ROLLED_BACK: u8 = 7; // rolled-back
pub const EXIT_RECORDS: u8 = 8; // refused: child-state-unreadable | child-journal-unreadable | replant-record-unreadable

#[derive(Default, Clone)]
struct Report {
    code: u8,
    outcome: &'static str,
    reason: Option<String>,
    from: Option<String>,
    to: Option<String>,
    pid: Option<u32>,
    /// The version the proven relay gave. It is not this process when the plant does the swap.
    build: Option<Box<str>>,
}

impl Report {
    fn refused(code: u8, reason: &str) -> Self {
        Self {
            code,
            outcome: "refused",
            reason: Some(reason.to_owned()),
            ..Self::default()
        }
    }
    fn failed(reason: impl Into<String>) -> Self {
        Self {
            code: EXIT_FAILED,
            outcome: "failed",
            reason: Some(reason.into()),
            ..Self::default()
        }
    }
    fn emit(self) -> u8 {
        let payload = serde_json::json!({
            "schema": SCHEMA,
            "outcome": self.outcome,
            "reason": self.reason,
            "fromSha256": self.from,
            "toSha256": self.to,
            "buildVersion": self.build,
            "pid": self.pid,
        });
        // The Home may have hung up. The transaction is settled by now, so a lost answer must not
        // change how this process ends; the next replant reports the build that runs.
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{payload}").and_then(|()| out.flush());
        self.code
    }
}

struct Args {
    sha256: String,
    expect_link: Option<String>,
    ignore_activity: bool,
    staged: Option<String>,
}

fn parse_args(args: &[String], replant: bool) -> Option<Args> {
    let mut sha256 = None;
    let mut expect_link = None;
    let mut ignore_activity = false;
    let mut staged = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--sha256" if sha256.is_none() => {
                sha256 = args.get(i + 1).cloned();
                i += 2;
            }
            "--expect-link" if replant && expect_link.is_none() => {
                expect_link = args.get(i + 1).cloned();
                i += 2;
            }
            "--staged" if replant && staged.is_none() => {
                staged = Some(args.get(i + 1).cloned()?);
                i += 2;
            }
            "--ignore-activity" if replant => {
                ignore_activity = true;
                i += 1;
            }
            "--json" => i += 1,
            _ => return None,
        }
    }
    let sha256 = sha256.filter(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })?;
    if replant && !expect_link.as_deref().is_some_and(is_valid_link_id) {
        return None;
    }
    Some(Args {
        sha256,
        expect_link,
        ignore_activity,
        staged,
    })
}

/// The staged copy and the managed plant it replaces, both verified. This process runs from the
/// staged copy, or from the plant when the caller names the copy.
struct Staged {
    path: PathBuf,
    dir: PathBuf,
    dest: PathBuf,
}

fn verify_staged(expected: &str, named: Option<&str>) -> Result<Staged, Report> {
    let identity = RunningIdentity::capture();
    let Some(own) = identity.path.clone() else {
        return Err(Report::refused(EXIT_UNSAFE, "staged-path-unknown"));
    };
    if named.is_some() && own.file_name() != Some("ocx-child".as_ref()) {
        return Err(Report::refused(EXIT_UNSAFE, "not-the-managed-plant"));
    }
    // Only a staged name passes the check below, so a named copy is always beside the plant.
    let path = named.map_or(own.clone(), |name| own.with_file_name(name));
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let suffix_ok = name.strip_prefix(STAGED_PREFIX).is_some_and(|id| {
        !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
    });
    let regular = fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file());
    let Some(dir) = path.parent().map(Path::to_path_buf) else {
        return Err(Report::refused(EXIT_UNSAFE, "not-a-staged-build"));
    };
    if !suffix_ok || !regular {
        return Err(Report::refused(EXIT_UNSAFE, "not-a-staged-build"));
    }
    let dest = dir.join("ocx-child");
    if !matches!(
        is_managed_plant_location(&dest, &resolve_user_home(), None),
        Ok(true)
    ) {
        return Err(Report::refused(EXIT_UNSAFE, "not-the-managed-plant"));
    }
    // The file at the staged path carries the expected digest, and so does the image running now
    // when it is that file.
    if (named.is_none() && identity.sha256.as_deref() != Some(expected))
        || file_sha256(&path).as_deref() != Some(expected)
    {
        return Err(Report::refused(EXIT_DIGEST, "staged-digest-mismatch"));
    }
    Ok(Staged { path, dir, dest })
}

fn transaction_lock(dir: &Path) -> Result<FileLock, Report> {
    FileLock::acquire_in_existing_dir(&dir.join(PLANT_TRANSACTION_LOCK), true)
        .map_err(|_| Report::failed("plant-transaction-lock-unavailable"))
}

fn record_refusal(why: &str) -> Report {
    eprintln!("replant refused: {why}; it was kept");
    Report::refused(EXIT_RECORDS, "replant-record-unreadable")
}

#[cfg(debug_assertions)]
fn test_fail_verify() -> bool {
    crate::config::var("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY").as_deref() == Ok("1")
}
#[cfg(not(debug_assertions))]
fn test_fail_verify() -> bool {
    false
}

/// Restart this home's relay from the plant (the caller holds the lifecycle lock).
fn restart_relay(paths: &ChildPaths, exe: &Path) -> Result<(u32, u16), RestartError> {
    #[cfg(debug_assertions)]
    if crate::config::var("OCX_CHILD_TEST_REPLANT_FAIL_RESTART").as_deref() == Ok("1") {
        return Err("test hook: restart refused".to_owned().into());
    }
    restart_locked(paths, Some(exe))
}

/// This home's port is already served by a committed ocx-child relay, whoever started it.
fn is_served(paths: &ChildPaths) -> bool {
    attached_state(paths).is_some_and(|state| {
        probe_local_healthz(state.listen_port, Duration::from_millis(500)).is_some_and(|h| {
            h.service == "opencodex"
                && h.ephemeral_child == Some(true)
                && h.port == state.listen_port
                && h.generation_committed == Some(true)
        })
    })
}

/// This home's relay was stopped: leave one serving from the build in the plant's place, unless
/// another already serves. The error means the Child has no relay.
fn serve_in_place(paths: &ChildPaths, staged: &Staged) -> Result<(), String> {
    if is_served(paths) {
        return Ok(());
    }
    match restart_relay(paths, &staged.dest) {
        Err(m) if !is_served(paths) => Err(m.message),
        _ => Ok(()),
    }
}

/// A refusal after this home's relay was stopped. A Child left without a relay is the outcome,
/// never hidden behind the refusal.
fn refuse_after_restart(paths: &ChildPaths, staged: &Staged, refusal: Report) -> Report {
    match serve_in_place(paths, staged) {
        Ok(()) => refusal,
        Err(m) => Report {
            from: refusal.from,
            to: refusal.to,
            ..Report::failed(format!(
                "relay-restart-failed: {m} (after {})",
                refusal.reason.as_deref().unwrap_or("refusal")
            ))
        },
    }
}

fn owned_health(state: &ChildStateV1) -> Option<LocalHealthz> {
    probe_local_healthz(state.listen_port, Duration::from_millis(500)).filter(|h| {
        h.service == "opencodex"
            && h.ephemeral_child == Some(true)
            && h.port == state.listen_port
            && state.daemon_pid.is_none_or(|pid| pid == h.pid)
    })
}

/// The running relay proves it serves \`expected\` from the plant (and is the PID just started).
/// Returns its PID and the version it gives.
fn runs_expected(
    state: &ChildStateV1,
    expected: &str,
    pid: Option<u32>,
) -> Option<(u32, Option<Box<str>>)> {
    let health = owned_health(state)?;
    let pid = expected_running_pid(&health, expected, pid)?;
    Some((pid, health.build_version.map(Into::into)))
}

fn expected_running_pid(health: &LocalHealthz, expected: &str, pid: Option<u32>) -> Option<u32> {
    let ok = health.generation_committed == Some(true)
        && health.binary_sha256.as_deref() == Some(expected)
        && health.exe_replaced == Some(false)
        && pid.is_none_or(|p| p == health.pid);
    ok.then_some(health.pid)
}

fn attached_state(paths: &ChildPaths) -> Option<ChildStateV1> {
    match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.pending_operation.is_none() => Some(*st),
        _ => None,
    }
}

/// The report for a relay that was not stopped.
fn stop_refusal(e: StopError, report: Report) -> Report {
    let busy = |reason: &str| Report {
        code: EXIT_BUSY,
        outcome: "refused",
        reason: Some(reason.to_owned()),
        ..Report::default()
    };
    let base = match e {
        StopError::Busy(_) => busy("relay-busy"),
        StopError::ActivityUnknown => busy("activity-unknown"),
        StopError::Other(m) => Report::failed(format!("relay-stop-failed: {m}")),
    };
    Report {
        from: report.from,
        to: report.to,
        ..base
    }
}

/// Block every relay start of this home. Dropped before the relay is started again.
fn start_gate(paths: &ChildPaths) -> Result<FileLock, StopError> {
    FileLock::acquire_blocking(&paths.child_dir.join("daemon-start.lock"))
        .map_err(|_| StopError::Other("daemon startup gate unavailable".to_owned()))
}

/// Decide idleness again at the last moment before a build is activated, with every relay start
/// held off. The first decision stopped the relay this process knew; a relay started by hand since
/// then holds no lifecycle lock and may already carry a turn. It gets the same question as the
/// first one: idle or refused, unless the operator overrides activity.
fn hold_idle(paths: &ChildPaths, if_idle: bool) -> Result<FileLock, StopError> {
    let gate = start_gate(paths)?;
    let state = attached_state(paths).ok_or(StopError::ActivityUnknown)?;
    match stop_owned_daemon_mode(&state, if_idle) {
        Ok(()) => Ok(gate),
        Err(StopError::ActivityUnknown) => {
            let in_flight = probe_local_healthz(state.listen_port, Duration::from_millis(500))
                .and_then(|h| h.relay_in_flight)
                .unwrap_or(0);
            Err(if in_flight > 0 {
                StopError::Busy(in_flight)
            } else {
                StopError::ActivityUnknown
            })
        }
        Err(e) => Err(e),
    }
}

/// The same moment for a rollback, which may stop no relay but the one its replant started: with
/// every start held off, this home's port must be free and its recorded relay gone.
fn hold_vacant(paths: &ChildPaths) -> Result<FileLock, StopError> {
    let gate = start_gate(paths)?;
    attached_state(paths)
        .filter(|state| {
            !is_port_bound(state.listen_port)
                && state.daemon_pid.is_none_or(|pid| !process_is_alive(pid))
        })
        .map(|_| gate)
        .ok_or(StopError::ActivityUnknown)
}

/// The rename that puts a build in the plant's place. Windows refuses it while another process has
/// the file open; the tests raise that error on every platform.
fn activate(build: &Path, plant: &Path, step: &str) -> std::io::Result<()> {
    #[cfg(debug_assertions)]
    if crate::config::var("OCX_CHILD_TEST_REPLANT_LOCKED_PLANT").as_deref() == Ok(step) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "test hook: the plant is open in another process",
        ));
    }
    #[cfg(not(debug_assertions))]
    let _ = step;
    fs::rename(build, plant)
}

/// POSIX: keep the old plant, then rename the staged build over it. Running relays keep the inode
/// they mapped.
fn swap_in(staged: &Staged, from: &str, to: &str, pending: Option<&Kept>) -> Result<Kept, String> {
    let kept = record_swap(&staged.dir, &staged.dest, from, to, pending)?;
    if let Err(e) = activate(&staged.path, &staged.dest, "swap") {
        if pending.is_none() {
            let _ = settle(&staged.dir, &kept);
        }
        return Err(format!("cannot move the staged build into place: {e}"));
    }
    let _ = sync_dir(&staged.dir);
    Ok(kept)
}

/// The build in place is proven. What cannot be removed stays for the next replant to settle.
fn settle_proven(staged: &Staged, kept: Option<&Kept>) {
    if let Some(kept) = kept
        && let Err(e) = settle(&staged.dir, kept)
    {
        eprintln!("{e}; the next replant settles it");
    }
}

pub fn cmd_replant(args: &[String]) -> u8 {
    // Asked by the Home's script before it picks the build that does the swap. Builds that do not
    // decide idleness again at the swap answer with their usage and exit 2.
    if !cfg!(windows) && args == ["--supports-staged"] {
        return EXIT_OK;
    }
    let Some(args) = parse_args(args, true) else {
        eprintln!(
            "Usage: ocx-child replant --sha256 <hex> --expect-link <link id> [--staged <file name>] [--ignore-activity] [--json]"
        );
        return EXIT_USAGE;
    };
    if cfg!(windows) {
        return Report::refused(EXIT_UNSAFE, "windows-unsupported").emit();
    }
    replant(&args).emit()
}

fn replant(args: &Args) -> Report {
    let expected = args.sha256.as_str();
    let staged = match verify_staged(expected, args.staged.as_deref()) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let paths = current_paths();
    let Ok(_lifecycle) = FileLock::acquire_blocking(&paths.lock_file) else {
        return Report::failed("lifecycle-lock-unavailable");
    };
    let _transaction = match transaction_lock(&staged.dir) {
        Ok(l) => l,
        Err(r) => return r,
    };
    if !matches!(rollback_pending(&paths), Ok(false)) {
        return Report::failed("attach-recovery-pending");
    }
    // The build that takes over must be able to read what the current one recorded. Refused before
    // the relay is stopped, so the Child stays up on the build that wrote it.
    let state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.pending_operation.is_none() => *st,
        StateReadOutcome::Invalid(e) => {
            eprintln!("{}", e.refusal("replant", &paths.state_file));
            return Report::refused(EXIT_RECORDS, "child-state-unreadable");
        }
        _ => return Report::failed("child-not-attached"),
    };
    if Some(state.link_id.as_str()) != args.expect_link.as_deref() {
        return Report::refused(EXIT_LINK, "child-link-mismatch");
    }
    match validate_existing_journal_paths(&paths) {
        Ok(true) => {}
        Ok(false) => return Report::refused(EXIT_RECORDS, "child-journal-unreadable"),
        Err(e) => {
            eprintln!("replant refused: {e}; the journal was kept");
            return Report::refused(EXIT_RECORDS, "child-journal-unreadable");
        }
    }
    let Some(from_sha) = file_sha256(&staged.dest) else {
        return Report::failed("not-planted");
    };
    let from = Some(from_sha.clone());
    // This run settles an interrupted one: it proves its own build, or restores the last proven one.
    let proven = || runs_expected(&state, &from_sha, None).is_some();
    let pending = match pending_swap(&staged.dir, &from_sha, proven) {
        Ok(pending) => pending,
        Err(e) => return record_refusal(&e),
    };
    let needs_swap = from.as_deref() != Some(expected);
    let mut report = Report {
        from: from.clone(),
        to: Some(expected.to_owned()),
        ..Report::default()
    };

    // Up to date only when the running relay itself proves the expected build.
    if !needs_swap && let Some((pid, build)) = runs_expected(&state, expected, None) {
        let _ = fs::remove_file(&staged.path);
        settle_proven(&staged, pending.as_ref());
        return Report {
            code: EXIT_OK,
            outcome: "up-to-date",
            pid: Some(pid),
            build,
            ..report
        };
    }

    // Stop this home's relay. Its own idle-only shutdown decides activity inside the relay; a relay
    // that cannot (older build) is stopped only on the operator's explicit --ignore-activity.
    let if_idle = !args.ignore_activity;
    match stop_owned_daemon_mode(&state, if_idle) {
        Ok(()) => {}
        // Asked to stop and not seen to: it may still be on its way out.
        Err(e @ StopError::Other(_)) => {
            return refuse_after_restart(&paths, &staged, stop_refusal(e, report));
        }
        Err(e) => return stop_refusal(e, report),
    }
    crate::test_hooks::barrier("replant-before-activation");

    let mut old_copy = pending.clone();
    let activated = hold_idle(&paths, if_idle)
        .map_err(|e| stop_refusal(e, report.clone()))
        .and_then(|_gate| {
            if !needs_swap {
                return Ok(());
            }
            // Exclusive, without waiting: another home's relay running from the plant keeps it.
            // Both locks are released for the new relay, which takes them itself; the transaction
            // lock stays held, so no purge or install-plant can run in between.
            let in_use = staged.dir.join(PLANT_IN_USE_LOCK);
            let _in_use = FileLock::acquire_in_existing_dir(&in_use, false).map_err(|e| {
                let reason = if matches!(e, LockAcquireError::Busy) {
                    "plant-in-use"
                } else {
                    "plant-in-use-lock-unavailable"
                };
                Report {
                    code: EXIT_BUSY,
                    outcome: "refused",
                    reason: Some(reason.into()),
                    ..report.clone()
                }
            })?;
            old_copy = Some(
                swap_in(&staged, &from_sha, expected, pending.as_ref()).map_err(Report::failed)?,
            );
            Ok(())
        });
    if let Err(refusal) = activated {
        return refuse_after_restart(&paths, &staged, refusal);
    }

    let started = restart_relay(&paths, &staged.dest);
    let verified = match &started {
        Ok((pid, _)) if !test_fail_verify() => {
            attached_state(&paths).and_then(|st| runs_expected(&st, expected, Some(*pid)))
        }
        _ => None,
    };
    if let Some((pid, build)) = verified {
        settle_proven(&staged, old_copy.as_ref());
        report.pid = Some(pid);
        report.build = build;
        report.outcome = if needs_swap { "replanted" } else { "restarted" };
        return report;
    }
    let (spawned_pid, why) = match started {
        Err(m) => (
            m.spawned_pid,
            format!("new relay did not start: {}", m.message),
        ),
        Ok((pid, _)) => (
            Some(pid),
            "new relay did not prove the expected build".to_owned(),
        ),
    };
    let Some(old) = old_copy else {
        // Nothing to go back to: the same build was only restarted.
        return Report::failed(if is_served(&paths) {
            why
        } else {
            format!("relay-restart-failed: {why}")
        });
    };
    rollback(&paths, &staged, &old, spawned_pid, if_idle, why, report)
}

fn rollback(
    paths: &ChildPaths,
    staged: &Staged,
    old: &Kept,
    spawned_pid: Option<u32>,
    if_idle: bool,
    why: String,
    mut report: Report,
) -> Report {
    let stopped = attached_state(paths)
        .ok_or(StopError::ActivityUnknown)
        .and_then(|state| match spawned_pid {
            Some(pid) => stop_replant_daemon(&state, if_idle, pid),
            None if !is_port_bound(state.listen_port)
                && state.daemon_pid.is_none_or(|pid| !process_is_alive(pid)) =>
            {
                Ok(())
            }
            None => Err(StopError::ActivityUnknown),
        });
    // The recorded swap and the old image stay until a rollback can stop the new relay safely.
    match stopped {
        Ok(()) => {}
        Err(StopError::Other(m)) => {
            let failed = Report {
                from: report.from,
                to: report.to,
                ..Report::failed(format!("rollback-relay-stop-failed: {m} ({why})"))
            };
            return refuse_after_restart(paths, staged, failed);
        }
        Err(e) => return stop_refusal(e, report),
    }
    crate::test_hooks::barrier("replant-before-rollback");
    let gate = match hold_vacant(paths) {
        Ok(gate) => gate,
        // The new relay is stopped, but a relay started by hand came up since, or the port or the
        // gate is taken. Nothing goes back; the record stays for the next replant.
        Err(e) => return refuse_after_restart(paths, staged, stop_refusal(e, report)),
    };
    let Ok(in_use) = FileLock::acquire_in_existing_dir(&staged.dir.join(PLANT_IN_USE_LOCK), false)
    else {
        // Another relay already serves the new build: leave it, and say so.
        drop(gate);
        return refuse_after_restart(
            paths,
            staged,
            Report::failed(format!("rollback-plant-in-use ({why})")),
        );
    };
    let restored = if old.intact() {
        activate(&old.old, &staged.dest, "rollback").map_err(|e| e.to_string())
    } else {
        Err("the kept old build is missing or damaged".to_owned())
    };
    if let Err(e) = restored {
        drop(in_use);
        drop(gate);
        // The old build cannot go back yet. Its copy and the record stay for the next replant, and
        // the build in place serves meanwhile if it can, so the Child is not left without a relay.
        return Report::failed(match serve_in_place(paths, staged) {
            Ok(()) => format!("rollback-failed: {e} ({why}); the new build serves unproven"),
            Err(m) => format!("rollback-relay-down: {e}; {m} ({why})"),
        });
    }
    // Until the restored build is on disk the record stays; the next replant sees it is over.
    if sync_dir(&staged.dir).is_ok() {
        let _ = clear_transaction(&staged.dir);
    }
    drop(in_use);
    drop(gate);
    match restart_relay(paths, &staged.dest) {
        Ok((pid, _)) => {
            report.code = EXIT_ROLLED_BACK;
            report.outcome = "rolled-back";
            report.reason = Some(why);
            report.pid = Some(pid);
            report
        }
        Err(m) => Report {
            reason: Some(format!("rollback-restart-failed: {} ({why})", m.message)),
            ..Report::failed("")
        },
    }
}

/// Move a verified staged build into place as the plant, under the transaction lock. Running relays
/// keep the image they mapped (as a plant always did); replant is the path that restarts them.
pub fn cmd_install_plant(args: &[String]) -> u8 {
    let Some(args) = parse_args(args, false) else {
        eprintln!("Usage: ocx-child install-plant --sha256 <hex> [--json]");
        return EXIT_USAGE;
    };
    if cfg!(windows) {
        return Report::refused(EXIT_UNSAFE, "windows-unsupported").emit();
    }
    let staged = match verify_staged(&args.sha256, None) {
        Ok(s) => s,
        Err(r) => return r.emit(),
    };
    let _transaction = match transaction_lock(&staged.dir) {
        Ok(l) => l,
        Err(r) => return r.emit(),
    };
    match read_transaction(&staged.dir) {
        Ok(None) => {}
        // A replant was interrupted mid-swap; only a replant can settle it (it restarts relays).
        Ok(Some(_)) => return Report::refused(EXIT_BUSY, "replant-recovery-pending").emit(),
        Err(e) => return record_refusal(&e).emit(),
    }
    let from = file_sha256(&staged.dest);
    if let Err(e) = fs::rename(&staged.path, &staged.dest) {
        return Report::failed(format!("cannot move the staged build into place: {e}")).emit();
    }
    let _ = sync_dir(&staged.dir);
    Report {
        code: EXIT_OK,
        outcome: "installed",
        from,
        to: Some(args.sha256),
        build: Some(BUILD_VERSION.into()),
        ..Report::default()
    }
    .emit()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::random_hex;
    use crate::replant_transaction::{Transaction, write_transaction};

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| (*x).to_owned()).collect()
    }

    #[test]
    fn arguments_are_strict() {
        let sha = "a".repeat(64);
        assert!(
            parse_args(
                &s(&["--sha256", &sha, "--expect-link", "lnk_0123456789abcdef"]),
                true
            )
            .is_some()
        );
        assert!(
            parse_args(&s(&["--sha256", &sha]), true).is_none(),
            "replant needs a link"
        );
        assert!(parse_args(&s(&["--sha256", &sha, "--expect-link", "lnk_x"]), true).is_none());
        assert!(
            parse_args(
                &s(&[
                    "--sha256",
                    &"A".repeat(64),
                    "--expect-link",
                    "lnk_0123456789abcdef"
                ]),
                true
            )
            .is_none()
        );
        assert!(
            parse_args(&s(&["--sha256", &sha, "--ignore-activity"]), false).is_none(),
            "install-plant has no activity flag"
        );
        assert!(
            parse_args(&s(&["--sha256", &sha, "--staged", "x"]), false).is_none(),
            "install-plant puts only itself in place"
        );
        assert!(parse_args(&s(&["--sha256", &sha, "--json"]), false).is_some());
        assert!(parse_args(&s(&["--sha256", &sha, "--sha256", &sha]), false).is_none());
    }

    #[test]
    fn matching_build_requires_positive_commit_confirmation() {
        let digest = "a".repeat(64);
        let mut health: LocalHealthz = serde_json::from_value(serde_json::json!({
            "service": "opencodex",
            "ephemeralChild": true,
            "pid": 42,
            "port": 1234,
            "binarySha256": digest,
            "exeReplaced": false,
        }))
        .unwrap();

        assert_eq!(expected_running_pid(&health, &digest, None), None);
        health.generation_committed = Some(false);
        assert_eq!(expected_running_pid(&health, &digest, Some(42)), None);
        health.generation_committed = Some(true);
        assert_eq!(expected_running_pid(&health, &digest, Some(42)), Some(42));
        assert_eq!(expected_running_pid(&health, &digest, Some(41)), None);
    }

    #[test]
    fn rollback_keeps_the_recovery_files_when_start_cannot_be_confirmed() {
        assert_rollback_keeps_recovery_files(None);
    }

    #[test]
    fn rollback_keeps_the_recovery_files_when_the_listen_port_is_occupied() {
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(is_port_bound(port));

        assert_rollback_keeps_recovery_files(Some(rollback_state(port, None)));

        assert!(is_port_bound(port));
    }

    #[test]
    fn rollback_keeps_the_recovery_files_when_the_recorded_pid_is_live() {
        let port = crate::daemon::pick_ephemeral_link_port().unwrap();
        let pid = std::process::id();
        assert!(!is_port_bound(port));
        assert!(process_is_alive(pid));

        assert_rollback_keeps_recovery_files(Some(rollback_state(port, Some(pid))));
    }

    fn rollback_state(listen_port: u16, daemon_pid: Option<u32>) -> ChildStateV1 {
        let timestamp = "2026-01-01T00:00:00Z";
        ChildStateV1 {
            schema: crate::state::CHILD_STATE_SCHEMA.to_owned(),
            link_id: "lnk_0123456789abcdef".to_owned(),
            api_key_id: "rollback-test".to_owned(),
            token_fingerprint: "a".repeat(64),
            tunnel_port: 1234,
            listen_port,
            connected_at: timestamp.to_owned(),
            catalog_fingerprint: "b".repeat(64),
            catalog_synced_at: timestamp.to_owned(),
            daemon_pid,
            daemon_started_at_ms: daemon_pid.map(|_| 1),
            shutdown_secret: "c".repeat(48).into(),
            parity_sequence: 0,
            pending_operation: None,
            applied_settings: None,
            daemon_generation: daemon_pid.map(|_| "d".repeat(32)),
            unknown: Default::default(),
        }
    }

    fn assert_rollback_keeps_recovery_files(state: Option<ChildStateV1>) {
        let dir =
            std::env::temp_dir().join(format!("ocx-child-replant-{}", random_hex(8).unwrap()));
        fs::create_dir(&dir).unwrap();
        let staged = Staged {
            path: dir.join(".ocx-child.staged-test"),
            dest: dir.join("ocx-child"),
            dir: dir.clone(),
        };
        let paths = crate::state::ChildPaths::new(dir.join("ocx"), dir.join("codex"));
        if let Some(state) = &state {
            fs::create_dir_all(&paths.child_dir).unwrap();
            crate::state::write_child_state(&paths.state_file, state).unwrap();
            assert_eq!(attached_state(&paths).as_ref(), Some(state));
        }
        let transaction = Transaction {
            old: format!("{OLD_PREFIX}test"),
            from: "a".repeat(64),
            to: "b".repeat(64),
        };
        let old = dir.join(&transaction.old);
        fs::write(&old, b"previous build").unwrap();
        fs::write(&staged.dest, b"replacement build").unwrap();
        write_transaction(&dir, &transaction).unwrap();

        let report = rollback(
            &paths,
            &staged,
            &Kept {
                old: old.clone(),
                txn: transaction.clone(),
            },
            None,
            true,
            "new relay startup was unconfirmed".to_owned(),
            Report::default(),
        );
        let saved = read_transaction(&dir);
        let old_contents = fs::read(&old).ok();
        let plant_contents = fs::read(&staged.dest).ok();
        for file in [old, staged.dest, dir.join(TRANSACTION_RECORD)] {
            let _ = fs::remove_file(file);
        }
        if state.is_some() {
            let _ = fs::remove_file(paths.state_file);
            let _ = fs::remove_dir(paths.child_dir);
            let _ = fs::remove_dir(paths.opencodex_home);
        }
        let _ = fs::remove_dir(dir);

        assert_eq!(report.code, EXIT_BUSY);
        assert_eq!(report.outcome, "refused");
        assert_eq!(report.reason.as_deref(), Some("activity-unknown"));
        assert_eq!(saved, Ok(Some(transaction)));
        assert_eq!(old_contents.as_deref(), Some(b"previous build".as_slice()));
        assert_eq!(
            plant_contents.as_deref(),
            Some(b"replacement build".as_slice())
        );
    }
}
