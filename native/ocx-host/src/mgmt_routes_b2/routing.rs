//! P13-40 (Part 1): Combos & Combo Suggestions.
//!
//! Covers `GET/PUT/DELETE /api/combos`, `POST /api/combos/verify`,
//! `GET/PUT /api/combo-suggestions`, and `POST /api/combo-suggestions/save`.

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, catalog_refresh_disposition, is_valid_identifier,
    map_store_error, parse_json_object, query_param, query_params_all,
};

pub fn handle_combo_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/combos") => Some(handle_get_combos(ctx, req)),
        (&Method::PUT, "/api/combos") => Some(handle_put_combo(ctx, req)),
        (&Method::DELETE, "/api/combos") => Some(handle_delete_combo(ctx, req)),
        (&Method::POST, "/api/combos/verify") => Some(handle_post_combos_verify(ctx, req)),
        (&Method::GET, "/api/combo-suggestions") => Some(handle_get_combo_suggestions(ctx)),
        (&Method::PUT, "/api/combo-suggestions") => Some(handle_put_combo_suggestions(ctx, req)),
        (&Method::POST, "/api/combo-suggestions/save") => {
            Some(handle_post_combo_suggestions_save(ctx, req))
        }
        _ => None,
    }
}

/// Deterministic SHA-256 revision tag over canonicalized JSON value.
pub fn compute_revision(value: &Value) -> String {
    let canonical = canonicalize_json(value);
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn canonicalize_json(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for k in keys {
                out.insert(k.clone(), canonicalize_json(&map[k]));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

fn combo_public_model_id(id: &str, combo: &Value) -> String {
    combo
        .get("alias")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(|| format!("combo/{id}"), str::to_owned)
}

fn combo_list_response(
    ctx: &Batch2Context,
    cfg: &Map<String, Value>,
    not_adopted: Vec<String>,
) -> Response<RespBody> {
    let mut rows = Vec::new();
    if let Some(combos) = cfg.get("combos").and_then(Value::as_object) {
        let mut ids: Vec<&String> = combos.keys().collect();
        ids.sort();
        for id in ids {
            let combo = &combos[id];
            let mut obj = combo.as_object().cloned().unwrap_or_default();
            obj.insert("id".to_owned(), Value::String(id.clone()));
            obj.insert(
                "model".to_owned(),
                Value::String(combo_public_model_id(id, combo)),
            );
            obj.insert(
                "revision".to_owned(),
                Value::String(compute_revision(combo)),
            );
            rows.push(Value::Object(obj));
        }
    }
    let mut body = Map::new();
    body.insert("combos".to_owned(), Value::Array(rows));
    body.insert(
        "writeFence".to_owned(),
        Value::String(ctx.combo_write_fence()),
    );
    if !not_adopted.is_empty() {
        body.insert("notAdopted".to_owned(), json!(not_adopted));
    }
    json_response(StatusCode::OK, &Value::Object(body))
}

fn handle_get_combos(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let selectors = query_params_all(req.query, "fallbackTarget");
    if !selectors.is_empty() {
        if selectors.len() > 64 || selectors.iter().any(|s| s.len() > 512) {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "Too many or oversized fallback targets" }),
            );
        }
        let providers = cfg.get("providers").and_then(Value::as_object);
        let mut routes = Map::new();
        for selector in selectors {
            if routes.contains_key(&selector) {
                continue;
            }
            let entry = selector
                .split_once('/')
                .filter(|(p, m)| !p.is_empty() && !m.is_empty())
                .and_then(|(prov, model)| {
                    let p_obj = providers?.get(prov)?.as_object()?;
                    if p_obj.get("disabled").and_then(Value::as_bool) == Some(true) {
                        return None;
                    }
                    Some(json!({ "provider": prov, "model": model, "requiresConsent": false }))
                })
                .unwrap_or(Value::Null);
            routes.insert(selector, entry);
        }
        return json_response(StatusCode::OK, &json!({ "routes": routes }));
    }
    combo_list_response(ctx, &cfg, Vec::new())
}

fn revision_conflict_response(combos: &Map<String, Value>, id: &str) -> Response<RespBody> {
    let current_rev = combos.get(id).map(compute_revision);
    json_response(
        StatusCode::CONFLICT,
        &json!({
            "error": format!("combo \"{id}\" changed since it was loaded; reload and retry"),
            "code": "combo_revision_conflict",
            "id": id,
            "currentRevision": current_rev,
        }),
    )
}

fn handle_put_combo(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    if ctx.combo_write_expired(query_param(req.query, "fence").as_deref()) {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": "combos were verified after this write was sent",
                "code": "combo_write_expired",
            }),
        );
    }
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if !is_valid_identifier(&id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "id is required and must be a valid combo identifier" }),
        );
    }
    let Some(combo_val) = body.get("combo").filter(|v| v.is_object()).cloned() else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "combo must be an object" }),
        );
    };
    let Some(targets) = combo_val.get("targets").and_then(Value::as_array) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "combo.targets must be a non-empty array" }),
        );
    };
    if targets.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "combo.targets must be a non-empty array" }),
        );
    }
    if let Some(strategy) = combo_val.get("strategy")
        && !matches!(
            strategy.as_str(),
            Some("failover" | "round-robin" | "random" | "least-used" | "reset-window" | "jev")
        )
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "combo.strategy must be failover, round-robin, random, least-used, reset-window, or jev" }),
        );
    }
    if let Some(v) = body.get("ifRevision")
        && !v.is_string()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "ifRevision must be a string" }),
        );
    }
    if let Some(v) = body.get("ifAbsent")
        && v.as_bool() != Some(true)
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "ifAbsent must be true when present" }),
        );
    }
    let if_absent = body.get("ifAbsent").and_then(Value::as_bool) == Some(true);
    let if_revision = body
        .get("ifRevision")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let rename_from = if let Some(raw_rf) = body.get("renameFrom") {
        let Some(rf) = raw_rf.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "renameFrom must be a non-empty string" }),
            );
        };
        if rf == id {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "renameFrom must differ from id" }),
            );
        }
        Some(rf.to_owned())
    } else {
        None
    };
    if if_absent && (if_revision.is_some() || rename_from.is_some()) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "ifAbsent cannot be combined with ifRevision or renameFrom" }),
        );
    }
    let source_id = rename_from.clone().unwrap_or_else(|| id.clone());

    match ctx.store.mutate_config(|cfg| {
        if ctx.combo_write_expired(query_param(req.query, "fence").as_deref()) {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({
                    "error": "combos were verified after this write was sent",
                    "code": "combo_write_expired",
                }),
            ));
        }
        let combos = cfg
            .entry("combos")
            .or_insert_with(|| Value::Object(Map::new()));
        if !combos.is_object() {
            *combos = Value::Object(Map::new());
        }
        let combos_map = combos.as_object_mut().expect("object");
        if let Some(old_id) = &rename_from
            && !combos_map.contains_key(old_id)
            && if_revision.is_none()
        {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("combo \"{old_id}\" does not exist") }),
            ));
        }
        let existing_source = combos_map.get(&source_id);
        if if_absent && combos_map.contains_key(&id) {
            return Err(revision_conflict_response(combos_map, &id));
        }
        if let Some(expected_rev) = &if_revision {
            let current_rev = existing_source.map(compute_revision);
            if current_rev.as_deref() != Some(expected_rev.as_str()) {
                return Err(revision_conflict_response(combos_map, &source_id));
            }
            if rename_from.is_some() && combos_map.contains_key(&id) {
                return Err(revision_conflict_response(combos_map, &id));
            }
        } else if rename_from.is_some() && combos_map.contains_key(&id) {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("combo \"{id}\" already exists") }),
            ));
        }
        if let Some(old_id) = &rename_from {
            combos_map.remove(old_id);
        }
        combos_map.insert(id.clone(), combo_val.clone());
        let rev = compute_revision(&combo_val);
        let public_model = combo_public_model_id(&id, &combo_val);
        let mut stored_dto = combo_val.as_object().cloned().unwrap_or_default();
        stored_dto.insert("revision".to_owned(), Value::String(rev));
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "success": true,
                "id": id,
                "model": public_model,
                "combo": Value::Object(stored_dto),
                "catalogRefresh": catalog_refresh_disposition(ctx),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_delete_combo(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let id = query_param(req.query, "id").unwrap_or_default();
    if id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "id query param is required" }),
        );
    }
    if ctx.combo_write_expired(query_param(req.query, "fence").as_deref()) {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": "combos were verified after this write was sent",
                "code": "combo_write_expired",
            }),
        );
    }
    let if_revision = query_param(req.query, "ifRevision");
    let sent_fence = query_param(req.query, "fence");
    match ctx.store.mutate_config(|cfg| {
        if ctx.combo_write_expired(sent_fence.as_deref()) {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({
                    "error": "combos were verified after this write was sent",
                    "code": "combo_write_expired",
                }),
            ));
        }
        let Some(combos_map) = cfg.get_mut("combos").and_then(Value::as_object_mut) else {
            return Err(json_response(StatusCode::NOT_FOUND, &json!({ "error": "unknown combo" })));
        };
        let Some(target_combo) = combos_map.get(&id) else {
            return Err(json_response(StatusCode::NOT_FOUND, &json!({ "error": "unknown combo" })));
        };
        let target_selector = format!("combo/{id}");
        let target_alias = target_combo
            .get("alias")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut dependents: Vec<String> = combos_map
            .iter()
            .filter_map(|(other_id, combo)| {
                if other_id == &id {
                    return None;
                }
                let dm = combo.get("decisionModel").and_then(Value::as_str)?.trim();
                let matches_target = dm == id
                    || dm == target_selector
                    || target_alias.as_deref() == Some(dm);
                matches_target.then(|| other_id.clone())
            })
            .collect();
        dependents.sort();
        if !dependents.is_empty() {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({
                    "error": format!("combo \"{id}\" is referenced by decisionModel in combos: {}", dependents.join(", ")),
                    "code": "combo_has_dependent_combos",
                    "combos": dependents,
                }),
            ));
        }
        if let Some(expected_rev) = &if_revision {
            let current_rev = combos_map.get(&id).map(compute_revision);
            if current_rev.as_deref() != Some(expected_rev.as_str()) {
                return Err(revision_conflict_response(combos_map, &id));
            }
        }
        combos_map.remove(&id);
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "success": true,
                "id": id,
                "catalogRefresh": catalog_refresh_disposition(ctx),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_post_combos_verify(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    if query_param(req.query, "fence").as_deref() == Some("replace") {
        ctx.replace_combo_write_fence();
    }
    match ctx.store.read_config_if_present() {
        Ok(Some(cfg)) => combo_list_response(ctx, &cfg, Vec::new()),
        Ok(None) | Err(_) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "error": "authoritative config unavailable" }),
        ),
    }
}

fn handle_get_combo_suggestions(ctx: &Batch2Context) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let settings = cfg
        .get("comboSuggestions")
        .cloned()
        .unwrap_or_else(|| json!({ "enabled": false, "suggestions": [] }));
    let mut out = json!({ "settings": settings, "suggestions": [] });
    if !ctx.catalog_available {
        out["partial"] = json!(true);
        out["partialReason"] = json!("catalog_unavailable");
    }
    json_response(StatusCode::OK, &out)
}

fn handle_put_combo_suggestions(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        );
    };
    match ctx.store.mutate_config(|cfg| {
        let current = cfg
            .entry("comboSuggestions")
            .or_insert_with(|| Value::Object(Map::new()));
        if !current.is_object() {
            *current = Value::Object(Map::new());
        }
        if let Some(map) = current.as_object_mut() {
            for (k, v) in &body {
                map.insert(k.clone(), v.clone());
            }
        }
        let saved = cfg
            .get("comboSuggestions")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let mut resp = json!({ "ok": true, "settings": saved });
        if !ctx.catalog_available {
            resp["partial"] = json!(true);
            resp["partialReason"] = json!("catalog_unavailable");
        }
        Ok::<_, Response<RespBody>>(json_response(StatusCode::OK, &resp))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_post_combo_suggestions_save(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if !is_valid_identifier(&id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "id is required" }),
        );
    }
    let Some(combo) = body.get("combo").filter(|v| v.is_object()).cloned() else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "combo object is required" }),
        );
    };
    match ctx.store.mutate_config(|cfg| {
        let combos = cfg
            .entry("combos")
            .or_insert_with(|| Value::Object(Map::new()));
        if !combos.is_object() {
            *combos = Value::Object(Map::new());
        }
        let map = combos.as_object_mut().expect("object");
        if map.contains_key(&id) {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": format!("combo \"{id}\" already exists"), "code": "combo_exists" }),
            ));
        }
        map.insert(id.clone(), combo.clone());
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "success": true,
                "id": id,
                "model": combo_public_model_id(&id, &combo),
                "catalogRefresh": catalog_refresh_disposition(ctx),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}
