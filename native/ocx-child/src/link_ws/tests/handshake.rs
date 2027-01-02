use super::*;
use crate::http_wire::HttpResponseHead;
use crate::link_ws::{handshake::sha1, pump::relay_code};

#[test]
fn sha1_and_accept_follow_rfc_6455() {
    assert_eq!(
        websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
    let empty = sha1(b"");
    assert_eq!(
        crate::platform::hex_encode(&empty),
        "da39a3ee5e6b4b0d3255bfef95601890afd80709"
    );
    let abc = sha1(b"abc");
    assert_eq!(
        crate::platform::hex_encode(&abc),
        "a9993e364706816aba3e25717850c26c9cd0d89d"
    );
    let long = sha1(&vec![b'a'; 1_000_000]);
    assert_eq!(
        crate::platform::hex_encode(&long),
        "34aa973cd4c4daa4f61eeb2bdbad27316534016f"
    );
}

fn req(headers: &[(&str, &str)]) -> HttpRequestHead {
    HttpRequestHead {
        method: "GET".into(),
        target: "/v1/responses".into(),
        path: "/v1/responses".into(),
        query: String::new(),
        headers: headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    }
}

#[test]
fn codex_handshake_validation() {
    let good = req(&[
        ("Host", "127.0.0.1"),
        ("Upgrade", "websocket"),
        ("Connection", "keep-alive, Upgrade"),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Key", KEY),
    ]);
    assert_eq!(codex_handshake_key(&good).as_deref(), Some(KEY));
    let mut q = good.clone();
    q.query = "a=1".into();
    assert!(codex_handshake_key(&q).is_none());
    for drop in [
        "Upgrade",
        "Connection",
        "Sec-WebSocket-Version",
        "Sec-WebSocket-Key",
    ] {
        let mut r = good.clone();
        r.headers.retain(|(k, _)| k != drop);
        assert!(codex_handshake_key(&r).is_none(), "{drop}");
    }
    let mut dup = good.clone();
    dup.headers.push(("Sec-WebSocket-Key".into(), KEY.into()));
    assert!(codex_handshake_key(&dup).is_none());
    let mut body = good.clone();
    body.headers.push(("Content-Length".into(), "0".into()));
    assert!(codex_handshake_key(&body).is_none());
    let mut short = good.clone();
    short.headers.retain(|(k, _)| k != "Sec-WebSocket-Key");
    short
        .headers
        .push(("Sec-WebSocket-Key".into(), "c2hvcnQ=".into()));
    assert!(codex_handshake_key(&short).is_none());
}

#[test]
fn forwarded_headers_drop_handshake_credentials_and_nominated() {
    let headers: Vec<(String, String)> = [
        ("Host", "127.0.0.1:10100"),
        ("Upgrade", "websocket"),
        ("Connection", "Upgrade, x-private"),
        ("x-private", "1"),
        ("Sec-WebSocket-Key", KEY),
        ("Sec-WebSocket-Version", "13"),
        ("Sec-WebSocket-Extensions", "permessage-deflate"),
        ("Origin", "http://127.0.0.1"),
        ("Authorization", "Bearer codex"),
        ("x-api-key", "k"),
        ("Cookie", "c"),
        ("x-opencodex-link-session", "n"),
        ("x-opencodex-link-turn", "t"),
        ("X-OpenCodex-Link-Persistent", "1"),
        ("x-opencodex-link-persistent-proof", "caller"),
        ("x-opencodex-link-response-cancel", "1"),
        ("thread-id", "thread-1"),
        ("Keep-Alive", "5"),
        ("Accept-Encoding", "gzip"),
        ("OpenAI-Beta", "responses_websockets=2026"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let out = forward_upgrade_headers(&headers).unwrap();
    let names: Vec<&str> = out.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(names, vec!["thread-id", "OpenAI-Beta"]);
    let mut dup_host = headers.clone();
    dup_host.push(("Host".into(), "x".into()));
    assert!(forward_upgrade_headers(&dup_host).is_none());
    assert!(forward_upgrade_headers(&[("x".into(), "a\r\nb".into())]).is_none());
}

#[test]
fn home_101_validation() {
    let ok = |extra: &[(&str, &str)], omit: &str| {
        let mut headers: Vec<(String, String)> = vec![
            ("Upgrade".into(), "websocket".into()),
            ("Connection".into(), "Upgrade".into()),
            ("Sec-WebSocket-Accept".into(), websocket_accept(KEY)),
        ];
        headers.retain(|(k, _)| k != omit);
        headers.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        valid_home_upgrade(
            &HttpResponseHead {
                status: 101,
                reason: "Switching Protocols".into(),
                headers,
            },
            KEY,
        )
    };
    assert!(ok(&[], ""));
    assert!(!ok(&[], "Upgrade"));
    assert!(!ok(&[], "Connection"));
    assert!(!ok(&[], "Sec-WebSocket-Accept"));
    assert!(!ok(
        &[("Sec-WebSocket-Extensions", "permessage-deflate")],
        ""
    ));
    assert!(!ok(&[("Sec-WebSocket-Protocol", "x")], ""));
    let wrong = HttpResponseHead {
        status: 101,
        reason: String::new(),
        headers: vec![
            ("Upgrade".into(), "websocket".into()),
            ("Connection".into(), "Upgrade".into()),
            ("Sec-WebSocket-Accept".into(), websocket_accept("other")),
        ],
    };
    assert!(!valid_home_upgrade(&wrong, KEY));
    let plain = HttpResponseHead {
        status: 200,
        reason: String::new(),
        headers: vec![],
    };
    assert!(!valid_home_upgrade(&plain, KEY));
}

#[test]
fn relayed_close_codes() {
    assert_eq!(relay_code(Some(4401)), 4401);
    assert_eq!(relay_code(Some(1012)), 1012);
    assert_eq!(relay_code(None), 1011);
    assert_eq!(relay_code(Some(1006)), 1011);
}

/// A Home that takes one byte per write call while time passes.
struct Trickle {
    clock: std::rc::Rc<std::cell::Cell<u64>>,
    timeouts: Vec<Duration>,
    written: usize,
}

impl Write for Trickle {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.clock.set(self.clock.get() + 1);
        self.written += 1;
        Ok(buf.len().min(1))
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl crate::relay::TimedWrite for Trickle {
    fn set_write_timeout_left(&mut self, left: Duration) -> std::io::Result<()> {
        self.timeouts.push(left);
        Ok(())
    }
}

#[test]
fn a_setup_write_ends_at_the_absolute_deadline_however_the_home_drains() {
    let base = Instant::now();
    let clock = std::rc::Rc::new(std::cell::Cell::new(0u64));
    let mut home = Trickle {
        clock: std::rc::Rc::clone(&clock),
        timeouts: Vec::new(),
        written: 0,
    };
    let now = || base + Duration::from_secs(clock.get());
    let err = crate::relay::write_all_before(
        &mut home,
        &[b'h'; 20],
        base + Duration::from_secs(8),
        Duration::from_secs(30),
        &now,
    )
    .unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    assert_eq!(home.written, 8, "no write starts after the deadline");
    let expected: Vec<Duration> = (1..=8).rev().map(Duration::from_secs).collect();
    assert_eq!(
        home.timeouts, expected,
        "each write gets only the time left"
    );
    // The per-call cap still applies when the deadline is far away.
    clock.set(0);
    home.timeouts.clear();
    crate::relay::write_all_before(
        &mut home,
        b"ok",
        base + Duration::from_secs(600),
        Duration::from_secs(10),
        &now,
    )
    .unwrap();
    assert_eq!(home.timeouts, vec![Duration::from_secs(10); 2]);
}
