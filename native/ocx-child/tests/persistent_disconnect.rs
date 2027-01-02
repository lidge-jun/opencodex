//! A silent provider must see cancellation even if the Child has no response bytes to forward.
mod common;

use common::{MockHomeServer, Scratch, child_command, run_bin, spawn_child, wait_until};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::process::{Child, Stdio};
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::time::Duration;

struct Foreground(Child);

impl Drop for Foreground {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

const TURN: &str =
    r#"{"model":"lab/claude-opus-5-6","request_kind":"turn","reasoning_effort":"persistent"}"#;
const COMPACT: &str =
    r#"{"request_kind":"compaction","compaction":{"implementation":"responses_compaction_v2"}}"#;
const ROUTED: &str = r#"{"model":"lab/claude-opus-5-6","stream":true}"#;

#[test]
fn disconnect_cancels_only_the_live_codex_request_before_and_during_sse() {
    let scratch = Scratch::new("persistent-disconnect");
    let ocx = scratch.0.join("ocx");
    let codex = scratch.0.join("codex");
    std::fs::create_dir_all(&ocx).unwrap();
    std::fs::create_dir_all(&codex).unwrap();
    let port = common::unique_link_port();
    let token = format!("ocx_data_{}", "a".repeat(40));
    let key = "link:rust-test";
    let link = "lnk_0123456789abcdef";
    let home = MockHomeServer::start(&token, key, link);
    let fixture = format!(r#"{{"apiKeyId":"{key}","key":"{token}"}}"#);
    let (status, _, err) = run_bin(
        &ocx,
        &codex,
        port,
        &[
            "connect",
            "--link",
            "--key-stdin",
            "--tunnel-port",
            &home.port.to_string(),
            "--link-id",
            link,
        ],
        Some(fixture.as_bytes()),
    );
    assert_eq!(status, 0, "connect: {err}");
    let (tx, rx) = mpsc::channel();
    *home.state.responses_peer.lock().unwrap() = Some(tx);
    home.state.parity_reports.lock().unwrap().clear();
    let mut cmd = child_command(
        &ocx,
        &codex,
        port,
        &["serve", "--foreground", "--listen-port", &port.to_string()],
    );
    let _child = Foreground(spawn_child(cmd.stdin(Stdio::null())).unwrap());
    assert!(wait_until(Duration::from_secs(10), || !home
        .state
        .parity_reports
        .lock()
        .unwrap()
        .is_empty()));

    let request = |metadata: &str, body: &str| {
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        write!(client, "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-codex-turn-metadata: {metadata}\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        let peer = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("Home received the request");
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        (client, peer)
    };
    let finish = |mut client: TcpStream, mut peer: TcpStream| {
        peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ndone")
            .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        assert!(response.contains("200 OK") && response.contains("done"));
    };

    // The Home received this turn, but disappeared before the final head.
    // Monitoring the opposite direction must not turn this into a retryable 503.
    for metadata in [TURN, COMPACT] {
        let before = home.state.turns_received.load(Ordering::SeqCst);
        let (mut client, mut peer) = request(metadata, ROUTED);
        peer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").unwrap();
        drop(peer);
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("HTTP/1.1 429 "), "{head}");
        let headers = head.to_ascii_lowercase();
        assert!(headers.lines().any(|line| line == "x-should-retry: false"));
        assert!(!headers.contains("retry-after:"));
        assert!(body.contains("upstream_reset_replay_refused"));
        assert_eq!(home.state.turns_received.load(Ordering::SeqCst), before + 1);
    }

    // Another in-flight turn should continue normally after the cancellations.
    let (other, live) = request(TURN, ROUTED);
    for (metadata, streaming) in [
        (TURN, false),
        (TURN, true),
        (COMPACT, false),
        (COMPACT, true),
    ] {
        let (mut client, mut peer) = request(metadata, ROUTED);
        if streaming {
            peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n:\n\n\r\n").unwrap();
            let mut byte = [0];
            client.read_exact(&mut byte).unwrap();
            assert_eq!(byte[0], b'H');
        }
        drop(client);
        match peer.read(&mut [0]) {
            Ok(0) => (),
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionReset => (),
            other => panic!(
                "Home still connected after client cancellation (streaming={streaming}): {other:?}"
            ),
        }
    }
    finish(other, live);

    // Unrelated HTTP clients may half-close after writing and still expect a response.
    for (metadata, body) in [
        (
            r#"{"model":"gpt-6.3-astra","request_kind":"turn","reasoning_effort":"persistent"}"#,
            r#"{"model":"gpt-6.3-astra"}"#,
        ),
        (COMPACT, r#"{"model":"gpt-6.3-astra"}"#),
        (
            r#"{"model":"lab/claude-opus-5-6","request_kind":"turn","reasoning_effort":"medium"}"#,
            ROUTED,
        ),
        ("{}", ROUTED),
    ] {
        let (client, peer) = request(metadata, body);
        client.shutdown(Shutdown::Write).unwrap();
        finish(client, peer);
    }
}
