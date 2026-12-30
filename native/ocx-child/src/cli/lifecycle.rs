use super::{current_paths, rollback_pending};
use crate::codex_home::{ClaimPolicy, CodexHomeGuard};
use crate::codex_routing::applied_digest;
use crate::journal::validate_existing_journal_paths;
use crate::parity::LinkChildParityReport;
use crate::platform::{
    FileLock, SecretBytes, constant_time_eq, hold_managed_plant_in_use, resolve_user_home,
};
use crate::relay::{RelayCredentials, post_child_parity_report, serve_foreground};
use crate::state::{
    ChildPaths, StateReadOutcome, is_valid_daemon_generation, read_child_state,
    read_verified_link_key, write_child_state,
};
use std::io::{self, BufRead, Read};
use std::path::{Path, PathBuf};

struct LifecycleStart {
    generation: String,
    secret: SecretBytes,
}

/// Read the parent's start line: `ocx-child-start/1 <generation> <shutdown secret>\n`.
fn read_lifecycle_start() -> Result<LifecycleStart, String> {
    let mut line = Vec::with_capacity(128);
    let read = io::stdin().lock().take(161).read_until(b'\n', &mut line);
    let buffer = SecretBytes::new(line);
    read.map_err(|e| format!("cannot read lifecycle start line: {e}"))?;
    let text = std::str::from_utf8(buffer.as_slice())
        .ok()
        .and_then(|t| t.strip_suffix('\n'))
        .ok_or("invalid lifecycle start line")?;
    let mut parts = text.split(' ');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("ocx-child-start/1"), Some(generation), Some(secret), None)
            if is_valid_daemon_generation(generation) && secret.len() == 48 =>
        {
            Ok(LifecycleStart {
                generation: generation.to_owned(),
                secret: SecretBytes::new(secret.as_bytes().to_vec()),
            })
        }
        _ => Err("invalid lifecycle start line".to_owned()),
    }
}

pub(super) fn cmd_serve(args: &[String]) -> u8 {
    let mut foreground = false;
    let mut lifecycle_start = false;
    let mut listen_port: Option<u16> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--foreground" => {
                foreground = true;
                i += 1;
            }
            "--lifecycle-start" => {
                lifecycle_start = true;
                i += 1;
            }
            "--listen-port" | "--port" => {
                listen_port = args.get(i + 1).and_then(|s| s.parse::<u16>().ok());
                i += 2;
            }
            _ => i += 1,
        }
    }
    let paths = current_paths();
    if foreground {
        let start = if lifecycle_start {
            match read_lifecycle_start() {
                Ok(start) => Some(start),
                Err(e) => {
                    eprintln!("serve refused: {e}");
                    return 1;
                }
            }
        } else {
            None
        };
        // Watch for the commit from now on, so a parent that dies while this process waits
        // on the start gate still ends it.
        let committed = start
            .as_ref()
            .map(|s| crate::relay::spawn_commit_watcher(s.generation.clone()));
        let state = match read_child_state(&paths.state_file) {
            StateReadOutcome::Valid(st) if st.pending_operation.is_none() => st,
            StateReadOutcome::Absent => {
                eprintln!("serve refused: ocx-child is detached (no active link)");
                return 1;
            }
            StateReadOutcome::Invalid(e) => {
                eprintln!("{}", e.refusal("serve", &paths.state_file));
                return 1;
            }
            StateReadOutcome::Valid(_) => {
                eprintln!("serve refused: child state is pending teardown");
                return 1;
            }
        };
        if !matches!(validate_existing_journal_paths(&paths), Ok(true)) {
            eprintln!(
                "serve refused: child recovery journal is missing or belongs to another home"
            );
            return 1;
        }
        match rollback_pending(&paths) {
            Ok(true) if start.is_none() => {
                eprintln!("serve refused: incomplete attach requires lifecycle authorization");
                return 1;
            }
            Ok(_) => {}
            Err(e) => {
                eprintln!("serve refused: {e}");
                return 1;
            }
        }
        if let Some(start) = &start
            && !constant_time_eq(start.secret.as_slice(), state.shutdown_secret.as_bytes())
        {
            eprintln!("serve refused: lifecycle authorization does not match child state");
            return 1;
        }
        if let Err(e) = read_verified_link_key(&paths.key_file, &state.token_fingerprint) {
            eprintln!("serve refused: {e}");
            return 1;
        }
        // Held for the life of this relay, so no purge removes the binary it runs from.
        let local_appdata = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let _in_use = match std::env::current_exe()
            .map_err(|e| format!("cannot resolve the current executable: {e}"))
            .and_then(|exe| {
                hold_managed_plant_in_use(&exe, &resolve_user_home(), local_appdata.as_deref())
            }) {
            Ok(lock) => lock,
            Err(e) => {
                eprintln!("serve refused: {e}");
                return 1;
            }
        };
        let port = listen_port.unwrap_or(state.listen_port);
        if port != state.listen_port {
            eprintln!("serve refused: listen port does not match child state");
            return 1;
        }
        let served = match (&start, committed) {
            (Some(start), Some(committed)) => {
                crate::relay::serve_foreground_lifecycle(paths, port, &start.generation, committed)
            }
            _ => serve_foreground(paths, port),
        };
        return match served {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("{e}");
                1
            }
        };
    }
    cmd_restart()
}

pub(super) fn cmd_restart() -> u8 {
    let paths = current_paths();
    let _lock = match FileLock::acquire_blocking(&paths.lock_file) {
        Ok(l) => l,
        Err(_) => {
            eprintln!("restart failed: child lifecycle lock busy");
            return 1;
        }
    };
    match restart_locked(&paths, None) {
        Ok((pid, port)) => {
            println!("ocx-child client relay active (PID {pid}, port {port}).");
            0
        }
        Err(e) => {
            eprintln!("{}", e.message);
            1
        }
    }
}

pub(crate) struct RestartError {
    pub message: String,
    pub spawned_pid: Option<u32>,
}

impl From<String> for RestartError {
    fn from(message: String) -> Self {
        Self {
            message,
            spawned_pid: None,
        }
    }
}

/// Restart the relay with the current executable, or start it from the managed plant for replant.
/// The caller holds the lifecycle lock. Replant already stopped the old relay under its activity
/// policy. Returns the new PID and port.
pub(crate) fn restart_locked(
    paths: &ChildPaths,
    exe: Option<&Path>,
) -> Result<(u32, u16), RestartError> {
    if !matches!(rollback_pending(paths), Ok(false)) {
        return Err(
            "restart refused: incomplete attach requires detach recovery"
                .to_owned()
                .into(),
        );
    }
    let codex_guard = CodexHomeGuard::acquire(paths, true, false, ClaimPolicy::Continue)
        .map_err(|e| format!("restart refused: {}", e.message()))?;
    let paths = codex_guard.paths().clone();
    let mut state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) if st.pending_operation.is_none() => *st,
        StateReadOutcome::Absent => {
            return Err("restart refused: ocx-child is detached (no active link)"
                .to_owned()
                .into());
        }
        StateReadOutcome::Invalid(e) => {
            return Err(e.refusal("restart", &paths.state_file).into());
        }
        StateReadOutcome::Valid(_) => {
            return Err("restart refused: child state is pending teardown"
                .to_owned()
                .into());
        }
    };
    if !matches!(validate_existing_journal_paths(&paths), Ok(true)) {
        return Err(
            "restart refused: child recovery journal is missing or belongs to another home"
                .to_owned()
                .into(),
        );
    }
    let floor_ms = state.applied_settings.as_ref().map(|a| a.applied_at_ms);
    let (pid, started_ms) = match exe {
        Some(exe) => {
            let pending =
                crate::daemon::start_daemon_from(&paths, &mut state, floor_ms, Some(exe))?;
            let spawned_pid = pending.pid();
            pending.commit_replant().map_err(|message| RestartError {
                message,
                spawned_pid: Some(spawned_pid),
            })?
        }
        None => crate::daemon::start_or_rollover_daemon(&paths, &mut state, floor_ms)
            .and_then(|pending| pending.commit())?,
    };
    if let Ok(raw_token) = read_verified_link_key(&paths.key_file, &state.token_fingerprint) {
        let creds = RelayCredentials {
            api_key_id: state.api_key_id.clone(),
            link_id: state.link_id.clone(),
            token_fingerprint: state.token_fingerprint.clone(),
            raw_token,
        };
        state.parity_sequence += 1;
        let _ = write_child_state(&paths.state_file, &state);
        let (last_apply_at, digest) = match &state.applied_settings {
            Some(rec) => (Some(rec.applied_at_ms), Some(rec.digest.clone())),
            None => (None, None),
        };
        let report = LinkChildParityReport {
            applied_codex_routing_digest: applied_digest(&paths, &state.link_id),
            link_id: state.link_id.clone(),
            last_apply_at,
            runtime_started_at: started_ms,
            applied_codex_settings_digest: digest,
            sequence: state.parity_sequence,
        };
        let _ = post_child_parity_report(state.tunnel_port, &creds, &report);
    }
    Ok((pid, state.listen_port))
}
