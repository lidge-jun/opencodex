//! P13-41 (Part 3): Pool Config, Key Providers & Quota Reset History.
//!
//! Covers `GET/PUT /api/pool/settings`, `GET /api/key-providers`, and `GET /api/quota-resets`.

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, map_store_error, parse_json_object, query_param,
};

const QUOTA_RESETS_DEFAULT_LIMIT: usize = 20;
const QUOTA_RESETS_MAX_LIMIT: usize = 100;

pub fn handle_pool_and_reset_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/pool/settings") => Some(handle_get_pool_settings(ctx, req)),
        (&Method::PUT, "/api/pool/settings") => Some(handle_put_pool_settings(ctx, req)),
        (&Method::GET, "/api/key-providers") => Some(handle_get_key_providers()),
        (&Method::GET, "/api/quota-resets") => Some(handle_get_quota_resets(ctx, req)),
        _ => None,
    }
}

fn pool_kind_for(provider: &str, cfg: &Map<String, Value>) -> Option<&'static str> {
    if provider == "codex" || provider == "openai" {
        return Some("codex");
    }
    if provider == "anthropic" || provider.starts_with("anthropic-") {
        return Some("anthropic");
    }
    let prov = cfg
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(provider))
        .and_then(Value::as_object)?;
    if prov.get("oauthAccountFailover").is_some()
        || prov.get("adapter").and_then(Value::as_str) == Some("kiro")
    {
        return Some("generic");
    }
    Some("api-key")
}

fn pool_settings_dto(cfg: &Map<String, Value>, provider: &str, kind: &str) -> Value {
    match kind {
        "codex" => json!({
            "provider": provider,
            "kind": "codex",
            "strategy": cfg.get("accountPoolStrategy").and_then(Value::as_str).unwrap_or("quota"),
            "stickyLimit": cfg.get("accountPoolStickyLimit").and_then(Value::as_i64).unwrap_or(5),
            "autoSwitchThreshold": cfg.get("autoSwitchThreshold").and_then(Value::as_i64).unwrap_or(80),
            "upstreamFailoverThreshold": cfg.get("upstreamFailoverThreshold").and_then(Value::as_i64).unwrap_or(3),
        }),
        "api-key" => {
            let prov = cfg
                .get("providers")
                .and_then(Value::as_object)
                .and_then(|m| m.get(provider))
                .and_then(Value::as_object);
            json!({
                "provider": provider,
                "kind": "api-key",
                "strategy": prov.and_then(|p| p.get("apiKeyPoolStrategy")).cloned().unwrap_or(Value::Null),
                "cacheAffinity": prov.and_then(|p| p.get("cacheAffinity")).and_then(Value::as_str).unwrap_or("auto"),
            })
        }
        "anthropic" => {
            let pool = cfg.get("anthropicAccountPool").and_then(Value::as_object);
            json!({
                "provider": provider,
                "kind": "anthropic",
                "enabled": pool.and_then(|p| p.get("enabled")).and_then(Value::as_bool).unwrap_or(true),
                "strategy": pool.and_then(|p| p.get("strategy")).and_then(Value::as_str).unwrap_or("quota"),
                "stickyLimit": pool.and_then(|p| p.get("stickyLimit")).and_then(Value::as_i64).unwrap_or(5),
                "autoSwitchThreshold": pool.and_then(|p| p.get("autoSwitchThreshold")).and_then(Value::as_i64).unwrap_or(80),
                "quotaWindow": pool.and_then(|p| p.get("quotaWindow")).and_then(Value::as_str).unwrap_or("max-utilization"),
                "nativeMessages": pool.and_then(|p| p.get("nativeMessages")).and_then(Value::as_bool).unwrap_or(false),
            })
        }
        _ => {
            let fail = cfg
                .get("providers")
                .and_then(Value::as_object)
                .and_then(|m| m.get(provider))
                .and_then(|p| p.get("oauthAccountFailover"))
                .and_then(Value::as_object);
            json!({
                "provider": provider,
                "kind": "generic",
                "enabled": fail.and_then(|f| f.get("enabled")).and_then(Value::as_bool).unwrap_or(true),
                "strategy": fail.and_then(|f| f.get("strategy")).cloned().unwrap_or(Value::Null),
                "stickyLimit": fail.and_then(|f| f.get("stickyLimit")).cloned().unwrap_or(Value::Null),
                "autoSwitchThreshold": fail.and_then(|f| f.get("autoSwitchThreshold")).cloned().unwrap_or(Value::Null),
            })
        }
    }
}

fn handle_get_pool_settings(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let provider = query_param(req.query, "provider")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(kind) = (!provider.is_empty())
        .then(|| pool_kind_for(&provider, &cfg))
        .flatten()
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "pool settings are only available for the codex, anthropic, generic OAuth and api-key pools" }),
        );
    };
    json_response(StatusCode::OK, &pool_settings_dto(&cfg, &provider, kind))
}

fn handle_put_pool_settings(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "body must be an object" }),
            );
        }
        Err(_) => {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "Invalid JSON" }));
        }
    };
    let provider = body
        .get("provider")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match ctx.store.mutate_config(|cfg| {
        let Some(kind) = (!provider.is_empty())
            .then(|| pool_kind_for(&provider, cfg))
            .flatten()
        else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "pool settings are only available for the codex, anthropic, generic OAuth and api-key pools" }),
            ));
        };
        if let Some(failover) = body.get("upstreamFailoverThreshold")
            && (kind != "codex" || !failover.as_i64().is_some_and(|v| (0..=20).contains(&v)))
        {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "upstreamFailoverThreshold requires Codex and an integer 0-20" }),
            ));
        }
        if let Some(aff) = body.get("cacheAffinity") {
            if kind != "api-key" {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "cacheAffinity is only part of the api-key pool contract" }),
                ));
            }
            if !matches!(aff.as_str(), Some("auto" | "session" | "turn" | "off")) {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "cacheAffinity must be one of: auto, session, turn, off" }),
                ));
            }
        }
        match kind {
            "codex" => {
                if let Some(s) = body.get("strategy").and_then(Value::as_str) {
                    if !matches!(
                        s,
                        "quota"
                            | "round-robin"
                            | "fill-first"
                            | "reset-first"
                            | "reset-near-weighted"
                            | "preserve-long-quota"
                    ) {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "strategy must be one of: quota, round-robin, fill-first, reset-first, reset-near-weighted, preserve-long-quota" }),
                        ));
                    }
                    cfg.insert("accountPoolStrategy".to_owned(), Value::String(s.to_owned()));
                }
                if let Some(v) = body.get("upstreamFailoverThreshold").and_then(Value::as_i64) {
                    cfg.insert("upstreamFailoverThreshold".to_owned(), json!(v));
                }
                if let Some(v) = body.get("stickyLimit") {
                    let Some(n) = v.as_i64().filter(|x| (1..=100).contains(x)) else {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "stickyLimit must be an integer 1-100" }),
                        ));
                    };
                    cfg.insert("accountPoolStickyLimit".to_owned(), json!(n));
                }
                if let Some(v) = body.get("autoSwitchThreshold") {
                    let Some(n) = v.as_i64().filter(|x| (0..=100).contains(x)) else {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "autoSwitchThreshold must be an integer 0-100" }),
                        ));
                    };
                    cfg.insert("autoSwitchThreshold".to_owned(), json!(n));
                }
            }
            "api-key" => {
                let prov = cfg
                    .get_mut("providers")
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.get_mut(&provider))
                    .and_then(Value::as_object_mut)
                    .expect("provider exists");
                if let Some(s) = body.get("strategy") {
                    if s.is_null() {
                        prov.remove("apiKeyPoolStrategy");
                    } else if matches!(s.as_str(), Some("round-robin" | "fill-first" | "quota")) {
                        prov.insert("apiKeyPoolStrategy".to_owned(), s.clone());
                    } else {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "strategy must be one of: round-robin, fill-first, quota, or null" }),
                        ));
                    }
                }
                if let Some(aff) = body.get("cacheAffinity") {
                    prov.insert("cacheAffinity".to_owned(), aff.clone());
                }
            }
            "anthropic" => {
                if let Some(en) = body.get("enabled")
                    && !en.is_boolean()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "enabled must be a boolean" }),
                    ));
                }
                if let Some(nm) = body.get("nativeMessages")
                    && !nm.is_boolean()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "nativeMessages must be a boolean" }),
                    ));
                }
                if let Some(s) = body.get("strategy")
                    && !matches!(
                        s.as_str(),
                        Some("quota" | "round-robin" | "fill-first" | "reset-near-weighted")
                    )
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "strategy must be one of: quota, round-robin, fill-first, reset-near-weighted" }),
                    ));
                }
                if let Some(v) = body.get("stickyLimit")
                    && !v.as_i64().is_some_and(|x| (1..=100).contains(&x))
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "stickyLimit must be an integer 1-100" }),
                    ));
                }
                if let Some(v) = body.get("autoSwitchThreshold")
                    && !v.as_i64().is_some_and(|x| (0..=100).contains(&x))
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "autoSwitchThreshold must be an integer 0-100" }),
                    ));
                }
                if let Some(qw) = body.get("quotaWindow")
                    && !matches!(qw.as_str(), Some("five-hour" | "weekly" | "max-utilization"))
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "quotaWindow must be one of: five-hour, weekly, max-utilization" }),
                    ));
                }
                let pool = cfg
                    .entry("anthropicAccountPool")
                    .or_insert_with(|| Value::Object(Map::new()));
                if !pool.is_object() {
                    *pool = Value::Object(Map::new());
                }
                let map = pool.as_object_mut().expect("object");
                for key in [
                    "enabled",
                    "strategy",
                    "stickyLimit",
                    "autoSwitchThreshold",
                    "quotaWindow",
                    "nativeMessages",
                ] {
                    if let Some(val) = body.get(key) {
                        map.insert(key.to_owned(), val.clone());
                    }
                }
            }
            _ => {
                if let Some(en) = body.get("enabled")
                    && !en.is_boolean()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "enabled must be a boolean" }),
                    ));
                }
                if let Some(s) = body.get("strategy")
                    && !s.is_null()
                {
                    let valid_strategy = matches!(
                        s.as_str(),
                        Some("quota" | "round-robin" | "fill-first" | "reset-first" | "sticky-cache")
                    ) || (provider == "kiro" && s.as_str() == Some("least-loaded"));
                    if !valid_strategy {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "invalid generic OAuth pool strategy" }),
                        ));
                    }
                }
                if let Some(v) = body.get("stickyLimit")
                    && !v.is_null()
                    && !v.as_i64().is_some_and(|x| (1..=100).contains(&x))
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "stickyLimit must be an integer 1-100" }),
                    ));
                }
                if let Some(v) = body.get("autoSwitchThreshold")
                    && !v.is_null()
                    && !v.as_i64().is_some_and(|x| (0..=100).contains(&x))
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "autoSwitchThreshold must be an integer 0-100" }),
                    ));
                }
                if let Some(cap) = body.get("maxConcurrentPerAccount") {
                    if provider != "kiro" {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "maxConcurrentPerAccount is only supported for Kiro OAuth" }),
                        ));
                    }
                    if !cap.is_null() && !cap.as_i64().is_some_and(|x| (1..=100).contains(&x)) {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "maxConcurrentPerAccount must be an integer 1-100 or null" }),
                        ));
                    }
                }
                let prov = cfg
                    .get_mut("providers")
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.get_mut(&provider))
                    .and_then(Value::as_object_mut)
                    .expect("provider exists");
                let fail = prov
                    .entry("oauthAccountFailover")
                    .or_insert_with(|| Value::Object(Map::new()));
                if !fail.is_object() {
                    *fail = Value::Object(Map::new());
                }
                let map = fail.as_object_mut().expect("object");
                for key in [
                    "enabled",
                    "strategy",
                    "stickyLimit",
                    "autoSwitchThreshold",
                    "maxConcurrentPerAccount",
                ] {
                    if let Some(val) = body.get(key) {
                        if val.is_null() {
                            map.remove(key);
                        } else {
                            map.insert(key.to_owned(), val.clone());
                        }
                    }
                }
                if map.is_empty() {
                    prov.remove("oauthAccountFailover");
                }
            }
        }
        Ok(json_response(
            StatusCode::OK,
            &pool_settings_dto(cfg, &provider, kind),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_get_key_providers() -> Response<RespBody> {
    json_response(
        StatusCode::OK,
        &json!({
            "providers": [
                { "id": "openai", "label": "OpenAI" },
                { "id": "anthropic", "label": "Anthropic" },
                { "id": "gemini", "label": "Gemini" },
                { "id": "xai", "label": "xAI" },
                { "id": "deepseek", "label": "DeepSeek" },
                { "id": "openrouter", "label": "OpenRouter" },
            ]
        }),
    )
}

fn handle_get_quota_resets(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let raw_limit = query_param(req.query, "limit");
    let limit = match raw_limit {
        None => QUOTA_RESETS_DEFAULT_LIMIT,
        Some(ref s) if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) => s
            .parse::<usize>()
            .unwrap_or(QUOTA_RESETS_MAX_LIMIT)
            .min(QUOTA_RESETS_MAX_LIMIT),
        Some(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": { "code": "invalid_limit", "message": "limit must be a non-negative integer" } }),
            );
        }
    };
    let path = ctx.store.quota_resets_path();
    let data = ctx.store.read_sidecar_json(&path).unwrap_or_default();
    let enabled = data
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let events: Vec<Value> = data
        .get("events")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().take(limit).cloned().collect())
        .unwrap_or_default();
    json_response(
        StatusCode::OK,
        &json!({ "enabled": enabled, "events": events }),
    )
}
