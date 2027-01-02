#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use http_body_util::BodyExt;
use hyper::header::HeaderMap;
use hyper::{Method, Response, StatusCode};
use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::gui_static::read_gui_bundle_build_version;
use ocx_host::management::RespBody;
use ocx_host::mgmt_routes_b2::{Batch2Context, Batch2Request, dispatch};
use serde_json::{Value, json};

fn fresh_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-w6c-cg-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

async fn read_json(resp: Response<RespBody>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    (status, serde_json::from_slice(&bytes).expect("valid json"))
}

fn call_b2(
    ctx: &Batch2Context,
    method: Method,
    path: &str,
    query: Option<&str>,
    body: Value,
) -> Response<RespBody> {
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
    dispatch(ctx, &req).expect("batch 2 route")
}

#[tokio::test]
async fn cgate_r1_regressions_pending_rotation_generic_pool_legacy_key_and_combo_alias() {
    let home = fresh_temp_dir("r1");
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&json!({
            "providers": {
                "openai": { "adapter": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-legacy-11112222" },
                "kiro": { "adapter": "kiro", "baseUrl": "https://kiro.example.com" },
                "qwen": { "adapter": "qwen", "baseUrl": "https://qwen.example.com", "oauthAccountFailover": { "enabled": true } },
                "qwen-fresh": { "adapter": "qwen", "authMode": "oauth", "baseUrl": "https://qwen.example.com" },
                "deepseek": { "adapter": "openai", "baseUrl": "https://api.deepseek.com/v1", "apiKey": "sk-ds-1111" }
            },
            "injectionModel": "policy/smart"
        }))
        .unwrap(),
    )
    .unwrap();
    let ctx = Batch2Context::new(home.clone());

    // P0 #3: pendingRotation has strict 4 fields (no expiresAtMs) and expired commit persists cleanup
    let (st, created) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys",
        None,
        json!({ "name": "rot-test", "allowedModels": ["openai/gpt-5.4"] }),
    ))
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let key_id = created["id"].as_str().unwrap().to_owned();

    // P1 #7: invalid allowedModels element rejected
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys",
        None,
        json!({ "name": "bad-models", "allowedModels": [123] }),
    ))
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, rot) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/rotate",
        None,
        json!({ "id": key_id }),
    ))
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let rot_id = rot["rotationId"].as_str().unwrap().to_owned();
    let mut cfg: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    let pr = cfg["apiKeys"][0]["pendingRotation"].as_object().unwrap();
    assert_eq!(pr.len(), 4);
    assert!(pr.get("expiresAtMs").is_none());

    // Force ISO expiresAt into the past -> commit returns 409 AND persists cleanup
    cfg["apiKeys"][0]["pendingRotation"]["expiresAt"] = json!("2020-01-01T00:00:00.000Z");
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&cfg).unwrap(),
    )
    .unwrap();
    let (st, exp_err) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/rotate/commit",
        None,
        json!({ "id": key_id, "rotationId": rot_id }),
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(exp_err["error"], "rotation expired");
    let after: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert!(after["apiKeys"][0].get("pendingRotation").is_none());

    // P1 #6: generic OAuth pool (kiro) writes providers.kiro.oauthAccountFailover, not anthropicAccountPool
    let (st, kiro) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/pool/settings",
        None,
        json!({ "provider": "kiro", "strategy": "least-loaded", "maxConcurrentPerAccount": 4 }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(kiro["kind"], "generic");
    assert_eq!(kiro["strategy"], "least-loaded");
    let after: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert!(after.get("anthropicAccountPool").is_none());
    assert_eq!(
        after["providers"]["kiro"]["oauthAccountFailover"]["maxConcurrentPerAccount"],
        4
    );

    // Non-kiro generic OAuth pool accepts standard strategies and rejects least-loaded
    let (st, qwen_ok) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/pool/settings",
        None,
        json!({ "provider": "qwen", "strategy": "quota" }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(qwen_ok["kind"], "generic");
    assert_eq!(qwen_ok["strategy"], "quota");
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/pool/settings",
        None,
        json!({ "provider": "qwen", "strategy": "least-loaded" }),
    ))
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // P1 #7: POST /api/providers/keys seeds legacy apiKey into pool so it is never lost
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/providers/keys",
        None,
        json!({ "name": "openai", "key": "sk-second-33334444" }),
    ))
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let after: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(
        after["providers"]["openai"]["apiKeyPool"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // P1 #9: combo validation + alias dependent check + routing-profile alias reference migration
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "c1",
            "ifAbsent": true,
            "ifRevision": "abc",
            "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
    ))
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "base-c",
            "combo": { "alias": "my-alias", "targets": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "dep-c",
            "combo": { "decisionModel": "my-alias", "targets": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, dep) = read_json(call_b2(
        &ctx,
        Method::DELETE,
        "/api/combos",
        Some("id=base-c"),
        Value::Null,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(dep["code"], "combo_has_dependent_combos");

    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/routing-profiles",
        None,
        json!({ "id": "smart", "mode": "create", "profile": { "candidates": [{ "provider": "openai", "model": "gpt-5.4" }] } }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/routing-profiles",
        None,
        json!({ "id": "smart", "mode": "update", "profile": { "alias": "smart-v2", "candidates": [{ "provider": "openai", "model": "gpt-5.4" }] } }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let after: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(after["injectionModel"], "smart-v2");

    // Unconfigured OAuth provider (authMode: "oauth", no stored oauthAccountFailover) classifies as generic
    let (st, qf_get) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/pool/settings",
        Some("provider=qwen-fresh"),
        Value::Null,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(qf_get["kind"], "generic");
    assert_eq!(qf_get["enabled"], Value::Null);
    assert_eq!(qf_get["enabledEffective"], false);
    assert_eq!(
        qf_get["supported"],
        json!(["enabled", "strategy", "stickyLimit", "autoSwitchThreshold"])
    );
    assert_eq!(qf_get["circuitState"], "closed");
    assert_eq!(qf_get["quotaWindow"], Value::Null);
    assert_eq!(qf_get["routes"], Value::Null);
    assert_eq!(qf_get["cacheAffinity"], Value::Null);

    let (st, qf_put) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/pool/settings",
        None,
        json!({ "provider": "qwen-fresh", "enabled": true, "strategy": "quota" }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(qf_put["kind"], "generic");
    assert_eq!(qf_put["enabled"], true);
    assert_eq!(qf_put["enabledEffective"], true);
    let after: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(
        after["providers"]["qwen-fresh"]["oauthAccountFailover"]["enabled"],
        true
    );
    assert!(
        after["providers"]["qwen-fresh"]
            .get("apiKeyPoolStrategy")
            .is_none()
    );

    // Unified PoolSettingsDto shape on api-key and codex pools
    let (st, ds_get) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/pool/settings",
        Some("provider=deepseek"),
        Value::Null,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ds_get["kind"], "api-key");
    assert_eq!(ds_get["supported"], json!(["strategy", "cacheAffinity"]));
    assert_eq!(ds_get["enabled"], Value::Null);
    assert_eq!(ds_get["enabledEffective"], false);
    assert_eq!(ds_get["cacheAffinity"], "auto");

    // Routing-profile dry-run evaluates request evidence & candidate capability requirements
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/routing-profiles",
        None,
        json!({
            "id": "policy-eval",
            "mode": "create",
            "profile": {
                "candidates": [
                    { "provider": "openai", "model": "small-no-tools" },
                    { "provider": "deepseek", "model": "large-with-tools" }
                ]
            }
        }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, dry) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/routing-profiles/dry-run",
        None,
        json!({
            "profile": "policy-eval",
            "evidence": { "contextWindow": 128000, "toolsRequired": true },
            "candidates": [
                {
                    "provider": "openai",
                    "model": "small-no-tools",
                    "capability": { "contextWindow": 32000, "tools": false }
                },
                {
                    "provider": "deepseek",
                    "model": "large-with-tools",
                    "capability": { "contextWindow": 200000, "tools": true }
                }
            ]
        }),
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dry["selectedIndex"], 1);
    assert_eq!(dry["selected"]["provider"], "deepseek");
    assert_eq!(dry["candidates"][0]["eligible"], false);
    assert_eq!(dry["candidates"][1]["eligible"], true);
    assert_eq!(dry["trace"]["selected"]["candidateIndex"], 1);

    // P1 #4: symlink .build-version escaping gui_dist is rejected
    #[cfg(unix)]
    {
        let dist = home.join("dist");
        let outside = home.join("outside-ver");
        fs::create_dir_all(&dist).unwrap();
        fs::write(&outside, "9.9.9").unwrap();
        std::os::unix::fs::symlink(&outside, dist.join(".build-version")).unwrap();
        assert!(read_gui_bundle_build_version(&dist).is_none());
    }

    let _ = fs::remove_dir_all(&home);
}
