// Part of https://github.com/goat-si/goat, MIT license, commit 9f94716d7c13f57d13e60858cac709c9449e944a,
// crates/goat2-engine-acp/src/agents/grok_xai_oauth_tests.rs.
// Left out: the tests of the account slots.
// The whole file replaces this one once goat2 has a small usage crate. Do not edit it here.

//! Deterministic tests for the legacy subscription slot's xAI device sign-in: a local HTTP server
//! scripts discovery, device and token answers; a virtual clock records every wait.

use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Clone)]
struct Answer {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

fn json(status: u16, body: serde_json::Value) -> Answer {
    Answer {
        status,
        headers: Vec::new(),
        body: body.to_string(),
    }
}

/// Requests seen, as (path, body).
type Seen = Arc<Mutex<Vec<(String, String)>>>;

/// A local server: discovery names `/device` and `/token` on itself unless `discovery` is given.
async fn server(
    discovery: Option<serde_json::Value>,
    device: Answer,
    tokens: Vec<Answer>,
) -> (String, Seen) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let doc = discovery.unwrap_or_else(|| {
        serde_json::json!({
            "issuer": "https://auth.x.ai",
            "device_authorization_endpoint": format!("{base}/device"),
            "token_endpoint": format!("{base}/token"),
        })
    });
    let seen: Seen = Arc::default();
    let tokens = Arc::new(Mutex::new(VecDeque::from(tokens)));
    let record = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            let (head_end, length) = loop {
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break (None, 0);
                }
                raw.extend_from_slice(&buf[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&raw[..pos]).to_ascii_lowercase();
                    let length = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    break (Some(pos + 4), length);
                }
            };
            let Some(head_end) = head_end else { continue };
            while raw.len() < head_end + length {
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
            }
            let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
            let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
            let body = String::from_utf8_lossy(&raw[head_end..]).into_owned();
            record.lock().unwrap().push((path.clone(), body));
            let answer = match path.as_str() {
                "/.well-known/openid-configuration" => json(200, doc.clone()),
                "/device" => device.clone(),
                "/token" => tokens.lock().unwrap().pop_front().unwrap_or_else(|| {
                    json(400, serde_json::json!({"error": "authorization_pending"}))
                }),
                _ => json(404, serde_json::json!({})),
            };
            let mut reply = format!(
                "HTTP/1.1 {} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                answer.status,
                answer.body.len()
            );
            for (name, value) in &answer.headers {
                reply.push_str(&format!("{name}: {value}\r\n"));
            }
            reply.push_str("\r\n");
            reply.push_str(&answer.body);
            let _ = socket.write_all(reply.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    (format!("{base}/.well-known/openid-configuration"), seen)
}

#[derive(Default)]
struct Clock {
    now: Mutex<Duration>,
    waits: Mutex<Vec<Duration>>,
}

impl Pace for Clock {
    fn elapsed(&self) -> Duration {
        *self.now.lock().unwrap()
    }
    // discipline-allow: test-fixed-sleep virtual clock: records the wait and advances a counter, never waits
    fn sleep(&self, wait: Duration) -> Pin<Box<dyn Future<Output = ()> + Send + '_>> {
        *self.now.lock().unwrap() += wait;
        self.waits.lock().unwrap().push(wait);
        Box::pin(std::future::ready(()))
    }
}

fn device(page: &str, interval: u64, expires_in: u64) -> Answer {
    json(
        200,
        serde_json::json!({
            "device_code": "dev-code-secret",
            "user_code": "ABCD-EFGH",
            "verification_uri": "https://accounts.x.ai/oauth2/device",
            "verification_uri_complete": page,
            "expires_in": expires_in,
            "interval": interval,
        }),
    )
}

const PAGE: &str = "https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH";

fn jwt(claims: serde_json::Value) -> String {
    let enc = |v: &serde_json::Value| {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string())
    };
    format!(
        "{}.{}.signature",
        enc(&serde_json::json!({"alg": "RS256"})),
        enc(&claims)
    )
}

fn granted() -> Answer {
    json(
        200,
        serde_json::json!({
            "access_token": jwt(serde_json::json!({"sub": "user-1"})),
            "refresh_token": "refresh-secret",
            "id_token": jwt(serde_json::json!({"sub": "user-1", "email": "Person@Example.COM"})),
            "expires_in": 3600,
            "token_type": "Bearer",
        }),
    )
}

type Links = Arc<Mutex<Vec<(String, String)>>>;

async fn sign_in(url: String, clock: &Clock) -> (Result<XaiTokens, String>, Links) {
    let links: Links = Arc::default();
    let sink = Arc::clone(&links);
    let result = device_sign_in(
        &XaiOAuthEndpoint::loopback_for_tests(url),
        clock,
        &move |page, code| {
            sink.lock()
                .unwrap()
                .push((page.to_owned(), code.to_owned()))
        },
    )
    .await;
    (result, links)
}

#[tokio::test]
async fn signs_in_through_pending_and_slow_down_and_writes_the_xai_slot_file() {
    let slow_down = Answer {
        headers: vec![("Retry-After".into(), "9".into())],
        ..json(400, serde_json::json!({"error": "slow_down"}))
    };
    let (url, seen) = server(
        None,
        device(PAGE, 2, 900),
        vec![
            json(400, serde_json::json!({"error": "authorization_pending"})),
            slow_down,
            json(400, serde_json::json!({"error": "authorization_pending"})),
            granted(),
        ],
    )
    .await;
    let clock = Clock::default();
    let (result, links) = sign_in(url, &clock).await;
    let tokens = result.unwrap();
    assert_eq!(
        *links.lock().unwrap(),
        vec![(PAGE.to_owned(), "ABCD-EFGH".to_owned())]
    );
    // interval 2 s, pending, slow_down (+5 s -> 7 s, Retry-After 9 s wins once), then 7 s.
    assert_eq!(
        *clock.waits.lock().unwrap(),
        [2, 2, 9, 7].map(Duration::from_secs).to_vec()
    );
    let seen = seen.lock().unwrap().clone();
    let paths: Vec<&str> = seen.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(
        paths,
        [
            "/.well-known/openid-configuration",
            "/device",
            "/token",
            "/token",
            "/token",
            "/token"
        ]
    );
    assert!(
        seen[1].1.contains(&format!("client_id={XAI_CLIENT_ID}")),
        "{}",
        seen[1].1
    );
    assert!(
        seen[1]
            .1
            .contains("scope=openid+profile+email+offline_access+grok-cli%3Aaccess+api%3Aaccess"),
        "{}",
        seen[1].1
    );
    assert!(
        seen[2]
            .1
            .contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code")
    );
    assert!(seen[2].1.contains("device_code=dev-code-secret"));
    assert!(!format!("{tokens:?}").contains("secret"));

    let (bytes, email) = legacy_slot_auth_file(&tokens, 1_765_500_000_000);
    assert_eq!(email.as_deref(), Some("person@example.com"));
    let file: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let entry = &file["https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"];
    assert_eq!(entry["auth_mode"], "oidc");
    assert_eq!(entry["user_id"], "user-1");
    assert_eq!(entry["email"], "person@example.com");
    assert_eq!(entry["refresh_token"], "refresh-secret");
    assert_eq!(entry["oidc_issuer"], "https://auth.x.ai");
    assert_eq!(entry["oidc_client_id"], XAI_CLIENT_ID);
    assert!(entry["key"].as_str().unwrap().starts_with("ey"));
    assert_eq!(
        entry["create_time"],
        crate::items::rfc3339_ms(1_765_500_000_000)
    );
    assert_eq!(
        entry["expires_at"],
        crate::items::rfc3339_ms(1_765_503_600_000)
    );
}

#[tokio::test]
async fn an_endpoint_outside_xai_stops_the_sign_in_before_any_request() {
    let (url, seen) = server(
        Some(serde_json::json!({
            "device_authorization_endpoint": "https://auth.x.ai/oauth2/device/code",
            "token_endpoint": "https://token.example.invalid/token",
        })),
        device(PAGE, 1, 60),
        vec![],
    )
    .await;
    let clock = Clock::default();
    let (result, links) = sign_in(url, &clock).await;
    assert_eq!(result.unwrap_err(), UNTRUSTED);
    assert!(links.lock().unwrap().is_empty());
    assert_eq!(seen.lock().unwrap().len(), 1, "only discovery was asked");
}

#[tokio::test]
async fn a_sign_in_page_outside_xai_is_never_shown() {
    for page in [
        "https://accounts.x.ai.example.invalid/oauth2/device",
        "http://accounts.x.ai/oauth2/device",
        "https://user:pw@accounts.x.ai/oauth2/device",
        "https://accounts.x.ai:8443/oauth2/device",
        "http://127.0.0.1:9/device",
    ] {
        let (url, _) = server(None, device(page, 1, 60), vec![]).await;
        let clock = Clock::default();
        let (result, links) = sign_in(url, &clock).await;
        assert_eq!(result.unwrap_err(), UNTRUSTED, "{page}");
        assert!(links.lock().unwrap().is_empty(), "{page}");
    }
}

#[tokio::test]
async fn a_redirect_on_a_sign_in_request_stops_the_flow() {
    let redirect = Answer {
        headers: vec![("Location".into(), "https://auth.x.ai/elsewhere".into())],
        ..json(302, serde_json::json!({}))
    };
    let (url, seen) = server(None, redirect.clone(), vec![]).await;
    let (result, _) = sign_in(url, &Clock::default()).await;
    assert_eq!(result.unwrap_err(), REDIRECTED);
    assert_eq!(
        seen.lock().unwrap().len(),
        2,
        "the redirect was not followed"
    );

    let (url, seen) = server(None, device(PAGE, 1, 60), vec![redirect]).await;
    let (result, _) = sign_in(url, &Clock::default()).await;
    assert_eq!(result.unwrap_err(), REDIRECTED);
    assert_eq!(
        seen.lock().unwrap().len(),
        3,
        "the redirect was not followed"
    );
}

#[tokio::test]
async fn declined_expired_and_transient_answers() {
    let (url, _) = server(
        None,
        device(PAGE, 1, 60),
        vec![json(400, serde_json::json!({"error": "access_denied"}))],
    )
    .await;
    assert_eq!(sign_in(url, &Clock::default()).await.0.unwrap_err(), DENIED);

    // Never approved: pending until the code's 10 s run out, polling every 3 s.
    let (url, _) = server(None, device(PAGE, 3, 10), vec![]).await;
    let clock = Clock::default();
    assert_eq!(sign_in(url, &clock).await.0.unwrap_err(), EXPIRED);
    assert_eq!(clock.elapsed(), Duration::from_secs(10));

    // A lifetime above 30 minutes is capped there.
    let (url, _) = server(None, device(PAGE, 600, 86_400), vec![]).await;
    let clock = Clock::default();
    assert_eq!(sign_in(url, &clock).await.0.unwrap_err(), EXPIRED);
    assert_eq!(clock.elapsed(), MAX_CODE_TTL);

    // A server error is tried again.
    let (url, _) = server(
        None,
        device(PAGE, 1, 60),
        vec![json(503, serde_json::json!({})), granted()],
    )
    .await;
    assert!(sign_in(url, &Clock::default()).await.0.is_ok());
}

#[test]
fn only_xai_addresses_are_trusted() {
    for ok in [
        "https://auth.x.ai/.well-known/openid-configuration",
        "https://accounts.x.ai/oauth2/device?user_code=A",
        "https://auth.x.ai:443/x",
    ] {
        assert!(trusted(ok, false).is_ok(), "{ok}");
    }
    for bad in [
        "http://auth.x.ai/x",
        "https://auth.x.ai:8443/x",
        "https://a@auth.x.ai/x",
        "https://x.ai/x",
        "https://auth.x.ai.example.invalid/x",
        "http://127.0.0.1:8080/x",
        "file:///etc/passwd",
    ] {
        assert!(trusted(bad, false).is_err(), "{bad}");
    }
    assert!(trusted("http://127.0.0.1:8080/x", true).is_ok());
    assert!(trusted("http://localhost:8080/x", true).is_err());
}
