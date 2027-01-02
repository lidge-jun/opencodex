#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderMap, LOCATION};
use hyper::{Method, Response, StatusCode};
use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::auth::session::{GuiSessionBootstrap, GuiSessionIssuance};
use ocx_host::gui_static::{
    GuiServeOptions, detect_gui_build_version_mismatch, inspect_gui_bundle_freshness,
    serve_gui_file, stale_gui_bundle_lines,
};
use ocx_host::management::RespBody;
use ocx_host::mgmt_routes_b2::{Batch2Context, Batch2Request, dispatch};
use ocx_host::secret::SecretString;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn fresh_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-w6c-27-30-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

async fn read_json(resp: Response<RespBody>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let val: Value = serde_json::from_slice(&bytes).expect("valid json");
    (status, val)
}

fn call_b2(
    ctx: &Batch2Context,
    method: Method,
    path: &str,
    query: Option<&str>,
    body: Value,
) -> Option<Response<RespBody>> {
    let raw = if body.is_null() && method == Method::GET {
        Vec::new()
    } else {
        serde_json::to_vec(&body).unwrap()
    };
    let headers = HeaderMap::new();
    let req = Batch2Request {
        method: &method,
        path,
        query,
        headers: &headers,
        body: &raw,
        principal: ManagementPrincipal::AdminToken,
        session_validator: None,
    };
    dispatch(ctx, &req)
}

fn sha256_file(path: &std::path::Path) -> Vec<u8> {
    Sha256::digest(fs::read(path).expect("read sentinel")).to_vec()
}

#[tokio::test]
async fn p13_27_codex_settings_never_touch_token_files_and_keep_34_token_routes_unported() {
    let home = fresh_temp_dir("p13-27");
    let codex_home = home.join("codex-home");
    fs::create_dir_all(&codex_home).unwrap();
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&json!({
            "codexAccounts": [{ "id": "acct-1", "email": "pool1@example.com" }],
            "activeCodexAccountId": "acct-1",
            "activeCodexAccountPinned": "acct-1",
            "autoSwitchThreshold": 80
        }))
        .unwrap(),
    )
    .unwrap();
    let accounts_tokens = home.join("codex-accounts.json");
    let auth_tokens = codex_home.join("auth.json");
    fs::write(&accounts_tokens, r#"{"sentinel":"DO_NOT_READ_OR_WRITE"}"#).unwrap();
    fs::write(&auth_tokens, r#"{"tokens":{"access_token":"SENTINEL"}}"#).unwrap();
    let accounts_hash = sha256_file(&accounts_tokens);
    let auth_hash = sha256_file(&auth_tokens);

    let mut ctx = Batch2Context::new(home.clone());
    ctx.codex_home = Some(codex_home.clone());
    ctx.codex_feature_toggle = Some(Arc::new(|_key, enabled| Ok(enabled)));

    // 1-2. use-remaining GET/PUT (__main__ hard lock + pool account)
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::GET,
            "/api/codex-auth/accounts/use-remaining",
            Some("id=__main__"),
            Value::Null,
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(v.get("mainAccountHardLock").is_some());
    assert_eq!(v["useRemainingQuota"], false);

    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/use-remaining",
            None,
            json!({"id":"acct-1","useRemainingQuota":true}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["useRemainingQuota"], true);
    assert_eq!(v["autoSwitchThreshold"], 0);
    assert!(v.get("mainAccountHardLock").is_none());

    // 3. active GET
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::GET,
            "/api/codex-auth/active",
            None,
            Value::Null,
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["activeCodexAccountId"], "acct-1");
    assert_eq!(v["pinned"], true);

    // 4. alias PUT (+ reject __main__)
    let (st, _) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/alias",
            None,
            json!({"id":"__main__","alias":"nope"}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/alias",
            None,
            json!({"id":"acct-1","alias":"Primary Pool"}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["alias"], "Primary Pool");

    // 5. pause PUT (plain works; ifHealthy: true stays 501)
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/pause",
            None,
            json!({"id":"acct-1","paused":true}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["paused"], true);
    assert!(v["activeCodexAccountId"].is_null());

    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/pause",
            None,
            json!({"id":"acct-1","paused":false,"ifHealthy":true}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(v["error"]["code"], "engine_route_unported");

    // 6. priority PUT clears pin
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/accounts/priority",
            None,
            json!({"id":"acct-1","priority":90}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["priority"], 90);

    // 7. auto-switch PUT (global + per-account)
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/auto-switch",
            None,
            json!({"threshold":75}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["ok"], true);
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/auto-switch",
            None,
            json!({"id":"__main__","threshold":65}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["autoSwitchThresholdOverride"], 65);

    // 8-9. feature GET/PUT + sibling 409
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::GET,
            "/api/codex-auth/features/default-mode-request-user-input",
            None,
            Value::Null,
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["enabled"], false);
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/features/default-mode-request-user-input",
            None,
            json!({"enabled":true}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["changed"], true);

    ctx.is_sibling = true;
    let (st, v) = read_json(
        call_b2(
            &ctx,
            Method::PUT,
            "/api/codex-auth/features/default-mode-request-user-input",
            None,
            json!({"enabled":false}),
        )
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["code"], "sibling_instance");

    // Token files untouched byte-for-byte
    assert_eq!(sha256_file(&accounts_tokens), accounts_hash);
    assert_eq!(sha256_file(&auth_tokens), auth_hash);

    // Phase 15 token routes + pause-exhausted remain unhandled (None -> 501)
    for (m, p) in [
        (Method::GET, "/api/codex-auth/accounts"),
        (Method::DELETE, "/api/codex-auth/accounts"),
        (Method::POST, "/api/codex-auth/accounts/refresh"),
        (Method::POST, "/api/codex-auth/login"),
        (Method::PUT, "/api/codex-auth/active"),
        (Method::PUT, "/api/codex-auth/accounts/pause-exhausted"),
        (Method::GET, "/api/codex-auth/reset-credits"),
        (Method::POST, "/api/codex-auth/reset-credits/consume"),
        (Method::POST, "/api/codex-auth/main/reauth-device"),
        (Method::GET, "/api/native-main-profiles"),
    ] {
        assert!(
            call_b2(&ctx, m.clone(), p, None, Value::Null).is_none(),
            "Phase 15 route {m} {p} must stay unported (None -> 501)"
        );
    }

    let _ = fs::remove_dir_all(&home);
}

#[tokio::test]
async fn p13_30_gui_static_assets_traversal_symlink_cache_and_freshness() {
    let root = fresh_temp_dir("p13-30");
    let dist = root.join("dist");
    let src = root.join("src");
    let outside = root.join("outside.txt");
    fs::create_dir_all(dist.join("assets")).unwrap();
    fs::create_dir_all(&src).unwrap();
    fs::write(&outside, "TOP_SECRET").unwrap();
    fs::write(
        dist.join("index.html"),
        "<html><head></head><body>GUI</body></html>",
    )
    .unwrap();
    fs::write(dist.join("assets/main-AbCdEf12.js"), "console.log('ok');").unwrap();
    fs::write(dist.join("runtime.js"), "window.v=1;").unwrap();
    fs::write(dist.join(".build-version"), "2.100.1").unwrap();

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, dist.join("assets/escape-12345678.js")).unwrap();
        let escaped = serve_gui_file(
            "/assets/escape-12345678.js",
            Some(&dist),
            &GuiServeOptions::default(),
        )
        .expect("escaped asset returns 404");
        assert_eq!(escaped.status(), StatusCode::NOT_FOUND);
    }

    // Missing /assets/* MUST return 404 (not index.html)
    for missing in ["/assets/nope-12345678.js", "/assets/noext"] {
        let resp = serve_gui_file(missing, Some(&dist), &GuiServeOptions::default()).unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert!(!String::from_utf8_lossy(&body).contains("<body>GUI</body>"));
    }

    // Traversal and null bytes rejected
    assert!(serve_gui_file("/../outside.txt", Some(&dist), &GuiServeOptions::default()).is_none());
    assert!(
        serve_gui_file(
            "/%2e%2e/outside.txt",
            Some(&dist),
            &GuiServeOptions::default()
        )
        .is_none()
    );
    assert!(
        serve_gui_file(
            "/index.html%00.js",
            Some(&dist),
            &GuiServeOptions::default()
        )
        .is_none()
    );

    // Hashed asset gets immutable cache; unhashed gets no-cache; /classic gets 302
    let hashed = serve_gui_file(
        "/assets/main-AbCdEf12.js",
        Some(&dist),
        &GuiServeOptions::default(),
    )
    .unwrap();
    assert_eq!(
        hashed.headers().get(CACHE_CONTROL).unwrap(),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(hashed.headers().get("x-frame-options").unwrap(), "DENY");
    assert_eq!(
        hashed.headers().get("content-security-policy").unwrap(),
        "frame-ancestors 'none'"
    );

    let unhashed = serve_gui_file("/runtime.js", Some(&dist), &GuiServeOptions::default()).unwrap();
    assert_eq!(unhashed.headers().get(CACHE_CONTROL).unwrap(), "no-cache");

    let classic = serve_gui_file("/classic", Some(&dist), &GuiServeOptions::default()).unwrap();
    assert_eq!(classic.status(), StatusCode::FOUND);
    assert_eq!(classic.headers().get(LOCATION).unwrap(), "/");

    // HTML injection + build-version mismatch reload notice
    let session = GuiSessionBootstrap {
        token: SecretString::new("tok_\"<1>"),
        server_origin: "http://127.0.0.1:8787".to_owned(),
        browser_origin: "http://127.0.0.1:8787".to_owned(),
        csrf_token: SecretString::new("csrf_abc"),
        expires_at: 9_999_999_999,
        issuance: GuiSessionIssuance::Loopback,
    };
    let opts = GuiServeOptions {
        session: Some(&session),
        runtime_role: Some("standalone"),
        management_auth_required: Some(false),
        server_build_version: Some("2.100.2"),
    };
    let html_resp = serve_gui_file("/dashboard/models", Some(&dist), &opts).unwrap();
    assert_eq!(html_resp.status(), StatusCode::OK);
    assert_eq!(html_resp.headers().get(CONTENT_TYPE).unwrap(), "text/html");
    assert_eq!(html_resp.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    assert!(html_resp.headers().get("x-opencodex-gui-stale").is_some());
    let html = String::from_utf8(
        html_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    assert!(html.contains(r#"content="tok_&quot;&lt;1&gt;""#));
    assert!(html.contains(r#"name="opencodex-gui-reload-required" content="1""#));

    let mismatch = detect_gui_build_version_mismatch(&dist, "2.100.2");
    assert!(mismatch.mismatch && mismatch.reload_required);

    // Mtime freshness: write newer source file
    std::thread::sleep(Duration::from_millis(20));
    fs::write(src.join("App.tsx"), format!("// {:?}", SystemTime::now())).unwrap();
    let fresh = inspect_gui_bundle_freshness(Some(&dist), &src);
    assert!(fresh.stale);
    assert_eq!(stale_gui_bundle_lines(&fresh).len(), 2);

    let _ = fs::remove_dir_all(&root);
}
