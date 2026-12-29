use super::{
    REMOTE_LINK_SYNC_MESSAGE, STALE_REMOTE_CATALOG_MESSAGE, current_paths, fetch_home_routing_doc,
    fetch_home_settings_doc, rollback_pending,
};
use crate::codex_home::{ClaimPolicy, CodexHomeError, CodexHomeGuard};
use crate::codex_routing::{self, applied_digest};
use crate::codex_settings::{codex_routing_digest, codex_settings_digest};
use crate::daemon::{probe_local_healthz, start_or_rollover_daemon};
use crate::journal::{prepare_attach_or_sync, validate_existing_journal_paths};
use crate::parity::LinkChildParityReport;
use crate::persisted::UnknownFields;
use crate::platform::{FileLock, LockAcquireError, format_iso8601_utc, now_epoch_ms};
use crate::relay::{
    RelayCredentials, UpstreamError, fetch_home_authenticated, post_child_parity_report,
};
use crate::relay_auth::is_valid_link_id;
use crate::routes::RelayAuthKind;
use crate::state::{
    AppliedSettingsRecord, StateReadOutcome, read_child_state, read_verified_link_key,
    write_child_state,
};
use std::fs;
use std::time::Duration;

fn emit_expectation_mismatch(phase: &str, reason: &str) -> u8 {
    eprintln!(
        "Sync refused ({phase}: {reason}); nothing was changed and local providers were not synced."
    );
    eprintln!("{{\"phase\":\"{phase}\",\"reason\":\"{reason}\"}}");
    5
}

pub(super) fn cmd_sync(args: &[String]) -> u8 {
    let mut json_mode = false;
    let mut expect_link: Option<String> = None;
    let mut expect_hub_key: Option<String> = None;
    let mut expect_count = 0usize;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--json" {
            json_mode = true;
            i += 1;
        } else if arg == "--local-only"
            || arg == "--restart-codex"
            || arg == "--restart-app-server-only"
        {
            i += 1;
        } else if arg == "--expect-link" {
            expect_count += 1;
            expect_link = args.get(i + 1).cloned();
            i += 2;
        } else if let Some(val) = arg.strip_prefix("--expect-link=") {
            expect_count += 1;
            expect_link = Some(val.to_owned());
            i += 1;
        } else if arg == "--expect-hub-key" {
            expect_count += 1;
            expect_hub_key = args.get(i + 1).cloned();
            i += 2;
        } else if let Some(val) = arg.strip_prefix("--expect-hub-key=") {
            expect_count += 1;
            expect_hub_key = Some(val.to_owned());
            i += 1;
        } else {
            eprintln!("unrecognized sync flag: {arg}");
            return 2;
        }
    }
    if expect_count > 1 {
        eprintln!("ocx sync accepts one --expect-link or --expect-hub-key, given once.");
        return 2;
    }
    if let Some(id) = &expect_link
        && !is_valid_link_id(id)
    {
        eprintln!(
            "--expect-link needs a link id of the form lnk_ followed by 16 hex digits (see ocx connect status --json)."
        );
        return 2;
    }
    if let Some(k) = &expect_hub_key
        && (k.trim().is_empty() || k.trim() != k || k.len() > 256)
    {
        eprintln!(
            "--expect-hub-key needs the connected API key id (see ocx connect status --json)."
        );
        return 2;
    }

    let paths = current_paths();
    let mismatch_phase = if expect_link.is_some() {
        Some("child_link_mismatch")
    } else {
        expect_hub_key.as_ref().map(|_| "hub_client_mismatch")
    };
    let _lock = if let Some(phase) = mismatch_phase {
        match FileLock::try_acquire_nonblocking(&paths.lock_file) {
            Ok(l) => l,
            Err(LockAcquireError::Busy) => {
                return emit_expectation_mismatch(phase, "pending_operation");
            }
            Err(LockAcquireError::Io) => return emit_expectation_mismatch(phase, "invalid_state"),
        }
    } else {
        match FileLock::acquire_blocking(&paths.lock_file) {
            Ok(l) => l,
            Err(_) => {
                eprintln!("sync failed: child lifecycle lock unavailable");
                return 1;
            }
        }
    };

    let mut state = match read_child_state(&paths.state_file) {
        StateReadOutcome::Absent => {
            if let Some(phase) = mismatch_phase {
                return emit_expectation_mismatch(phase, "disconnected");
            }
            eprintln!("ocx-child is not attached to a Remote Link Home.");
            return 1;
        }
        StateReadOutcome::Invalid(e) => {
            eprintln!("{}", e.refusal("sync", &paths.state_file));
            if let Some(phase) = mismatch_phase {
                return emit_expectation_mismatch(phase, "invalid_state");
            }
            return 1;
        }
        StateReadOutcome::Valid(st) => *st,
    };
    if !matches!(rollback_pending(&paths), Ok(false)) {
        if let Some(phase) = mismatch_phase {
            return emit_expectation_mismatch(phase, "invalid_state");
        }
        eprintln!("sync refused: incomplete attach requires detach recovery");
        return 1;
    }

    if let Some(op) = &state.pending_operation {
        let reason = if op == "disconnect" {
            "disconnect_pending"
        } else {
            "pending_operation"
        };
        if let Some(phase) = mismatch_phase {
            return emit_expectation_mismatch(phase, reason);
        }
        eprintln!("sync refused: {reason}");
        return 1;
    }
    if expect_hub_key.is_some() {
        return emit_expectation_mismatch("hub_client_mismatch", "link_client");
    }
    if let Some(expected_id) = &expect_link
        && state.link_id != *expected_id
    {
        return emit_expectation_mismatch("child_link_mismatch", "other_link");
    }
    let codex_guard = match CodexHomeGuard::acquire(
        &paths,
        mismatch_phase.is_none(),
        false,
        ClaimPolicy::Continue,
    ) {
        Ok(guard) => guard,
        Err(e) => {
            if expect_link.is_some() {
                let reason = if e == CodexHomeError::Busy {
                    "pending_operation"
                } else {
                    "invalid_state"
                };
                return emit_expectation_mismatch("child_link_mismatch", reason);
            }
            eprintln!("sync refused: {}", e.message());
            return 1;
        }
    };
    let paths = codex_guard.paths().clone();
    if !matches!(validate_existing_journal_paths(&paths), Ok(true)) {
        if expect_link.is_some() {
            return emit_expectation_mismatch("child_link_mismatch", "invalid_state");
        }
        eprintln!("sync refused: child recovery journal is missing or belongs to another home");
        return 1;
    }

    let raw_token = match read_verified_link_key(&paths.key_file, &state.token_fingerprint) {
        Ok(t) => t,
        Err(e) => {
            if expect_link.is_some() {
                return emit_expectation_mismatch("child_link_mismatch", "invalid_state");
            }
            eprintln!("Connected sync failed without local fallback: {e}");
            return 1;
        }
    };
    let creds = RelayCredentials {
        api_key_id: state.api_key_id.clone(),
        link_id: state.link_id.clone(),
        token_fingerprint: state.token_fingerprint.clone(),
        raw_token,
    };

    let mut stale = false;
    let catalog_bytes = match fetch_home_authenticated(
        state.tunnel_port,
        &creds,
        "GET",
        "/v1/catalog",
        RelayAuthKind::Bearer,
        None,
        4 * 1024 * 1024,
    ) {
        Ok((h, b, _)) if h.status == 200 => b,
        result @ (Err(UpstreamError::HomeUnreachable(_)) | Ok((_, _, _)))
            if matches!(&result, Err(UpstreamError::HomeUnreachable(_)))
                || matches!(&result, Ok((h, _, _)) if h.status >= 500) =>
        {
            match fs::read(&paths.catalog_backup_file) {
                Ok(cached) => {
                    stale = true;
                    cached
                }
                Err(_) => {
                    eprintln!(
                        "Connected sync failed without local fallback: Home /v1/catalog unreachable"
                    );
                    return 1;
                }
            }
        }
        Ok((head, _, _)) => {
            eprintln!(
                "Connected sync failed: Home /v1/catalog returned HTTP {}",
                head.status
            );
            return 1;
        }
        Err(e) => {
            eprintln!("Connected sync failed: Home /v1/catalog: {e:?}");
            return 1;
        }
    };

    let now_ms = now_epoch_ms();
    let now_iso = format_iso8601_utc(now_ms);
    let settings_doc = match fetch_home_settings_doc(state.tunnel_port, &creds) {
        Ok(doc) => doc,
        Err(e) if stale && e.retryable && state.applied_settings.is_some() => {
            let applied = state.applied_settings.as_ref().unwrap();
            applied.document.document.clone()
        }
        Err(e) => {
            eprintln!("Connected sync failed without local fallback: {e}");
            return 1;
        }
    };

    let routing_doc = match fetch_home_routing_doc(state.tunnel_port, &creds) {
        Ok(doc) if !stale => doc,
        Err(e) if !stale || !e.retryable => {
            eprintln!("Connected sync failed without local fallback: {e}");
            return 1;
        }
        _ => match codex_routing::stale_document(&paths, &state.link_id) {
            Ok(doc) => doc,
            Err(msg) => {
                eprintln!("Connected sync failed: {msg}");
                return 1;
            }
        },
    };
    let routing_changed =
        applied_digest(&paths, &state.link_id) != routing_doc.as_ref().map(codex_routing_digest);
    let (journal, routing) = match prepare_attach_or_sync(
        &codex_guard,
        &state.link_id,
        &state.api_key_id,
        state.listen_port,
        &catalog_bytes,
        &settings_doc.settings,
        routing_doc,
    )
    .and_then(|prepared| prepared.publish(&codex_guard, crate::test_hooks::sync_fault()))
    {
        Ok(j) => j,
        Err(e) => {
            eprintln!("Connected sync failed without local fallback: {e}");
            return 1;
        }
    };

    let new_digest = codex_settings_digest(&settings_doc.settings);
    let (applied_at_iso, applied_at_ms, settings_changed) = match &state.applied_settings {
        Some(prev) if prev.link_id == state.link_id && prev.digest == new_digest => {
            (prev.applied_at.clone(), prev.applied_at_ms, false)
        }
        _ => (now_iso.clone(), now_ms, true),
    };
    state.catalog_fingerprint = journal.latest_catalog_sha256;
    state.catalog_synced_at = now_iso.clone();
    let previous = state.clone();
    state.applied_settings = Some(AppliedSettingsRecord {
        link_id: state.link_id.clone(),
        fetched_at: now_iso,
        applied_at: applied_at_iso,
        applied_at_ms,
        digest: new_digest.clone(),
        document: settings_doc.into(),
        unknown: UnknownFields::default(),
    });
    state.keep_unknown_of(&previous);
    if let Err(e) = write_child_state(&paths.state_file, &state) {
        eprintln!("Failed writing child state: {e}");
        return 1;
    }

    if let Err(e) = routing.commit(&paths) {
        eprintln!("Failed committing routing: {e}");
        return 1;
    }
    // OCX-6 freshness: ensure live ocx-child serve started >= applied_at_ms and POST child-parity
    let live = probe_local_healthz(state.listen_port, Duration::from_millis(500));
    let needs_rollover = match (&live, state.daemon_pid, state.daemon_started_at_ms) {
        (Some(h), Some(pid), Some(started_ms))
            if h.service == "opencodex" && h.ephemeral_child == Some(true) && h.pid == pid =>
        {
            started_ms < applied_at_ms
        }
        _ => true,
    };
    let runtime_started_ms = if needs_rollover && (settings_changed || !routing_changed) {
        match start_or_rollover_daemon(&paths, &mut state, Some(applied_at_ms))
            .and_then(|pending| pending.commit())
        {
            Ok((_, s_ms)) => s_ms,
            Err(e) => {
                eprintln!("The client runtime restart did not complete: {e}");
                return 1;
            }
        }
    } else {
        state.daemon_started_at_ms.unwrap_or(now_ms)
    };

    if !stale && state.daemon_started_at_ms.is_some() {
        state.parity_sequence += 1;
        let _ = write_child_state(&paths.state_file, &state);
        let report = LinkChildParityReport {
            applied_codex_routing_digest: applied_digest(&paths, &state.link_id),
            link_id: state.link_id.clone(),
            last_apply_at: Some(applied_at_ms),
            runtime_started_at: runtime_started_ms,
            applied_codex_settings_digest: Some(new_digest),
            sequence: state.parity_sequence,
        };
        let _ = post_child_parity_report(state.tunnel_port, &creds, &report);
    }

    let home_state = if stale { "stale" } else { "synced" };
    let human_msg = if stale {
        STALE_REMOTE_CATALOG_MESSAGE
    } else {
        REMOTE_LINK_SYNC_MESSAGE
    };
    if json_mode {
        eprintln!("{human_msg}");
        println!(
            "{{\"schema\":\"ocx.sync.fanout/1\",\"home\":{{\"state\":\"{home_state}\",\"exit\":0}},\"fanout\":{{\"state\":\"not-applicable\",\"reason\":null}},\"children\":[]}}"
        );
    } else {
        println!("{human_msg}");
    }
    0
}
