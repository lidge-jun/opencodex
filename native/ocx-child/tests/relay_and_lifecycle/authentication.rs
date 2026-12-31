use super::*;

/// Detaches the child a test attached, then removes its scratch directory.
struct Cleanup {
    root: PathBuf,
    ocx: PathBuf,
    codex: PathBuf,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        let result = output_child(
            common::process::command(env!("CARGO_BIN_EXE_ocx-child"))
                .arg("detach")
                .env("OPENCODEX_HOME", &self.ocx)
                .env("CODEX_HOME", &self.codex),
        );
        if result.is_ok_and(|output| output.status.success()) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

fn guarded_homes(label: &str) -> (Cleanup, PathBuf, PathBuf) {
    let (scratch, ocx_home, codex_home) = fresh_homes(label);
    let cleanup = Cleanup {
        root: scratch,
        ocx: ocx_home.clone(),
        codex: codex_home.clone(),
    };
    (cleanup, ocx_home, codex_home)
}

const LINK_ID: &str = "lnk_0123456789abcdef";

fn attach(ocx_home: &Path, codex_home: &Path, port: u16) -> (MockHomeServer, i32, String) {
    let raw_token = format!("ocx_data_{}", "a".repeat(40));
    let key_id = "link:rust-test";
    let home = MockHomeServer::start(&raw_token, key_id, LINK_ID);
    let creds = format!(r#"{{"apiKeyId":"{key_id}","key":"{raw_token}"}}"#);
    let (code, _, stderr) = run_bin(
        ocx_home,
        codex_home,
        port,
        &[
            "attach",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            LINK_ID,
            "--listen-port",
            &port.to_string(),
        ],
        Some(creds.as_bytes()),
    );
    (home, code, stderr)
}

#[test]
fn native_attach_starts_authorized_daemon_and_clears_rollback_snapshot() {
    let (_cleanup, ocx_home, codex_home) = guarded_homes("attach");
    let port = common::unique_link_port();
    let (mut home, code, stderr) = attach(&ocx_home, &codex_home, port);
    assert_eq!(code, 0, "native attach failed: {stderr}");
    assert!(!ocx_home.join("child").join("attach-rollback.json").exists());
    let (sync_code, _, sync_error) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &["sync", "--restart-app-server-only"],
        None,
    );
    assert_eq!(sync_code, 0, "documented sync flag rejected: {sync_error}");
    assert!(
        raw_http_exchange(
            port,
            &format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        )
        .contains("200 OK")
    );
    let (detach_code, _, detach_error) = run_bin(&ocx_home, &codex_home, port, &["detach"], None);
    assert_eq!(detach_code, 0, "detach failed: {detach_error}");
    home.shutdown();
}

#[test]
fn captured_shutdown_proof_cannot_be_replayed_on_another_connection() {
    let (_cleanup, ocx_home, codex_home) = guarded_homes("replay");
    let port = common::unique_link_port();
    let (_home, code, stderr) = attach(&ocx_home, &codex_home, port);
    assert_eq!(code, 0, "fixture attach failed: {stderr}");
    let state: serde_json::Value =
        serde_json::from_slice(&fs::read(ocx_home.join("child").join("state.json")).unwrap())
            .unwrap();
    let secret = state["shutdownSecret"].as_str().unwrap();
    let nonce = "b".repeat(64);
    let challenge = format!(
        "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-ocx-child-shutdown-challenge: {nonce}\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n"
    );
    let mut first = TcpStream::connect(("127.0.0.1", port)).unwrap();
    first.write_all(challenge.as_bytes()).unwrap();
    let mut first_reader = BufReader::new(first);
    let first_head = read_response_head(&mut first_reader).unwrap();
    assert_eq!(first_head.status, 204);
    let binding = first_head
        .header("x-ocx-child-shutdown-nonce")
        .map(|server_nonce| format!("{nonce}{server_nonce}"))
        .unwrap_or_else(|| nonce.clone());
    let captured = compute_child_shutdown_proof(secret, "caller", &binding).unwrap();
    drop(first_reader);

    let mut second = TcpStream::connect(("127.0.0.1", port)).unwrap();
    second.write_all(challenge.as_bytes()).unwrap();
    let mut reader = BufReader::new(second.try_clone().unwrap());
    assert_eq!(read_response_head(&mut reader).unwrap().status, 204);
    let replay = format!(
        "POST /__ocx_child/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-ocx-child-shutdown-proof: {captured}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    second.write_all(replay.as_bytes()).unwrap();
    let response = read_response_head(&mut reader).unwrap();
    assert_eq!(
        response.status, 404,
        "captured shutdown authorization was replayed"
    );
}

#[test]
fn rejected_home_authentication_never_becomes_a_stale_sync_success() {
    let (_cleanup, ocx_home, codex_home) = guarded_homes("auth");
    let port = common::unique_link_port();
    let (home, code, stderr) = attach(&ocx_home, &codex_home, port);
    assert_eq!(code, 0, "fixture attach failed: {stderr}");
    let paths = ChildPaths::new(ocx_home.clone(), codex_home.clone());
    let config_before = fs::read(paths.codex_config_path()).unwrap();
    let journal_before = fs::read(&paths.journal_file).unwrap();
    let state_before = fs::read(&paths.state_file).unwrap();

    for status in [401, 403] {
        home.state.catalog_status.store(status, Ordering::SeqCst);
        let (code, output, _) = run_bin(
            &ocx_home,
            &codex_home,
            port,
            &["sync", "--expect-link", LINK_ID, "--json"],
            None,
        );
        assert_ne!(
            code, 0,
            "HTTP {status} must not be reported as stale success"
        );
        assert!(!output.contains("\"state\":\"stale\""));
        assert!(fs::read(paths.codex_config_path()).unwrap() == config_before);
        assert!(fs::read(&paths.journal_file).unwrap() == journal_before);
        assert!(fs::read(&paths.state_file).unwrap() == state_before);
    }
    home.state.catalog_status.store(503, Ordering::SeqCst);
    home.state.settings_status.store(401, Ordering::SeqCst);
    let (code, _, _) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &["sync", "--expect-link", LINK_ID, "--json"],
        None,
    );
    assert_ne!(
        code, 0,
        "settings authentication refusal must not be hidden by stale catalog"
    );
    home.state.catalog_status.store(200, Ordering::SeqCst);
    home.state.settings_status.store(200, Ordering::SeqCst);
    home.state
        .spoof_listener_proof
        .store(true, Ordering::SeqCst);
    let (code, _, _) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &["sync", "--expect-link", LINK_ID, "--json"],
        None,
    );
    assert_ne!(
        code, 0,
        "listener proof failure must not become stale success"
    );
    home.state
        .spoof_listener_proof
        .store(false, Ordering::SeqCst);
    home.state.catalog_status.store(503, Ordering::SeqCst);
    home.state.settings_status.store(503, Ordering::SeqCst);
    let (code, output, stderr) = run_bin(
        &ocx_home,
        &codex_home,
        port,
        &["sync", "--expect-link", LINK_ID, "--json"],
        None,
    );
    assert_eq!(
        code, 0,
        "temporary Home failure should retain offline sync: {stderr}"
    );
    assert!(output.contains("\"state\":\"stale\""));
}
