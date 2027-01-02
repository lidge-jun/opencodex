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

const NON_KEY_POOL_ADAPTERS: &[&str] = &[
    "agy-acp",
    "codex-app-server",
    "cursor-acp",
    "grok-acp",
    "vibe-acp",
    "claude-cli",
    "step-cli",
    "mimo-free",
];

const NON_KEY_POOL_PROVIDER_IDS: &[&str] = &[
    "openai",
    "antigravity-acp",
    "agy-acp",
    "codex-app-server",
    "cursor-acp",
    "grok-acp",
    "mistral-vibe-acp",
    "vibe-acp",
    "claude-cli",
    "step-cli",
    "mimo-free",
    "ollama",
    "vllm",
    "lm-studio",
    "omlx",
    "rapid-mlx",
];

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

fn is_loopback_base_url(base_url: Option<&str>) -> bool {
    let Some(raw) = base_url else {
        return false;
    };
    let rest = raw.split_once("://").map_or(raw, |(_, after)| after);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if let Some(inner) = host_port.strip_prefix('[') {
        inner.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    }
    .to_ascii_lowercase();
    if matches!(host.as_str(), "localhost" | "::1" | "0.0.0.0" | "::")
        || host.ends_with(".localhost")
    {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts[0] == "127" && parts.iter().all(|p| p.parse::<u8>().is_ok())
}

fn enabled_api_key_count(prov: &Map<String, Value>) -> usize {
    if let Some(pool) = prov.get("apiKeyPool").and_then(Value::as_array)
        && !pool.is_empty()
    {
        return pool
            .iter()
            .filter(|entry| entry.get("disabled").and_then(Value::as_bool) != Some(true))
            .count();
    }
    usize::from(
        prov.get("apiKey")
            .and_then(Value::as_str)
            .is_some_and(|k| !k.is_empty()),
    )
}

fn is_builtin_anthropic2_row(prov: &Map<String, Value>) -> bool {
    if prov.get("disabled").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let auth_ok = prov.get("authMode").and_then(Value::as_str) == Some("oauth");
    let adapter_ok = prov
        .get("adapter")
        .and_then(Value::as_str)
        .is_none_or(|a| a == "anthropic" || a == "anthropic-messages");
    auth_ok && adapter_ok
}

fn is_api_key_pool_provider(provider: &str, prov: &Map<String, Value>) -> bool {
    if prov.get("disabled").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    if NON_KEY_POOL_PROVIDER_IDS.contains(&provider) {
        return false;
    }
    if prov
        .get("adapter")
        .and_then(Value::as_str)
        .is_some_and(|a| NON_KEY_POOL_ADAPTERS.contains(&a))
    {
        return false;
    }
    if matches!(
        prov.get("authMode").and_then(Value::as_str),
        Some("local" | "oauth" | "forward")
    ) {
        return false;
    }
    if is_loopback_base_url(prov.get("baseUrl").and_then(Value::as_str)) {
        return false;
    }
    if prov.get("keyOptional").and_then(Value::as_bool) == Some(true)
        && enabled_api_key_count(prov) == 0
    {
        return false;
    }
    true
}

fn pool_kind_for(provider: &str, cfg: &Map<String, Value>) -> Option<&'static str> {
    if provider == "openai" {
        return Some("codex");
    }
    let prov = cfg
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(provider))
        .and_then(Value::as_object);
    if provider == "anthropic" {
        return Some("anthropic");
    }
    if provider == "anthropic2" {
        return prov
            .filter(|p| is_builtin_anthropic2_row(p))
            .map(|_| "anthropic");
    }
    let prov = prov?;
    if prov.get("authMode").and_then(Value::as_str) == Some("oauth")
        || prov.get("oauthAccountFailover").is_some()
        || prov.get("adapter").and_then(Value::as_str) == Some("kiro")
    {
        return Some("generic");
    }
    is_api_key_pool_provider(provider, prov).then_some("api-key")
}

fn is_pool_kernel_active(cfg: &Map<String, Value>) -> bool {
    cfg.get("pool")
        .and_then(Value::as_object)
        .and_then(|p| p.get("kernel"))
        .and_then(Value::as_bool)
        != Some(false)
}

fn parse_sticky_limit(val: Option<&Value>) -> Option<i64> {
    val.and_then(Value::as_i64)
        .filter(|n| (1..=100).contains(n))
}

fn parse_threshold(val: Option<&Value>) -> Option<i64> {
    val.and_then(Value::as_i64)
        .filter(|n| (0..=100).contains(n))
}

fn parse_str_enum<'a>(val: Option<&Value>, allowed: &[&'a str]) -> Option<&'a str> {
    let raw = val?.as_str()?;
    allowed.iter().copied().find(|&a| a == raw)
}

fn parse_codex_strategy(val: Option<&Value>) -> Option<&'static str> {
    parse_str_enum(
        val,
        &[
            "quota",
            "round-robin",
            "fill-first",
            "reset-near-weighted",
            "reset-first",
            "preserve-long-quota",
        ],
    )
}

fn parse_anthropic_strategy(val: Option<&Value>) -> Option<&'static str> {
    parse_str_enum(
        val,
        &["quota", "round-robin", "fill-first", "reset-near-weighted"],
    )
}

fn parse_generic_strategy(val: Option<&Value>, provider: &str) -> Option<&'static str> {
    if provider == "kiro" && val.and_then(Value::as_str) == Some("least-loaded") {
        return Some("least-loaded");
    }
    parse_str_enum(
        val,
        &[
            "quota",
            "round-robin",
            "fill-first",
            "reset-first",
            "sticky-cache",
        ],
    )
}

fn parse_api_key_strategy(val: Option<&Value>) -> Option<&'static str> {
    parse_str_enum(val, &["round-robin", "fill-first", "quota"])
}

fn parse_cache_affinity(val: Option<&Value>) -> Option<&'static str> {
    parse_str_enum(val, &["auto", "session", "turn", "off"])
}

fn pool_settings_dto(cfg: &Map<String, Value>, provider: &str, kind: &str) -> Value {
    let supported: Vec<&str> = match kind {
        "codex" => vec!["strategy", "stickyLimit", "autoSwitchThreshold"],
        "anthropic" => vec![
            "enabled",
            "strategy",
            "stickyLimit",
            "autoSwitchThreshold",
            "quotaWindow",
            "routes",
            "nativeMessages",
        ],
        "api-key" => vec!["strategy", "cacheAffinity"],
        _ => {
            let mut s = vec!["enabled", "strategy", "stickyLimit", "autoSwitchThreshold"];
            if provider == "kiro" {
                s.push("maxConcurrentPerAccount");
            }
            s
        }
    };
    let mut dto = json!({
        "provider": provider,
        "kind": kind,
        "supported": supported,
        "enabled": Value::Null,
        "enabledEffective": false,
        "strategy": Value::Null,
        "stickyLimit": Value::Null,
        "autoSwitchThreshold": Value::Null,
        "upstreamFailoverThreshold": Value::Null,
        "quotaWindow": Value::Null,
        "maxConcurrentPerAccount": Value::Null,
        "routes": Value::Null,
        "nativeMessages": Value::Null,
        "cacheAffinity": Value::Null,
        "circuitState": "closed",
        "accountCircuitStates": {},
        "inert": false,
    });
    match kind {
        "codex" => {
            dto["enabledEffective"] = json!(true);
            dto["strategy"] =
                json!(parse_codex_strategy(cfg.get("accountPoolStrategy")).unwrap_or("quota"));
            dto["stickyLimit"] =
                json!(parse_sticky_limit(cfg.get("accountPoolStickyLimit")).unwrap_or(1));
            dto["autoSwitchThreshold"] =
                json!(parse_threshold(cfg.get("autoSwitchThreshold")).unwrap_or(80));
            dto["upstreamFailoverThreshold"] = json!(
                cfg.get("upstreamFailoverThreshold")
                    .and_then(Value::as_i64)
                    .filter(|v| (0..=20).contains(v))
                    .unwrap_or(3)
            );
        }
        "api-key" => {
            let prov = cfg
                .get("providers")
                .and_then(Value::as_object)
                .and_then(|m| m.get(provider))
                .and_then(Value::as_object);
            dto["enabledEffective"] = json!(prov.map_or(0, enabled_api_key_count) >= 2);
            dto["strategy"] = json!(parse_api_key_strategy(
                prov.and_then(|p| p.get("apiKeyPoolStrategy"))
            ));
            dto["cacheAffinity"] = json!(
                parse_cache_affinity(prov.and_then(|p| p.get("cacheAffinity"))).unwrap_or("auto")
            );
        }
        "anthropic" => {
            let pool = cfg.get("anthropicAccountPool").and_then(Value::as_object);
            let enabled = pool.and_then(|p| p.get("enabled")).and_then(Value::as_bool);
            dto["enabled"] = json!(enabled);
            dto["enabledEffective"] = json!(enabled == Some(true));
            dto["strategy"] = json!(
                parse_anthropic_strategy(pool.and_then(|p| p.get("strategy"))).unwrap_or("quota")
            );
            dto["stickyLimit"] =
                json!(parse_sticky_limit(pool.and_then(|p| p.get("stickyLimit"))).unwrap_or(1));
            dto["autoSwitchThreshold"] = json!(
                parse_threshold(pool.and_then(|p| p.get("autoSwitchThreshold"))).unwrap_or(80)
            );
            dto["quotaWindow"] = json!(
                parse_str_enum(
                    pool.and_then(|p| p.get("quotaWindow")),
                    &["five-hour", "weekly", "max-utilization"]
                )
                .unwrap_or("five-hour")
            );
            dto["routes"] = pool
                .and_then(|p| p.get("routes"))
                .filter(|v| v.is_array())
                .cloned()
                .unwrap_or_else(|| json!([]));
            dto["nativeMessages"] = json!(
                pool.and_then(|p| p.get("nativeMessages"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
            );
        }
        _ => {
            let fail = cfg
                .get("providers")
                .and_then(Value::as_object)
                .and_then(|m| m.get(provider))
                .and_then(|p| p.get("oauthAccountFailover"))
                .and_then(Value::as_object);
            let stored = fail.and_then(|f| f.get("enabled")).and_then(Value::as_bool);
            let global_enabled = cfg
                .get("oauthAccountFailover")
                .and_then(Value::as_object)
                .and_then(|f| f.get("enabled"))
                .and_then(Value::as_bool)
                == Some(true);
            dto["enabled"] = json!(stored);
            dto["enabledEffective"] = json!(stored.unwrap_or(global_enabled));
            dto["strategy"] = json!(parse_generic_strategy(
                fail.and_then(|f| f.get("strategy")),
                provider
            ));
            dto["stickyLimit"] = json!(parse_sticky_limit(fail.and_then(|f| f.get("stickyLimit"))));
            dto["autoSwitchThreshold"] = json!(parse_threshold(
                fail.and_then(|f| f.get("autoSwitchThreshold"))
            ));
            if provider == "kiro" {
                dto["maxConcurrentPerAccount"] = json!(parse_sticky_limit(
                    fail.and_then(|f| f.get("maxConcurrentPerAccount"))
                ));
            }
            dto["inert"] = json!(!is_pool_kernel_active(cfg));
        }
    }
    dto
}

fn handle_get_pool_settings(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let provider = query_param(req.query, "provider")
        .unwrap_or_default()
        .trim()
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

fn validate_cross_kind_fields(
    body: &Map<String, Value>,
    provider: &str,
    kind: &str,
) -> Result<(), Response<RespBody>> {
    if let Some(failover) = body.get("upstreamFailoverThreshold")
        && (kind != "codex" || !failover.as_i64().is_some_and(|v| (0..=20).contains(&v)))
    {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "upstreamFailoverThreshold requires Codex and an integer 0-20" }),
        ));
    }
    if let Some(nm) = body.get("nativeMessages") {
        if kind != "anthropic" {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "nativeMessages is only part of the anthropic pool contract" }),
            ));
        }
        if !nm.is_boolean() {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "nativeMessages must be a boolean" }),
            ));
        }
    }
    if let Some(aff) = body.get("cacheAffinity") {
        if kind != "api-key" {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "cacheAffinity is only part of the api-key pool contract" }),
            ));
        }
        if parse_cache_affinity(Some(aff)).is_none() {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "cacheAffinity must be one of: auto, session, turn, off" }),
            ));
        }
    }
    if body.contains_key("routes") && kind != "anthropic" {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "routes are only part of the anthropic pool contract" }),
        ));
    }
    if body.contains_key("quotaWindow") && kind != "anthropic" {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "quotaWindow is only part of the anthropic pool contract" }),
        ));
    }
    if let Some(en) = body.get("enabled") {
        if matches!(kind, "codex" | "api-key") {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("enabled is not part of the {kind} pool contract") }),
            ));
        }
        if !en.is_boolean() {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "enabled must be a boolean" }),
            ));
        }
    }
    if let Some(cap) = body.get("maxConcurrentPerAccount") {
        if provider != "kiro" || kind != "generic" {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "maxConcurrentPerAccount is only supported for Kiro OAuth" }),
            ));
        }
        if !cap.is_null() && parse_sticky_limit(Some(cap)).is_none() {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "maxConcurrentPerAccount must be an integer 1-100 or null" }),
            ));
        }
    }
    if kind == "api-key" && body.contains_key("stickyLimit") {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "stickyLimit is not part of the api-key pool contract" }),
        ));
    }
    if kind == "api-key" && body.contains_key("autoSwitchThreshold") {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "autoSwitchThreshold is not part of the api-key pool contract" }),
        ));
    }
    Ok(())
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
        validate_cross_kind_fields(&body, &provider, kind)?;
        match kind {
            "codex" => {
                if let Some(s) = body.get("strategy") {
                    let Some(parsed) = parse_codex_strategy(Some(s)) else {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "strategy must be one of: quota, round-robin, fill-first, reset-first, reset-near-weighted, preserve-long-quota" }),
                        ));
                    };
                    cfg.insert("accountPoolStrategy".to_owned(), Value::String(parsed.to_owned()));
                }
                if let Some(v) = body.get("upstreamFailoverThreshold").and_then(Value::as_i64) {
                    cfg.insert("upstreamFailoverThreshold".to_owned(), json!(v));
                }
                if let Some(v) = body.get("stickyLimit") {
                    let Some(n) = parse_sticky_limit(Some(v)) else {
                        return Err(json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "stickyLimit must be an integer 1-100" }),
                        ));
                    };
                    cfg.insert("accountPoolStickyLimit".to_owned(), json!(n));
                }
                if let Some(v) = body.get("autoSwitchThreshold") {
                    let Some(n) = parse_threshold(Some(v)) else {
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
                    } else if let Some(parsed) = parse_api_key_strategy(Some(s)) {
                        prov.insert("apiKeyPoolStrategy".to_owned(), Value::String(parsed.to_owned()));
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
                if let Some(s) = body.get("strategy")
                    && parse_anthropic_strategy(Some(s)).is_none()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "strategy must be one of: quota, round-robin, fill-first, reset-near-weighted" }),
                    ));
                }
                if let Some(v) = body.get("stickyLimit")
                    && parse_sticky_limit(Some(v)).is_none()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "stickyLimit must be an integer 1-100" }),
                    ));
                }
                if let Some(v) = body.get("autoSwitchThreshold")
                    && parse_threshold(Some(v)).is_none()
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
                if let Some(routes) = body.get("routes") {
                    if routes.is_null() {
                        map.remove("routes");
                    } else if routes.is_array() {
                        map.insert("routes".to_owned(), routes.clone());
                    }
                }
            }
            _ => {
                if let Some(s) = body.get("strategy")
                    && !s.is_null()
                    && parse_generic_strategy(Some(s), &provider).is_none()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "invalid generic OAuth pool strategy" }),
                    ));
                }
                if let Some(v) = body.get("stickyLimit")
                    && !v.is_null()
                    && parse_sticky_limit(Some(v)).is_none()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "stickyLimit must be an integer 1-100" }),
                    ));
                }
                if let Some(v) = body.get("autoSwitchThreshold")
                    && !v.is_null()
                    && parse_threshold(Some(v)).is_none()
                {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "autoSwitchThreshold must be an integer 0-100" }),
                    ));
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
