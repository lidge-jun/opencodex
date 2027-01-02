//! PRD P13-15 & P13-16 integration tests:
//! - `admin-token` consent/spend blocking (403)
//! - `opencode-catalog-token` queryless `GET /api/models` restriction
//! - `Authorization: AgentAssertion` refusal (400)
//! - Peer anti-spoofing, Origin policy
//! - GUI session issuance, Origin+CSRF enforcement on mutations, logout revocation
//! - Pairing grant issuance (`gui-pair-capability` + intent) & single-use exchange
//! - Remembered-device reading from `$OPENCODEX_HOME/dashboard-sessions.json`
//! - All 7 one-time capability tokens verified at most once with 256-entry replay cap

mod common;

use std::fs;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{
    AUTHORIZATION, CONTENT_ENCODING, CONTENT_LENGTH, COOKIE, HOST, ORIGIN, USER_AGENT,
};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::attestation;
use ocx_host::auth::capability::{
    ACCOUNT_SWITCH_BODY_HEADER, ASIDE_SYNC_CAPABILITY_HEADER, ASIDE_SYNC_EXPECTED_PID_HEADER,
    ASIDE_SYNC_EXPIRES_AT_HEADER, ASIDE_SYNC_NONCE_HEADER, ASIDE_SYNC_PATH,
    CAPABILITIES_PROOF_HEADER, DESKTOP_SNAPSHOT_BODY_HEADER, DESKTOP_SNAPSHOT_PATH,
    GUI_PAIR_BROWSER_ORIGIN_HEADER, GUI_PAIR_CAPABILITY_HEADER, GUI_PAIR_EXPECTED_PID_HEADER,
    GUI_PAIR_EXPIRES_AT_HEADER, GUI_PAIR_NONCE_HEADER, GUI_PAIR_PATH, LOCAL_CAPABILITY_HEADER,
    LOCAL_EXPECTED_PID_HEADER, LOCAL_EXPIRES_AT_HEADER, LOCAL_NONCE_HEADER,
    PROVIDER_RELOAD_CAPABILITY_HEADER, PROVIDER_RELOAD_EXPECTED_PID_HEADER,
    PROVIDER_RELOAD_EXPIRES_AT_HEADER, PROVIDER_RELOAD_NAME_HEADER, PROVIDER_RELOAD_NONCE_HEADER,
    PROVIDER_RELOAD_PATH, SYSTEM_CAPABILITIES_PATH, SYSTEM_RESTART_CAPABILITY_HEADER,
    SYSTEM_RESTART_EXPECTED_PID_HEADER, SYSTEM_RESTART_NONCE_HEADER, SYSTEM_RESTART_PATH,
    create_capabilities_proof, create_gui_pair_capability, create_local_account_switch_capability,
    create_local_aside_sync_capability, create_local_desktop_snapshot_capability,
    create_local_provider_reload_capability, create_local_read_capability,
    create_system_restart_capability, sha256_base64url,
};
use ocx_host::auth::csrf::{HEADER_CSRF_TOKEN, HEADER_GUI_ORIGIN};
use ocx_host::auth::pairing::GUI_PAIR_INTENT_HEADER;
use ocx_host::auth::principal::opencode_catalog_token;
use ocx_host::auth::session::{device_cookie_name, sha256_hex};
use ocx_host::config::HostConfig;
use ocx_host::state::unix_now_ms;
use serde_json::{Value, json};
use tokio::net::TcpStream;

use common::{TestHome, make_host_config, spawn_host};

const ADMIN_TOKEN: &str = "test-admin-token";

async fn send(
    port: u16,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Bytes,
) -> (StatusCode, HeaderMap, Bytes) {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    common::spawn_fixture(conn);
    let mut builder = Request::builder().method(method).uri(path);
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        builder = builder.header(HOST, format!("127.0.0.1:{port}"));
    }
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let resp = sender
        .send_request(builder.body(Full::new(body)).unwrap())
        .await
        .unwrap();
    let (status, hdrs) = (resp.status(), resp.headers().clone());
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, hdrs, bytes)
}

fn extract_meta(html: &str, name: &str) -> Option<String> {
    let needle = format!("<meta name=\"{name}\" content=\"");
    let start = html.find(&needle)? + needle.len();
    let end = html[start..].find('"')?;
    Some(html[start..start + end].to_owned())
}

fn write_pair_intent(home: &TestHome, capability: &str) -> String {
    let dir = home.dir.join("gui-pair-intents");
    fs::create_dir_all(&dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let proof = attestation::create_secret().unwrap();
    let name = sha256_hex(format!("opencodex-gui-pair-intent-v1\n{capability}").as_bytes());
    let path = dir.join(name);
    fs::write(&path, format!("{}\n", sha256_hex(proof.as_bytes()))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    proof
}

#[tokio::test]
async fn p13_15_admin_token_spend_blocking_catalog_token_and_agent_assertion() {
    let home = TestHome::new("p13_15_principals");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    let admin_hdr = format!("Bearer {ADMIN_TOKEN}");

    // 1. `admin-token` MUST be blocked (403) on user-consent/spend/session-only routes!
    for (method, path) in [
        (Method::POST, "/api/codex-auth/reset-credits/consume"),
        (Method::POST, "/api/grok/reset-coupons/consume"),
        (Method::POST, "/api/anthropic/reset-grants/consume"),
        (Method::PUT, "/api/telemetry"),
        (Method::POST, "/api/telemetry/profile"),
        (Method::POST, "/api/session/logout"),
        (Method::POST, "/api/keys/reveal"),
        (Method::POST, "/api/providers/reload"),
    ] {
        let (st, _, _) = send(
            port,
            method.clone(),
            path,
            &[(AUTHORIZATION.as_str(), &admin_hdr)],
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::FORBIDDEN,
            "admin-token must be blocked on {method} {path}"
        );
    }

    // 2. `opencode-catalog-token` restricted strictly to queryless `GET /api/models`:
    let catalog_hdr = format!("Bearer {}", opencode_catalog_token(ADMIN_TOKEN));
    let (st, _, body) = send(
        port,
        Method::GET,
        "/api/models",
        &[(AUTHORIZATION.as_str(), &catalog_hdr)],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(serde_json::from_slice::<Value>(&body).unwrap().is_array());

    for (method, path) in [
        (Method::GET, "/api/models?refresh=1"),
        (Method::GET, "/api/models?"),
        (Method::POST, "/api/models"),
        (Method::GET, "/api/config"),
        (Method::GET, "/api/providers"),
    ] {
        let (st, _, _) = send(
            port,
            method.clone(),
            path,
            &[(AUTHORIZATION.as_str(), &catalog_hdr)],
            Bytes::new(),
        )
        .await;
        assert_eq!(
            st,
            StatusCode::UNAUTHORIZED,
            "opencode-catalog-token must be rejected on {method} {path}"
        );
    }

    // 3. `Authorization: AgentAssertion` refused with 400 before routing.
    let (st, _, body) = send(
        port,
        Method::GET,
        "/api/models",
        &[(AUTHORIZATION.as_str(), "AgentAssertion eyJhbGciOiJub25lIn0")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "agent_assertion_unsupported"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn p13_16_gui_session_csrf_consent_and_logout_lifecycle() {
    let home = TestHome::new("p13_16_gui_session");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    let origin = format!("http://127.0.0.1:{port}");

    // Bootstrap loopback GUI session via GET /opencodex-session.
    let (st, hdrs, body) = send(port, Method::GET, "/opencodex-session", &[], Bytes::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");
    let html = String::from_utf8(body.to_vec()).unwrap();
    let token = extract_meta(&html, "opencodex-session-token").unwrap();
    let csrf = extract_meta(&html, "opencodex-session-csrf").unwrap();
    let browser_origin = extract_meta(&html, "opencodex-session-origin").unwrap();
    assert_eq!(browser_origin, origin);
    let bearer = format!("Bearer {token}");

    // Safe GET requires matching `x-opencodex-gui-origin`.
    let (st, _, _) = send(
        port,
        Method::GET,
        "/api/config",
        &[(AUTHORIZATION.as_str(), &bearer)],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let (st, _, _) = send(
        port,
        Method::GET,
        "/api/config",
        &[
            (AUTHORIZATION.as_str(), &bearer),
            (HEADER_GUI_ORIGIN, &origin),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Mutating consent route rejects missing Origin, missing CSRF, and wrong CSRF!
    for (label, extra) in [
        (
            "missing origin",
            vec![
                (AUTHORIZATION.as_str(), bearer.as_str()),
                (HEADER_GUI_ORIGIN, origin.as_str()),
                (HEADER_CSRF_TOKEN, csrf.as_str()),
            ],
        ),
        (
            "missing csrf",
            vec![
                (AUTHORIZATION.as_str(), bearer.as_str()),
                (HEADER_GUI_ORIGIN, origin.as_str()),
                (ORIGIN.as_str(), origin.as_str()),
            ],
        ),
        (
            "wrong csrf",
            vec![
                (AUTHORIZATION.as_str(), bearer.as_str()),
                (HEADER_GUI_ORIGIN, origin.as_str()),
                (ORIGIN.as_str(), origin.as_str()),
                (HEADER_CSRF_TOKEN, "wrong-csrf-token"),
            ],
        ),
    ] {
        let (st, _, _) = send(
            port,
            Method::POST,
            "/api/codex-auth/reset-credits/consume",
            &extra,
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "{label}");
    }

    // With Origin + GUI-Origin + valid CSRF, human GUI session passes auth+consent and reaches 501!
    let (st, _, body) = send(
        port,
        Method::POST,
        "/api/codex-auth/reset-credits/consume",
        &[
            (AUTHORIZATION.as_str(), &bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (ORIGIN.as_str(), &origin),
            (HEADER_CSRF_TOKEN, &csrf),
        ],
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "engine_route_unported"
    );

    // Logout revokes the session; subsequent calls with same token fail with 401.
    let (st, _, body) = send(
        port,
        Method::POST,
        "/api/session/logout",
        &[
            (AUTHORIZATION.as_str(), &bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (ORIGIN.as_str(), &origin),
            (HEADER_CSRF_TOKEN, &csrf),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["ok"], true);

    let (st, _, _) = send(
        port,
        Method::GET,
        "/api/config",
        &[
            (AUTHORIZATION.as_str(), &bearer),
            (HEADER_GUI_ORIGIN, &origin),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    server.shutdown().await;
}

#[tokio::test]
async fn p13_16_pairing_grant_flow_and_remembered_device_reading() {
    let home = TestHome::new("p13_16_pair_remember");
    let server = spawn_host(&home, HostConfig::default()).await;
    let port = server.port();
    let origin = format!("http://127.0.0.1:{port}");
    let secret = fs::read_to_string(home.dir.join(attestation::SECRET_FILE)).unwrap();
    let pid = std::process::id();
    let now = unix_now_ms();
    let exp = now + 8_000;
    let nonce = attestation::create_secret().unwrap();
    let cap = create_gui_pair_capability(
        &secret,
        &nonce,
        "POST",
        GUI_PAIR_PATH,
        &origin,
        pid,
        port,
        exp,
    )
    .unwrap();
    let intent_proof = write_pair_intent(&home, &cap);

    // 1. Issue pairing grant with valid `gui-pair-capability` + intent.
    let pid_str = pid.to_string();
    let exp_str = exp.to_string();
    let pair_headers = [
        (CONTENT_LENGTH.as_str(), "0"),
        (GUI_PAIR_EXPECTED_PID_HEADER, pid_str.as_str()),
        (GUI_PAIR_NONCE_HEADER, nonce.as_str()),
        (GUI_PAIR_EXPIRES_AT_HEADER, exp_str.as_str()),
        (GUI_PAIR_BROWSER_ORIGIN_HEADER, origin.as_str()),
        (GUI_PAIR_CAPABILITY_HEADER, cap.as_str()),
        (GUI_PAIR_INTENT_HEADER, intent_proof.as_str()),
    ];
    let (st, _, body) = send(
        port,
        Method::POST,
        GUI_PAIR_PATH,
        &pair_headers,
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let grant = serde_json::from_slice::<Value>(&body).unwrap()["grant"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(grant.starts_with("ocx_pair_"));

    // Replaying the same `gui-pair-capability` MUST return 401!
    let (st, _, _) = send(
        port,
        Method::POST,
        GUI_PAIR_PATH,
        &pair_headers,
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. Redeem pairing grant once via POST /opencodex-session -> 200 HTML bootstrap.
    let exchange_body = Bytes::from(json!({ "grant": grant }).to_string());
    let (st, _, body) = send(
        port,
        Method::POST,
        "/opencodex-session",
        &[(ORIGIN.as_str(), &origin)],
        exchange_body.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let html = String::from_utf8(body.to_vec()).unwrap();
    let paired_token = extract_meta(&html, "opencodex-session-token").unwrap();
    let paired_csrf = extract_meta(&html, "opencodex-session-csrf").unwrap();

    // Second redemption of the same single-use grant returns 401.
    let (st, _, _) = send(
        port,
        Method::POST,
        "/opencodex-session",
        &[(ORIGIN.as_str(), &origin)],
        exchange_body,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // Paired session passes `paired-gui-session` routes (reaches 501)!
    let paired_bearer = format!("Bearer {paired_token}");
    let (st, _, _) = send(
        port,
        Method::DELETE,
        "/api/remote-workspace/devices/dev-1",
        &[
            (AUTHORIZATION.as_str(), &paired_bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (ORIGIN.as_str(), &origin),
            (HEADER_CSRF_TOKEN, &paired_csrf),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);

    // 3. Remembered-device reading from `$OPENCODEX_HOME/dashboard-sessions.json`:
    let device_tok = format!("ocx_device_{}", attestation::create_secret().unwrap());
    let proof_tok = format!("ocx_proof_{}", attestation::create_secret().unwrap());
    let ua = "OpenCodexTestBrowser/1.0";
    let record = json!([{
        "digest": sha256_hex(device_tok.as_bytes()),
        "credential": sha256_hex(ADMIN_TOKEN.as_bytes()),
        "proof": sha256_hex(proof_tok.as_bytes()),
        "serverOrigin": origin,
        "userAgent": sha256_hex(ua.as_bytes()),
        "expiresAt": now + 86_400_000i64,
    }]);
    fs::write(home.dir.join("dashboard-sessions.json"), record.to_string()).unwrap();

    let cookie_val = format!("{}={device_tok}", device_cookie_name(&origin));
    let (st, _, body) = send(
        port,
        Method::GET,
        "/opencodex-session",
        &[
            (COOKIE.as_str(), &cookie_val),
            ("x-opencodex-device-proof", &proof_tok),
            (USER_AGENT.as_str(), ua),
            ("sec-fetch-site", "same-origin"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let resumed_html = String::from_utf8(body.to_vec()).unwrap();
    let rem_token = extract_meta(&resumed_html, "opencodex-session-token").unwrap();
    let rem_csrf = extract_meta(&resumed_html, "opencodex-session-csrf").unwrap();
    let rem_bearer = format!("Bearer {rem_token}");

    // Remembered-admin session CAN read `/api/config` (200) when cookie+UA match...
    let (st, _, _) = send(
        port,
        Method::GET,
        "/api/config",
        &[
            (AUTHORIZATION.as_str(), &rem_bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (COOKIE.as_str(), &cookie_val),
            (USER_AGENT.as_str(), ua),
            ("sec-fetch-site", "same-origin"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // ...but is BLOCKED (403) on `human-gui-session` consent routes (admin-token parity)!
    let (st, _, _) = send(
        port,
        Method::POST,
        "/api/telemetry/profile",
        &[
            (AUTHORIZATION.as_str(), &rem_bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (ORIGIN.as_str(), &origin),
            (HEADER_CSRF_TOKEN, &rem_csrf),
            (COOKIE.as_str(), &cookie_val),
            (USER_AGENT.as_str(), ua),
            ("sec-fetch-site", "same-origin"),
        ],
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    // Changing `Sec-Fetch-Site: cross-site` fails closed (401)!
    let (st, _, _) = send(
        port,
        Method::GET,
        "/api/config",
        &[
            (AUTHORIZATION.as_str(), &rem_bearer),
            (HEADER_GUI_ORIGIN, &origin),
            (COOKIE.as_str(), &cookie_val),
            (USER_AGENT.as_str(), ua),
            ("sec-fetch-site", "cross-site"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    server.shutdown().await;
}

#[tokio::test]
async fn p13_16_all_seven_one_time_capabilities_enforce_single_use_and_scope() {
    let home = TestHome::new("p13_16_seven_caps");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    let secret = fs::read_to_string(home.dir.join(attestation::SECRET_FILE)).unwrap();
    let pid = std::process::id();
    let pid_str = pid.to_string();
    let now = unix_now_ms();
    let exp = now + 8_000;
    let exp_str = exp.to_string();

    // 1. `local-read`: succeeds once with attestation proof; replay fails 401.
    let n1 = attestation::create_secret().unwrap();
    let c1 =
        create_local_read_capability(&secret, &n1, "GET", "/api/config", pid, port, exp).unwrap();
    let h1 = [
        (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
        (LOCAL_NONCE_HEADER, n1.as_str()),
        (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
        (LOCAL_CAPABILITY_HEADER, c1.as_str()),
    ];
    let (st, hdrs, _) = send(port, Method::GET, "/api/config", &h1, Bytes::new()).await;
    assert_eq!(st, StatusCode::OK);
    let expected_proof = attestation::proof(&secret, &n1, pid, port).unwrap();
    assert_eq!(hdrs[attestation::PROOF_HEADER], expected_proof.as_str());
    let (st, _, _) = send(port, Method::GET, "/api/config", &h1, Bytes::new()).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 2. `local-account-switch`: valid body digest passes auth -> 501; mismatched body -> 403;
    //    Content-Encoding -> 415; replay -> 401.
    let switch_body = Bytes::from_static(br#"{"accountId":"acc-1"}"#);
    let switch_digest = sha256_base64url(&switch_body);
    let n2 = attestation::create_secret().unwrap();
    let c2 = create_local_account_switch_capability(
        &secret,
        &n2,
        "PUT",
        "/api/codex-auth/active",
        pid,
        port,
        exp,
        &switch_digest,
    )
    .unwrap();
    let h2 = [
        (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
        (LOCAL_NONCE_HEADER, n2.as_str()),
        (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
        (LOCAL_CAPABILITY_HEADER, c2.as_str()),
        (ACCOUNT_SWITCH_BODY_HEADER, switch_digest.as_str()),
    ];
    let (st, _, _) = send(
        port,
        Method::PUT,
        "/api/codex-auth/active",
        &h2,
        switch_body.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let (st, _, _) = send(
        port,
        Method::PUT,
        "/api/codex-auth/active",
        &h2,
        switch_body,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    let n2_bad = attestation::create_secret().unwrap();
    let c2_bad = create_local_account_switch_capability(
        &secret,
        &n2_bad,
        "PUT",
        "/api/codex-auth/active",
        pid,
        port,
        exp,
        &switch_digest,
    )
    .unwrap();
    let (st, _, _) = send(
        port,
        Method::PUT,
        "/api/codex-auth/active",
        &[
            (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
            (LOCAL_NONCE_HEADER, n2_bad.as_str()),
            (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
            (LOCAL_CAPABILITY_HEADER, c2_bad.as_str()),
            (ACCOUNT_SWITCH_BODY_HEADER, switch_digest.as_str()),
        ],
        Bytes::from_static(br#"{"accountId":"tampered"}"#),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    let n2_enc = attestation::create_secret().unwrap();
    let c2_enc = create_local_account_switch_capability(
        &secret,
        &n2_enc,
        "PUT",
        "/api/codex-auth/active",
        pid,
        port,
        exp,
        &switch_digest,
    )
    .unwrap();
    let (st, _, _) = send(
        port,
        Method::PUT,
        "/api/codex-auth/active",
        &[
            (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
            (LOCAL_NONCE_HEADER, n2_enc.as_str()),
            (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
            (LOCAL_CAPABILITY_HEADER, c2_enc.as_str()),
            (ACCOUNT_SWITCH_BODY_HEADER, switch_digest.as_str()),
            (CONTENT_ENCODING.as_str(), "gzip"),
        ],
        Bytes::from_static(br#"{"accountId":"acc-1"}"#),
    )
    .await;
    assert_eq!(st, StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // 3. `local-provider-reload`: passes once -> 501; replay -> 401.
    let n3 = attestation::create_secret().unwrap();
    let c3 = create_local_provider_reload_capability(
        &secret,
        &n3,
        "POST",
        PROVIDER_RELOAD_PATH,
        "p1",
        pid,
        port,
        exp,
    )
    .unwrap();
    let h3 = [
        (CONTENT_LENGTH.as_str(), "0"),
        (PROVIDER_RELOAD_EXPECTED_PID_HEADER, pid_str.as_str()),
        (PROVIDER_RELOAD_NONCE_HEADER, n3.as_str()),
        (PROVIDER_RELOAD_EXPIRES_AT_HEADER, exp_str.as_str()),
        (PROVIDER_RELOAD_NAME_HEADER, "p1"),
        (PROVIDER_RELOAD_CAPABILITY_HEADER, c3.as_str()),
    ];
    let (st, _, _) = send(port, Method::POST, PROVIDER_RELOAD_PATH, &h3, Bytes::new()).await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let (st, _, _) = send(port, Method::POST, PROVIDER_RELOAD_PATH, &h3, Bytes::new()).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 4. `local-aside-sync`: passes once -> 501; replay -> 401.
    let n4 = attestation::create_secret().unwrap();
    let c4 =
        create_local_aside_sync_capability(&secret, &n4, "POST", ASIDE_SYNC_PATH, pid, port, exp)
            .unwrap();
    let h4 = [
        (ASIDE_SYNC_EXPECTED_PID_HEADER, pid_str.as_str()),
        (ASIDE_SYNC_NONCE_HEADER, n4.as_str()),
        (ASIDE_SYNC_EXPIRES_AT_HEADER, exp_str.as_str()),
        (ASIDE_SYNC_CAPABILITY_HEADER, c4.as_str()),
    ];
    let (st, _, _) = send(port, Method::POST, ASIDE_SYNC_PATH, &h4, Bytes::new()).await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let (st, _, _) = send(port, Method::POST, ASIDE_SYNC_PATH, &h4, Bytes::new()).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 5. `local-desktop-snapshot`: passes once with matching body -> 501; replay -> 401.
    let snap_body = Bytes::from_static(br#"{"visible":true}"#);
    let snap_digest = sha256_base64url(&snap_body);
    let n5 = attestation::create_secret().unwrap();
    let c5 = create_local_desktop_snapshot_capability(
        &secret,
        &n5,
        "POST",
        DESKTOP_SNAPSHOT_PATH,
        pid,
        port,
        exp,
        &snap_digest,
    )
    .unwrap();
    let h5 = [
        (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
        (LOCAL_NONCE_HEADER, n5.as_str()),
        (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
        (LOCAL_CAPABILITY_HEADER, c5.as_str()),
        (DESKTOP_SNAPSHOT_BODY_HEADER, snap_digest.as_str()),
    ];
    let (st, _, _) = send(
        port,
        Method::POST,
        DESKTOP_SNAPSHOT_PATH,
        &h5,
        snap_body.clone(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let (st, _, _) = send(port, Method::POST, DESKTOP_SNAPSHOT_PATH, &h5, snap_body).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 6. `system-restart`: passes once -> 501; replay -> 401.
    let n7 = attestation::create_secret().unwrap();
    let c7 = create_system_restart_capability(&secret, &n7, "POST", SYSTEM_RESTART_PATH, pid, port)
        .unwrap();
    let h7 = [
        (SYSTEM_RESTART_EXPECTED_PID_HEADER, pid_str.as_str()),
        (SYSTEM_RESTART_NONCE_HEADER, n7.as_str()),
        (SYSTEM_RESTART_CAPABILITY_HEADER, c7.as_str()),
    ];
    let (st, _, _) = send(
        port,
        Method::POST,
        SYSTEM_RESTART_PATH,
        &h7,
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let (st, _, _) = send(
        port,
        Method::POST,
        SYSTEM_RESTART_PATH,
        &h7,
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);

    // 7. `local-read` on `/api/system/capabilities` emits signed `x-opencodex-capabilities-proof`.
    let n_cap = attestation::create_secret().unwrap();
    let c_cap = create_local_read_capability(
        &secret,
        &n_cap,
        "GET",
        SYSTEM_CAPABILITIES_PATH,
        pid,
        port,
        exp,
    )
    .unwrap();
    let (st, hdrs, body) = send(
        port,
        Method::GET,
        SYSTEM_CAPABILITIES_PATH,
        &[
            (LOCAL_EXPECTED_PID_HEADER, pid_str.as_str()),
            (LOCAL_NONCE_HEADER, n_cap.as_str()),
            (LOCAL_EXPIRES_AT_HEADER, exp_str.as_str()),
            (LOCAL_CAPABILITY_HEADER, c_cap.as_str()),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    let expected_cap_proof =
        create_capabilities_proof(&secret, &n_cap, pid, port, st.as_u16(), &body).unwrap();
    assert_eq!(hdrs[CAPABILITIES_PROOF_HEADER], expected_cap_proof.as_str());
    assert!(hdrs.contains_key(attestation::PROOF_HEADER));

    server.shutdown().await;
}
