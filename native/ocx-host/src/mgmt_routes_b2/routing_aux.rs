//! P13-40 (Part 3): Fallbacks, Advisor, Effort Caps, Injection & Subagent Settings.
//!
//! Covers `GET/PUT /api/fallback`, `GET/PUT /api/advisor/settings`,
//! `GET/PUT /api/effort-caps`, `GET/PUT /api/injection-model`,
//! `PUT /api/subagent-model-fallback`, and `PUT /api/subagent-models`.

use std::collections::HashSet;

use hyper::header::{CACHE_CONTROL, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, catalog_refresh_disposition, map_store_error, parse_json_object,
};

const VALID_EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MAX_SUBAGENT_MODELS: usize = 8;

pub fn handle_routing_aux_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/fallback") => Some(handle_get_fallback(ctx)),
        (&Method::PUT, "/api/fallback") => Some(handle_put_fallback(ctx, req)),
        (&Method::GET, "/api/advisor/settings") => Some(handle_get_advisor_settings(ctx)),
        (&Method::PUT, "/api/advisor/settings") => Some(handle_put_advisor_settings(ctx, req)),
        (&Method::GET, "/api/effort-caps") => Some(handle_get_effort_caps(ctx)),
        (&Method::PUT, "/api/effort-caps") => Some(handle_put_effort_caps(ctx, req)),
        (&Method::GET, "/api/injection-model") => Some(handle_get_injection_model(ctx)),
        (&Method::PUT, "/api/injection-model") => Some(handle_put_injection_model(ctx, req)),
        (&Method::PUT, "/api/subagent-model-fallback") => {
            Some(handle_put_subagent_fallback(ctx, req))
        }
        (&Method::PUT, "/api/subagent-models") => Some(handle_put_subagent_models(ctx, req)),
        _ => None,
    }
}

fn fallback_view(cfg: &Map<String, Value>) -> Response<RespBody> {
    let fb = cfg.get("fallback").and_then(Value::as_object);
    let mut devices = Vec::new();
    if let Some(dev_map) = fb.and_then(|m| m.get("devices")).and_then(Value::as_object) {
        let mut ids: Vec<&String> = dev_map.keys().collect();
        ids.sort();
        for id in ids {
            let e = dev_map[id].as_object();
            devices.push(json!({
                "id": id,
                "kind": if id.starts_with("lnk_") { "link" } else { "key" },
                "localFallback": e.and_then(|o| o.get("localFallback")).and_then(Value::as_bool).unwrap_or(false),
                "model": e.and_then(|o| o.get("model")).and_then(Value::as_bool),
                "provider": e.and_then(|o| o.get("provider")).and_then(Value::as_bool),
            }));
        }
    }
    let mut resp = json_response(
        StatusCode::OK,
        &json!({
            "schema": "ocx.fallback/1",
            "global": {
                "model": fb.and_then(|m| m.get("model")).and_then(Value::as_bool).unwrap_or(true),
                "provider": fb.and_then(|m| m.get("provider")).and_then(Value::as_bool).unwrap_or(true),
            },
            "providers": fb.and_then(|m| m.get("providers")).cloned().unwrap_or_else(|| json!({})),
            "routes": fb.and_then(|m| m.get("routes")).cloned().unwrap_or_else(|| json!({})),
            "devices": devices,
            "last": Value::Null,
            "recent": [],
        }),
    );
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn handle_get_fallback(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => fallback_view(&cfg),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_fallback(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let bad = |msg: &str| {
        json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": msg, "code": "invalid_request" }),
        )
    };
    let Ok(body) = parse_json_object(req.body) else {
        return bad("invalid JSON body");
    };
    let scope = body.get("scope").and_then(Value::as_str).unwrap_or("");
    if !matches!(scope, "global" | "provider" | "route" | "device") {
        return bad("scope must be global, provider, route or device");
    }
    let setting = body.get("setting").and_then(Value::as_str).unwrap_or("");
    if !matches!(setting, "model" | "provider" | "localFallback") {
        return bad("setting must be model, provider or localFallback");
    }
    if setting == "localFallback" && scope != "device" {
        return bad("localFallback is set per device");
    }
    let value = match body.get("value") {
        Some(Value::Bool(b)) => Some(*b),
        Some(Value::Null) => None,
        _ => return bad("value must be true, false or null"),
    };
    let key = body
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if scope != "global" && key.is_empty() {
        return bad("key is required for provider, route or device scope");
    }
    match ctx.store.mutate_config(|cfg| {
        if scope == "device" && value.is_some() {
            let known = cfg
                .get("apiKeys")
                .and_then(Value::as_array)
                .is_some_and(|arr| arr.iter().any(|e| e.get("id").and_then(Value::as_str) == Some(key.as_str())));
            if !known {
                return Err(json_response(
                    StatusCode::NOT_FOUND,
                    &json!({
                        "error": "unknown device: use a link id or alias from ocx link status, or a Hub data key id",
                        "code": "unknown_device",
                    }),
                ));
            }
        }
        let fb = cfg.entry("fallback").or_insert_with(|| Value::Object(Map::new()));
        if !fb.is_object() {
            *fb = Value::Object(Map::new());
        }
        let fb_map = fb.as_object_mut().expect("object");
        if scope == "global" {
            match value {
                Some(b) => { fb_map.insert(setting.to_owned(), Value::Bool(b)); }
                None => { fb_map.remove(setting); }
            }
        } else {
            let bkey = match scope {
                "provider" => "providers",
                "route" => "routes",
                _ => "devices",
            };
            let bucket = fb_map.entry(bkey).or_insert_with(|| Value::Object(Map::new()));
            if !bucket.is_object() {
                *bucket = Value::Object(Map::new());
            }
            let bm = bucket.as_object_mut().expect("object");
            let entry = bm.entry(key.clone()).or_insert_with(|| Value::Object(Map::new()));
            if !entry.is_object() {
                *entry = Value::Object(Map::new());
            }
            let em = entry.as_object_mut().expect("object");
            match value {
                Some(b) => { em.insert(setting.to_owned(), Value::Bool(b)); }
                None => { em.remove(setting); }
            }
            if em.is_empty() { bm.remove(&key); }
            if bm.is_empty() { fb_map.remove(bkey); }
        }
        if fb_map.is_empty() {
            cfg.remove("fallback");
        }
        Ok(fallback_view(cfg))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err @ crate::mgmt_routes_b2::config_store::StoreError::NewerConfigVersion { .. })
        | Err(err @ crate::mgmt_routes_b2::config_store::StoreError::Busy(_)) => {
            map_store_error(&err)
        }
        Err(err) => json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": format!("config.json is {}; fallback settings were not saved", err.message()),
                "code": "config_unavailable",
            }),
        ),
    }
}

fn advisor_info(cfg: &Map<String, Value>) -> Value {
    let adv = cfg.get("advisor").and_then(Value::as_object);
    let enabled = adv
        .and_then(|m| m.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let model = adv
        .and_then(|m| m.get("model"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let context_mode = adv
        .and_then(|m| m.get("contextMode"))
        .and_then(Value::as_str)
        .unwrap_or("minimal")
        .to_owned();
    let consent = adv.and_then(|m| m.get("contextSharingConsent")).cloned();
    let consent_blocked = enabled && context_mode != "minimal" && consent.is_none();
    let warning = if enabled && model.trim().is_empty() {
        Some("advisor_enabled_without_model")
    } else if consent_blocked {
        Some("advisor_context_sharing_consent_required")
    } else {
        None
    };
    let runnable = enabled && !model.trim().is_empty() && !consent_blocked;
    let mut settings = json!({
        "enabled": enabled,
        "model": model,
        "contextMode": context_mode,
        "effort": adv.and_then(|m| m.get("effort")).cloned().unwrap_or_else(|| json!("high")),
        "timeoutMs": adv.and_then(|m| m.get("timeoutMs")).cloned().unwrap_or_else(|| json!(30_000)),
        "maxConsultationsPerTask": adv.and_then(|m| m.get("maxConsultationsPerTask")).cloned().unwrap_or_else(|| json!(3)),
    });
    if let Some(c) = consent {
        settings["contextSharingConsent"] = c;
    }
    let mut payload = json!({ "settings": settings, "runnable": runnable, "mcpClients": [] });
    if let Some(w) = warning {
        payload["warning"] = json!(w);
    }
    payload
}

fn handle_get_advisor_settings(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &advisor_info(&cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_advisor_settings(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_json", "message": "body must be valid JSON" } }),
        );
    };
    if let Some(en) = body.get("enabled")
        && !en.is_boolean()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_enabled", "message": "enabled must be a boolean" } }),
        );
    }
    if let Some(m) = body.get("model")
        && !m.is_string()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_model", "message": "model must be a string" } }),
        );
    }
    match ctx.store.mutate_config(|cfg| {
        if body.get("reset").and_then(Value::as_bool) == Some(true) {
            cfg.remove("advisor");
        } else {
            let adv = cfg
                .entry("advisor")
                .or_insert_with(|| Value::Object(Map::new()));
            if !adv.is_object() {
                *adv = Value::Object(Map::new());
            }
            let map = adv.as_object_mut().expect("object");
            for key in [
                "enabled",
                "model",
                "fallbackModel",
                "effort",
                "policy",
                "contextMode",
                "timeoutMs",
                "maxConsultationsPerTask",
                "contextSharingConsent",
                "autoMountMcp",
                "mcpClients",
            ] {
                if let Some(val) = body.get(key) {
                    if val.is_null() || (key == "fallbackModel" && val.as_str() == Some("")) {
                        map.remove(key);
                    } else {
                        map.insert(key.to_owned(), val.clone());
                    }
                }
            }
        }
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &advisor_info(cfg)))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_get_effort_caps(ctx: &Batch2Context) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    json_response(
        StatusCode::OK,
        &json!({
            "effortCap": cfg.get("effortCap").cloned().unwrap_or(Value::Null),
            "subagentEffortCap": cfg.get("subagentEffortCap").cloned().unwrap_or(Value::Null),
            "modelPinnedEfforts": cfg.get("modelPinnedEfforts").cloned().unwrap_or_else(|| json!({})),
            "efforts": VALID_EFFORTS,
        }),
    )
}

fn handle_put_effort_caps(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "effort caps body must be a plain object" }),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid JSON body" }),
            );
        }
    };
    for key in ["effortCap", "subagentEffortCap"] {
        if let Some(val) = body.get(key)
            && !val.is_null()
            && val.as_str() != Some("")
            && !val.as_str().is_some_and(|s| VALID_EFFORTS.contains(&s))
        {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "caps must be valid reasoning efforts or null" }),
            );
        }
    }
    match ctx.store.mutate_config(|cfg| {
        for key in ["effortCap", "subagentEffortCap"] {
            if let Some(val) = body.get(key) {
                if val.is_null() || val.as_str() == Some("") {
                    cfg.remove(key);
                } else {
                    cfg.insert(key.to_owned(), val.clone());
                }
            }
        }
        if let Some(pins) = body.get("modelPinnedEfforts") {
            let Some(pin_obj) = pins.as_object() else {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "modelPinnedEfforts must be an object" }),
                ));
            };
            let current = cfg
                .entry("modelPinnedEfforts")
                .or_insert_with(|| Value::Object(Map::new()));
            if !current.is_object() {
                *current = Value::Object(Map::new());
            }
            let map = current.as_object_mut().expect("object");
            for (k, v) in pin_obj {
                if v.is_null() || v.as_str() == Some("") {
                    map.remove(k);
                } else if v.as_str().is_some_and(|s| VALID_EFFORTS.contains(&s)) {
                    map.insert(k.clone(), v.clone());
                } else {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "modelPinnedEfforts values must be valid reasoning efforts or null" }),
                    ));
                }
            }
            if map.is_empty() {
                cfg.remove("modelPinnedEfforts");
            }
        }
        let mut resp = json!({
            "ok": true,
            "effortCap": cfg.get("effortCap").cloned().unwrap_or(Value::Null),
            "subagentEffortCap": cfg.get("subagentEffortCap").cloned().unwrap_or(Value::Null),
        });
        if let Some(pins) = cfg.get("modelPinnedEfforts") {
            resp["modelPinnedEfforts"] = pins.clone();
        }
        Ok(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn injection_model_view(ctx: &Batch2Context, cfg: &Map<String, Value>) -> Value {
    let mut out = json!({
        "multiAgentGuidanceEnabled": cfg.get("multiAgentGuidanceEnabled").and_then(Value::as_bool).unwrap_or(true),
        "syncCodexSubagentDefaults": cfg.get("syncCodexSubagentDefaults").and_then(Value::as_bool).unwrap_or(false),
        "subagentAnyModel": cfg.get("subagentAnyModel").and_then(Value::as_bool).unwrap_or(false),
        "model": cfg.get("injectionModel").cloned().unwrap_or(Value::Null),
        "effort": cfg.get("injectionEffort").cloned().unwrap_or(Value::Null),
        "prompt": cfg.get("injectionPrompt").cloned().unwrap_or(Value::Null),
        "options": [],
    });
    if !ctx.catalog_available {
        out["partial"] = json!(true);
        out["partialReason"] = json!("catalog_unavailable");
    }
    out
}

fn handle_get_injection_model(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &injection_model_view(ctx, &cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_injection_model(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "body must be a JSON object" }),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid JSON body" }),
            );
        }
    };
    for flag in [
        "multiAgentGuidanceEnabled",
        "syncCodexSubagentDefaults",
        "subagentAnyModel",
    ] {
        if let Some(v) = body.get(flag)
            && !v.is_boolean()
        {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("{flag} must be a boolean") }),
            );
        }
    }
    if let Some(effort) = body.get("effort")
        && !effort.is_null()
        && effort.as_str() != Some("")
        && !effort.as_str().is_some_and(|s| VALID_EFFORTS.contains(&s))
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "effort must be a valid reasoning effort or null" }),
        );
    }
    match ctx.store.mutate_config(|cfg| {
        for flag in [
            "multiAgentGuidanceEnabled",
            "syncCodexSubagentDefaults",
            "subagentAnyModel",
        ] {
            if let Some(v) = body.get(flag) {
                cfg.insert(flag.to_owned(), v.clone());
            }
        }
        for (req_key, cfg_key) in [
            ("model", "injectionModel"),
            ("effort", "injectionEffort"),
            ("prompt", "injectionPrompt"),
        ] {
            if let Some(v) = body.get(req_key) {
                if v.is_null() || v.as_str() == Some("") {
                    cfg.remove(cfg_key);
                } else if let Some(s) = v.as_str() {
                    cfg.insert(cfg_key.to_owned(), Value::String(s.trim().to_owned()));
                } else {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": format!("{req_key} must be a string or null") }),
                    ));
                }
            }
        }
        let mut resp = injection_model_view(ctx, cfg);
        resp["ok"] = json!(true);
        Ok(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_subagent_fallback(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let next_models: Option<Option<Vec<String>>> = if let Some(raw) = body.get("models") {
        let Some(arr) = raw.as_array() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "models must be an array" }),
            );
        };
        let mut parsed = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": format!("models[{idx}] must be a non-empty string"), "index": idx, "value": item }),
                );
            };
            parsed.push(s.to_owned());
        }
        Some(if parsed.is_empty() {
            None
        } else {
            Some(parsed)
        })
    } else {
        None
    };
    let next_poll: Option<Option<i64>> = if let Some(raw) = body.get("pollMs") {
        if raw.is_null() || raw.as_str() == Some("") {
            Some(None)
        } else if let Some(ms) = raw.as_i64().filter(|v| (5_000..=600_000).contains(v)) {
            Some(Some(ms))
        } else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "pollMs must be an integer between 5000 and 600000" }),
            );
        }
    } else {
        None
    };
    match ctx.store.mutate_config(|cfg| {
        if let Some(m) = &next_models {
            match m {
                Some(list) => {
                    cfg.insert("subagentModelFallback".to_owned(), json!(list));
                }
                None => {
                    cfg.remove("subagentModelFallback");
                }
            }
        }
        if let Some(p) = &next_poll {
            match p {
                Some(ms) => {
                    cfg.insert("subagentModelFallbackPollMs".to_owned(), json!(ms));
                }
                None => {
                    cfg.remove("subagentModelFallbackPollMs");
                }
            }
        }
        Ok::<_, Response<RespBody>>(json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "models": cfg.get("subagentModelFallback").cloned().unwrap_or_else(|| json!([])),
                "pollMs": cfg.get("subagentModelFallbackPollMs").and_then(Value::as_i64).unwrap_or(60_000),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_subagent_models(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "JSON body must be an object" }),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid JSON body" }),
            );
        }
    };
    let updates_roster = body.contains_key("models");
    let updates_picker = body.contains_key("pickerOrder");
    let updates_force = body.contains_key("force");
    if !updates_roster && !updates_picker && !updates_force {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "models, pickerOrder or force is required" }),
        );
    }
    let chosen: Option<Vec<String>> = if updates_roster {
        let Some(arr) = body.get("models").and_then(Value::as_array) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "models must be an array of strings" }),
            );
        };
        let mut out = Vec::new();
        for item in arr.iter().take(MAX_SUBAGENT_MODELS) {
            let Some(s) = item.as_str() else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "models must be an array of strings" }),
                );
            };
            out.push(s.to_owned());
        }
        Some(out)
    } else {
        None
    };
    let picker_mode = body.get("pickerOrderMode");
    if let Some(m) = picker_mode
        && (!updates_picker
            || (!m.is_null()
                && !matches!(m.as_str(), Some("alphabetical" | "provider" | "most-used"))))
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "pickerOrderMode requires pickerOrder and must be alphabetical, provider, most-used, or null" }),
        );
    }
    let picker_order: Option<Vec<String>> = if updates_picker {
        match body.get("pickerOrder") {
            Some(Value::Null) => Some(Vec::new()),
            Some(Value::Array(arr)) => {
                let mut seen = HashSet::new();
                let mut out = Vec::with_capacity(arr.len());
                for item in arr {
                    let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                        return json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "pickerOrder must be an array of non-empty routed model ids, or null" }),
                        );
                    };
                    if !seen.insert(s.to_owned()) {
                        return json_response(
                            StatusCode::BAD_REQUEST,
                            &json!({ "error": "pickerOrder must not contain duplicate ids" }),
                        );
                    }
                    out.push(s.to_owned());
                }
                Some(out)
            }
            _ => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "pickerOrder must be an array of non-empty routed model ids, or null" }),
                );
            }
        }
    } else {
        None
    };
    match ctx.store.mutate_config(|cfg| {
        if let Some(list) = &chosen {
            cfg.insert("subagentModels".to_owned(), json!(list));
        }
        if let Some(order) = &picker_order {
            if order.is_empty() {
                cfg.remove("modelPickerOrder");
                cfg.remove("modelPickerOrderMode");
            } else {
                cfg.insert("modelPickerOrder".to_owned(), json!(order));
                if let Some(m) = picker_mode.and_then(Value::as_str) {
                    cfg.insert("modelPickerOrderMode".to_owned(), Value::String(m.to_owned()));
                } else if picker_mode.is_some_and(Value::is_null) {
                    cfg.remove("modelPickerOrderMode");
                }
            }
        }
        if updates_force {
            let cc = cfg
                .entry("claudeCode")
                .or_insert_with(|| Value::Object(Map::new()));
            if !cc.is_object() {
                *cc = Value::Object(Map::new());
            }
            let cc_map = cc.as_object_mut().expect("object");
            match body.get("force") {
                Some(Value::Null) => {
                    cc_map.remove("subagentModelForce");
                }
                Some(Value::String(s)) if !s.trim().is_empty() => {
                    cc_map.insert("subagentModelForce".to_owned(), Value::String(s.clone()));
                }
                _ => {
                    return Err(json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "force must be a safe exposed model id or null" }),
                    ));
                }
            }
        }
        let mut resp = json!({
            "ok": true,
            "chosen": cfg.get("subagentModels").cloned().unwrap_or_else(|| json!([])),
            "pickerOrder": cfg.get("modelPickerOrder").cloned().unwrap_or_else(|| json!([])),
            "pickerOrderMode": cfg.get("modelPickerOrderMode").cloned().unwrap_or(Value::Null),
            "force": cfg.get("claudeCode").and_then(|c| c.get("subagentModelForce")).cloned().unwrap_or(Value::Null),
            "catalogRefresh": catalog_refresh_disposition(ctx),
        });
        if !ctx.catalog_available {
            resp["partial"] = json!(true);
            resp["partialReason"] = json!("catalog_unavailable");
        }
        Ok(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}
