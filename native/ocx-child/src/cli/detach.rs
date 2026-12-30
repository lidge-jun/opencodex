use super::{AttachRollbackSnapshot, current_paths, rollback_prior_link};
use crate::attach_plan::Plan;
use crate::codex_home::{ClaimPolicy, CodexHomeError, CodexHomeGuard, OwnershipPhase};
use crate::daemon::stop_owned_daemon;
use crate::detach_receipt::write_detach_receipt;
use crate::journal::{
    DetachError, offline_detach_deferred, remove_optional_file, validate_existing_journal_paths,
};
use crate::platform::{
    FileLock, PurgeExecutableOutcome, purge_managed_executable, resolve_user_home,
};
use crate::relay_auth::is_valid_link_id;
use crate::state::{ChildPaths, StateReadOutcome, read_child_state, write_child_state};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub(super) fn cmd_detach(args: &[String]) -> u8 {
    detach_with_exe(args, None)
}

pub fn detach_with_exe(args: &[String], current_exe_override: Option<&Path>) -> u8 {
    let mut keep_catalog = false;
    let mut json_mode = false;
    let mut purge = false;
    let mut expect_link: Option<String> = None;
    let usage = || {
        eprintln!(
            "Usage: ocx-child detach [--keep-catalog] [--purge] [--json] [--expect-link <link id>]"
        );
        2
    };
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        i += 1;
        match arg {
            "--keep-catalog" => keep_catalog = true,
            "--json" => json_mode = true,
            "--purge" => purge = true,
            "--expect-link" if expect_link.is_none() => {
                expect_link = args.get(i).cloned();
                i += 1;
                if expect_link.is_none() {
                    return usage();
                }
            }
            _ => match arg.strip_prefix("--expect-link=") {
                Some(value) if expect_link.is_none() => expect_link = Some(value.to_owned()),
                _ => return usage(),
            },
        }
    }
    if let Some(id) = &expect_link
        && !is_valid_link_id(id)
    {
        eprintln!("--expect-link needs a link id of the form lnk_ followed by 16 hex digits.");
        return 2;
    }
    let expect = expect_link.as_deref();
    let local_paths = current_paths();
    let lock = match FileLock::acquire_blocking(&local_paths.lock_file) {
        Ok(l) => l,
        Err(_) => {
            eprintln!("detach failed: child lifecycle lock busy");
            return 1;
        }
    };
    let mut codex_guard =
        match CodexHomeGuard::acquire(&local_paths, true, false, ClaimPolicy::Detach) {
            Ok(guard) => guard,
            Err(CodexHomeError::Missing) => {
                if let Some(link) = expect
                    && let Some((record, path)) = first_child_record(&local_paths)
                {
                    return refuse_expected_link(
                        json_mode,
                        ExpectLinkRefusal::Residual,
                        link,
                        record,
                        &path,
                        "Codex home does not exist while child recovery records remain",
                    );
                }
                if let Err(code) = detach_without_codex_home(&local_paths) {
                    return code;
                }
                let purged = match purge_with_receipt(
                    purge,
                    current_exe_override,
                    &local_paths.opencodex_home,
                    expect,
                    crate::journal::DetachOutcome::NotAttached,
                ) {
                    Ok(purged) => purged,
                    Err(code) => return code,
                };
                drop(lock);
                print_detached(
                    json_mode,
                    crate::journal::DetachOutcome::NotAttached,
                    purged,
                    expect,
                );
                return 0;
            }
            Err(CodexHomeError::Refused(msg)) if expect.is_some() => {
                return refuse_expected_link(
                    json_mode,
                    ExpectLinkRefusal::Conflict,
                    expect.unwrap_or_default(),
                    "codex-home-owner",
                    &local_paths.codex_owner_path(),
                    &msg,
                );
            }
            Err(e) => {
                eprintln!("detach refused: {}", e.message());
                return 1;
            }
        };
    if let Some(link) = expect {
        if let Err(code) = check_expected_link(&codex_guard, link, json_mode) {
            return code;
        }
        crate::test_hooks::barrier("expect-link-checked");
    }
    let paths = codex_guard.paths().clone();
    // Before the phase changes: a refused detach must not keep a repaired Child from restarting.
    if let StateReadOutcome::Invalid(e) = read_child_state(&paths.state_file) {
        eprintln!("{}", e.refusal("detach", &paths.state_file));
        return 1;
    }
    let rollback = match AttachRollbackSnapshot::load(&paths) {
        Ok(snapshot) => snapshot,
        Err(e) => {
            eprintln!("detach conflict: {e}");
            return 4;
        }
    };
    if rollback.is_none()
        && let Err(e) = crate::journal::preflight_detach(&paths)
    {
        eprintln!("detach conflict: {e}");
        return 4;
    }
    if let Err(e) = codex_guard.set_phase(OwnershipPhase::Detaching) {
        eprintln!("detach failed recording Codex home ownership phase: {e}");
        return 1;
    }
    let _startup_gate = match FileLock::acquire_blocking(&paths.child_dir.join("daemon-start.lock"))
    {
        Ok(lock) => lock,
        Err(_) => {
            eprintln!("detach failed: daemon startup gate unavailable");
            return 1;
        }
    };
    if let Some(snapshot) = rollback
        && let Err(e) = snapshot.recover(&codex_guard)
    {
        eprintln!("detach recovery failed: {e}");
        return 1;
    }
    let journal_exists = match validate_existing_journal_paths(&paths) {
        Ok(exists) => exists,
        Err(e) => {
            eprintln!("detach refused: {e}");
            return 1;
        }
    };
    let state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if journal_exists => Some(st),
        StateReadOutcome::Absent => None,
        _ => {
            eprintln!("detach refused: child state or recovery journal is invalid");
            return 1;
        }
    };
    if !journal_exists {
        for path in [&paths.key_file, &paths.catalog_backup_file] {
            match fs::symlink_metadata(path) {
                Ok(_) => {
                    eprintln!("detach refused: orphaned child recovery material exists");
                    return 1;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => {
                    eprintln!("detach refused: cannot inspect child recovery material: {e}");
                    return 1;
                }
            }
        }
    }
    if let Some(mut st) = state {
        st.pending_operation = Some("disconnect".to_owned());
        if let Err(e) = write_child_state(&paths.state_file, &st) {
            eprintln!("detach refused: failed to record pending operation: {e}");
            return 1;
        }
        if let Err(e) = stop_owned_daemon(&st) {
            eprintln!("{e}");
            return 1;
        }
    }
    let outcome = match offline_detach_deferred(&codex_guard, keep_catalog) {
        Ok(o) => o,
        Err(DetachError::Conflict(msg)) => {
            eprintln!("detach conflict: {msg}");
            return 4;
        }
        Err(DetachError::Io(msg)) => {
            eprintln!("detach failed: {msg}");
            return 1;
        }
    };
    for path in [
        &paths.rollback_routing_file,
        &Plan::path(&paths),
        &paths.routing_file,
        &paths.key_file,
        &paths.state_file,
        &paths.catalog_backup_file,
        &paths.journal_file,
    ] {
        if let Err(e) = codex_guard.restore_step(|| remove_optional_file(path)) {
            eprintln!("detach cleanup failed: {}", e.into_message());
            return 1;
        }
    }
    // Ownership is released last, after cleanup is durable, so a crash before this point
    // leaves a record that only this OpenCodex home's detach can resume.
    if let Err(e) = codex_guard.release() {
        eprintln!("detach cleanup failed releasing Codex home ownership: {e}");
        return 1;
    }
    drop(codex_guard);
    // The lifecycle lock lives outside the child directory, so the emptied directory can go.
    // The start gate is removed only after it is released; a relay still waiting on it finds
    // no state and exits without serving.
    drop(_startup_gate);
    let _ = remove_optional_file(&paths.child_dir.join("daemon-start.lock"));
    let _ = fs::remove_dir(&paths.child_dir);
    let purged = match purge_with_receipt(
        purge,
        current_exe_override,
        &paths.opencodex_home,
        expect,
        outcome,
    ) {
        Ok(purged) => purged,
        Err(code) => return code,
    };
    drop(lock);
    print_detached(json_mode, outcome, purged, expect);
    0
}

#[derive(Clone, Copy)]
enum ExpectLinkRefusal {
    /// Leftover state this command will not restore; the owning home's plain detach can.
    Residual,
    /// The Child belongs to another link or home, or its records cannot be read.
    Conflict,
}

/// Refuse `detach --expect-link` without changing anything: exit 6 residual, exit 5 conflict.
fn refuse_expected_link(
    json_mode: bool,
    kind: ExpectLinkRefusal,
    link_id: &str,
    record: &str,
    path: &Path,
    reason: &str,
) -> u8 {
    let (outcome, code) = match kind {
        ExpectLinkRefusal::Residual => ("residual", 6),
        ExpectLinkRefusal::Conflict => ("conflict", 5),
    };
    if json_mode {
        println!(
            "{}",
            serde_json::json!({
                "restored": false,
                "outcome": outcome,
                "linkId": link_id,
                "record": record,
                "path": path.display().to_string(),
                "reason": reason,
                "purged": false,
            })
        );
    }
    eprintln!(
        "detach --expect-link {link_id} refused ({outcome}): {reason}; record {}; nothing was restored.",
        path.display()
    );
    code
}

/// The first child recovery record that exists, by the name a refusal reports.
fn first_child_record(paths: &ChildPaths) -> Option<(&'static str, PathBuf)> {
    [
        ("child-state", &paths.state_file),
        ("attach-rollback", &paths.rollback_file),
        ("codex-journal", &paths.journal_file),
        ("codex-routing", &paths.routing_file),
        ("link-key", &paths.key_file),
        ("catalog-backup", &paths.catalog_backup_file),
    ]
    .into_iter()
    .find(|(_, path)| fs::symlink_metadata(path).is_ok())
    .map(|(name, path)| (name, path.clone()))
}

/// Purge under the lifecycle lock; with `--expect-link`, the restore receipt is durable before
/// the purge starts, so a crash or a lost answer at any later point stays provable.
fn purge_with_receipt(
    purge: bool,
    current_exe_override: Option<&Path>,
    opencodex_home: &Path,
    expect: Option<&str>,
    outcome: crate::journal::DetachOutcome,
) -> Result<bool, u8> {
    if let Some(link_id) = expect
        && let Err(e) = write_detach_receipt(opencodex_home, link_id, outcome)
    {
        eprintln!("detach could not record its receipt: {e}");
        return Err(1);
    }
    purge_after_detach(purge, current_exe_override)
}

/// Restore only when both `state.json` and the ownership record name `link_id`, and an
/// unresolved attach rollback would not put back another link; or when nothing at all is left.
/// Runs with the lifecycle and `CODEX_HOME` locks held, which the restore keeps, so no other
/// enrollment can run between this check and the restore.
fn check_expected_link(guard: &CodexHomeGuard, link_id: &str, json_mode: bool) -> Result<(), u8> {
    let paths = guard.paths();
    let owner_path = paths.codex_owner_path();
    let state_path = &paths.state_file;
    let refuse = |kind, record, path: &Path, reason: &str| {
        Err(refuse_expected_link(
            json_mode, kind, link_id, record, path, reason,
        ))
    };
    let state = read_child_state(state_path);
    if let StateReadOutcome::Invalid(e) = &state {
        return refuse(
            ExpectLinkRefusal::Conflict,
            "child-state",
            state_path,
            &format!("the Child state cannot be read ({e})"),
        );
    }
    let rollback = match rollback_prior_link(paths) {
        Ok(rollback) => rollback,
        Err(e) => {
            return refuse(
                ExpectLinkRefusal::Conflict,
                "attach-rollback",
                &paths.rollback_file,
                &format!("the attach rollback snapshot cannot be read ({e})"),
            );
        }
    };
    let owner = guard.owner_record();
    // Every link the records name. More than one means an attach replaced another link's
    // attachment. An interrupted one (phase attaching, or a rollback left) that also names this
    // link is residual: a plain detach would restore that other link and then remove it, so the
    // bound detach leaves it. Any other mix is a conflict.
    let mut named: Vec<(&'static str, PathBuf, String)> = Vec::new();
    if let StateReadOutcome::Valid(st) = &state {
        named.push(("child-state", state_path.clone(), st.link_id.clone()));
    }
    if let Some(id) = owner.and_then(|r| r.link_id.clone()) {
        named.push(("codex-home-owner", owner_path.clone(), id));
    }
    if let Some(Some(id)) = &rollback {
        named.push(("attach-rollback", paths.rollback_file.clone(), id.clone()));
    }
    if let Some((record, path, _)) = named.iter().find(|(_, _, id)| id != link_id) {
        let interrupted =
            rollback.is_some() || owner.is_some_and(|r| r.phase == OwnershipPhase::Attaching);
        return if interrupted && named.iter().any(|(_, _, id)| id == link_id) {
            refuse(
                ExpectLinkRefusal::Residual,
                record,
                path,
                "an interrupted attach replaced another link's attachment; a plain detach would restore and remove that link",
            )
        } else {
            refuse(
                ExpectLinkRefusal::Conflict,
                record,
                path,
                "the Child is linked to another link",
            )
        };
    }
    let state_names_link = matches!(state, StateReadOutcome::Valid(_));
    // The record names this link without its state: an attach of it stopped before its state write (phase attaching), a
    // detach of it stopped after marking the record detaching, whether before or after it removed state.json, and possibly
    // while it restored an attach rollback, or a detach of it stopped inside release() after marking the
    // record cleanup complete and before removing it (only release() writes that phase, and an attach overwrites
    // it). The bound detach finishes each as a plain one would. Any
    // rollback left names no link (the machine had none) or this one, since one naming another link was refused above, so
    // restoring it puts back no other link.
    let own_interrupted = owner.is_some_and(|r| {
        matches!(
            r.phase,
            OwnershipPhase::Attaching | OwnershipPhase::Detaching | OwnershipPhase::CleanupComplete
        )
    }) && rollback
        .as_ref()
        .is_none_or(|prior| prior.as_deref().is_none_or(|id| id == link_id));
    match owner.map(|r| r.link_id.as_deref()) {
        Some(None) => refuse(
            ExpectLinkRefusal::Residual,
            "codex-home-owner",
            &owner_path,
            "the ownership record names no link (schema /1)",
        ),
        Some(Some(_)) if state_names_link => Ok(()),
        Some(Some(_)) if own_interrupted => Ok(()),
        Some(Some(_)) => refuse(
            ExpectLinkRefusal::Residual,
            "codex-home-owner",
            &owner_path,
            "the Child state is missing while the ownership record names this link outside an interrupted attach or detach",
        ),
        None if state_names_link => refuse(
            ExpectLinkRefusal::Residual,
            "child-state",
            state_path,
            "the Child state names this link but no ownership record does",
        ),
        None => match first_child_record(paths) {
            Some((record, path)) => refuse(
                ExpectLinkRefusal::Residual,
                record,
                &path,
                "a child recovery record remains without state or ownership record",
            ),
            None => Ok(()),
        },
    }
}

/// Removes the running binary when `--purge` was requested and it sits in the managed plant
/// directory. Runs only after every recovery record is gone, while the caller still holds the
/// lifecycle lock, so an attach waiting on that lock cannot start before the binary is gone.
fn purge_after_detach(purge: bool, current_exe_override: Option<&Path>) -> Result<bool, u8> {
    if !purge {
        return Ok(false);
    }
    crate::test_hooks::barrier("purge-before-remove");
    let exe = match current_exe_override {
        Some(p) => p.to_path_buf(),
        None => match std::env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("detach --purge failed resolving current executable: {e}");
                return Err(1);
            }
        },
    };
    let user_home = resolve_user_home();
    let local_appdata = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    match purge_managed_executable(&exe, &user_home, local_appdata.as_deref()) {
        Ok(PurgeExecutableOutcome::Removed) => Ok(true),
        Ok(PurgeExecutableOutcome::SkippedUnmanagedPath) => Ok(false),
        Ok(PurgeExecutableOutcome::InUse) => {
            // A fixed line the Home matches (remote-plant.ts PURGE_KEPT_IN_USE_MARKER).
            eprintln!("ocx-purge-kept:binary_in_use");
            eprintln!(
                "detach --purge kept the planted ocx-child: another ocx-child relay is running from it"
            );
            Ok(false)
        }
        Err(e) => {
            eprintln!("detach --purge failed: {e}");
            Err(1)
        }
    }
}

fn print_detached(
    json_mode: bool,
    outcome: crate::journal::DetachOutcome,
    purged: bool,
    expect_link: Option<&str>,
) {
    if json_mode {
        match expect_link {
            // A receipt bound to the link the caller expected.
            Some(link_id) => println!(
                "{{\"restored\":true,\"outcome\":\"{outcome:?}\",\"daemonRunning\":false,\"purged\":{purged},\"linkId\":\"{link_id}\"}}"
            ),
            None => println!(
                "{{\"restored\":true,\"outcome\":\"{outcome:?}\",\"daemonRunning\":false,\"purged\":{purged}}}"
            ),
        }
    } else {
        println!(
            "Disconnected ephemeral Remote Link Child ({outcome:?}, purged={purged}); zero background daemon running."
        );
    }
}

/// Detach when `CODEX_HOME` does not exist: succeed only if nothing needs restoring.
fn detach_without_codex_home(paths: &ChildPaths) -> Result<(), u8> {
    for path in [
        &paths.routing_file,
        &paths.rollback_file,
        &paths.journal_file,
        &paths.state_file,
        &paths.key_file,
        &paths.catalog_backup_file,
    ] {
        match fs::symlink_metadata(path) {
            Ok(_) => {
                eprintln!(
                    "detach refused: Codex home does not exist; child recovery records were kept"
                );
                return Err(1);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => {
                eprintln!("detach refused: cannot inspect child recovery material: {e}");
                return Err(1);
            }
        }
    }
    Ok(())
}
