//! P13-41 (Part 2): Provider API Key Pool & Keychain Status Routes.
//!
//! Covers `GET/POST/DELETE /api/providers/keys`, `PUT /api/providers/keys/{active,alias,pause}`,
//! and `GET/POST /api/providers/keychain`. Keychain-backed entries report explicit unreadable
//! reasons (never `501`), and raw provider secrets are always masked.

use std::fmt::Write as _;

use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, is_valid_identifier, map_store_error, parse_json_object,
    query_param,
};
use crate::state::unix_now_ms;

pub fn handle_provider_key_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/providers/keys") => Some(handle_get_provider_keys(ctx, req)),
        (&Method::POST, "/api/providers/keys") => Some(handle_post_provider_keys(ctx, req)),
        (&Method::DELETE, "/api/providers/keys") => Some(handle_delete_provider_keys(ctx, req)),
        (&Method::PUT, "/api/providers/keys/active") => {
            Some(handle_put_provider_key_active(ctx, req))
        }
        (&Method::PUT, "/api/providers/keys/alias") => {
            Some(handle_put_provider_key_alias(ctx, req))
        }
        (&Method::PUT, "/api/providers/keys/pause") => {
            Some(handle_put_provider_key_pause(ctx, req))
        }
        (&Method::GET, "/api/providers/keychain") => Some(handle_get_provider_keychain(ctx, req)),
        (&Method::POST, "/api/providers/keychain") => Some(handle_post_provider_keychain(ctx, req)),
        _ => None,
    }
}

pub fn mask_provider_api_key(value: &str) -> String {
    if is_env_reference(value) || value.starts_with("keychain:") || value.starts_with("gcp-sa:") {
        return value.to_owned();
    }
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= 8 {
        return "****".to_owned();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}****{tail}")
}

fn is_env_reference(value: &str) -> bool {
    let Some(rest) = value.strip_prefix('$') else {
        return false;
    };
    let inner = rest
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(rest);
    !inner.is_empty()
        && inner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn deterministic_key_id(key: &str) -> String {
    let digest = Sha256::digest(key.as_bytes());
    let mut out = String::with_capacity(8);
    for b in &digest[..4] {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_keychain_marker(k: &str) -> bool {
    k.starts_with("keychain:") || k.starts_with("gcp-sa:")
}

fn provider_store_kind(prov: &Map<String, Value>) -> &'static str {
    let mut keys: Vec<&str> = Vec::new();
    if let Some(k) = prov
        .get("apiKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        keys.push(k);
    }
    if let Some(pool) = prov.get("apiKeyPool").and_then(Value::as_array) {
        for item in pool {
            if let Some(k) = item
                .get("key")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                keys.push(k);
            }
        }
    }
    if keys.is_empty() {
        return "none";
    }
    if keys.iter().all(|k| is_keychain_marker(k)) {
        return "keychain";
    }
    if keys.iter().all(|k| is_env_reference(k)) {
        return "env";
    }
    "file"
}

fn handle_get_provider_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let name = query_param(req.query, "name").unwrap_or_default();
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(prov) = cfg
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(&name))
        .and_then(Value::as_object)
    else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "unknown provider" }),
        );
    };
    let active_id = prov
        .get("activeApiKeyId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut keys = Vec::new();
    if let Some(pool) = prov.get("apiKeyPool").and_then(Value::as_array) {
        for item in pool {
            let Some(obj) = item.as_object() else {
                continue;
            };
            let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
            let raw_key = obj.get("key").and_then(Value::as_str).unwrap_or("");
            let mut row = json!({
                "id": id,
                "masked": mask_provider_api_key(raw_key),
                "active": active_id.as_deref() == Some(id),
                "quotaMode": "unsupported",
                "quotaUnknownReason": "no_balance_source",
                "circuitState": "closed",
            });
            if let Some(label) = obj.get("label").and_then(Value::as_str) {
                row["label"] = Value::String(label.to_owned());
            }
            if obj.get("disabled").and_then(Value::as_bool) == Some(true) {
                row["disabled"] = Value::Bool(true);
            }
            if raw_key.starts_with("keychain:") && !ctx.keychain_available {
                row["keychainUnreadable"] = Value::Bool(true);
                row["keychainUnreadableReason"] =
                    Value::String(ctx.keychain_unavailable_reason.clone());
            }
            keys.push(row);
        }
    } else if let Some(single) = prov
        .get("apiKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let mut row = json!({
            "id": "default",
            "masked": mask_provider_api_key(single),
            "active": true,
            "quotaMode": "unsupported",
            "quotaUnknownReason": "no_balance_source",
            "circuitState": "closed",
        });
        if single.starts_with("keychain:") && !ctx.keychain_available {
            row["keychainUnreadable"] = Value::Bool(true);
            row["keychainUnreadableReason"] =
                Value::String(ctx.keychain_unavailable_reason.clone());
        }
        keys.push(row);
    }
    let resolved_active = active_id.or_else(|| {
        keys.first()
            .and_then(|k| k.get("id").and_then(Value::as_str))
            .map(str::to_owned)
    });
    json_response(
        StatusCode::OK,
        &json!({ "activeId": resolved_active, "keys": keys }),
    )
}

fn handle_post_provider_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let key = body
        .get("key")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if key.is_empty() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "key is required" }),
        );
    }
    if key.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "key must not contain control characters or line breaks" }),
        );
    }
    let label = body
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let new_id = deterministic_key_id(&key);

    match ctx.store.mutate_config(|cfg| {
        let Some(prov) = cfg
            .get_mut("providers")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut(&name))
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown provider" }),
            ));
        };
        if matches!(
            prov.get("authMode").and_then(Value::as_str),
            Some("oauth" | "forward")
        ) {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "provider authMode does not accept API keys" }),
            ));
        }
        let legacy_key = prov
            .get("apiKey")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let pool = prov
            .entry("apiKeyPool")
            .or_insert_with(|| Value::Array(Vec::new()));
        if !pool.is_array() {
            *pool = Value::Array(Vec::new());
        }
        let arr = pool.as_array_mut().expect("array");
        // Seed legacy single `apiKey` into the pool before appending so it is never lost.
        if arr.is_empty()
            && let Some(prev) = legacy_key
            && prev != key
        {
            arr.push(json!({
                "id": deterministic_key_id(&prev),
                "key": prev,
                "addedAt": unix_now_ms(),
            }));
        }
        if let Some(existing) = arr
            .iter_mut()
            .find(|item| item.get("id").and_then(Value::as_str) == Some(new_id.as_str()))
            .and_then(Value::as_object_mut)
        {
            if let Some(lbl) = &label {
                existing.insert("label".to_owned(), Value::String(lbl.clone()));
            }
        } else {
            let mut row = json!({ "id": new_id, "key": key, "addedAt": unix_now_ms() });
            if let Some(lbl) = &label {
                row["label"] = Value::String(lbl.clone());
            }
            arr.push(row);
        }
        prov.insert("activeApiKeyId".to_owned(), Value::String(new_id.clone()));
        prov.insert("apiKey".to_owned(), Value::String(key.clone()));
        Ok(json_response(
            StatusCode::CREATED,
            &json!({ "ok": true, "id": new_id }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_delete_provider_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let name = query_param(req.query, "name").unwrap_or_default();
    let id = query_param(req.query, "id").unwrap_or_default();
    if id.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "missing id" }));
    }
    match ctx.store.mutate_config(|cfg| {
        let Some(prov) = cfg
            .get_mut("providers")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut(&name))
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown provider" }),
            ));
        };
        let replacement = {
            let Some(pool) = prov.get_mut("apiKeyPool").and_then(Value::as_array_mut) else {
                return Err(json_response(
                    StatusCode::NOT_FOUND,
                    &json!({ "error": "key not found" }),
                ));
            };
            let before = pool.len();
            pool.retain(|item| item.get("id").and_then(Value::as_str) != Some(id.as_str()));
            if pool.len() == before {
                return Err(json_response(
                    StatusCode::NOT_FOUND,
                    &json!({ "error": "key not found" }),
                ));
            }
            pool.first().map(|first| {
                (
                    first.get("id").and_then(Value::as_str).map(str::to_owned),
                    first.get("key").and_then(Value::as_str).map(str::to_owned),
                )
            })
        };
        if prov.get("activeApiKeyId").and_then(Value::as_str) == Some(id.as_str()) {
            match replacement {
                Some((fid, fkey)) => {
                    if let Some(fid) = fid {
                        prov.insert("activeApiKeyId".to_owned(), Value::String(fid));
                    }
                    if let Some(fkey) = fkey {
                        prov.insert("apiKey".to_owned(), Value::String(fkey));
                    }
                }
                None => {
                    prov.remove("activeApiKeyId");
                    prov.remove("apiKey");
                }
            }
        }
        Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_provider_key_active(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if id.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "missing id" }));
    }
    match ctx.store.mutate_config(|cfg| {
        let Some(prov) = cfg
            .get_mut("providers")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut(&name))
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown provider" }),
            ));
        };
        let found_key = prov
            .get("apiKeyPool")
            .and_then(Value::as_array)
            .and_then(|pool| {
                pool.iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
            })
            .and_then(|item| item.get("key").and_then(Value::as_str))
            .map(str::to_owned);
        let Some(next_key) = found_key else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        prov.insert("activeApiKeyId".to_owned(), Value::String(id.clone()));
        prov.insert("apiKey".to_owned(), Value::String(next_key));
        Ok(json_response(
            StatusCode::OK,
            &json!({ "ok": true, "name": name, "activeId": id }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_provider_key_alias(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let id = body
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    if id.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "missing id" }));
    }
    let Some(raw_alias) = body.get("alias").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "alias must be at most 80 printable characters" }),
        );
    };
    let alias = raw_alias.trim();
    if alias.chars().count() > 80 || alias.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "alias must be at most 80 printable characters" }),
        );
    }
    let alias_owned = alias.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(entry) = cfg
            .get_mut("providers")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut(&name))
            .and_then(Value::as_object_mut)
            .and_then(|p| p.get_mut("apiKeyPool"))
            .and_then(Value::as_array_mut)
            .and_then(|pool| {
                pool.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        if alias_owned.is_empty() {
            entry.remove("label");
        } else {
            entry.insert("label".to_owned(), Value::String(alias_owned.clone()));
        }
        let alias_val = (!alias_owned.is_empty()).then_some(alias_owned.clone());
        Ok(json_response(
            StatusCode::OK,
            &json!({ "ok": true, "name": name, "id": id, "alias": alias_val }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_put_provider_key_pause(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "body must be an object" }),
        );
    };
    let (Some(name), Some(id), Some(paused)) = (
        body.get("name").and_then(Value::as_str),
        body.get("id").and_then(Value::as_str),
        body.get("paused").and_then(Value::as_bool),
    ) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "name, id and paused required" }),
        );
    };
    let name_owned = name.to_owned();
    let id_owned = id.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(prov) = cfg
            .get_mut("providers")
            .and_then(Value::as_object_mut)
            .and_then(|m| m.get_mut(&name_owned))
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "unknown provider" }),
            ));
        };
        let Some(entry) = prov
            .get_mut("apiKeyPool")
            .and_then(Value::as_array_mut)
            .and_then(|pool| {
                pool.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        if paused {
            entry.insert("disabled".to_owned(), Value::Bool(true));
        } else {
            entry.remove("disabled");
        }
        Ok(json_response(
            StatusCode::OK,
            &json!({ "ok": true, "name": name_owned, "id": id_owned, "paused": paused }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_get_provider_keychain(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let name = query_param(req.query, "name").unwrap_or_default();
    if name.is_empty() || !is_valid_identifier(&name) {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "unknown provider" }),
        );
    }
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(prov) = cfg
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(&name))
        .and_then(Value::as_object)
    else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "unknown provider" }),
        );
    };
    let mut out = json!({
        "name": name,
        "store": provider_store_kind(prov),
        "keychainAvailable": ctx.keychain_available,
    });
    if !ctx.keychain_available {
        out["keychainUnavailableReason"] = Value::String(ctx.keychain_unavailable_reason.clone());
    }
    json_response(StatusCode::OK, &out)
}

fn handle_post_provider_keychain(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(prov) = cfg
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|m| m.get(&name))
        .and_then(Value::as_object)
    else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "unknown provider" }),
        );
    };
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    if action != "store" && action != "restore" {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "action must be store or restore" }),
        );
    }
    if !ctx.keychain_available {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "name": name,
                "store": provider_store_kind(prov),
                "error": ctx.keychain_unavailable_reason,
                "code": "keychain_unreadable",
                "keychainUnavailableReason": ctx.keychain_unavailable_reason,
            }),
        );
    }
    let Some(handler) = &ctx.keychain_action else {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "name": name,
                "store": provider_store_kind(prov),
                "error": ctx.keychain_unavailable_reason,
                "code": "keychain_unreadable",
                "keychainUnavailableReason": ctx.keychain_unavailable_reason,
            }),
        );
    };
    match handler(&name, action) {
        Ok(mut result) => {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("name".to_owned(), Value::String(name.clone()));
                obj.entry("store".to_owned())
                    .or_insert_with(|| Value::String(provider_store_kind(prov).to_owned()));
            }
            json_response(StatusCode::OK, &result)
        }
        Err((status_code, msg)) => {
            let st = StatusCode::from_u16(status_code).unwrap_or(StatusCode::CONFLICT);
            json_response(st, &json!({ "error": msg }))
        }
    }
}
