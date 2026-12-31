//! Wave 2B dashboard read API, `/healthz` attestation, strict `/readyz`, `/api/usage`
//! restart persistence, and `dashboardTrustedProxy` config validation.

mod common;

use std::fs;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, HOST, RETRY_AFTER};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::HostConfig;
use ocx_host::attestation;
use ocx_host::state::{RequestLogEntry, SpendSummary, UsageTotals};
use serde_json::{Value, json};
use tokio::net::TcpStream;

use common::{TestHome, get_admin_json, make_host_config, spawn_host};

async fn request(
    port: u16,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Bytes) {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    common::spawn_fixture(conn);
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, format!("127.0.0.1:{port}"));
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let resp = sender
        .send_request(builder.body(Full::new(Bytes::new())).unwrap())
        .await
        .unwrap();
    let (status, headers) = (resp.status(), resp.headers().clone());
    (
        status,
        headers,
        resp.into_body().collect().await.unwrap().to_bytes(),
    )
}

#[tokio::test]
async fn healthz_signs_a_valid_attestation_challenge_only() {
    let home = TestHome::new("w2b_healthz");
    let server = spawn_host(&home, HostConfig::default()).await;
    let secret = fs::read_to_string(home.dir.join(attestation::SECRET_FILE)).unwrap();
    assert!(attestation::is_base64url_256(&secret));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(home.dir.join(attestation::SECRET_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    let challenge = attestation::create_secret().unwrap();
    let (st, headers, body) = request(
        server.port(),
        Method::GET,
        "/healthz",
        &[(attestation::CHALLENGE_HEADER, &challenge)],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let expected =
        attestation::proof(&secret, &challenge, std::process::id(), server.port()).unwrap();
    assert_eq!(headers[attestation::PROOF_HEADER], expected.as_str());
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["service"], "opencodex");
    assert!(v["uptime"].as_f64().is_some());
    assert!(
        !String::from_utf8_lossy(&body).contains(&secret),
        "secret must never be served"
    );

    for bad in ["", "short", &format!("{}=", &challenge[..42])] {
        let (st, headers, _) = request(
            server.port(),
            Method::GET,
            "/healthz",
            &[(attestation::CHALLENGE_HEADER, bad)],
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert!(!headers.contains_key(attestation::PROOF_HEADER), "{bad:?}");
    }
    let (_, headers, _) = request(server.port(), Method::GET, "/healthz", &[]).await;
    assert!(!headers.contains_key(attestation::PROOF_HEADER));
    server.shutdown().await;
}

#[tokio::test]
async fn readyz_is_exact_get_and_reports_pending_while_draining() {
    let home = TestHome::new("w2b_readyz");
    let server = spawn_host(&home, HostConfig::default()).await;
    let (st, headers, body) = request(server.port(), Method::GET, "/readyz", &[]).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!headers.contains_key(RETRY_AFTER));
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["status"], "ready");
    assert_eq!(v["protocol"], 1);
    assert_eq!(v["minimumClientProtocol"], 1);
    assert_eq!(
        v["managementUrl"],
        format!("http://127.0.0.1:{}", server.port())
    );
    assert_eq!(v["port"], server.port());

    for (method, path) in [
        (Method::POST, "/readyz"),
        (Method::OPTIONS, "/readyz"),
        (Method::PUT, "/readyz"),
        (Method::GET, "/readyz/"),
        (Method::GET, "/readyz%2F"),
        (Method::GET, "/readyz%2f"),
        (Method::OPTIONS, "/readyz%2F"),
    ] {
        let (st, headers, body) = request(server.port(), method.clone(), path, &[]).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(headers["content-type"], "application/json");
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["type"], "not_found", "{method} {path}");
    }

    server.state.start_draining();
    let (st, headers, body) = request(server.port(), Method::GET, "/readyz", &[]).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers[RETRY_AFTER], "1");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["status"],
        "pending"
    );
    server.shutdown().await;
}

#[tokio::test]
async fn dashboard_reads_are_authenticated_and_never_leak_secrets() {
    let home = TestHome::new("w2b_dash");
    let mut cfg = make_host_config(9, 10);
    let p1 = cfg.providers.get_mut("p1").unwrap();
    // Split so that the privacy scan does not read the fake key as a real one.
    p1.api_key = Some(concat!("sk-", "live-SECRET-0123456789").to_owned());
    // Userinfo and fragments are refused at startup; dashboard.rs unit tests cover them.
    p1.base_url = "http://127.0.0.1:9/v1?token=qs-secret".to_owned();
    let p2 = cfg.providers.get_mut("p2").unwrap();
    p2.api_key = None;
    // Startup accepts a percent-encoded '@'; the credential before it must not be echoed.
    p2.base_url = "http://user:sk-live-SECRET%40example.com:8080/v1".to_owned();
    let server = spawn_host(&home, cfg).await;
    let paths = [
        "/api/system/health",
        "/api/config",
        "/api/providers",
        "/api/models",
        "/api/combos",
        "/api/settings",
    ];
    for path in paths {
        let (st, _, _) = request(server.port(), Method::GET, path, &[]).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "{path}");
        let (st, _, body) = request(
            server.port(),
            Method::GET,
            path,
            &[(AUTHORIZATION.as_str(), "Bearer test-admin-token")],
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{path}");
        // Case-insensitive: URL host normalization lowercases what it echoes.
        let text = String::from_utf8_lossy(&body).to_ascii_lowercase();
        for leak in ["secret", "\"apikey\"", "test-admin-token"] {
            assert!(!text.contains(leak), "{path} leaked {leak}: {text}");
        }
    }
    let providers = get_admin_json(server.port(), "/api/providers").await;
    let rows = providers.as_array().unwrap();
    assert_eq!(rows[0]["name"], "p1");
    assert_eq!(rows[0]["baseUrl"], "http://127.0.0.1:9/v1");
    assert_eq!(rows[0]["hasApiKey"], true);
    assert_eq!(rows[1]["hasApiKey"], false);
    assert_eq!(rows[1]["baseUrl"], "(invalid URL)");
    let config = get_admin_json(server.port(), "/api/config").await;
    assert_eq!(
        config["providers"]["p1"]["baseUrl"],
        "http://127.0.0.1:9/v1"
    );
    // `safeConfigDTO` carries no combos; they are read through `/api/combos` only.
    assert!(config.get("combos").is_none(), "{config}");
    assert!(
        config["providers"]["p1"].get("models").is_none(),
        "{config}"
    );
    let combos = get_admin_json(server.port(), "/api/combos").await;
    assert_eq!(combos["combos"][0]["model"], "combo-fast");
    assert_eq!(combos["combos"][0]["id"], "fast");
    assert_eq!(
        combos["combos"][0]["targets"][1],
        json!({ "provider": "p2", "model": "m2" })
    );
    assert!(
        get_admin_json(server.port(), "/api/models")
            .await
            .is_array()
    );
    assert_eq!(
        get_admin_json(server.port(), "/api/settings").await["timeZone"],
        "UTC"
    );
    assert_eq!(
        get_admin_json(server.port(), "/api/system/health").await["status"],
        "ok"
    );

    let (st, _, body) = request(
        server.port(),
        Method::GET,
        "/api/nonexistent",
        &[(AUTHORIZATION.as_str(), "Bearer test-admin-token")],
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["type"],
        "not_found"
    );
    server.shutdown().await;
}

/// `GET /api/combos` as sent, and its `writeFence`.
async fn read_combos(port: u16) -> (String, String) {
    let (st, _, body) = request(
        port,
        Method::GET,
        "/api/combos",
        &[(AUTHORIZATION.as_str(), "Bearer test-admin-token")],
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let json: Value = serde_json::from_slice(&body).unwrap();
    let fence = json["writeFence"]
        .as_str()
        .expect("a writeFence")
        .to_owned();
    (String::from_utf8(body.to_vec()).unwrap(), fence)
}

#[tokio::test]
async fn combos_report_one_random_write_fence_per_host() {
    let (home_a, home_b) = (TestHome::new("w2b_fence_a"), TestHome::new("w2b_fence_b"));
    let host_a = spawn_host(&home_a, make_host_config(9, 10)).await;
    let host_b = spawn_host(&home_b, make_host_config(9, 10)).await;

    let (body, fence) = read_combos(host_a.port()).await;
    // A version 4 UUID in lowercase, as `crypto.randomUUID()` writes it.
    assert_eq!(fence.len(), 36, "{fence}");
    for (i, c) in fence.char_indices() {
        let ok = match i {
            8 | 13 | 18 | 23 => c == '-',
            14 => c == '4',
            19 => matches!(c, '8' | '9' | 'a' | 'b'),
            _ => matches!(c, '0'..='9' | 'a'..='f'),
        };
        assert!(ok, "character {i} of {fence}");
    }
    // TypeScript writes the fence before the combos.
    let start = format!("{{\"writeFence\":\"{fence}\",\"combos\":[");
    assert!(body.starts_with(&start), "{body}");

    assert_eq!(read_combos(host_a.port()).await.1, fence);
    assert_ne!(read_combos(host_b.port()).await.1, fence);
    host_a.shutdown().await;
    host_b.shutdown().await;

    // A restart on the same home makes a new one.
    let restarted = spawn_host(&home_a, make_host_config(9, 10)).await;
    assert_ne!(read_combos(restarted.port()).await.1, fence);
    restarted.shutdown().await;
}

fn entry(id: &str, at: SystemTime, tokens: u64) -> RequestLogEntry {
    let ms = at.duration_since(UNIX_EPOCH).unwrap().as_millis() as i64;
    let (secs, millis) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    // Civil date via the same algorithm the host uses (days -> y/m/d).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    RequestLogEntry {
        request_id: id.to_owned(),
        logical_request_id: id.to_owned(),
        timestamp: format!(
            "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
            sod / 3600,
            sod % 3600 / 60,
            sod % 60
        ),
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
        requested_model: "p1/m1".to_owned(),
        status: 200,
        terminal_status: Some("completed".to_owned()),
        close_reason: "terminal".to_owned(),
        error_code: None,
        terminal_source: Some("upstream".to_owned()),
        usage_status: "reported".to_owned(),
        usage: Some(UsageTotals::from_counts(tokens, 0, Some(tokens))),
        total_tokens: Some(tokens),
        attempts: vec![],
        spend: Some(SpendSummary {
            sends: 1,
            settled: 1,
            unresolved: 0,
        }),
    }
}

#[test]
fn standalone_records_cannot_be_replaced_by_an_older_snapshot() {
    let home = TestHome::new("usage_standalone");
    fs::create_dir(home.dir.join("usage.jsonl")).unwrap();
    let state = ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    state.record_request(entry("standalone", SystemTime::now(), 17));
    let err = state.acquire_home_lock().unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    assert_eq!(state.snapshot_logs().0, 1);
    assert_eq!(state.summarize_usage().total_tokens, 17);
    let fresh = ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    fresh.acquire_home_lock().unwrap();
    assert!(fresh.usage_persistence_warning());
    fresh.release_home_lock();
}

#[tokio::test]
async fn failed_bind_rejects_direct_recording_until_the_home_is_reacquired() {
    let home = TestHome::new("usage_failed_bind");
    let make_state =
        || ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    let state = make_state();
    let other = make_state();
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let result = ocx_host::start_server(state.clone(), "127.0.0.1", port).await;
    assert!(matches!(result, Err(e) if e.kind() == std::io::ErrorKind::AddrInUse));

    other.acquire_home_lock().unwrap();
    let fresh = make_state();
    assert!(fresh.acquire_home_lock().is_err());
    fresh.record_request(entry("unowned", SystemTime::now(), 17));
    assert_eq!(fresh.snapshot_logs().0, 0);
    assert_eq!(fresh.usage_write_failures(), 1);
    state.record_request(entry("retired", SystemTime::now(), 17));
    assert!(state.acquire_home_lock().is_err());
    state.record_request(entry("contended", SystemTime::now(), 23));
    state.flush_usage_log_async().await;
    assert_eq!(state.usage_write_failures(), 2);
    assert_eq!(state.snapshot_logs().0, 0);
    assert_eq!(state.summarize_usage().total_tokens, 0);
    let path = home.dir.join("usage.jsonl");
    assert!(!path.try_exists().unwrap());

    other.release_home_lock();
    state.acquire_home_lock().unwrap();
    state.record_request(entry("accepted", SystemTime::now(), 31));
    state.flush_usage_log_async().await;
    assert_eq!(state.usage_write_failures(), 2);
    assert_eq!(state.snapshot_logs().0, 1);
    assert_eq!(state.summarize_usage().total_tokens, 31);
    let saved: RequestLogEntry = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(saved.request_id, "accepted");
    state.release_home_lock();
}

#[test]
fn usage_reload_waits_for_ownership_and_preserves_the_last_append() {
    let home = TestHome::new("usage_handoff");
    let make_state =
        || ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    let first = make_state();
    first.acquire_home_lock().unwrap();
    let mut log = ocx_host::usage_store::open_usage_log(&home.dir.join("usage.jsonl")).unwrap();
    log.try_lock().unwrap();
    let replacement = make_state();
    assert!(replacement.acquire_home_lock().is_err());
    serde_json::to_writer(&mut log, &entry("last", SystemTime::now(), 42)).unwrap();
    first.release_home_lock();
    assert!(replacement.acquire_home_lock().is_err());
    drop(log);
    replacement.acquire_home_lock().unwrap();
    assert_eq!(replacement.snapshot_logs().0, 1);
    assert_eq!(replacement.summarize_usage().total_tokens, 42);
    assert!(!replacement.usage_persistence_warning());
    replacement.release_home_lock();
}

#[tokio::test]
async fn usage_overflow_warning_survives_restart_without_a_phantom_request() {
    let home = TestHome::new("usage_gap");
    let state = ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    state.acquire_home_lock().unwrap();
    let now = SystemTime::now();
    state.record_request(entry("kept", now, 7));
    state.flush_usage_log_async().await;
    for id in ["omitted-a", "omitted-b"] {
        let mut oversized = entry(id, now, 11);
        oversized.model = "x".repeat(16 * 1024 * 1024);
        state.record_request(oversized);
    }
    state.record_request(entry("after", now, 13));
    state.flush_usage_log_async().await;
    assert_eq!(state.summarize_usage().total_tokens, 42);
    assert_eq!(state.usage_write_failures(), 2);
    state.release_home_lock();

    let server = spawn_host(&home, HostConfig::default()).await;
    let logs = get_admin_json(server.port(), "/api/logs").await;
    let usage = get_admin_json(server.port(), "/api/usage").await;
    assert_eq!(logs["usagePersistenceWarning"], true);
    assert_eq!(usage["usagePersistenceWarning"], true);
    for reply in [&logs, &usage] {
        assert_eq!(reply["usageSummaryOnlyRequests"], 2);
        assert!(reply.get("usageLedgerFull").is_none());
    }
    assert_eq!(logs["total"], 4);
    assert_eq!(logs["logs"].as_array().unwrap().len(), 2);
    assert_eq!(usage["summary"]["totalTokens"], 42);
    assert_eq!(usage["summary"]["sends"], 4);
    let ledger = fs::read_to_string(home.dir.join("usage.jsonl")).unwrap();
    assert_eq!(ledger.lines().count(), 3);
    assert!(!ledger.contains("omitted-"));
    server.shutdown().await;
}

#[tokio::test]
async fn late_settlement_keeps_ownership_until_admitted_turns_and_writes_finish() {
    let home = TestHome::new("usage_late_settlement");
    let make_state =
        || ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    let first = make_state();
    first.acquire_home_lock().unwrap();
    let early = first.try_enter_turn().unwrap();
    let late = first.try_enter_turn().unwrap();
    first.start_draining();
    assert!(first.try_enter_turn().is_none());
    first.release_home_lock();
    let next = make_state();
    drop(early);
    assert!(next.acquire_home_lock().is_err());
    first.record_request(entry("late", SystemTime::now(), 17));
    drop(late);
    first.flush_usage_log_async().await;
    assert_eq!(first.usage_write_failures(), 0);
    next.acquire_home_lock().unwrap();
    assert_eq!(next.snapshot_logs().0, 1);
    assert_eq!(next.summarize_usage().total_tokens, 17);
    next.release_home_lock();
}

#[cfg(windows)]
#[test]
fn inaccessible_usage_file_is_not_treated_as_empty() {
    use std::os::windows::fs::OpenOptionsExt;
    let home = TestHome::new("usage_denied");
    let path = home.dir.join("usage.jsonl");
    let record = serde_json::to_vec(&entry("prior", SystemTime::now(), 7)).unwrap();
    fs::write(&path, record).unwrap();
    let busy = fs::File::options()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    let state = ocx_host::HostState::new(HostConfig::default(), home.dir.clone(), "test".into(), 0);
    let error = state.acquire_home_lock().unwrap_err();
    assert!(error.to_string().contains("usage.jsonl"));
    drop(busy);
    state.acquire_home_lock().unwrap();
    assert_eq!(state.summarize_usage().total_tokens, 7);
    state.release_home_lock();
}

#[tokio::test]
async fn usage_survives_restart_and_filters_by_utc_day_range() {
    let home = TestHome::new("w2b_usage");
    let now = SystemTime::now();
    let day = Duration::from_secs(86_400);
    let history = [
        entry("old40", now - day * 40, 1000),
        entry("mid10", now - day * 10, 100),
    ];
    let mut jsonl: String = history
        .iter()
        .map(|e| serde_json::to_string(e).unwrap() + "\n")
        .collect();
    jsonl.push_str("{not json}\n\n");
    fs::write(home.dir.join("usage.jsonl"), jsonl).unwrap();

    let server = spawn_host(&home, HostConfig::default()).await;
    server.state.record_request(entry("today", now, 1));
    server.shutdown().await;

    // A new process on the same home reads the history back.
    let server = spawn_host(&home, HostConfig::default()).await;
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 3);
    assert_eq!(logs["logs"][2]["requestId"], "today");
    assert_eq!(logs["usagePersistenceWarning"], true);
    let tokens = |v: &Value| v["summary"]["totalTokens"].as_u64().unwrap();
    let all = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(all["usagePersistenceWarning"], true);
    for snapshot in [&logs, &all] {
        assert!(
            snapshot["generatedAt"]
                .as_i64()
                .is_some_and(|ms| ms > 1_700_000_000_000)
        );
    }
    assert_eq!(
        (all["range"].clone(), tokens(&all), all["since"].clone()),
        (json!("all"), 1101, Value::Null)
    );
    assert_eq!(
        tokens(&get_admin_json(server.port(), "/api/usage?range=30d").await),
        101
    );
    let week = get_admin_json(server.port(), "/api/usage?range=7d").await;
    assert_eq!(tokens(&week), 1);
    let since = week["since"].as_i64().unwrap();
    assert_eq!(
        since % 86_400_000,
        0,
        "a range starts at a UTC day boundary"
    );
    assert_eq!(
        tokens(&get_admin_json(server.port(), "/api/usage?range=today").await),
        1
    );
    server.shutdown().await;
}

#[test]
fn dashboard_trusted_proxy_config_is_validated_fail_closed() {
    let ok = HostConfig::parse_and_validate(
        r#"{"dashboardTrustedProxy":{"origin":"https://dash.example.com","proxyAddresses":["127.0.0.1"]}}"#,
    );
    assert!(ok.is_ok(), "{ok:?}");
    for bad in [
        r#"{"dashboardTrustedProxy":{"origin":"http://dash.example.com","proxyAddresses":["127.0.0.1"]}}"#,
        r#"{"dashboardTrustedProxy":{"origin":"https://dash.example.com","proxyAddresses":["127.0.0.0/8"]}}"#,
        r#"{"dashboardTrustedProxy":{"origin":"https://dash.example.com","proxyAddresses":["127.0.0.1"],"x":1}}"#,
        r#"{"dashboardTrustedProxy":"127.0.0.1"}"#,
    ] {
        let err = HostConfig::parse_and_validate(bad).unwrap_err();
        assert!(
            err.to_string().contains("dashboardTrustedProxy"),
            "{bad}: {err}"
        );
    }
}

#[tokio::test]
async fn model_rows_apply_the_routing_bound_to_the_full_utf8_selector() {
    use ocx_host::config::{ModelEntry, ProviderModelSpec};
    let home = TestHome::new("selector_limit");
    let mut cfg = make_host_config(9, 10);
    let edge = format!("org/{}", "한".repeat(339));
    let over = format!("{edge}x");
    cfg.providers.get_mut("p1").unwrap().models = Some(vec![
        ProviderModelSpec::Id(edge.clone()),
        ProviderModelSpec::Entry(ModelEntry {
            id: over.clone(),
            name: Some("Long model".to_owned()),
            context_window: None,
        }),
    ]);
    let server = spawn_host(&home, cfg.clone()).await;
    let models = get_admin_json(server.port(), "/api/models").await;
    for (i, model) in [edge, over].into_iter().enumerate() {
        let row = &models[i];
        assert_eq!(row["id"], model);
        let selector = row["namespaced"].as_str().unwrap();
        assert_eq!(selector.len(), 1024 + i);
        assert_eq!(row["disabled"], i == 1);
        let routed = cfg.resolve_model(selector);
        assert_eq!(routed.is_err(), i == 1);
        if let Ok(plan) = routed {
            assert_eq!(plan.targets[0].model, model);
        }
    }
    server.shutdown().await;
}

/// The TS management wire shapes R10 compares black-box (`native/ocx-e2e` R10).
#[tokio::test]
async fn management_wire_shapes_match_the_typescript_authority() {
    use ocx_host::config::{ModelEntry, ProviderModelSpec};
    let home = TestHome::new("w2d_shapes");
    let mut cfg = make_host_config(9, 10);
    cfg.providers.get_mut("p1").unwrap().models = Some(vec![
        ProviderModelSpec::Id("m-plain".to_owned()),
        ProviderModelSpec::Entry(ModelEntry {
            id: "m-named".to_owned(),
            name: Some("Named".to_owned()),
            context_window: Some(1000),
        }),
        // A native id with its own slash: advertised as `routedSlug`, routed back natively.
        ProviderModelSpec::Id("org/model".to_owned()),
    ]);
    // Set but empty: `/api/config` echoes it as written.
    cfg.providers.get_mut("p2").unwrap().models = Some(vec![]);

    let plan = cfg.resolve_model("p1/org-model").unwrap();
    assert_eq!(
        (plan.log_model.as_str(), plan.targets[0].model.as_str()),
        ("org/model", "org/model")
    );
    // The raw full-slash selector keeps working, and unknown ids pass through unchanged.
    assert_eq!(
        cfg.resolve_model("p1/org/model").unwrap().targets[0].model,
        "org/model"
    );
    assert_eq!(cfg.resolve_model("p1/x-y").unwrap().targets[0].model, "x-y");
    let mut ambiguous = cfg.clone();
    ambiguous.providers.get_mut("p1").unwrap().models = Some(vec![
        ProviderModelSpec::Id("a/b".to_owned()),
        ProviderModelSpec::Id("a-b".to_owned()),
    ]);
    assert!(
        ambiguous
            .resolve_model("p1/a-b")
            .unwrap_err()
            .contains("ambiguous")
    );
    let server = spawn_host(&home, cfg).await;
    let port = server.port();

    // Unknown endpoint: `messagesUnknownEndpointMessage` plus a stable code.
    let (st, _, body) = request(port, Method::POST, "/readyz", &[]).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({ "error": { "message": "Unknown endpoint: POST /readyz", "type": "not_found", "code": "not_found" } })
    );
    // Missing admin token: `requireManagementAuth`'s bare string error.
    let (st, _, body) = request(port, Method::GET, "/api/config", &[]).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({ "error": "opencodex admin token required" })
    );

    // `generatedAt` is epoch milliseconds on both reads.
    for path in [
        "/api/usage?range=all",
        "/api/usage?range=today",
        "/api/usage?range=7d",
        "/api/usage?range=30d",
        "/api/logs",
    ] {
        let v = get_admin_json(port, path).await;
        assert!(v.get("usagePersistenceWarning").is_none(), "{path}: {v}");
        assert!(
            v["generatedAt"]
                .as_i64()
                .is_some_and(|ms| ms > 1_700_000_000_000),
            "{path}: {v}"
        );
    }

    let config = get_admin_json(port, "/api/config").await;
    assert_eq!(
        config["providers"]["p1"]["models"],
        json!(["m-plain", { "id": "m-named", "name": "Named", "contextWindow": 1000 }, "org/model"])
    );
    assert_eq!(config["providers"]["p2"]["models"], json!([]), "{config}");
    let providers = get_admin_json(port, "/api/providers").await;
    assert_eq!(providers[1]["models"], json!([]));

    let models = get_admin_json(port, "/api/models").await;
    assert_eq!(
        models,
        json!([
            { "id": "m-plain", "provider": "p1", "namespaced": "p1/m-plain", "displayName": "p1/m-plain",
              "displayNameSource": "fallback", "disabled": false },
            { "id": "m-named", "provider": "p1", "namespaced": "p1/m-named", "displayName": "Named",
              "displayNameSource": "provider", "disabled": false, "contextWindow": 1000 },
            { "id": "org/model", "provider": "p1", "namespaced": "p1/org-model", "displayName": "p1/org-model",
              "displayNameSource": "fallback", "disabled": false },
        ])
    );
    server.shutdown().await;
}
