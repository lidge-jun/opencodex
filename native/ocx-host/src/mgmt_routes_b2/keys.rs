//! P13-41 (Part 1): Data API Keys (`GET/POST/PATCH/DELETE /api/keys`,
//! `POST /api/keys/reveal`, `POST/DELETE /api/keys/rotate`, `POST /api/keys/rotate/commit`).
//!
//! Security & round-trip invariants:
//! - ZERO raw key secrets outside `POST /api/keys/reveal` (and one-time creation/rotation).
//! - `POST /api/keys/reveal` requires an operator-authorized `GuiSession` and sets
//!   `Cache-Control: no-store`.
//! - Created keys use exact TS `OcxApiKeyEntry` shape (`id`, `name`, `key`, `createdAt`)
//!   and round-trip cleanly into TS `loadConfig()`.

use std::fmt::Write as _;

use hyper::header::{CACHE_CONTROL, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::auth::principal::ManagementPrincipal;
use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{Batch2Context, Batch2Request, map_store_error, parse_json_object};
use crate::secret::constant_time_eq_bytes;
use crate::security::generate_uuid_v4;
use crate::state::{now_iso8601_utc, unix_now_ms};

const API_KEY_ROTATION_TTL_MS: i64 = 10 * 60_000;

pub fn handle_data_key_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/keys") => Some(handle_get_keys(ctx)),
        (&Method::POST, "/api/keys") => Some(handle_post_keys(ctx, req)),
        (&Method::PATCH, "/api/keys") => Some(handle_patch_keys(ctx, req)),
        (&Method::DELETE, "/api/keys") => Some(handle_delete_keys(ctx, req)),
        (&Method::POST, "/api/keys/reveal") => Some(handle_post_keys_reveal(ctx, req)),
        (&Method::POST, "/api/keys/rotate") => Some(handle_post_keys_rotate(ctx, req)),
        (&Method::POST, "/api/keys/rotate/commit") => {
            Some(handle_post_keys_rotate_commit(ctx, req))
        }
        (&Method::DELETE, "/api/keys/rotate") => Some(handle_delete_keys_rotate(ctx, req)),
        _ => None,
    }
}

fn generate_data_api_key() -> Result<String, String> {
    let mut bytes = [0u8; 20];
    getrandom::fill(&mut bytes).map_err(|e| format!("OS CSPRNG failure: {e}"))?;
    let mut out = String::with_capacity("ocx_data_".len() + 40);
    out.push_str("ocx_data_");
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn format_iso_utc_ms(epoch_ms: i64) -> String {
    let secs = epoch_ms.div_euclid(1000);
    let millis = epoch_ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3600;
    let minute = (sod % 3600) / 60;
    let second = sod % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Parse an ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)`) into UTC epoch ms.
fn parse_iso_utc_ms(raw: &str) -> Option<i64> {
    let (date_part, rest) = raw.split_once('T')?;
    let mut d_it = date_part.split('-');
    let year: i64 = d_it.next()?.parse().ok()?;
    let month: u32 = d_it.next()?.parse().ok()?;
    let day: u32 = d_it.next()?.parse().ok()?;
    if d_it.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let (time_part, offset_secs) = if let Some(t) = rest.strip_suffix('Z') {
        (t, 0i64)
    } else if let Some(pos) = rest.rfind(['+', '-']) {
        let (t, tz) = rest.split_at(pos);
        let sign = if tz.starts_with('-') { -1i64 } else { 1i64 };
        let (oh, om) = tz[1..].split_once(':')?;
        let hrs: i64 = oh.parse().ok()?;
        let mins: i64 = om.parse().ok()?;
        if hrs > 23 || mins > 59 {
            return None;
        }
        (t, sign * (hrs * 3600 + mins * 60))
    } else {
        return None;
    };
    let (hms, ms) = match time_part.split_once('.') {
        Some((hms, frac)) => {
            if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let padded = format!("{frac:0<3}");
            let ms: i64 = padded[..3].parse().ok()?;
            (hms, ms)
        }
        None => (time_part, 0),
    };
    let mut t_it = hms.split(':');
    let hour: i64 = t_it.next()?.parse().ok()?;
    let minute: i64 = t_it.next()?.parse().ok()?;
    let second: i64 = t_it.next()?.parse().ok()?;
    if t_it.next().is_some() || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + u64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    secs.checked_mul(1000)?.checked_add(ms)
}

fn pending_rotation_expires_ms(pending: &Map<String, Value>) -> Option<i64> {
    pending
        .get("expiresAt")
        .and_then(Value::as_str)
        .and_then(parse_iso_utc_ms)
}

fn validate_key_name(raw: Option<&Value>, required: bool) -> Result<String, &'static str> {
    let Some(val) = raw else {
        return if required {
            Err("name required")
        } else {
            Ok(String::new())
        };
    };
    if val.is_null() {
        return if required {
            Err("name required")
        } else {
            Ok(String::new())
        };
    }
    let Some(s) = val.as_str() else {
        return Err("name must be a string");
    };
    if s.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("invalid name");
    }
    let trimmed = s.trim();
    if required && trimmed.is_empty() {
        return Err("name required");
    }
    if trimmed.chars().count() > 64 {
        return Err("name too long");
    }
    Ok(trimmed.to_owned())
}

fn validate_allowed_models(raw: &Value) -> Result<Vec<String>, &'static str> {
    let Some(arr) = raw.as_array() else {
        return Err("allowedModels must be an array of non-empty model strings");
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err("allowedModels must contain only non-empty strings");
        };
        if s.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err("allowedModels entries must not contain control characters");
        }
        let trimmed = s.trim();
        if trimmed.is_empty() || trimmed.chars().count() > 256 {
            return Err(
                "allowedModels entries must be non-empty strings of at most 256 characters",
            );
        }
        out.push(trimmed.to_owned());
    }
    Ok(out)
}

fn data_key_prefix(raw_key: &str) -> String {
    let prefix: String = raw_key.chars().take(17).collect();
    format!("{prefix}...")
}

fn handle_get_keys(ctx: &Batch2Context) -> Response<RespBody> {
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let mut views = Vec::new();
    if let Some(arr) = cfg.get("apiKeys").and_then(Value::as_array) {
        for entry in arr {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
            let name = obj.get("name").and_then(Value::as_str).unwrap_or("");
            let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
            let created_at = obj.get("createdAt").and_then(Value::as_str).unwrap_or("");
            let mut view = json!({
                "id": id,
                "name": name,
                "prefix": data_key_prefix(key),
                "createdAt": created_at,
                "usage": { "requests7d": 0, "totalRequests": 0 },
            });
            if let Some(disabled) = obj.get("disabled") {
                view["disabled"] = disabled.clone();
            }
            if let Some(models) = obj.get("allowedModels") {
                view["allowedModels"] = models.clone();
            }
            if let Some(rot) = obj.get("pendingRotation").and_then(Value::as_object) {
                view["pendingRotation"] = json!({
                    "id": rot.get("id").cloned().unwrap_or(Value::Null),
                    "createdAt": rot.get("createdAt").cloned().unwrap_or(Value::Null),
                    "expiresAt": rot.get("expiresAt").cloned().unwrap_or(Value::Null),
                });
            }
            views.push(view);
        }
    }
    json_response(
        StatusCode::OK,
        &json!({
            "keys": views,
            "authMatrix": {
                "dataPlane": "api-key",
                "managementPlane": "admin-token-or-gui-session",
            },
        }),
    )
}

fn handle_post_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let name = match validate_key_name(body.get("name"), false) {
        Ok(n) if n.is_empty() => "default".to_owned(),
        Ok(n) => n,
        Err(msg) => return json_response(StatusCode::BAD_REQUEST, &json!({ "error": msg })),
    };
    if let Some(d) = body.get("disabled")
        && !d.is_boolean()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "disabled must be a boolean" }),
        );
    }
    let id = match generate_uuid_v4() {
        Ok(u) => u,
        Err(e) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": e.to_string() }),
            );
        }
    };
    let secret = match generate_data_api_key() {
        Ok(k) => k,
        Err(e) => return json_response(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": e })),
    };
    let created_at = now_iso8601_utc();

    let mut entry = Map::new();
    entry.insert("id".to_owned(), Value::String(id));
    entry.insert("name".to_owned(), Value::String(name));
    entry.insert("key".to_owned(), Value::String(secret));
    entry.insert("createdAt".to_owned(), Value::String(created_at));
    if body.get("disabled").and_then(Value::as_bool) == Some(true) {
        entry.insert("disabled".to_owned(), Value::Bool(true));
    }
    if let Some(models) = body.get("allowedModels") {
        let validated = match validate_allowed_models(models) {
            Ok(v) => v,
            Err(msg) => return json_response(StatusCode::BAD_REQUEST, &json!({ "error": msg })),
        };
        entry.insert("allowedModels".to_owned(), json!(validated));
    }

    let entry_val = Value::Object(entry);
    match ctx.store.mutate_config(|cfg| {
        let arr = cfg
            .entry("apiKeys")
            .or_insert_with(|| Value::Array(Vec::new()));
        if !arr.is_array() {
            *arr = Value::Array(Vec::new());
        }
        arr.as_array_mut().expect("array").push(entry_val.clone());
        Ok::<_, Response<RespBody>>(json_response(StatusCode::CREATED, &entry_val))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_patch_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let Some(id) = body
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "id required" }));
    };
    let renaming = body.contains_key("name");
    let new_name = if renaming {
        match validate_key_name(body.get("name"), true) {
            Ok(n) => Some(n),
            Err(msg) => return json_response(StatusCode::BAD_REQUEST, &json!({ "error": msg })),
        }
    } else {
        None
    };
    let has_disabled = body.contains_key("disabled");
    if has_disabled && !body.get("disabled").is_some_and(Value::is_boolean) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "disabled must be a boolean" }),
        );
    }
    let has_models = body.contains_key("allowedModels");
    let validated_models: Option<Option<Vec<String>>> = if has_models {
        match body.get("allowedModels") {
            Some(Value::Null) => Some(None),
            Some(v) => match validate_allowed_models(v) {
                Ok(list) => Some(Some(list)),
                Err(msg) => {
                    return json_response(StatusCode::BAD_REQUEST, &json!({ "error": msg }));
                }
            },
            None => None,
        }
    } else {
        None
    };
    if !renaming && !has_disabled && !has_models {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "name or a policy field required" }),
        );
    }
    let id_owned = id.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(entry) = cfg
            .get_mut("apiKeys")
            .and_then(Value::as_array_mut)
            .and_then(|arr| {
                arr.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        if let Some(n) = &new_name {
            entry.insert("name".to_owned(), Value::String(n.clone()));
        }
        if let Some(d) = body.get("disabled").and_then(Value::as_bool) {
            if d {
                entry.insert("disabled".to_owned(), Value::Bool(true));
            } else {
                entry.remove("disabled");
            }
        }
        if let Some(m) = &validated_models {
            match m {
                None => {
                    entry.remove("allowedModels");
                }
                Some(list) => {
                    entry.insert("allowedModels".to_owned(), json!(list));
                }
            }
        }
        let mut out = json!({
            "id": entry.get("id").cloned().unwrap_or(Value::Null),
            "name": entry.get("name").cloned().unwrap_or(Value::Null),
            "createdAt": entry.get("createdAt").cloned().unwrap_or(Value::Null),
        });
        if let Some(d) = entry.get("disabled") {
            out["disabled"] = d.clone();
        }
        if let Some(m) = entry.get("allowedModels") {
            out["allowedModels"] = m.clone();
        }
        Ok(json_response(StatusCode::OK, &out))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_delete_keys(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let Some(id) = body
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "id required" }));
    };
    let id_owned = id.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(arr) = cfg.get_mut("apiKeys").and_then(Value::as_array_mut) else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        let before = arr.len();
        arr.retain(|item| item.get("id").and_then(Value::as_str) != Some(id_owned.as_str()));
        if arr.len() == before {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        }
        Ok(json_response(StatusCode::OK, &json!({ "success": true })))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_post_keys_reveal(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    if req.principal != ManagementPrincipal::GuiSession {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "dashboard session required" }),
        );
    }
    if !(ctx.can_reveal_data_keys)() {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "operator-authorized dashboard session required" }),
        );
    }
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    if !(ctx.can_reveal_data_keys)() {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "operator-authorized dashboard session required" }),
        );
    }
    let Some(id) = (body.len() == 1)
        .then(|| body.get("id").and_then(Value::as_str))
        .flatten()
        .filter(|s| !s.is_empty())
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let cfg = match ctx.store.read_config() {
        Ok(c) => c,
        Err(err) => return map_store_error(&err),
    };
    let Some(secret) = cfg
        .get("apiKeys")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|item| item.get("id").and_then(Value::as_str) == Some(id))
        })
        .and_then(|item| item.get("key"))
        .and_then(Value::as_str)
    else {
        return json_response(StatusCode::NOT_FOUND, &json!({ "error": "key not found" }));
    };
    let mut resp = json_response(StatusCode::OK, &json!({ "key": secret }));
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn handle_post_keys_rotate(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let Some(id) = (body.len() == 1)
        .then(|| body.get("id").and_then(Value::as_str))
        .flatten()
        .filter(|s| !s.is_empty())
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let now_ms = unix_now_ms();
    let rotation_id = match generate_uuid_v4() {
        Ok(u) => u,
        Err(e) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({ "error": e.to_string() }),
            );
        }
    };
    let new_key = match generate_data_api_key() {
        Ok(k) => k,
        Err(e) => return json_response(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": e })),
    };
    let created_at = format_iso_utc_ms(now_ms);
    let expires_at = format_iso_utc_ms(now_ms + API_KEY_ROTATION_TTL_MS);
    let id_owned = id.to_owned();

    match ctx.store.mutate_config(|cfg| {
        let Some(entry) = cfg
            .get_mut("apiKeys")
            .and_then(Value::as_array_mut)
            .and_then(|arr| {
                arr.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key not found" }),
            ));
        };
        if let Some(pending) = entry.get("pendingRotation").and_then(Value::as_object)
            && pending_rotation_expires_ms(pending).is_some_and(|exp| exp > now_ms)
        {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": "rotation already pending" }),
            ));
        }
        entry.insert(
            "pendingRotation".to_owned(),
            json!({
                "id": rotation_id,
                "key": new_key,
                "createdAt": created_at,
                "expiresAt": expires_at,
            }),
        );
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        Ok(json_response(
            StatusCode::CREATED,
            &json!({
                "id": id_owned,
                "name": name,
                "key": new_key,
                "createdAt": created_at,
                "rotationId": rotation_id,
                "expiresAt": expires_at,
            }),
        ))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_post_keys_rotate_commit(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let (Some(id), Some(rotation_id)) = (
        (body.len() == 2)
            .then(|| body.get("id").and_then(Value::as_str))
            .flatten()
            .filter(|s| !s.is_empty()),
        body.get("rotationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let now_ms = unix_now_ms();
    let id_owned = id.to_owned();
    let rot_owned = rotation_id.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(entry) = cfg
            .get_mut("apiKeys")
            .and_then(Value::as_array_mut)
            .and_then(|arr| {
                arr.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key rotation not found" }),
            ));
        };
        let Some(pending) = entry
            .get("pendingRotation")
            .and_then(Value::as_object)
            .cloned()
        else {
            return Err(json_response(
                StatusCode::NOT_FOUND,
                &json!({ "error": "key rotation not found" }),
            ));
        };
        if pending_rotation_expires_ms(&pending).is_none_or(|exp| exp <= now_ms) {
            entry.remove("pendingRotation");
            // Persist expired rotation cleanup, matching TS commitApiKeyRotation().
            return Ok(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": "rotation expired" }),
            ));
        }
        let stored_id = pending.get("id").and_then(Value::as_str).unwrap_or("");
        if !constant_time_eq_bytes(stored_id.as_bytes(), rot_owned.as_bytes()) {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": "rotation mismatch" }),
            ));
        }
        if let Some(next_key) = pending.get("key").and_then(Value::as_str) {
            entry.insert("key".to_owned(), Value::String(next_key.to_owned()));
        }
        entry.remove("pendingRotation");
        Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}

fn handle_delete_keys_rotate(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let Ok(body) = parse_json_object(req.body) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let (Some(id), Some(rotation_id)) = (
        (body.len() == 2)
            .then(|| body.get("id").and_then(Value::as_str))
            .flatten()
            .filter(|s| !s.is_empty()),
        body.get("rotationId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid body" }));
    };
    let id_owned = id.to_owned();
    let rot_owned = rotation_id.to_owned();
    match ctx.store.mutate_config(|cfg| {
        let Some(entry) = cfg
            .get_mut("apiKeys")
            .and_then(Value::as_array_mut)
            .and_then(|arr| {
                arr.iter_mut()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id_owned.as_str()))
            })
            .and_then(Value::as_object_mut)
        else {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": "key rotation not found or mismatched" }),
            ));
        };
        let stored_id = entry
            .get("pendingRotation")
            .and_then(|p| p.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if stored_id.is_empty()
            || !constant_time_eq_bytes(stored_id.as_bytes(), rot_owned.as_bytes())
        {
            return Err(json_response(
                StatusCode::CONFLICT,
                &json!({ "error": "key rotation not found or mismatched" }),
            ));
        }
        entry.remove("pendingRotation");
        Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
    }) {
        Ok(Ok(resp)) | Ok(Err(resp)) => resp,
        Err(err) => map_store_error(&err),
    }
}
