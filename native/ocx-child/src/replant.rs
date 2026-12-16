//! \`ocx-child replant\` and \`ocx-child install-plant\`: replace the managed planted binary under one
//! plant-wide protocol.
//!
//! Both run from a verified staged copy beside the plant (\`.ocx-child.staged-<id>\` in the managed
//! directory), written by the Home's staging script, so the build that replaces the plant is the
//! build that does the work and has already proved it runs on this machine.
//!
//! Locks, always in this order: the home's lifecycle lock (replant only), then the plant-wide
//! transaction lock beside the plant (held to the end, so install-plant, purge and another home's
//! replant wait), then the plant in-use lock exclusive and without waiting (Busy: another relay
//! runs from the plant). Purge takes the transaction lock after its own lifecycle lock and never
//! waits on the in-use lock, so no wait cycle exists. Locks are opened by std, which marks them
//! close-on-exec, so the relay replant starts never inherits them.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::build_identity::{BUILD_VERSION, RunningIdentity, file_sha256};
use crate::cli::{RestartError, current_paths, restart_locked, rollback_pending};
use crate::daemon::{
    LocalHealthz, StopError, is_port_bound, probe_local_healthz, stop_owned_daemon_mode,
    stop_replant_daemon,
};
use crate::platform::{
    FileLock, LockAcquireError, PLANT_IN_USE_LOCK, PLANT_TRANSACTION_LOCK,
    is_managed_plant_location, process_is_alive, random_hex, resolve_user_home,
};
use crate::relay_auth::is_valid_link_id;
use crate::state::{ChildStateV1, StateReadOutcome, read_child_state};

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

#[derive(Default)]
struct Report {
    code: u8,
    outcome: &'static str,
    reason: Option<String>,
    from: Option<String>,
    to: Option<String>,
    pid: Option<u32>,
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
            "buildVersion": BUILD_VERSION,
            "pid": self.pid,
        });
        println!("{payload}");
        self.code
    }
}

struct Args {
    sha256: String,
    expect_link: Option<String>,
    ignore_activity: bool,
}

fn parse_args(args: &[String], replant: bool) -> Option<Args> {
    let mut sha256 = None;
    let mut expect_link = None;
    let mut ignore_activity = false;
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
    })
}

/// The staged copy this process runs from and the managed plant it replaces, both verified.
struct Staged {
    path: PathBuf,
    dir: PathBuf,
    dest: PathBuf,
}

fn verify_staged(expected: &str) -> Result<Staged, Report> {
    let identity = RunningIdentity::capture();
    let Some(path) = identity.path.clone() else {
        return Err(Report::refused(EXIT_UNSAFE, "staged-path-unknown"));
    };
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
    // The image running now and the file at the staged path both carry the expected digest.
    if identity.sha256.as_deref() != Some(expected)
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

fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = fs::File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// The durable record of one replant's swap, beside the plant: written before the old plant is
/// kept aside, removed once the transaction proved the new build or restored the old one. Only one
/// can exist (the transaction lock serialises replants), and the next replant recovers it first.
pub const TRANSACTION_RECORD: &str = ".ocx-child.replant-transaction";

#[derive(Debug, Clone, PartialEq, Eq)]
struct Transaction {
    old: String,
    from: String,
    to: String,
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn read_transaction(dir: &Path) -> Option<Transaction> {
    let path = dir.join(TRANSACTION_RECORD);
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file() && m.len() < 4096) {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    let field = |key: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(key))
            .map(str::to_owned)
    };
    let txn = Transaction {
        old: field("old=")?,
        from: field("from=")?,
        to: field("to=")?,
    };
    let old_ok = txn.old.strip_prefix(OLD_PREFIX).is_some_and(|id| {
        !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
    });
    (old_ok && is_hex64(&txn.from) && is_hex64(&txn.to)).then_some(txn)
}

fn write_transaction(dir: &Path, txn: &Transaction) -> Result<(), String> {
    use std::io::Write;
    let temp = dir.join(format!("{TRANSACTION_RECORD}.{}.tmp", random_hex(6)?));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|e| format!("cannot record the replant: {e}"))?;
    let body = format!("old={}\nfrom={}\nto={}\n", txn.old, txn.from, txn.to);
    let written = file
        .write_all(body.as_bytes())
        .and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = written.and_then(|()| fs::rename(&temp, dir.join(TRANSACTION_RECORD))) {
        let _ = fs::remove_file(&temp);
        return Err(format!("cannot record the replant: {e}"));
    }
    sync_dir(dir);
    Ok(())
}

fn clear_transaction(dir: &Path) {
    let _ = fs::remove_file(dir.join(TRANSACTION_RECORD));
    sync_dir(dir);
}

/// What an interrupted replant left: None when nothing (or nothing still worth keeping) is pending;
/// else its old image and the build it swapped in, still recorded until this run settles them.
fn pending_transaction(staged: &Staged) -> Option<(PathBuf, String)> {
    let txn = read_transaction(&staged.dir)?;
    let old = staged.dir.join(&txn.old);
    let old_present = fs::symlink_metadata(&old).is_ok_and(|m| m.file_type().is_file());
    let current = file_sha256(&staged.dest);
    if current.as_deref() == Some(txn.from.as_str()) || !old_present {
        // The swap never happened (the old copy is the plant itself) or there is nothing to restore.
        if old_present {
            let _ = fs::remove_file(&old);
        }
        clear_transaction(&staged.dir);
        return None;
    }
    Some((old, txn.to))
}

#[cfg(debug_assertions)]
fn test_fail_verify() -> bool {
    std::env::var("OCX_CHILD_TEST_REPLANT_FAIL_VERIFY").as_deref() == Ok("1")
}
#[cfg(not(debug_assertions))]
fn test_fail_verify() -> bool {
    false
}

/// Restart this home's relay from the plant (the caller holds the lifecycle lock).
fn restart_relay(paths: &crate::state::ChildPaths, exe: &Path) -> Result<(u32, u16), RestartError> {
    #[cfg(debug_assertions)]
    if std::env::var("OCX_CHILD_TEST_REPLANT_FAIL_RESTART").as_deref() == Ok("1") {
        return Err("test hook: restart refused".to_owned().into());
    }
    restart_locked(paths, Some(exe))
}

/// A refusal after this home's relay was stopped: it is restarted, and a restart that fails is the
/// outcome (the Child is down), never hidden behind the refusal.
fn refuse_after_restart(
    paths: &crate::state::ChildPaths,
    staged: &Staged,
    refusal: Report,
) -> Report {
    match restart_relay(paths, &staged.dest) {
        Ok(_) => refusal,
        Err(m) => Report {
            from: refusal.from,
            to: refusal.to,
            ..Report::failed(format!(
                "relay-restart-failed: {} (after {})",
                m.message,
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
fn runs_expected(state: &ChildStateV1, expected: &str, pid: Option<u32>) -> Option<u32> {
    expected_running_pid(&owned_health(state)?, expected, pid)
}

fn expected_running_pid(health: &LocalHealthz, expected: &str, pid: Option<u32>) -> Option<u32> {
    let ok = health.generation_committed == Some(true)
        && health.binary_sha256.as_deref() == Some(expected)
        && health.exe_replaced == Some(false)
        && pid.is_none_or(|p| p == health.pid);
    ok.then_some(health.pid)
}

fn attached_state(paths: &crate::state::ChildPaths) -> Option<ChildStateV1> {
    match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.pending_operation.is_none() => Some(*st),
        _ => None,
    }
}

/// POSIX: keep the old plant as a hard link (a copy where links are unsupported), then rename the
/// staged build over the plant. Running relays keep the inode they mapped.
fn swap_in(staged: &Staged, from: &str, to: &str) -> Result<PathBuf, String> {
    let old = staged.dir.join(format!("{OLD_PREFIX}{}", random_hex(8)?));
    let name = old
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_owned();
    write_transaction(
        &staged.dir,
        &Transaction {
            old: name,
            from: from.to_owned(),
            to: to.to_owned(),
        },
    )?;
    if fs::hard_link(&staged.dest, &old).is_err()
        && let Err(e) = fs::copy(&staged.dest, &old)
    {
        clear_transaction(&staged.dir);
        return Err(format!("cannot keep the old plant: {e}"));
    }
    if let Err(e) = fs::rename(&staged.path, &staged.dest) {
        let _ = fs::remove_file(&old);
        clear_transaction(&staged.dir);
        return Err(format!("cannot move the staged build into place: {e}"));
    }
    sync_dir(&staged.dir);
    Ok(old)
}

pub fn cmd_replant(args: &[String]) -> u8 {
    let Some(args) = parse_args(args, true) else {
        eprintln!(
            "Usage: ocx-child replant --sha256 <hex> --expect-link <link id> [--ignore-activity] [--json]"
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
    let staged = match verify_staged(expected) {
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
    let Some(state) = attached_state(&paths) else {
        return Report::failed("child-not-attached");
    };
    if Some(state.link_id.as_str()) != args.expect_link.as_deref() {
        return Report::refused(EXIT_LINK, "child-link-mismatch");
    }
    let Some(from_sha) = file_sha256(&staged.dest) else {
        return Report::failed("not-planted");
    };
    let from = Some(from_sha.clone());
    // An interrupted replant is settled first: only the build it swapped in may be retried (which
    // proves it or restores the recorded old image); anything else waits for that.
    let pending = pending_transaction(&staged);
    if let Some((_, to)) = &pending
        && (to != expected || from_sha != *to)
    {
        return Report::refused(EXIT_BUSY, "replant-recovery-pending");
    }
    let needs_swap = from.as_deref() != Some(expected);
    let mut report = Report {
        from: from.clone(),
        to: Some(expected.to_owned()),
        ..Report::default()
    };

    // Up to date only when the running relay itself proves the expected build.
    if !needs_swap && let Some(pid) = runs_expected(&state, expected, None) {
        let _ = fs::remove_file(&staged.path);
        if let Some((old, _)) = &pending {
            let _ = fs::remove_file(old);
            clear_transaction(&staged.dir);
        }
        return Report {
            code: EXIT_OK,
            outcome: "up-to-date",
            pid: Some(pid),
            ..report
        };
    }

    // Stop this home's relay. Its own idle-only shutdown decides activity inside the relay; a relay
    // that cannot (older build) is stopped only on the operator's explicit --ignore-activity.
    let if_idle = !args.ignore_activity;
    match stop_owned_daemon_mode(&state, if_idle) {
        Ok(()) => {}
        Err(StopError::ActivityUnknown) => {
            return Report {
                code: EXIT_BUSY,
                outcome: "refused",
                reason: Some("activity-unknown".into()),
                ..report
            };
        }
        Err(StopError::Busy(_)) => {
            return Report {
                code: EXIT_BUSY,
                outcome: "refused",
                reason: Some("relay-busy".into()),
                ..report
            };
        }
        Err(StopError::Other(m)) => {
            return Report {
                reason: Some(format!("relay-stop-failed: {m}")),
                ..Report::failed("")
            };
        }
    }

    let mut old_copy = pending.map(|(old, _)| old);
    if needs_swap {
        // Exclusive, without waiting: another home's relay running from the plant keeps it.
        let in_use =
            match FileLock::acquire_in_existing_dir(&staged.dir.join(PLANT_IN_USE_LOCK), false) {
                Ok(lock) => lock,
                Err(e) => {
                    let reason = if matches!(e, LockAcquireError::Busy) {
                        "plant-in-use"
                    } else {
                        "plant-in-use-lock-unavailable"
                    };
                    let refusal = Report {
                        code: EXIT_BUSY,
                        outcome: "refused",
                        reason: Some(reason.into()),
                        ..report
                    };
                    return refuse_after_restart(&paths, &staged, refusal);
                }
            };
        match swap_in(&staged, &from_sha, expected) {
            Ok(old) => old_copy = Some(old),
            Err(m) => {
                drop(in_use);
                return refuse_after_restart(
                    &paths,
                    &staged,
                    Report {
                        reason: Some(m),
                        ..Report::failed("")
                    },
                );
            }
        }
        // Released for the new relay, which holds it shared; the transaction lock stays held, so no
        // purge or install-plant can run in between.
        drop(in_use);
    }

    let started = restart_relay(&paths, &staged.dest);
    let verified = match &started {
        Ok((pid, _)) if !test_fail_verify() => {
            attached_state(&paths).and_then(|st| runs_expected(&st, expected, Some(*pid)))
        }
        _ => None,
    };
    if let Some(pid) = verified {
        // Only this transaction's old image, now that the new build is proven.
        if let Some(old) = &old_copy {
            let _ = fs::remove_file(old);
        }
        clear_transaction(&staged.dir);
        report.pid = Some(pid);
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
        return Report {
            reason: Some(why),
            ..Report::failed("")
        };
    };
    rollback(&paths, &staged, &old, spawned_pid, if_idle, why, report)
}

fn rollback(
    paths: &crate::state::ChildPaths,
    staged: &Staged,
    old: &Path,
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
    if let Err(e) = stopped {
        // Leave the recorded swap and old image available until rollback can stop safely.
        let (code, outcome, reason) = match e {
            StopError::Busy(_) => (EXIT_BUSY, "refused", "relay-busy".to_owned()),
            StopError::ActivityUnknown => (EXIT_BUSY, "refused", "activity-unknown".to_owned()),
            StopError::Other(m) => (
                EXIT_FAILED,
                "failed",
                format!("rollback-relay-stop-failed: {m} ({why})"),
            ),
        };
        return Report {
            code,
            outcome,
            reason: Some(reason),
            ..report
        };
    }
    let Ok(in_use) = FileLock::acquire_in_existing_dir(&staged.dir.join(PLANT_IN_USE_LOCK), false)
    else {
        // Another relay already serves the new build: leave it, and say so.
        return refuse_after_restart(
            paths,
            staged,
            Report::failed(format!("rollback-plant-in-use ({why})")),
        );
    };
    if let Err(e) = fs::rename(old, &staged.dest) {
        return Report {
            reason: Some(format!("rollback-failed: {e} ({why})")),
            ..Report::failed("")
        };
    }
    sync_dir(&staged.dir);
    clear_transaction(&staged.dir);
    drop(in_use);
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
    let staged = match verify_staged(&args.sha256) {
        Ok(s) => s,
        Err(r) => return r.emit(),
    };
    let _transaction = match transaction_lock(&staged.dir) {
        Ok(l) => l,
        Err(r) => return r.emit(),
    };
    if read_transaction(&staged.dir).is_some() {
        // A replant was interrupted mid-swap; only a replant can settle it (it restarts relays).
        return Report::refused(EXIT_BUSY, "replant-recovery-pending").emit();
    }
    let from = file_sha256(&staged.dest);
    if let Err(e) = fs::rename(&staged.path, &staged.dest) {
        return Report::failed(format!("cannot move the staged build into place: {e}")).emit();
    }
    sync_dir(&staged.dir);
    Report {
        code: EXIT_OK,
        outcome: "installed",
        from,
        to: Some(args.sha256),
        ..Report::default()
    }
    .emit()
}

#[cfg(test)]
mod tests {
    use super::*;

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
            &old,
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
        assert_eq!(saved, Some(transaction));
        assert_eq!(old_contents.as_deref(), Some(b"previous build".as_slice()));
        assert_eq!(
            plant_contents.as_deref(),
            Some(b"replacement build".as_slice())
        );
    }
}
