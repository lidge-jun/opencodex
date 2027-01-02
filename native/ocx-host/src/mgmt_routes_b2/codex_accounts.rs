//! P13-27: Codex Account Settings (9 settings routes).
//!
//! Hard boundary: NEVER reads, writes, or modifies `codex-accounts.json` or
//! `$CODEX_HOME/auth.json` token bytes. The 34 Phase-15 token/account routes
//! (and `PUT /api/codex-auth/accounts/pause-exhausted`) stay unported (`501`).

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{RespBody, json_response, unported_route_response};
use crate::mgmt_routes_b2::config_store::read_codex_feature_flag;
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, map_store_error, parse_json_object, query_param,
    sibling_refused_response,
};

pub const MAIN_CODEX_ACCOUNT_ID: &str = "__main__";
pub const DEFAULT_ACCOUNT_PRIORITY: i64 = 50;
pub const MIN_ACCOUNT_PRIORITY: i64 = 0;
pub const MAX_ACCOUNT_PRIORITY: i64 = 100;
pub const DEFAULT_MODE_REQUEST_USER_INPUT_KEY: &str = "default_mode_request_user_input";

pub fn is_valid_codex_account_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 || id == MAIN_CODEX_ACCOUNT_ID {
        return false;
    }
    let lower = id.to_ascii_lowercase();
    if matches!(lower.as_str(), "__proto__" | "prototype" | "constructor") {
        return false;
    }
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn is_codex_account_key(id: &str) -> bool {
    id == MAIN_CODEX_ACCOUNT_ID || is_valid_codex_account_id(id)
}

fn bad_req(msg: &str) -> Response<RespBody> {
    json_response(StatusCode::BAD_REQUEST, &json!({ "error": msg }))
}

fn not_found(msg: &str) -> Response<RespBody> {
    json_response(StatusCode::NOT_FOUND, &json!({ "error": msg }))
}

fn has_selectable_pool_account(cfg: &Map<String, Value>, id: &str) -> bool {
    cfg.get("codexAccounts")
        .and_then(Value::as_array)
        .is_some_and(|arr| {
            arr.iter().any(|entry| {
                let is_main = entry
                    .get("isMain")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let entry_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
                !is_main && is_valid_codex_account_id(entry_id) && entry_id == id
            })
        })
}

fn account_exists(cfg: &Map<String, Value>, id: &str) -> bool {
    id == MAIN_CODEX_ACCOUNT_ID || has_selectable_pool_account(cfg, id)
}

fn string_set_contains(cfg: &Map<String, Value>, key: &str, id: &str) -> bool {
    cfg.get(key)
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(id)))
}

fn set_string_membership(cfg: &mut Map<String, Value>, key: &str, id: &str, present: bool) {
    let mut items: Vec<String> = cfg
        .get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    items.retain(|existing| existing != id);
    if present {
        items.push(id.to_owned());
    }
    if items.is_empty() {
        cfg.remove(key);
    } else {
        cfg.insert(
            key.to_owned(),
            Value::Array(items.into_iter().map(Value::String).collect()),
        );
    }
}

fn effective_auto_switch_threshold(cfg: &Map<String, Value>, id: &str) -> i64 {
    if string_set_contains(cfg, "codexUseRemainingQuotaAccountIds", id) {
        return 0;
    }
    if let Some(v) = cfg
        .get("codexAccountAutoSwitchThresholds")
        .and_then(Value::as_object)
        .and_then(|m| m.get(id))
        .and_then(Value::as_i64)
        && (0..=100).contains(&v)
    {
        return v;
    }
    cfg.get("autoSwitchThreshold")
        .and_then(Value::as_i64)
        .filter(|v| (0..=100).contains(v))
        .unwrap_or(80)
}

fn effective_active_codex_account_id(cfg: &Map<String, Value>) -> Option<String> {
    let active = cfg
        .get("activeCodexAccountId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if !account_exists(cfg, active) || string_set_contains(cfg, "pausedCodexAccountIds", active) {
        return None;
    }
    Some(active.to_owned())
}

fn normalize_codex_pool_strategy(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or("") {
        "round-robin" => "round-robin",
        "fill-first" => "fill-first",
        "reset-first" => "reset-first",
        "reset-near-weighted" => "reset-near-weighted",
        "preserve-long-quota" => "preserve-long-quota",
        _ => "quota",
    }
}

fn main_account_hard_lock_status(cfg: &Map<String, Value>) -> Value {
    let enabled = cfg
        .get("codexMainAccountHardLockEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let short = cfg
        .get("codexMainAccountHardLockShortThreshold")
        .and_then(Value::as_i64)
        .filter(|v| (0..=100).contains(v))
        .unwrap_or(98);
    let long = cfg
        .get("codexMainAccountHardLockLongThreshold")
        .and_then(Value::as_i64)
        .filter(|v| (0..=100).contains(v))
        .unwrap_or(98);
    json!({
        "enabled": enabled,
        "state": "unknown",
        "thresholds": { "short": short, "long": long },
        "windows": [],
    })
}

pub fn handle_codex_account_settings(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/codex-auth/accounts/use-remaining") => {
            Some(handle_get_use_remaining(ctx, req))
        }
        (&Method::PUT, "/api/codex-auth/accounts/use-remaining") => {
            Some(handle_put_use_remaining(ctx, req))
        }
        (&Method::GET, "/api/codex-auth/active") => Some(handle_get_active(ctx)),
        (&Method::PUT, "/api/codex-auth/accounts/alias") => Some(handle_put_alias(ctx, req)),
        (&Method::PUT, "/api/codex-auth/accounts/pause") => Some(handle_put_pause(ctx, req)),
        (&Method::PUT, "/api/codex-auth/accounts/priority") => Some(handle_put_priority(ctx, req)),
        (&Method::PUT, "/api/codex-auth/auto-switch") => Some(handle_put_auto_switch(ctx, req)),
        (&Method::GET, "/api/codex-auth/features/default-mode-request-user-input") => {
            Some(handle_get_default_mode_feature(ctx))
        }
        (&Method::PUT, "/api/codex-auth/features/default-mode-request-user-input") => {
            Some(handle_put_default_mode_feature(ctx, req))
        }
        _ => None,
    }
}

fn use_remaining_response(cfg: &Map<String, Value>, id: &str) -> Response<RespBody> {
    let mut payload = json!({
        "ok": true,
        "id": id,
        "useRemainingQuota": string_set_contains(cfg, "codexUseRemainingQuotaAccountIds", id),
        "autoSwitchThreshold": effective_auto_switch_threshold(cfg, id),
    });
    if id == MAIN_CODEX_ACCOUNT_ID {
        payload["mainAccountHardLock"] = main_account_hard_lock_status(cfg);
    }
    json_response(StatusCode::OK, &payload)
}

fn handle_get_use_remaining(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let id = query_param(req.query, "id").unwrap_or_default();
    if !is_codex_account_key(&id) {
        return bad_req("Invalid account id format");
    }
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    if !account_exists(&cfg, &id) {
        return not_found("Account not found");
    }
    use_remaining_response(&cfg, &id)
}

fn handle_put_use_remaining(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return bad_req("body must be an object");
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    if !is_codex_account_key(&id) {
        return bad_req("Invalid account id format");
    }
    let Some(use_remaining) = body.get("useRemainingQuota").and_then(Value::as_bool) else {
        return bad_req("useRemainingQuota must be a boolean");
    };
    match ctx.store.mutate_config(|cfg| {
        if !account_exists(cfg, &id) {
            return Err(not_found("Account not found"));
        }
        set_string_membership(cfg, "codexUseRemainingQuotaAccountIds", &id, use_remaining);
        Ok(use_remaining_response(cfg, &id))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_get_active(ctx: &Batch2Context) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let pinned_id = cfg
        .get("activeCodexAccountPinned")
        .and_then(Value::as_str)
        .filter(|id| is_codex_account_key(id) && account_exists(&cfg, id))
        .map(str::to_owned);
    json_response(
        StatusCode::OK,
        &json!({
            "activeCodexAccountId": effective_active_codex_account_id(&cfg),
            "pinned": pinned_id.is_some(),
            "pinnedAccountId": pinned_id,
            "autoSwitchThreshold": cfg.get("autoSwitchThreshold").and_then(Value::as_i64).filter(|v| (0..=100).contains(v)).unwrap_or(80),
            "upstreamFailoverThreshold": cfg.get("upstreamFailoverThreshold").and_then(Value::as_i64).filter(|v| (0..=20).contains(v)).unwrap_or(3),
            "accountPoolStrategy": normalize_codex_pool_strategy(cfg.get("accountPoolStrategy").and_then(Value::as_str)),
            "accountPoolStickyLimit": cfg.get("accountPoolStickyLimit").and_then(Value::as_i64).filter(|v| (1..=100).contains(v)).unwrap_or(5),
        }),
    )
}

fn handle_put_alias(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return bad_req("Invalid JSON");
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if id == MAIN_CODEX_ACCOUNT_ID {
        return bad_req("Main Codex account alias is not configurable");
    }
    if !is_valid_codex_account_id(&id) {
        return bad_req("Invalid account id format");
    }
    let Some(raw_alias) = body.get("alias").and_then(Value::as_str) else {
        return bad_req("Alias must be a string of at most 80 printable characters");
    };
    let alias = raw_alias.trim();
    if alias.chars().count() > 80 || alias.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return bad_req("Alias must be a string of at most 80 printable characters");
    }
    let alias_owned = alias.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(obj) = cfg
            .get_mut("codexAccounts")
            .and_then(Value::as_array_mut)
            .and_then(|arr| {
                arr.iter_mut().find(|item| {
                    !item.get("isMain").and_then(Value::as_bool).unwrap_or(false)
                        && item.get("id").and_then(Value::as_str) == Some(id.as_str())
                })
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(not_found("Account not found"));
        };
        if alias_owned.is_empty() {
            obj.remove("alias");
        } else {
            obj.insert("alias".to_owned(), Value::String(alias_owned.clone()));
        }
        let alias_json = (!alias_owned.is_empty()).then_some(alias_owned.clone());
        Ok(json_response(
            StatusCode::OK,
            &json!({ "ok": true, "id": id, "alias": alias_json }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_pause(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return bad_req("Invalid JSON");
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if !is_codex_account_key(&id) {
        return bad_req("Invalid account id format");
    }
    let Some(paused) = body.get("paused").and_then(Value::as_bool) else {
        return bad_req("paused must be a boolean");
    };
    let if_healthy = match body.get("ifHealthy") {
        None => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return bad_req("ifHealthy must be a boolean"),
    };
    if if_healthy == Some(true) && paused {
        return bad_req("ifHealthy applies only to a resume (paused: false)");
    }
    if if_healthy == Some(true) {
        return unported_route_response("PUT", "/api/codex-auth/accounts/pause?ifHealthy=true");
    }
    match ctx.store.mutate_config(|cfg| {
        if !account_exists(cfg, &id) {
            return Err(not_found("Account not found"));
        }
        set_string_membership(cfg, "pausedCodexAccountIds", &id, paused);
        if !paused
            && let Some(map) = cfg
                .get_mut("codexAccountPauseState")
                .and_then(Value::as_object_mut)
        {
            map.remove(&id);
            if map.is_empty() {
                cfg.remove("codexAccountPauseState");
            }
        }
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "id": id,
                "paused": paused,
                "affectedAccountIds": [id],
                "activeCodexAccountId": effective_active_codex_account_id(cfg),
                "appliesImmediately": true,
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_priority(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => return bad_req("body must be an object"),
        Err(_) => return bad_req("Invalid JSON"),
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if !is_codex_account_key(&id) {
        return bad_req("Invalid account id format");
    }
    let priority = match body.get("priority") {
        Some(Value::Null) => DEFAULT_ACCOUNT_PRIORITY,
        Some(Value::Number(n)) => match n
            .as_i64()
            .filter(|p| (MIN_ACCOUNT_PRIORITY..=MAX_ACCOUNT_PRIORITY).contains(p))
        {
            Some(p) => p,
            None => return bad_req("priority must be null or an integer 0-100"),
        },
        _ => return bad_req("priority must be null or an integer 0-100"),
    };
    match ctx.store.mutate_config(|cfg| {
        if !account_exists(cfg, &id) {
            return Err(not_found("Account not found"));
        }
        let priorities = cfg
            .entry("codexAccountPriorities")
            .or_insert_with(|| Value::Object(Map::new()));
        if !priorities.is_object() {
            *priorities = Value::Object(Map::new());
        }
        if let Some(map) = priorities.as_object_mut() {
            if priority == DEFAULT_ACCOUNT_PRIORITY {
                map.remove(&id);
            } else {
                map.insert(id.clone(), json!(priority));
            }
            if map.is_empty() {
                cfg.remove("codexAccountPriorities");
            }
        }
        cfg.remove("activeCodexAccountPinned");
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "id": id,
                "priority": priority,
                "activeCodexAccountId": effective_active_codex_account_id(cfg),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_auto_switch(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => return bad_req("body must be an object"),
        Err(_) => return bad_req("Invalid JSON"),
    };
    if body.contains_key("id") {
        let Some(id) = body
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_codex_account_key(s))
        else {
            return bad_req("id must be a Codex account id");
        };
        let threshold_override = match body.get("threshold") {
            Some(Value::Null) => None,
            Some(Value::Number(n)) => match n.as_i64().filter(|x| (0..=100).contains(x)) {
                Some(v) => Some(v),
                None => return bad_req("threshold must be null or an integer 0-100"),
            },
            _ => return bad_req("threshold must be null or an integer 0-100"),
        };
        let id_owned = id.to_owned();
        return match ctx.store.mutate_config(|cfg| {
            if !account_exists(cfg, &id_owned) {
                return Err(not_found("Codex account not found"));
            }
            match threshold_override {
                Some(v) => {
                    let map = cfg
                        .entry("codexAccountAutoSwitchThresholds")
                        .or_insert_with(|| Value::Object(Map::new()));
                    if !map.is_object() {
                        *map = Value::Object(Map::new());
                    }
                    if let Some(obj) = map.as_object_mut() {
                        obj.insert(id_owned.clone(), json!(v));
                    }
                }
                None => {
                    if let Some(obj) = cfg
                        .get_mut("codexAccountAutoSwitchThresholds")
                        .and_then(Value::as_object_mut)
                    {
                        obj.remove(&id_owned);
                        if obj.is_empty() {
                            cfg.remove("codexAccountAutoSwitchThresholds");
                        }
                    }
                }
            }
            Ok(json_response(
                StatusCode::OK,
                &json!({
                    "ok": true,
                    "id": id_owned,
                    "autoSwitchThresholdOverride": threshold_override,
                    "autoSwitchThreshold": effective_auto_switch_threshold(cfg, &id_owned),
                }),
            ))
        }) {
            Ok(Ok(resp)) | Ok(Err(resp)) => resp,
            Err(err) => map_store_error(&err),
        };
    }

    let Some(threshold) = body
        .get("threshold")
        .and_then(Value::as_i64)
        .filter(|v| (0..=100).contains(v))
    else {
        return bad_req("Threshold must be an integer 0-100");
    };
    match ctx.store.mutate_config(|cfg| {
        cfg.insert("autoSwitchThreshold".to_owned(), json!(threshold));
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &json!({ "ok": true })))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_get_default_mode_feature(ctx: &Batch2Context) -> Response<RespBody> {
    let enabled = ctx
        .codex_home
        .as_deref()
        .and_then(|home| read_codex_feature_flag(home, DEFAULT_MODE_REQUEST_USER_INPUT_KEY).ok())
        .unwrap_or(false);
    json_response(StatusCode::OK, &json!({ "enabled": enabled }))
}

fn handle_put_default_mode_feature(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    if ctx.is_sibling {
        return sibling_refused_response();
    }
    let Ok(body) = parse_json_object(req.body) else {
        return bad_req("invalid JSON body");
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return bad_req("body.enabled must be a boolean");
    };
    if ctx.is_client_writes_disabled() {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": "Client config writes are disabled by feature safety kill switch.",
                "code": "client_writers_disabled",
                "retryable": false,
            }),
        );
    }
    let Some(toggle_fn) = &ctx.codex_feature_toggle else {
        return json_response(
            StatusCode::BAD_GATEWAY,
            &json!({ "error": "default_mode_request_user_input toggle failed: codex feature worker unavailable" }),
        );
    };
    let before = ctx
        .codex_home
        .as_deref()
        .and_then(|h| read_codex_feature_flag(h, DEFAULT_MODE_REQUEST_USER_INPUT_KEY).ok())
        .unwrap_or(false);
    match toggle_fn(DEFAULT_MODE_REQUEST_USER_INPUT_KEY, enabled) {
        Ok(after) if after == enabled => {
            let changed = after != before;
            let warnings: Vec<&str> = if changed {
                vec![
                    "Applies to new sessions; restart the Codex app or wait out its picker cache to see the change.",
                ]
            } else {
                Vec::new()
            };
            json_response(
                StatusCode::OK,
                &json!({ "ok": true, "enabled": after, "changed": changed, "warnings": warnings }),
            )
        }
        Ok(_) => json_response(
            StatusCode::BAD_GATEWAY,
            &json!({
                "error": format!(
                    "default_mode_request_user_input toggle failed: postcondition failed - the installed Codex build may not know the {DEFAULT_MODE_REQUEST_USER_INPUT_KEY} flag yet"
                )
            }),
        ),
        Err(reason) => json_response(
            StatusCode::BAD_GATEWAY,
            &json!({ "error": format!("default_mode_request_user_input toggle failed: {reason}") }),
        ),
    }
}
