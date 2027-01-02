#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, HeaderMap};
use hyper::{Method, Response, StatusCode};
use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::management::RespBody;
use ocx_host::mgmt_routes_b2::{Batch2Context, Batch2Request, dispatch};
use serde_json::{Value, json};

fn fresh_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-w6c-b2-{tag}-{}-{n}", std::process::id()));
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
    principal: ManagementPrincipal,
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
        principal,
        session_validator: None,
    };
    dispatch(ctx, &req).unwrap_or_else(|| panic!("expected Batch 2 route for {method} {path}"))
}

#[tokio::test]
async fn p13_40_combos_routing_profiles_conflicts_partial_and_aux_settings() {
    let home = fresh_temp_dir("p13-40");
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&json!({
            "providers": {
                "openai": { "adapter": "openai", "baseUrl": "https://api.openai.com/v1" },
                "disabled-prov": { "adapter": "openai", "baseUrl": "https://example.com", "disabled": true }
            },
            "unknownTsFieldPreserved": { "keep": 42 }
        }))
        .unwrap(),
    )
    .unwrap();

    let ctx = Batch2Context::new(home.clone());

    // 1. Create combo & check partial catalog reason + fence + revision conflict
    let (st, list) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/combos",
        None,
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let old_fence = list["writeFence"].as_str().unwrap().to_owned();

    let (st, created) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        Some(&format!("fence={old_fence}")),
        json!({
            "id": "fast-combo",
            "ifAbsent": true,
            "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4-mini" }], "strategy": "failover" }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(created["catalogRefresh"]["status"], "partial");
    assert_eq!(created["catalogRefresh"]["reason"], "catalog_unavailable");
    let rev1 = created["combo"]["revision"].as_str().unwrap().to_owned();

    // Concurrent ifAbsent conflict -> 409 combo_revision_conflict
    let (st, conflict) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "fast-combo",
            "ifAbsent": true,
            "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "combo_revision_conflict");

    // Stale ifRevision conflict -> 409
    let (st, conflict) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "fast-combo",
            "ifRevision": "stale-rev",
            "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(conflict["code"], "combo_revision_conflict");
    assert_eq!(conflict["currentRevision"], rev1);

    // Replace fence via /api/combos/verify?fence=replace -> old fence returns 409 combo_write_expired
    let (st, verified) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/combos/verify",
        Some("fence=replace"),
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_ne!(verified["writeFence"].as_str().unwrap(), old_fence);

    let (st, expired) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        Some(&format!("fence={old_fence}")),
        json!({ "id": "fast-combo", "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4" }] } }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(expired["code"], "combo_write_expired");

    // Dependent combo blocks DELETE with 409 combo_has_dependent_combos
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/combos",
        None,
        json!({
            "id": "router-combo",
            "combo": { "targets": [{ "provider": "openai", "model": "gpt-5.4" }], "decisionModel": "combo/fast-combo" }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, dep_err) = read_json(call_b2(
        &ctx,
        Method::DELETE,
        "/api/combos",
        Some("id=fast-combo"),
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(dep_err["code"], "combo_has_dependent_combos");

    // 2. Routing profiles persistence + explicit switchBlockers + revision conflict + dry-run
    let (st, prof) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/routing-profiles",
        None,
        json!({
            "id": "smart",
            "mode": "create",
            "profile": {
                "candidates": [
                    { "provider": "disabled-prov", "model": "m1" },
                    { "provider": "missing-prov", "model": "m2" },
                    { "provider": "openai", "model": "gpt-5.4" }
                ]
            }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    let blockers = prof["profile"]["switchBlockers"].as_array().unwrap();
    assert_eq!(blockers.len(), 2);
    assert_eq!(blockers[0]["code"], "provider_disabled");
    assert_eq!(blockers[1]["code"], "unknown_provider");

    let (st, dup) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/routing-profiles",
        None,
        json!({
            "id": "smart",
            "mode": "create",
            "profile": { "candidates": [{ "provider": "openai", "model": "gpt-5.4" }] }
        }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(dup["error"]["code"], "profile_exists");

    let (st, dry) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/routing-profiles/dry-run",
        None,
        json!({ "profile": "smart" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(dry["selected"]["provider"], "openai");
    assert_eq!(dry["switchBlockers"].as_array().unwrap().len(), 2);

    // 3. Fallback, advisor, effort, injection, subagent, reasoning, sidecar, feature-safety, workflow-budget, context-caps
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/fallback",
        None,
        json!({ "scope": "device", "key": "nonexistent-device", "setting": "localFallback", "value": true }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    let (st, fb) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/fallback",
        None,
        json!({ "scope": "global", "setting": "model", "value": false }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fb["schema"], "ocx.fallback/1");
    assert_eq!(fb["global"]["model"], false);
    assert_eq!(fb["global"]["provider"], true);

    let (st, adv) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/advisor/settings",
        None,
        json!({ "enabled": true, "model": "" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(adv["warning"], "advisor_enabled_without_model");

    let (st, eff) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/effort-caps",
        None,
        json!({ "effortCap": "high", "subagentEffortCap": "medium" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(eff["effortCap"], "high");

    let (st, inj) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/injection-model",
        None,
        json!({ "multiAgentGuidanceEnabled": true, "model": "openai/gpt-5.4-mini" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(inj["partial"], true);

    let (st, sub_fb) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/subagent-model-fallback",
        None,
        json!({ "models": ["openai/gpt-5.4-mini"], "pollMs": 15000 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sub_fb["pollMs"], 15000);

    let (st, sub_m) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/subagent-models",
        None,
        json!({ "models": ["openai/gpt-5.4-mini"], "pickerOrder": ["openai/gpt-5.4-mini"], "pickerOrderMode": "alphabetical" }),
        ManagementPrincipal::AdminToken,
    )).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sub_m["pickerOrderMode"], "alphabetical");

    let (st, nr) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/native-reasoning-retention",
        None,
        json!({ "modelSwitch": true }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(nr["modelSwitch"], true);
    assert_eq!(nr["accountSwitch"], false);

    let (st, sc) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/sidecar-settings",
        None,
        json!({ "webSearch": { "backend": "openai", "enabled": true } }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(sc["webSearch"]["backend"], "openai");

    let (st, fs_res) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/feature-safety",
        None,
        json!({ "feature": "parked-mcp", "disabled": true }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(fs_res["disabled"], json!(["parked-mcp"]));

    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/feature-safety",
        None,
        json!({ "feature": "client-writers", "disabled": true }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(ctx.is_client_writes_disabled());

    // workflowBudget rejects maxConcurrentChildren: 1 and interactiveReserve on PUT
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/workflow-budget/settings",
        None,
        json!({ "maxConcurrentChildren": 1 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/workflow-budget/settings",
        None,
        json!({ "interactiveReserve": 4 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, wb) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/workflow-budget/settings",
        None,
        json!({ "maxConcurrentChildren": 12 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(wb["maxConcurrentChildren"], 12);

    let (st, caps) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/provider-context-caps",
        None,
        json!({ "provider": "openai", "enabled": true, "value": 128000 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(caps["caps"]["openai"], 128000);

    // Unknown TS field preserved intact
    let persisted: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    assert_eq!(persisted["unknownTsFieldPreserved"]["keep"], 42);

    // Newer openaiProviderTierVersion refuses writes with 409 CONFIG_NEWER_VERSION (incl. fallback)
    let mut bumped = persisted.as_object().unwrap().clone();
    bumped.insert("openaiProviderTierVersion".to_owned(), json!(3));
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&bumped).unwrap(),
    )
    .unwrap();
    let (st, newer) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/effort-caps",
        None,
        json!({ "effortCap": "low" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(newer["code"], "CONFIG_NEWER_VERSION");

    let (st, newer_fb) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/fallback",
        None,
        json!({ "scope": "global", "setting": "model", "value": true }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(newer_fb["code"], "CONFIG_NEWER_VERSION");

    let _ = fs::remove_dir_all(&home);
}

#[tokio::test]
async fn p13_41_api_keys_zero_leak_keychain_reasons_pool_resets_and_ts_roundtrip() {
    let home = fresh_temp_dir("p13-41");
    fs::write(
        home.join("config.json"),
        serde_json::to_vec_pretty(&json!({
            "providers": {
                "openai": {
                    "adapter": "openai",
                    "baseUrl": "https://api.openai.com/v1",
                    "apiKey": "keychain:openai",
                    "apiKeyPool": [
                        { "id": "kc-1", "key": "keychain:openai/kc-1", "label": "Keychain Key" }
                    ],
                    "activeApiKeyId": "kc-1"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        home.join("quota-resets.json"),
        serde_json::to_vec_pretty(&json!({
            "enabled": true,
            "events": [
                { "provider": "openai", "accountId": "a1", "at": 1000 },
                { "provider": "openai", "accountId": "a2", "at": 2000 }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let reveal_allowed = Arc::new(AtomicBool::new(false));
    let ra_clone = Arc::clone(&reveal_allowed);
    let mut ctx = Batch2Context::new(home.clone());
    ctx.can_reveal_data_keys = Arc::new(move || ra_clone.load(Ordering::Acquire));

    // 1. Create API key
    let (st, created) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys",
        None,
        json!({ "name": "ci-runner" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let key_id = created["id"].as_str().unwrap().to_owned();
    let raw_secret = created["key"].as_str().unwrap().to_owned();
    assert!(raw_secret.starts_with("ocx_data_"));
    assert_eq!(raw_secret.len(), "ocx_data_".len() + 40);

    // GET /api/keys MUST NOT leak raw secret
    let (st, listed) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/keys",
        None,
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!listed.to_string().contains(&raw_secret));
    assert_eq!(
        listed["keys"][0]["prefix"],
        format!("{}...", &raw_secret[..17])
    );

    // PATCH /api/keys MUST NOT leak raw secret
    let (st, patched) = read_json(call_b2(
        &ctx,
        Method::PATCH,
        "/api/keys",
        None,
        json!({ "id": key_id, "name": "ci-runner-v2" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(!patched.to_string().contains(&raw_secret));
    assert_eq!(patched["name"], "ci-runner-v2");

    // POST /api/keys/reveal: AdminToken -> 403; unapproved GuiSession -> 403; approved GuiSession -> 200 + no-store
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/reveal",
        None,
        json!({ "id": key_id }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/reveal",
        None,
        json!({ "id": key_id }),
        ManagementPrincipal::GuiSession,
    ))
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    reveal_allowed.store(true, Ordering::Release);
    let reveal_resp = call_b2(
        &ctx,
        Method::POST,
        "/api/keys/reveal",
        None,
        json!({ "id": key_id }),
        ManagementPrincipal::GuiSession,
    );
    assert_eq!(
        reveal_resp.headers().get(CACHE_CONTROL).unwrap(),
        "no-store"
    );
    let (st, revealed) = read_json(reveal_resp).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(revealed["key"], raw_secret);

    // Rotation start + GET /api/keys hides pendingRotation.key + commit
    let (st, rot) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/rotate",
        None,
        json!({ "id": key_id }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let rot_id = rot["rotationId"].as_str().unwrap().to_owned();
    let rot_secret = rot["key"].as_str().unwrap().to_owned();
    let (_, listed_rot) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/keys",
        None,
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert!(!listed_rot.to_string().contains(&rot_secret));

    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/keys/rotate/commit",
        None,
        json!({ "id": key_id, "rotationId": rot_id }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);

    // 2. Keychain-backed provider keys report explicit unreadable reason (NEVER 501!)
    let (st, pkeys) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/providers/keys",
        Some("name=openai"),
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pkeys["keys"][0]["keychainUnreadable"], true);
    assert!(
        pkeys["keys"][0]["keychainUnreadableReason"]
            .as_str()
            .unwrap()
            .contains("keychain")
    );

    let (st, kc_get) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/providers/keychain",
        Some("name=openai"),
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(kc_get["store"], "keychain");
    assert_eq!(kc_get["keychainAvailable"], false);
    assert!(kc_get["keychainUnavailableReason"].is_string());

    let (st, kc_post) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/providers/keychain",
        None,
        json!({ "name": "openai", "action": "restore" }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_ne!(st, StatusCode::NOT_IMPLEMENTED);
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(kc_post["code"], "keychain_unreadable");

    // 3. Pool settings & quota resets
    let (st, pool) = read_json(call_b2(
        &ctx,
        Method::PUT,
        "/api/pool/settings",
        None,
        json!({ "provider": "openai", "strategy": "reset-first", "stickyLimit": 12 }),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(pool["strategy"], "reset-first");
    assert_eq!(pool["stickyLimit"], 12);

    let (st, resets) = read_json(call_b2(
        &ctx,
        Method::GET,
        "/api/quota-resets",
        Some("limit=1"),
        Value::Null,
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(resets["enabled"], true);
    assert_eq!(resets["events"].as_array().unwrap().len(), 1);

    // 4. Verify config.json permissions on Unix are 0600 and JSON shape matches TS OcxApiKeyEntry
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(home.join("config.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "config.json must stay 0600");
    }
    let persisted: Value =
        serde_json::from_slice(&fs::read(home.join("config.json")).unwrap()).unwrap();
    let stored_key = &persisted["apiKeys"][0];
    assert_eq!(stored_key["id"], key_id);
    assert_eq!(stored_key["name"], "ci-runner-v2");
    assert_eq!(stored_key["key"], rot_secret);
    assert!(stored_key["createdAt"].as_str().unwrap().ends_with('Z'));

    let _ = fs::remove_dir_all(&home);
}
