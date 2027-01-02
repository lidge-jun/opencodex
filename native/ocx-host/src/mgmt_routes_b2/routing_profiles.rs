//! P13-40 (Part 2): Routing Profiles, Dry-Run Switch-Blocker Reporting & Routing Analytics.
//!
//! Covers `GET/PUT/DELETE /api/routing-profiles`, `POST /api/routing-profiles/dry-run`,
//! and `GET /api/routing-analytics`.

use std::collections::HashSet;

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::routing::compute_revision;
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, catalog_refresh_disposition, is_valid_identifier,
    map_store_error, parse_json_object, query_param,
};

const MAX_ANALYTICS_ROWS: i64 = 5000;
const DEFAULT_ANALYTICS_ROWS: i64 = 500;

pub fn handle_routing_profile_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/routing-profiles") => Some(handle_get_routing_profiles(ctx)),
        (&Method::PUT, "/api/routing-profiles") => Some(handle_put_routing_profile(ctx, req)),
        (&Method::DELETE, "/api/routing-profiles") => Some(handle_delete_routing_profile(ctx, req)),
        (&Method::POST, "/api/routing-profiles/dry-run") => {
            Some(handle_post_routing_profile_dry_run(ctx, req))
        }
        (&Method::GET, "/api/routing-analytics") => Some(handle_get_routing_analytics(ctx, req)),
        _ => None,
    }
}

fn policy_public_model_id(id: &str, profile: &Value) -> String {
    profile
        .get("alias")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map_or_else(|| format!("policy/{id}"), str::to_owned)
}

fn evaluate_switch_blockers(cfg: &Map<String, Value>, profile: &Value) -> Vec<Value> {
    let mut blockers = Vec::new();
    let providers = cfg.get("providers").and_then(Value::as_object);
    let candidates = profile
        .get("candidates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if candidates.is_empty() {
        blockers.push(json!({
            "code": "no_candidates",
            "message": "routing profile defines no candidates",
        }));
        return blockers;
    }
    let mut viable = 0usize;
    for cand in &candidates {
        let prov = cand.get("provider").and_then(Value::as_str).unwrap_or("");
        let model = cand.get("model").and_then(Value::as_str).unwrap_or("");
        let Some(p_obj) = providers
            .and_then(|p| p.get(prov))
            .and_then(Value::as_object)
        else {
            blockers.push(json!({
                "code": "unknown_provider",
                "provider": prov,
                "model": model,
                "message": format!("candidate provider \"{prov}\" is not configured"),
            }));
            continue;
        };
        if p_obj.get("disabled").and_then(Value::as_bool) == Some(true) {
            blockers.push(json!({
                "code": "provider_disabled",
                "provider": prov,
                "model": model,
                "message": format!("candidate provider \"{prov}\" is disabled"),
            }));
            continue;
        }
        viable += 1;
    }
    if viable == 0 {
        blockers.push(json!({
            "code": "no_viable_candidates",
            "message": "no configured, enabled candidate is eligible for switching",
        }));
    }
    blockers
}

fn profile_dto(cfg: &Map<String, Value>, id: &str, profile: &Value) -> Value {
    let alias = profile
        .get("alias")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let blockers = evaluate_switch_blockers(cfg, profile);
    let mut out = json!({
        "id": id,
        "alias": alias,
        "model": policy_public_model_id(id, profile),
        "revision": compute_revision(profile),
        "candidates": profile.get("candidates").cloned().unwrap_or_else(|| json!([])),
        "require": profile.get("require").cloned().unwrap_or_else(|| json!({})),
        "optimize": profile.get("optimize").cloned().unwrap_or_else(|| json!("balanced")),
        "limits": profile.get("limits").cloned().unwrap_or_else(|| json!({})),
        "unknownEvidence": profile.get("unknownEvidence").cloned().unwrap_or_else(|| json!("deprioritize")),
        "switchBlockers": blockers,
    });
    if let Some(compat) = profile.get("compatibility") {
        out["compatibility"] = compat.clone();
    }
    out
}

fn handle_get_routing_profiles(ctx: &Batch2Context) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let mut profiles = Vec::new();
    if let Some(map) = cfg.get("routingProfiles").and_then(Value::as_object) {
        let mut ids: Vec<&String> = map.keys().collect();
        ids.sort();
        for id in ids {
            profiles.push(profile_dto(&cfg, id, &map[id]));
        }
    }
    json_response(StatusCode::OK, &json!({ "profiles": profiles }))
}

fn validate_routing_profile_payload(profile: &Value) -> Vec<Value> {
    let mut issues = Vec::new();
    let Some(obj) = profile.as_object() else {
        issues.push(json!({ "path": "profile", "message": "profile must be an object" }));
        return issues;
    };
    let Some(cands) = obj.get("candidates").and_then(Value::as_array) else {
        issues.push(
            json!({ "path": "candidates", "message": "candidates must be a non-empty array" }),
        );
        return issues;
    };
    if cands.is_empty() {
        issues.push(
            json!({ "path": "candidates", "message": "candidates must be a non-empty array" }),
        );
    }
    for (idx, c) in cands.iter().enumerate() {
        let prov = c.get("provider").and_then(Value::as_str).unwrap_or("");
        let model = c.get("model").and_then(Value::as_str).unwrap_or("");
        if prov.trim().is_empty() || model.trim().is_empty() {
            issues.push(json!({
                "path": format!("candidates[{idx}]"),
                "message": "each candidate requires non-empty provider and model strings",
            }));
        }
    }
    issues
}

fn check_model_map_collision(
    cfg: &Map<String, Value>,
    old_public: &str,
    new_public: &str,
) -> Option<String> {
    if old_public == new_public {
        return None;
    }
    let map = cfg
        .get("claudeCode")
        .and_then(|c| c.get("modelMap"))
        .and_then(Value::as_object)?;
    let old_target = map.get(old_public)?.as_str()?;
    let new_target = map.get(new_public)?.as_str()?;
    if old_target != new_target {
        return Some(format!(
            "modelMap already maps \"{new_public}\" to \"{new_target}\"; renaming \"{old_public}\" would drop one mapping. Resolve the conflict and retry."
        ));
    }
    None
}

fn migrate_profile_model_references(
    cfg: &mut Map<String, Value>,
    old_public: &str,
    new_public: &str,
) {
    if old_public == new_public {
        return;
    }
    for list_key in ["disabledModels", "subagentModels", "subagentModelFallback"] {
        if let Some(arr) = cfg.get_mut(list_key).and_then(Value::as_array_mut) {
            let mut seen = HashSet::new();
            let mut next = Vec::with_capacity(arr.len());
            for item in arr.iter() {
                if let Some(s) = item.as_str() {
                    let mapped = if s == old_public { new_public } else { s };
                    if seen.insert(mapped.to_owned()) {
                        next.push(Value::String(mapped.to_owned()));
                    }
                } else {
                    next.push(item.clone());
                }
            }
            *arr = next;
        }
    }
    if cfg.get("injectionModel").and_then(Value::as_str) == Some(old_public) {
        cfg.insert(
            "injectionModel".to_owned(),
            Value::String(new_public.to_owned()),
        );
    }
    if let Some(sc) = cfg
        .get_mut("shadowCallIntercept")
        .and_then(Value::as_object_mut)
        && sc.get("model").and_then(Value::as_str) == Some(old_public)
    {
        sc.insert("model".to_owned(), Value::String(new_public.to_owned()));
    }
    if let Some(cc) = cfg.get_mut("claudeCode").and_then(Value::as_object_mut) {
        for field in ["model", "smallFastModel"] {
            if cc.get(field).and_then(Value::as_str) == Some(old_public) {
                cc.insert(field.to_owned(), Value::String(new_public.to_owned()));
            }
        }
        if let Some(tiers) = cc.get_mut("tierModels").and_then(Value::as_object_mut) {
            for val in tiers.values_mut() {
                if val.as_str() == Some(old_public) {
                    *val = Value::String(new_public.to_owned());
                }
            }
        }
        if let Some(mm) = cc.get_mut("modelMap").and_then(Value::as_object_mut) {
            let entries: Vec<(String, Value)> = mm
                .iter()
                .map(|(k, v)| {
                    let nk = if k == old_public {
                        new_public.to_owned()
                    } else {
                        k.clone()
                    };
                    let nv = if v.as_str() == Some(old_public) {
                        Value::String(new_public.to_owned())
                    } else {
                        v.clone()
                    };
                    (nk, nv)
                })
                .collect();
            mm.clear();
            for (k, v) in entries {
                mm.insert(k, v);
            }
        }
        if let Some(imm) = cc
            .get_mut("intercept")
            .and_then(Value::as_object_mut)
            .and_then(|i| i.get_mut("modelMap"))
            .and_then(Value::as_object_mut)
        {
            for val in imm.values_mut() {
                if val.as_str() == Some(old_public) {
                    *val = Value::String(new_public.to_owned());
                }
            }
        }
    }
}

fn handle_put_routing_profile(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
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
    if id.is_empty() || !is_valid_identifier(&id) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "missing_profile_id", "message": "id is required" } }),
        );
    }
    let mode = match body.get("mode").and_then(Value::as_str) {
        Some("create") => "create",
        Some("update") => "update",
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": { "code": "invalid_profile_mode", "message": "mode must be create or update" } }),
            );
        }
    };
    let profile_val = body.get("profile").cloned().unwrap_or(Value::Null);
    let issues = validate_routing_profile_payload(&profile_val);
    if !issues.is_empty() {
        let msg = issues[0]
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("invalid routing profile")
            .to_owned();
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_profile", "message": msg, "issues": issues } }),
        );
    }
    let expected_rev = body
        .get("expectedRevision")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    match ctx.store.mutate_config(|cfg| {
        let exists = cfg
            .get("routingProfiles")
            .and_then(Value::as_object)
            .is_some_and(|m| m.contains_key(&id));
        if mode == "create" && exists {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": { "code": "profile_exists", "message": format!("routing profile already exists: {id}") } }),
            ));
        }
        if mode == "update" && !exists {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": { "code": "unknown_profile", "message": format!("unknown routing profile: {id}") } }),
            ));
        }
        let mut alias_migration: Option<(String, String)> = None;
        if mode == "update"
            && let Some(prev) = cfg
                .get("routingProfiles")
                .and_then(Value::as_object)
                .and_then(|m| m.get(&id))
        {
            let cur_rev = compute_revision(prev);
            if let Some(exp) = &expected_rev
                && &cur_rev != exp
            {
                return Err(json_response(
                    StatusCode::CONFLICT,
                    &json!({
                        "error": {
                            "code": "profile_revision_conflict",
                            "message": format!("routing profile {id} changed since it was loaded; reload and retry"),
                            "currentRevision": cur_rev,
                        }
                    }),
                ));
            }
            let old_pub = policy_public_model_id(&id, prev);
            let new_pub = policy_public_model_id(&id, &profile_val);
            if let Some(collision) = check_model_map_collision(cfg, &old_pub, &new_pub) {
                return Err(json_response(
                    StatusCode::CONFLICT,
                    &json!({ "error": { "code": "alias_reference_conflict", "message": collision } }),
                ));
            }
            if old_pub != new_pub {
                alias_migration = Some((old_pub, new_pub));
            }
        }
        let map = cfg
            .entry("routingProfiles")
            .or_insert_with(|| Value::Object(Map::new()));
        if !map.is_object() {
            *map = Value::Object(Map::new());
        }
        map.as_object_mut()
            .expect("object")
            .insert(id.clone(), profile_val.clone());
        if let Some((old_pub, new_pub)) = alias_migration {
            migrate_profile_model_references(cfg, &old_pub, &new_pub);
        }
        let dto = profile_dto(cfg, &id, &profile_val);
        let model = dto["model"].clone();
        Ok(json_response(
            StatusCode::OK,
            &json!({
                "success": true,
                "id": id,
                "model": model,
                "profile": dto,
                "catalogRefresh": catalog_refresh_disposition(ctx),
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_delete_routing_profile(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let id = query_param(req.query, "id").unwrap_or_default();
    if id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "id query param is required" }),
        );
    }
    match ctx.store.mutate_config(|cfg| {
        let Some(map) = cfg
            .get_mut("routingProfiles")
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown routing profile" }),
            ));
        };
        if map.remove(&id).is_none() {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown routing profile" }),
            ));
        }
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

fn handle_post_routing_profile_dry_run(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        );
    };
    let profile_id = body
        .get("profile")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if profile_id.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "missing_profile", "message": "profile is required" } }),
        );
    }
    if let Some(ev) = body.get("evidence")
        && !ev.is_object()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_evidence", "message": "evidence must be an object" } }),
        );
    }
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(profile) = cfg
        .get("routingProfiles")
        .and_then(Value::as_object)
        .and_then(|m| m.get(&profile_id))
    else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": { "code": "unknown_profile", "message": format!("unknown routing profile: {profile_id}") } }),
        );
    };
    let blockers = evaluate_switch_blockers(&cfg, profile);
    let providers = cfg.get("providers").and_then(Value::as_object);
    let mut selected: Option<Value> = None;
    let mut trace = Vec::new();
    let blocked_providers: HashSet<String> = blockers
        .iter()
        .filter_map(|b| b.get("provider").and_then(Value::as_str).map(str::to_owned))
        .collect();
    if let Some(cands) = profile.get("candidates").and_then(Value::as_array) {
        for cand in cands {
            let prov = cand.get("provider").and_then(Value::as_str).unwrap_or("");
            let model = cand.get("model").and_then(Value::as_str).unwrap_or("");
            let enabled = providers
                .and_then(|p| p.get(prov))
                .and_then(Value::as_object)
                .is_some_and(|o| o.get("disabled").and_then(Value::as_bool) != Some(true));
            let excluded = !enabled || blocked_providers.contains(prov);
            if !excluded && selected.is_none() {
                selected = Some(json!({ "provider": prov, "model": model }));
            }
            trace.push(json!({
                "provider": prov,
                "model": model,
                "eligible": !excluded,
                "exclusions": if excluded { json!(["provider_unavailable"]) } else { json!([]) },
            }));
        }
    }
    json_response(
        StatusCode::OK,
        &json!({
            "profileId": profile_id,
            "selected": selected,
            "switchBlockers": blockers,
            "trace": trace,
        }),
    )
}

fn parse_query_int(raw: Option<String>) -> Result<Option<i64>, ()> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(());
    }
    trimmed.parse::<i64>().map(Some).map_err(|_| ())
}

fn handle_get_routing_analytics(
    _ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(from) = parse_query_int(query_param(req.query, "from")) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_from", "message": "from must be an integer timestamp" } }),
        );
    };
    let Ok(to) = parse_query_int(query_param(req.query, "to")) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_to", "message": "to must be an integer timestamp" } }),
        );
    };
    if let (Some(f), Some(t)) = (from, to)
        && f > t
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_range", "message": "from must not be after to" } }),
        );
    }
    let Ok(limit_opt) = parse_query_int(query_param(req.query, "limit")) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_limit", "message": "limit must be an integer" } }),
        );
    };
    let max_rows = limit_opt.unwrap_or(DEFAULT_ANALYTICS_ROWS);
    if !(1..=MAX_ANALYTICS_ROWS).contains(&max_rows) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": { "code": "invalid_limit", "message": format!("limit must be between 1 and {MAX_ANALYTICS_ROWS}") } }),
        );
    }
    json_response(
        StatusCode::OK,
        &json!({
            "totalDecisions": 0,
            "maxRows": max_rows,
            "byProvider": [],
            "byModel": [],
            "byProfile": [],
            "fallbackRate": 0,
        }),
    )
}
