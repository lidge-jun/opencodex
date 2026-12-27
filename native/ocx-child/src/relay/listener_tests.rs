//! The shared classifier describes traffic allowed over a link. The native
//! listener serves data clients only. Management has its own admission.

use super::*;

#[test]
fn data_listener_keeps_management_on_its_own_transport() {
    let root = std::env::temp_dir().join(format!("ocx-listener-{}", random_hex(12).unwrap()));
    assert!(!root.exists());
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let shared = SharedServerState {
        paths: ChildPaths::new(root.join("child"), root.join("codex")),
        listen_port: addr.port(),
        started_instant: Instant::now(),
        started_at_ms: now_epoch_ms(),
        started_at_iso: String::new(),
        stop_flag: AtomicBool::new(false),
        stop_cv: (Mutex::new(false), Condvar::new()),
        last_generation: Mutex::new(None),
        committed: Arc::new(AtomicBool::new(true)),
        parity_cancel: CancelSlot::default(),
        identity: RunningIdentity::capture(),
        relay_in_flight: AtomicUsize::new(0),
        draining: AtomicBool::new(false),
    };
    // There is no link state. Entering relay_data_request would return 503.
    let request = |method: &str, path: &str, headers: &str| {
        let mut client = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let (server, _) = listener.accept().unwrap();
        write!(
            client,
            "{method} {path} HTTP/1.1\r\nHost: {addr}\r\n{headers}\r\n"
        )
        .unwrap();
        handle_client_connection(server, &shared, ConnectionMode::Full).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        response
    };
    let path = "/v1/link-management/api/system/health";
    for method in ["GET", "HEAD"] {
        assert!(crate::routes::link_management_route_allowed(
            method, path, "", false
        ));
        let response = request(method, path, "");
        assert!(response.starts_with("HTTP/1.1 404 "));
        assert!(response.contains("Cache-Control: no-store\r\n"));
        assert!(response.ends_with("\r\n\r\n"));
    }
    assert!(
        request("GET", path, "Origin: https://example.invalid\r\n").starts_with("HTTP/1.1 403 ")
    );
    assert!(request("GET", "/healthz", "").starts_with("HTTP/1.1 200 "));
    assert!(request("GET", "/v1/models", "").starts_with("HTTP/1.1 503 "));
    assert!(!root.exists());
}

#[test]
fn noncanonical_data_targets_never_contact_home() {
    use crate::state::{CHILD_STATE_SCHEMA, ChildStateV1, write_child_state, write_link_key};
    let root = std::env::temp_dir().join(format!("ocx-canonical-{}", random_hex(12).unwrap()));
    let paths = ChildPaths::new(root.join("child"), root.join("codex"));
    std::fs::create_dir_all(paths.state_file.parent().unwrap()).unwrap();
    let upstream = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    upstream.set_nonblocking(true).unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let fingerprint =
        write_link_key(&paths.key_file, &format!("ocx_data_{}", "a".repeat(40))).unwrap();
    let state = ChildStateV1 {
        schema: CHILD_STATE_SCHEMA.to_owned(),
        link_id: "lnk_test".into(),
        api_key_id: "link:test".into(),
        token_fingerprint: fingerprint,
        tunnel_port: upstream.local_addr().unwrap().port(),
        listen_port: addr.port(),
        connected_at: String::new(),
        catalog_fingerprint: String::new(),
        catalog_synced_at: String::new(),
        daemon_pid: None,
        daemon_started_at_ms: None,
        shutdown_secret: "a".repeat(48).into(),
        parity_sequence: 0,
        pending_operation: None,
        applied_settings: None,
        daemon_generation: None,
        unknown: Default::default(),
    };
    write_child_state(&paths.state_file, &state).unwrap();
    let shared = SharedServerState {
        paths,
        listen_port: addr.port(),
        started_instant: Instant::now(),
        started_at_ms: now_epoch_ms(),
        started_at_iso: String::new(),
        stop_flag: AtomicBool::new(false),
        stop_cv: (Mutex::new(false), Condvar::new()),
        last_generation: Mutex::new(None),
        committed: Arc::new(AtomicBool::new(true)),
        parity_cancel: CancelSlot::default(),
        identity: RunningIdentity::capture(),
        relay_in_flight: AtomicUsize::new(0),
        draining: AtomicBool::new(false),
    };
    let request = |path: &str| {
        let mut client = TcpStream::connect(addr).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let (server, _) = listener.accept().unwrap();
        write!(client, "GET {path} HTTP/1.1\r\nHost: {addr}\r\n\r\n").unwrap();
        handle_client_connection(server, &shared, ConnectionMode::Full).unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        response
    };
    // Closing preflight demonstrates admission reached the fake Home.
    let home = upstream.try_clone().unwrap();
    let accepted = thread::spawn(move || {
        loop {
            match home.accept() {
                Ok((socket, _)) => {
                    drop(socket);
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5))
                }
                Err(e) => panic!("{e}"),
            }
        }
    });
    assert!(request("/v1/opencodex/artifacts/image.png?x=%2f").starts_with("HTTP/1.1 503 "));
    accepted.join().unwrap();
    let unknown_response = request("/unknown");
    for path in [
        "/v1/opencodex/artifacts/",
        "/v1/opencodex/artifacts/a/",
        "/v1/opencodex/artifacts/%2%2f",
        "/v1/opencodex/artifacts/%",
        "/v1/opencodex/artifacts/%2",
        "/v1/opencodex/artifacts/%zz",
        "/v1/opencodex/artifacts/%%2f",
        "/v1/opencodex/artifacts/../../link-management/api/providers",
        "/v1/opencodex/artifacts/./x",
        "/v1/opencodex/artifacts/%2e%2E/x",
        "/v1/opencodex/artifacts/.%2e/x",
        "/v1/opencodex/artifacts/%2f/x",
        "/v1/opencodex/artifacts/%2F/x",
        "/v1/opencodex/artifacts/%5c/x",
        "/v1/opencodex/artifacts/%5C/x",
        "/v1/opencodex/artifacts/\\x",
        "/v1/opencodex/artifacts//x",
    ] {
        let response = request(path);
        assert!(response.starts_with("HTTP/1.1 404 "), "{path}: {response}");
        assert_eq!(response, unknown_response, "{path}");
        assert!(
            matches!(upstream.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "upstream contacted for {path}"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}
