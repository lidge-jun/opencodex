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
