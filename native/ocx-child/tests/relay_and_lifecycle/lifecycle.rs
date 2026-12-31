use super::*;

#[test]
fn full_lifecycle_sse_relay_spoof_rejection_sync_rollover_and_offline_1798_detach() {
    let scratch = std::env::temp_dir().join(format!("ocx-child-e2e-rust-{}", std::process::id()));
    let _ = fs::remove_dir_all(&scratch);
    let ocx_home = scratch.join("opencodex");
    let codex_home = scratch.join("codex");
    fs::create_dir_all(&ocx_home).unwrap();
    fs::create_dir_all(&codex_home).unwrap();
    // Both homes pre-exist with a shared mode; no lifecycle command may change it.
    set_dir_mode_755(&ocx_home);
    set_dir_mode_755(&codex_home);
    fs::write(
        codex_home.join("config.toml"),
        b"# keep my comment\napproval_policy = \"on-request\"\n",
    )
    .unwrap();

    let listen_port = common::unique_link_port();
    let raw_token = format!("ocx_data_{}", "a".repeat(40));
    let key_id = "link:rust-test";
    let link_id = "lnk_0123456789abcdef";
    let mut home = MockHomeServer::start(&raw_token, key_id, link_id);

    // 1. Detached `restart` fails closed without spawning any daemon
    let (rc_det_restart, _, _) = run_bin(&ocx_home, &codex_home, listen_port, &["restart"], None);
    assert_eq!(rc_det_restart, 1);

    // 2. Fail-closed attach when full-ocx runtime-port.json is present
    fs::write(ocx_home.join("runtime-port.json"), b"{\"pid\":99999}").unwrap();
    let cred_json = format!("{{\"apiKeyId\":\"{key_id}\",\"key\":\"{raw_token}\"}}");
    let (rc_conflict, _, err_conflict) = run_bin(
        &ocx_home,
        &codex_home,
        listen_port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            link_id,
        ],
        Some(cred_json.as_bytes()),
    );
    assert_ne!(rc_conflict, 0);
    assert!(
        err_conflict.contains("full OpenCodex runtime state"),
        "{err_conflict}"
    );
    fs::remove_file(ocx_home.join("runtime-port.json")).unwrap();

    // 3. Clean enrollment: connect + restart
    let (rc_conn, _, err_conn) = run_bin(
        &ocx_home,
        &codex_home,
        listen_port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            link_id,
        ],
        Some(cred_json.as_bytes()),
    );
    assert_eq!(rc_conn, 0, "connect stderr: {err_conn}");
    assert_home_modes_kept(&ocx_home, &codex_home, "attach");
    assert!(codex_home.join("models_cache.json").exists());

    let rollback_path = ocx_home.join("child").join("attach-rollback.json");
    fs::write(&rollback_path, b"{}").unwrap();
    let mut untrusted = spawn_child(
        common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
            .args([
                "serve",
                "--foreground",
                "--listen-port",
                &listen_port.to_string(),
            ])
            .env("OPENCODEX_HOME", &ocx_home)
            .env("CODEX_HOME", &codex_home)
            .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let mut exited = false;
    for _ in 0..100 {
        if untrusted.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !exited {
        untrusted.kill().unwrap();
    }
    let status = untrusted.wait().unwrap();
    fs::remove_file(&rollback_path).unwrap();
    assert!(
        exited && !status.success(),
        "incomplete attach must refuse untrusted startup"
    );

    let state_path = ocx_home.join("child").join("state.json");
    let state_bytes = fs::read(&state_path).unwrap();
    let mut damaged: serde_json::Value = serde_json::from_slice(&state_bytes).unwrap();
    damaged["shutdownSecret"] = serde_json::Value::String(String::new());
    fs::write(&state_path, serde_json::to_vec(&damaged).unwrap()).unwrap();
    fs::write(&rollback_path, b"{}").unwrap();
    let mut malformed = spawn_child(
        common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
            .args([
                "serve",
                "--foreground",
                "--listen-port",
                &listen_port.to_string(),
            ])
            .env("OPENCODEX_HOME", &ocx_home)
            .env("CODEX_HOME", &codex_home)
            .env("OCX_CHILD_ACP_QUOTA_REPORT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let mut exited = false;
    for _ in 0..100 {
        if malformed.try_wait().unwrap().is_some() {
            exited = true;
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    if !exited {
        malformed.kill().unwrap();
    }
    let status = malformed.wait().unwrap();
    fs::remove_file(&rollback_path).unwrap();
    fs::write(&state_path, state_bytes).unwrap();
    assert!(
        exited && !status.success(),
        "empty lifecycle secret must refuse startup"
    );

    let (rc_rest, _, err_rest) = run_bin(&ocx_home, &codex_home, listen_port, &["restart"], None);
    assert_eq!(rc_rest, 0, "restart stderr: {err_rest}");

    // Verify /healthz & /readyz & parity report
    let health_resp = raw_http_exchange(
        listen_port,
        &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\n\r\n"),
    );
    assert!(health_resp.contains("200 OK"));
    assert!(health_resp.contains("\"ephemeralChild\":true"));
    assert!(!health_resp.contains("restartCapability"));
    let state_json: serde_json::Value =
        serde_json::from_slice(&fs::read(ocx_home.join("child").join("state.json")).unwrap())
            .unwrap();
    let secret = state_json["shutdownSecret"].as_str().unwrap();
    let direct_shutdown = raw_http_exchange(
        listen_port,
        &format!(
            "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nx-ocx-child-shutdown: {secret}\r\nContent-Length: 0\r\n\r\n"
        ),
    );
    assert!(direct_shutdown.contains("404 Not Found"));
    let origin_shutdown = raw_http_exchange(
        listen_port,
        &format!(
            "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nOrigin: https://example.invalid\r\nx-ocx-child-shutdown-challenge: {}\r\nContent-Length: 0\r\n\r\n",
            "a".repeat(64)
        ),
    );
    assert!(origin_shutdown.contains("404 Not Found"));
    assert!(!origin_shutdown.contains("x-ocx-child-shutdown-proof"));
    let first_pid: u32 =
        serde_json::from_str::<serde_json::Value>(health_resp.split("\r\n\r\n").nth(1).unwrap())
            .unwrap()["pid"]
            .as_u64()
            .unwrap() as u32;

    let wrong_codex_home = scratch.join("different-codex");
    fs::create_dir_all(&wrong_codex_home).unwrap();
    let paths = ChildPaths::new(ocx_home.clone(), codex_home.clone());
    let state_before = fs::read(&paths.state_file).unwrap();
    let journal_before = fs::read(&paths.journal_file).unwrap();
    let (wrong_rc, _, _) = run_bin(&ocx_home, &wrong_codex_home, listen_port, &["detach"], None);
    assert_ne!(
        wrong_rc, 0,
        "detach with a different Codex home must refuse"
    );
    assert!(
        fs::read(&paths.state_file).unwrap() == state_before,
        "child state changed"
    );
    assert!(
        fs::read(&paths.journal_file).unwrap() == journal_before,
        "journal changed"
    );
    assert!(
        raw_http_exchange(
            listen_port,
            &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\n\r\n"),
        )
        .contains("200 OK")
    );

    let ready_resp = raw_http_exchange(
        listen_port,
        &format!("GET /readyz HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\n\r\n"),
    );
    assert!(ready_resp.contains("200 OK"));
    assert!(ready_resp.contains("mock-home-inst:1"));
    assert!(!home.state.parity_reports.lock().unwrap().is_empty());

    // 4. Relay SSE POST /v1/responses + strip caller credentials + reject Upgrade/smuggling
    let sse_resp = raw_http_exchange(
        listen_port,
        &format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nAuthorization: Bearer caller-local-tok\r\nx-api-key: caller-ant\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
        ),
    );
    assert!(sse_resp.contains("200 OK"));
    assert!(sse_resp.contains("event: response.created"));
    assert!(sse_resp.contains("event: response.completed"));
    let last_hdrs = home
        .state
        .observed_data_headers
        .lock()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert!(
        !last_hdrs
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("x-api-key"))
    );
    let auth_hdr = last_hdrs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
        .unwrap();
    assert_eq!(auth_hdr.1, format!("Bearer {raw_token}"));

    let ws_resp = raw_http_exchange(
        listen_port,
        &format!(
            "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nUpgrade: websocket\r\n\r\n"
        ),
    );
    assert!(ws_resp.contains("426 Upgrade Required"));

    let smug_resp = raw_http_exchange(
        listen_port,
        &format!(
            "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n{{}}"
        ),
    );
    assert!(smug_resp.contains("400 Bad Request"));

    // 5. Spoofed listener proof rejected with 503 link_relay_auth_failed
    home.state
        .spoof_listener_proof
        .store(true, Ordering::SeqCst);
    let spoof_resp = raw_http_exchange(
        listen_port,
        &format!("GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\n\r\n"),
    );
    assert!(spoof_resp.contains("503 Service Unavailable"));
    assert!(spoof_resp.contains("link_relay_auth_failed"));
    home.state
        .spoof_listener_proof
        .store(false, Ordering::SeqCst);

    // 6. Busy-lock & mismatch --expect-link exit 5
    let paths = ChildPaths::new(ocx_home.clone(), codex_home.clone());
    {
        let _held = FileLock::acquire_blocking(&paths.lock_file).unwrap();
        let (rc_busy, _, err_busy) = run_bin(
            &ocx_home,
            &codex_home,
            listen_port,
            &["sync", "--expect-link", link_id, "--json"],
            None,
        );
        assert_eq!(rc_busy, 5);
        assert_eq!(
            err_busy.trim().lines().last().unwrap(),
            r#"{"phase":"child_link_mismatch","reason":"pending_operation"}"#
        );
    }
    let (rc_wrong, _, err_wrong) = run_bin(
        &ocx_home,
        &codex_home,
        listen_port,
        &["sync", "--expect-link", "lnk_ffffffffffffffff", "--json"],
        None,
    );
    assert_eq!(rc_wrong, 5);
    assert_eq!(
        err_wrong.trim().lines().last().unwrap(),
        r#"{"phase":"child_link_mismatch","reason":"other_link"}"#
    );

    // 7. Home settings change -> sync --expect-link --json rolls over daemon & reports parity
    *home.state.fast_mode.lock().unwrap() = Some(true);
    *home.state.catalog_slug.lock().unwrap() = "home-synced-v2".to_owned();
    thread::sleep(Duration::from_millis(15));
    let (rc_sync, out_sync, err_sync) = run_bin(
        &ocx_home,
        &codex_home,
        listen_port,
        &["sync", "--expect-link", link_id, "--json"],
        None,
    );
    assert_eq!(rc_sync, 0, "sync stderr: {err_sync}");
    assert_home_modes_kept(&ocx_home, &codex_home, "sync");
    assert_eq!(
        out_sync.trim(),
        r#"{"schema":"ocx.sync.fanout/1","home":{"state":"synced","exit":0},"fanout":{"state":"not-applicable","reason":null},"children":[]}"#
    );
    let cache_text = fs::read_to_string(codex_home.join("models_cache.json")).unwrap();
    assert!(cache_text.contains("home-synced-v2"));
    let latest_parity = home
        .state
        .parity_reports
        .lock()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert!(latest_parity.runtime_started_at >= latest_parity.last_apply_at.unwrap());

    // 8. Shut down Home completely (OFFLINE), simulate #1798 comment strip, then detach!
    home.shutdown();
    // Failed reattach on a different port (occupied OR unreachable Home) must keep the previous relay alive!
    let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
    let occupied_port = occupied.local_addr().unwrap().port();
    let (rc_occ, _, err_occ) = run_bin(
        &ocx_home,
        &codex_home,
        occupied_port,
        &[
            "attach",
            "--link-id",
            "lnk_0123456789abcdef",
            "--tunnel-port",
            &home.port.to_string(),
            "--listen-port",
            &occupied_port.to_string(),
        ],
        Some(cred_json.as_bytes()),
    );
    assert_ne!(rc_occ, 0);
    assert!(
        err_occ.contains(&occupied_port.to_string()),
        "stderr was: {err_occ}"
    );
    drop(occupied);
    let (rc_unreach, _, err_unreach) = run_bin(
        &ocx_home,
        &codex_home,
        occupied_port,
        &[
            "attach",
            "--link-id",
            "lnk_0123456789abcdef",
            "--tunnel-port",
            &home.port.to_string(),
            "--listen-port",
            &occupied_port.to_string(),
        ],
        Some(cred_json.as_bytes()),
    );
    assert_ne!(rc_unreach, 0);
    assert!(
        err_unreach.contains("unreachable"),
        "stderr was: {err_unreach}"
    );
    let cfg_now = fs::read_to_string(codex_home.join("config.toml")).unwrap();
    let stripped_1798: String = cfg_now
        .lines()
        .filter(|l| !l.trim().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        + "\nuser_extra = \"kept\"\n";
    fs::write(codex_home.join("config.toml"), stripped_1798.as_bytes()).unwrap();

    let health_before_detach = raw_http_exchange(
        listen_port,
        &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{listen_port}\r\n\r\n"),
    );
    let active_pid: u32 = serde_json::from_str::<serde_json::Value>(
        health_before_detach.split("\r\n\r\n").nth(1).unwrap(),
    )
    .unwrap()["pid"]
        .as_u64()
        .unwrap() as u32;
    assert_ne!(
        active_pid, first_pid,
        "sync must have rolled over the daemon"
    );

    let (rc_det, _, err_det) = run_bin(&ocx_home, &codex_home, listen_port, &["disconnect"], None);
    assert_eq!(rc_det, 0, "disconnect stderr: {err_det}");
    assert_home_modes_kept(&ocx_home, &codex_home, "detach");
    assert!(
        !process_is_alive(active_pid),
        "zero leftover daemon after disconnect"
    );
    assert!(TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], listen_port))).is_err());
    let restored_cfg = fs::read_to_string(codex_home.join("config.toml")).unwrap();
    assert!(!restored_cfg.contains("openai_base_url"));
    assert!(!restored_cfg.contains("opencodex-catalog.json"));
    assert!(restored_cfg.contains("approval_policy = \"on-request\""));
    assert!(restored_cfg.contains("user_extra = \"kept\""));
    assert!(!codex_home.join("opencodex-catalog.json").exists());
    assert!(!codex_home.join("models_cache.json").exists());
    assert!(
        !ocx_home.join("child").exists(),
        "detach removes the emptied child directory, including the released start gate"
    );
    assert!(
        ocx_home.join("child.lock").exists(),
        "the lifecycle lock lives outside child/ and survives detach"
    );
    let _ = fs::remove_dir_all(&scratch);
}

#[cfg(unix)]
fn set_dir_mode_755(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(not(unix))]
fn set_dir_mode_755(_dir: &Path) {}

#[cfg(unix)]
fn assert_home_modes_kept(ocx_home: &Path, codex_home: &Path, step: &str) {
    use std::os::unix::fs::PermissionsExt;
    for (name, dir) in [("OPENCODEX_HOME", ocx_home), ("CODEX_HOME", codex_home)] {
        let mode = fs::metadata(dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(
            mode, 0o755,
            "{step} changed the mode of the pre-existing {name}"
        );
    }
}

#[cfg(not(unix))]
fn assert_home_modes_kept(_ocx_home: &Path, _codex_home: &Path, _step: &str) {}
