use super::{
    AttachRollbackSnapshot, clear_rollback, current_paths, default_listen_port,
    fetch_home_routing_doc, fetch_home_settings_doc, read_stdin_credential, rollback_pending,
};
use crate::attach_plan::{Plan, Target};
use crate::codex_home::{CodexHomeGuard, OwnershipPhase};
use crate::codex_routing::applied_digest;
use crate::codex_settings::codex_settings_digest;
use crate::daemon::{
    ensure_port_available_for_attach, start_or_rollover_daemon, stop_owned_daemon,
};
use crate::detach_receipt::detach_receipt_path;
use crate::journal::{prepare_attach_or_sync, remove_optional_file};
use crate::parity::LinkChildParityReport;
use crate::persisted::UnknownFields;
use crate::platform::{FileLock, SecretBytes, format_iso8601_utc, now_epoch_ms, random_hex};
use crate::relay::{RelayCredentials, fetch_home_authenticated, post_child_parity_report};
use crate::relay_auth::is_valid_link_id;
use crate::routes::RelayAuthKind;
use crate::state::{
    AppliedSettingsRecord, CHILD_STATE_SCHEMA, ChildStateV1, StateReadOutcome, read_child_state,
    write_child_state, write_link_key,
};

pub(super) fn cmd_attach_or_connect(args: &[String], native_attach_default_start: bool) -> u8 {
    let mut link_id: Option<String> = None;
    let mut tunnel_port: Option<u16> = None;
    let mut listen_port: u16 = default_listen_port();
    let mut start_daemon = native_attach_default_start;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--link" | "--key-stdin" => i += 1,
            "--start-daemon" => {
                start_daemon = true;
                i += 1;
            }
            "--no-daemon" => {
                start_daemon = false;
                i += 1;
            }
            "--link-id" => {
                link_id = args.get(i + 1).cloned();
                i += 2;
            }
            "--tunnel-port" => {
                tunnel_port = args.get(i + 1).and_then(|s| s.parse::<u16>().ok());
                i += 2;
            }
            "--listen-port" | "--port" => {
                if let Some(p) = args.get(i + 1).and_then(|s| s.parse::<u16>().ok()) {
                    listen_port = p;
                } else {
                    eprintln!("invalid --listen-port");
                    return 2;
                }
                i += 2;
            }
            "--clients" => i += 2,
            other => {
                eprintln!("unrecognized attach/connect argument: {other}");
                return 2;
            }
        }
    }
    let Some(link_id) = link_id.filter(|id| is_valid_link_id(id)) else {
        eprintln!("--link-id lnk_<16hex> is required");
        return 2;
    };
    let Some(tunnel_port) = tunnel_port.filter(|&p| p >= 1024) else {
        eprintln!("--tunnel-port <1024..65535> is required");
        return 2;
    };
    let (api_key_id, raw_key) = match read_stdin_credential() {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };

    let local_paths = current_paths();
    let _lock = match FileLock::acquire_blocking(&local_paths.lock_file) {
        Ok(l) => l,
        Err(_) => {
            eprintln!("attach failed: could not acquire child lifecycle lock");
            return 1;
        }
    };
    // A receipt from an earlier detach of this link must not vouch for this new attachment.
    if let Err(e) =
        remove_optional_file(&detach_receipt_path(&local_paths.opencodex_home, &link_id))
    {
        eprintln!("attach failed clearing an earlier detach receipt: {e}");
        return 1;
    }

    if !matches!(rollback_pending(&local_paths), Ok(false)) {
        eprintln!("attach refused: incomplete attach requires detach recovery");
        return 1;
    }
    // The ownership record names this link (schema /2) before any CODEX_HOME write.
    let mut guard = match CodexHomeGuard::acquire_for_attach(&local_paths, true, true, &link_id) {
        Ok(guard) => guard,
        Err(e) => {
            eprintln!("attach refused: {}", e.message());
            return 1;
        }
    };
    crate::test_hooks::barrier("attach-protected");
    let request = AttachRequest {
        link_id,
        tunnel_port,
        listen_port,
        start_daemon,
        api_key_id,
        raw_key,
    };
    match attach_locked(&mut guard, request) {
        Ok(()) => 0,
        Err(failure) => {
            if failure.left_no_changes
                && let Err(e) = guard.revert_claim()
            {
                eprintln!("attach could not release Codex home ownership: {e}");
            }
            failure.code
        }
    }
}

struct AttachRequest {
    link_id: String,
    tunnel_port: u16,
    listen_port: u16,
    start_daemon: bool,
    api_key_id: String,
    raw_key: SecretBytes,
}

struct AttachFailure {
    code: u8,
    /// True when nothing was changed, or every change was rolled back and recorded as such.
    left_no_changes: bool,
}

fn attach_locked(guard: &mut CodexHomeGuard, request: AttachRequest) -> Result<(), AttachFailure> {
    let AttachRequest {
        link_id,
        tunnel_port,
        listen_port,
        start_daemon,
        api_key_id,
        raw_key,
    } = request;
    let paths = guard.paths().clone();
    let refuse = |code: u8| AttachFailure {
        code,
        left_no_changes: true,
    };
    let prior_state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Valid(st) => Some(*st),
        StateReadOutcome::Absent => None,
        // Attaching would replace the only record of the current link.
        StateReadOutcome::Invalid(e) => {
            eprintln!("{}", e.refusal("attach", &paths.state_file));
            return Err(refuse(1));
        }
    };
    let existing_pid = prior_state
        .as_ref()
        .filter(|prev| prev.listen_port == listen_port)
        .and_then(|prev| prev.daemon_pid);
    if let Err(e) = ensure_port_available_for_attach(listen_port, existing_pid) {
        eprintln!("{e}");
        return Err(refuse(1));
    }

    let raw_key_str = match std::str::from_utf8(raw_key.as_slice()) {
        Ok(s) => s,
        Err(_) => {
            eprintln!("invalid credential encoding");
            return Err(refuse(2));
        }
    };
    let fp = crate::relay_auth::token_fingerprint_hex(raw_key_str);
    let creds = RelayCredentials {
        api_key_id: api_key_id.clone(),
        link_id: link_id.clone(),
        token_fingerprint: fp.clone(),
        raw_token: SecretBytes::new(raw_key.as_slice().to_vec()),
    };

    // Probe Home /readyz and pull /v1/catalog + /v1/link-management/codex-settings
    match fetch_home_authenticated(
        tunnel_port,
        &creds,
        "GET",
        "/readyz",
        RelayAuthKind::ApiKeyHeader,
        None,
        64 * 1024,
    ) {
        Ok((h, _, _)) if h.status == 200 => {}
        Ok((h, _, _)) => {
            eprintln!("Home /readyz returned HTTP {}", h.status);
            return Err(refuse(1));
        }
        Err(e) => {
            eprintln!("Home /readyz unreachable over tunnel: {e:?}");
            return Err(refuse(1));
        }
    }

    let catalog_bytes = match fetch_home_authenticated(
        tunnel_port,
        &creds,
        "GET",
        "/v1/catalog",
        RelayAuthKind::Bearer,
        None,
        4 * 1024 * 1024,
    ) {
        Ok((h, b, _)) if h.status == 200 => b,
        Ok((h, _, _)) => {
            eprintln!("Home /v1/catalog returned HTTP {}", h.status);
            return Err(refuse(1));
        }
        Err(e) => {
            eprintln!("Home /v1/catalog failed: {e:?}");
            return Err(refuse(1));
        }
    };

    let before_publish = |message: String| {
        eprintln!("{message}");
        refuse(1)
    };
    let settings_doc =
        fetch_home_settings_doc(tunnel_port, &creds).map_err(|e| before_publish(e.message))?;
    let routing =
        fetch_home_routing_doc(tunnel_port, &creds).map_err(|e| before_publish(e.message))?;
    let prepared = prepare_attach_or_sync(
        guard,
        &link_id,
        &api_key_id,
        listen_port,
        &catalog_bytes,
        &settings_doc.settings,
        routing,
    )
    .map_err(before_publish)?;
    crate::test_hooks::barrier("attach-before-capture");
    let rollback = match AttachRollbackSnapshot::capture(guard, prior_state.clone()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            // A persisted snapshot means changes may need recovery; keep ownership for detach.
            let left_no_changes = matches!(rollback_pending(&paths), Ok(false));
            return Err(AttachFailure {
                code: 1,
                left_no_changes,
            });
        }
    };

    crate::test_hooks::barrier("attach-before-publish");
    if let Err(e) = guard.verify_homes() {
        eprintln!("attach refused before publication: {e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: false,
        });
    }
    if let Err(e) = rollback.verify_inputs(&paths, &prepared) {
        // Publication has not started. Restoring here would overwrite the
        // user's edit with the older capture.
        eprintln!("{e}");
        if let Err(e) = clear_rollback(&paths) {
            eprintln!("attach failed to clear rollback snapshot: {e}");
            return Err(AttachFailure {
                code: 1,
                left_no_changes: false,
            });
        }
        return Err(refuse(1));
    }
    // From publication until daemon startup, every failed step restores the capture.
    let restore = |message: String| {
        let left_no_changes = rollback.restore_and_report(guard);
        eprintln!("{message}");
        AttachFailure {
            code: 1,
            left_no_changes,
        }
    };
    let (journal, routing) = prepared.publish(guard, None).map_err(restore)?;
    Plan::record(&paths, [(Target::Key, Some(raw_key_str.as_bytes()))])
        .and_then(|()| write_link_key(&paths.key_file, raw_key_str))
        .map_err(restore)?;

    let now_ms = now_epoch_ms();
    let now_iso = format_iso8601_utc(now_ms);
    let digest = codex_settings_digest(&settings_doc.settings);
    let shutdown_secret = random_hex(24).map_err(restore)?;
    if let Some(prev) = &prior_state
        && prev.listen_port != listen_port
        && let Err(e) = stop_owned_daemon(prev)
    {
        return Err(restore(format!(
            "attach failed stopping previous relay on port {}: {e}",
            prev.listen_port
        )));
    }
    let mut state = ChildStateV1 {
        schema: CHILD_STATE_SCHEMA.to_owned(),
        link_id: link_id.clone(),
        api_key_id: api_key_id.clone(),
        token_fingerprint: fp,
        tunnel_port,
        listen_port,
        connected_at: now_iso.clone(),
        catalog_fingerprint: journal.latest_catalog_sha256,
        catalog_synced_at: now_iso.clone(),
        daemon_pid: existing_pid,
        daemon_started_at_ms: None,
        shutdown_secret: shutdown_secret.into(),
        parity_sequence: 0,
        pending_operation: None,
        daemon_generation: None,
        applied_settings: Some(AppliedSettingsRecord {
            link_id: link_id.clone(),
            fetched_at: now_iso.clone(),
            applied_at: now_iso,
            applied_at_ms: now_ms,
            digest: digest.clone(),
            document: settings_doc.into(),
            unknown: UnknownFields::default(),
        }),
        unknown: UnknownFields::default(),
    };
    if let Some(prev) = &prior_state {
        state.keep_unknown_of(prev);
    }
    crate::test_hooks::barrier("attach-before-state-write");
    crate::state::write_lifecycle_state(&paths, &state).map_err(restore)?;

    let pending = if start_daemon {
        crate::test_hooks::barrier("attach-before-daemon-start");
        Some(start_or_rollover_daemon(&paths, &mut state, Some(now_ms)).map_err(restore)?)
    } else {
        None
    };

    if let Err(e) = guard
        .set_phase(OwnershipPhase::Attached)
        .and_then(|()| routing.commit(&paths))
    {
        // Stop the uncommitted daemon before restoring files it could otherwise serve.
        drop(pending);
        let restored = rollback.restore_and_report(guard);
        eprintln!("attach failed recording Codex home ownership: {e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: restored,
        });
    }
    if let Err(e) = clear_rollback(&paths) {
        drop(pending);
        eprintln!("attach failed to clear rollback snapshot: {e}");
        return Err(AttachFailure {
            code: 1,
            left_no_changes: false,
        });
    }
    // The daemon may serve only now: state and ownership are durable and the rollback record
    // is gone, so recovery can no longer restore files underneath it.
    if let Some(pending) = pending {
        match pending.commit() {
            Ok((_, started_ms)) => {
                state.parity_sequence += 1;
                let _ = write_child_state(&paths.state_file, &state);
                let report = LinkChildParityReport {
                    applied_codex_routing_digest: applied_digest(&paths, &link_id),
                    link_id,
                    last_apply_at: Some(now_ms),
                    runtime_started_at: started_ms,
                    applied_codex_settings_digest: Some(digest),
                    sequence: state.parity_sequence,
                };
                let _ = post_child_parity_report(tunnel_port, &creds, &report);
            }
            Err(e) => {
                eprintln!(
                    "attach completed but the client relay did not start: {e}; run `ocx-child restart`"
                );
                return Err(AttachFailure {
                    code: 1,
                    left_no_changes: false,
                });
            }
        }
    }
    println!("Connected to http://127.0.0.1:{tunnel_port}.");
    println!("Local Codex CLI: ready (ephemeral ocx-child Design B attached).");
    Ok(())
}
