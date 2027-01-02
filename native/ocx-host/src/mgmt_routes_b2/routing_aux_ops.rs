//! P13-40 (Part 4): Reasoning Retention, Sidecar Settings, Feature Safety,
//! Workflow Budget Settings & Provider Context Caps.

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, catalog_refresh_disposition, is_valid_identifier,
    map_store_error, parse_json_object,
};

const FEATURE_SAFETY_IDS: &[&str] = &[
    "client-writers",
    "catalog-convergence",
    "auto-update",
    "advisor",
    "compatibility-lab",
];
const DEFAULT_PROVIDER_CONTEXT_CAP: u64 = 200_000;

pub fn handle_routing_aux_ops_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/native-reasoning-retention") => Some(handle_get_reasoning(ctx)),
        (&Method::PUT, "/api/native-reasoning-retention") => Some(handle_put_reasoning(ctx, req)),
        (&Method::GET, "/api/sidecar-settings") => Some(handle_get_sidecar(ctx)),
        (&Method::PUT, "/api/sidecar-settings") => Some(handle_put_sidecar(ctx, req)),
        (&Method::GET, "/api/feature-safety") => Some(handle_get_feature_safety(ctx)),
        (&Method::PUT, "/api/feature-safety") => Some(handle_put_feature_safety(ctx, req)),
        (&Method::GET, "/api/workflow-budget/settings") => Some(handle_get_workflow_budget(ctx)),
        (&Method::PUT, "/api/workflow-budget/settings") => {
            Some(handle_put_workflow_budget(ctx, req))
        }
        (&Method::GET, "/api/provider-context-caps") => Some(handle_get_provider_context_caps(ctx)),
        (&Method::PUT, "/api/provider-context-caps") => {
            Some(handle_put_provider_context_caps(ctx, req))
        }
        _ => None,
    }
}

fn resolve_native_reasoning(cfg: &Map<String, Value>) -> Value {
    let block = cfg
        .get("nativeReasoningRetention")
        .and_then(Value::as_object);
    json!({
        "modelSwitch": block.and_then(|m| m.get("modelSwitch")).and_then(Value::as_bool).unwrap_or(false),
        "accountSwitch": block.and_then(|m| m.get("accountSwitch")).and_then(Value::as_bool).unwrap_or(false),
    })
}

fn handle_get_reasoning(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &resolve_native_reasoning(&cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_reasoning(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let err_msg = "body must be null or an object containing only boolean modelSwitch and accountSwitch fields";
    let Ok(parsed) = serde_json::from_slice::<Value>(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": err_msg }));
    };
    if !parsed.is_null() {
        let Some(obj) = parsed.as_object() else {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": err_msg }));
        };
        for (k, v) in obj {
            if !matches!(k.as_str(), "modelSwitch" | "accountSwitch") || !v.is_boolean() {
                return json_response(StatusCode::BAD_REQUEST, &json!({ "error": err_msg }));
            }
        }
    }
    match ctx.store.mutate_config(|cfg| {
        if parsed.is_null() {
            cfg.remove("nativeReasoningRetention");
        } else if let Some(obj) = parsed.as_object() {
            let block = cfg
                .entry("nativeReasoningRetention")
                .or_insert_with(|| Value::Object(Map::new()));
            if !block.is_object() {
                *block = Value::Object(Map::new());
            }
            let map = block.as_object_mut().expect("object");
            for (k, v) in obj {
                map.insert(k.clone(), v.clone());
            }
        }
        Ok::<_, Response<RespBody>>(json_response(
            StatusCode::OK,
            &resolve_native_reasoning(cfg),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn sidecar_view(ctx: &Batch2Context, cfg: &Map<String, Value>) -> Value {
    let ws = cfg.get("webSearchSidecar").and_then(Value::as_object);
    let vs = cfg.get("visionSidecar").and_then(Value::as_object);
    let mut out = json!({
        "webSearch": {
            "enabled": ws.and_then(|m| m.get("enabled")).and_then(Value::as_bool).unwrap_or(true),
            "model": ws.and_then(|m| m.get("model")).and_then(Value::as_str).unwrap_or("gpt-6-luna"),
            "backend": ws.and_then(|m| m.get("backend")).cloned().unwrap_or(Value::Null),
            "streamRoutedModelOutput": ws.and_then(|m| m.get("streamRoutedModelOutput")).and_then(Value::as_bool).unwrap_or(false),
        },
        "vision": {
            "enabled": vs.and_then(|m| m.get("enabled")).and_then(Value::as_bool).unwrap_or(true),
            "model": vs.and_then(|m| m.get("model")).and_then(Value::as_str).unwrap_or("gpt-5.4-mini"),
            "backend": vs.and_then(|m| m.get("backend")).cloned().unwrap_or(Value::Null),
            "reasoning": vs.and_then(|m| m.get("reasoning")).and_then(Value::as_str).unwrap_or("low"),
            "maxDescriptionsPerTurn": vs.and_then(|m| m.get("maxDescriptionsPerTurn")).and_then(Value::as_u64).unwrap_or(4),
            "timeoutMs": vs.and_then(|m| m.get("timeoutMs")).and_then(Value::as_u64).unwrap_or(45_000),
        },
        "visionModels": [],
        "webSearchModels": [],
    });
    if !ctx.catalog_available {
        out["partial"] = json!(true);
        out["partialReason"] = json!("catalog_unavailable");
    }
    out
}

fn handle_get_sidecar(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &sidecar_view(ctx, &cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_sidecar(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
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
    if let Some(ws) = body.get("webSearch") {
        let Some(ws_obj) = ws.as_object() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "webSearch must be an object" }),
            );
        };
        if let Some(b) = ws_obj.get("backend")
            && !b.is_null()
            && !matches!(
                b.as_str(),
                Some("openai" | "anthropic" | "xai" | "gemini" | "exa")
            )
        {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "webSearch.backend must be openai, anthropic, xai, gemini, exa, or null" }),
            );
        }
        if let Some(m) = ws_obj.get("model")
            && !m.is_string()
        {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "webSearch.model must be a string" }),
            );
        }
    }
    if let Some(vs) = body.get("vision")
        && !vs.is_object()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "vision must be an object" }),
        );
    }
    match ctx.store.mutate_config(|cfg| {
        for (req_key, cfg_key) in [
            ("webSearch", "webSearchSidecar"),
            ("vision", "visionSidecar"),
        ] {
            if let Some(patch) = body.get(req_key).and_then(Value::as_object) {
                let target = cfg
                    .entry(cfg_key)
                    .or_insert_with(|| Value::Object(Map::new()));
                if !target.is_object() {
                    *target = Value::Object(Map::new());
                }
                let map = target.as_object_mut().expect("object");
                for (k, v) in patch {
                    if v.is_null() {
                        map.remove(k);
                    } else {
                        map.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        let mut resp = sidecar_view(ctx, cfg);
        resp["ok"] = json!(true);
        resp["catalogRefresh"] = catalog_refresh_disposition(ctx);
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn feature_safety_status(map: &Map<String, Value>) -> Value {
    let disabled: Vec<String> = map
        .get("disabled")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    json!({ "features": FEATURE_SAFETY_IDS, "disabled": disabled })
}

fn handle_get_feature_safety(ctx: &Batch2Context) -> Response<RespBody> {
    let path = ctx.store.feature_safety_path();
    match ctx.store.read_sidecar_json(&path) {
        Ok(map) => json_response(StatusCode::OK, &feature_safety_status(&map)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_feature_safety(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let invalid = || {
        json_response(
            StatusCode::BAD_REQUEST,
            &json!({
                "error": format!("Send {{\"feature\": \"<id>\", \"disabled\": true or false}}. Features: {}.", FEATURE_SAFETY_IDS.join(", ")),
                "code": "invalid_feature_switch",
            }),
        )
    };
    let Ok(body) = parse_json_object(req.body) else {
        return invalid();
    };
    let (Some(feature), Some(disabled)) = (
        body.get("feature")
            .and_then(Value::as_str)
            .filter(|f| FEATURE_SAFETY_IDS.contains(f)),
        body.get("disabled").and_then(Value::as_bool),
    ) else {
        return invalid();
    };
    let path = ctx.store.feature_safety_path();
    match ctx.store.mutate_sidecar_json(&path, |map| {
        let mut list: Vec<String> = map
            .get("disabled")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        list.retain(|item| item != feature);
        if disabled {
            list.push(feature.to_owned());
        }
        list.sort();
        map.insert("disabled".to_owned(), json!(list));
        let mut resp = feature_safety_status(map);
        resp["ok"] = json!(true);
        resp["feature"] = json!(feature);
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "error": "feature-safety.json could not be saved.", "code": "write_failed" }),
        ),
    }
}

fn workflow_budget_view(cfg: &Map<String, Value>) -> Value {
    let wb = cfg.get("workflowBudget").and_then(Value::as_object);
    json!({
        "maxConcurrentChildren": wb.and_then(|m| m.get("maxConcurrentChildren")).and_then(Value::as_i64).unwrap_or(8),
        "maxPhysicalSends": wb.and_then(|m| m.get("maxPhysicalSends")).and_then(Value::as_i64).unwrap_or(120),
        "maxDistinctChildren": wb.and_then(|m| m.get("maxDistinctChildren")).and_then(Value::as_i64).unwrap_or(32),
        "interactiveReserve": wb.and_then(|m| m.get("interactiveReserve")).and_then(Value::as_i64).unwrap_or(2),
        "windowMs": 60_000,
        "defaults": { "maxConcurrentChildren": 8, "maxPhysicalSends": 120, "maxDistinctChildren": 32 },
        "bounds": {
            "maxConcurrentChildren": { "min": 1, "max": 64 },
            "maxPhysicalSends": { "min": 1, "max": 10000 },
            "maxDistinctChildren": { "min": 1, "max": 256 },
            "interactiveReserve": { "min": 0, "max": 32 },
        },
    })
}

fn handle_get_workflow_budget(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &workflow_budget_view(&cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_workflow_budget(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let invalid = |msg: &str| {
        json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_workflow_budget", "message": msg } }),
        )
    };
    let Ok(parsed) = serde_json::from_slice::<Value>(req.body) else {
        return invalid("body must be null or a valid workflowBudget object");
    };
    if !parsed.is_null() {
        let Some(obj) = parsed.as_object() else {
            return invalid("body must be null or a valid workflowBudget object");
        };
        for (k, v) in obj {
            let valid = match k.as_str() {
                "maxConcurrentChildren" => v.as_i64().is_some_and(|n| (1..=64).contains(&n)),
                "maxPhysicalSends" => v.as_i64().is_some_and(|n| (1..=10_000).contains(&n)),
                "maxDistinctChildren" => v.as_i64().is_some_and(|n| (1..=256).contains(&n)),
                "interactiveReserve" => v.as_i64().is_some_and(|n| (0..=32).contains(&n)),
                _ => false,
            };
            if !valid {
                return invalid(&format!("invalid workflow budget field: {k}"));
            }
        }
    }
    match ctx.store.mutate_config(|cfg| {
        if parsed.is_null() {
            cfg.remove("workflowBudget");
        } else if let Some(obj) = parsed.as_object() {
            let block = cfg
                .entry("workflowBudget")
                .or_insert_with(|| Value::Object(Map::new()));
            if !block.is_object() {
                *block = Value::Object(Map::new());
            }
            let map = block.as_object_mut().expect("object");
            for (k, v) in obj {
                map.insert(k.clone(), v.clone());
            }
        }
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &workflow_budget_view(cfg)))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn provider_context_caps_view(cfg: &Map<String, Value>) -> Value {
    let global_val = cfg
        .get("providerContextCapValue")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .unwrap_or(DEFAULT_PROVIDER_CONTEXT_CAP);
    json!({
        "cap": DEFAULT_PROVIDER_CONTEXT_CAP,
        "value": global_val,
        "caps": cfg.get("providerContextCaps").cloned().unwrap_or_else(|| json!({})),
        "values": cfg.get("providerContextCapValues").cloned().unwrap_or_else(|| json!({})),
    })
}

fn handle_get_provider_context_caps(ctx: &Batch2Context) -> Response<RespBody> {
    match ctx.store.read_config() {
        Ok(cfg) => json_response(StatusCode::OK, &provider_context_caps_view(&cfg)),
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_provider_context_caps(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let body = match parse_json_object(req.body) {
        Ok(obj) => obj,
        Err("body must be an object") => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "provider-context-caps body must be a plain object" }),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid JSON body" }),
            );
        }
    };
    if body.contains_key("provider") || body.contains_key("enabled") {
        if !body.get("provider").is_some_and(Value::is_string)
            || !body.get("enabled").is_some_and(Value::is_boolean)
        {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "provider and enabled are required together" }),
            );
        }
        if body.contains_key("setAll") {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "setAll cannot be combined with provider updates" }),
            );
        }
    }
    let parsed_value = if let Some(raw) = body.get("value") {
        let Some(f) = raw.as_f64().filter(|x| x.is_finite() && *x >= 1.0) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "value must be a positive number" }),
            );
        };
        Some(f.floor() as u64)
    } else {
        None
    };

    match ctx.store.mutate_config(|cfg| {
        if let (Some(prov_raw), Some(enabled)) = (
            body.get("provider").and_then(Value::as_str),
            body.get("enabled").and_then(Value::as_bool),
        ) {
            let prov = prov_raw.trim();
            if !is_valid_identifier(prov) {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key" }),
                ));
            }
            if !cfg
                .get("providers")
                .and_then(Value::as_object)
                .is_some_and(|m| m.contains_key(prov))
            {
                return Err(json_response(StatusCode::NOT_FOUND, &json!({ "error": "unknown provider" })));
            }
            let global_val = cfg
                .get("providerContextCapValue")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_PROVIDER_CONTEXT_CAP);
            let caps = cfg
                .entry("providerContextCaps")
                .or_insert_with(|| Value::Object(Map::new()));
            if !caps.is_object() {
                *caps = Value::Object(Map::new());
            }
            let map = caps.as_object_mut().expect("object");
            if enabled {
                map.insert(prov.to_owned(), json!(parsed_value.unwrap_or(global_val)));
            } else {
                map.remove(prov);
            }
        } else if let Some(val) = parsed_value {
            if let Some(sa) = body.get("setAll")
                && !sa.is_boolean()
            {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "setAll must be a boolean" }),
                ));
            }
            cfg.insert("providerContextCapValue".to_owned(), json!(val));
            if body.get("setAll").and_then(Value::as_bool) == Some(true)
                && let Some(map) = cfg
                    .get_mut("providerContextCaps")
                    .and_then(Value::as_object_mut)
            {
                for v in map.values_mut() {
                    *v = json!(val);
                }
            }
        } else if let Some(set_all) = body.get("setAll") {
            let Some(flag) = set_all.as_bool() else {
                return Err(json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "setAll must be a boolean" }),
                ));
            };
            let global_val = cfg
                .get("providerContextCapValue")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_PROVIDER_CONTEXT_CAP);
            let names: Vec<String> = cfg
                .get("providers")
                .and_then(Value::as_object)
                .map(|m| m.keys().cloned().collect())
                .unwrap_or_default();
            if flag {
                let mut map = Map::new();
                for n in names {
                    map.insert(n, json!(global_val));
                }
                cfg.insert("providerContextCaps".to_owned(), Value::Object(map));
            } else {
                cfg.remove("providerContextCaps");
            }
        } else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "provider string and enabled boolean are required" }),
            ));
        }
        let mut resp = provider_context_caps_view(cfg);
        resp["ok"] = json!(true);
        resp["catalogRefresh"] = catalog_refresh_disposition(ctx);
        Ok(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}
