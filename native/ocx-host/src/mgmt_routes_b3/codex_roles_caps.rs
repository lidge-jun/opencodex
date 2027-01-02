//! P13-39: Codex agent role models, role history, reasoning retention & effort caps routes.

use std::collections::HashSet;

use hyper::{Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};
use crate::state::now_iso8601_utc;
use crate::worker_client::WorkerOp;

use super::safe_io::{generate_uuid_v4_like, is_valid_role_batch, is_valid_role_name, sha256_hex};
use super::{
    Batch3Request, Batch3Services, parse_json_object_body, percent_decode, worker_error_to_response,
};

const VALID_REASONING_EFFORTS: [&str; 6] = ["none", "minimal", "low", "medium", "high", "xhigh"];
const MAX_LAYERS: usize = 32;
const MAX_TITLE_CHARS: usize = 80;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_COMPOSED_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleHistoryPoint {
    pub batch: String,
    pub at: String,
    pub role: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub plan_fingerprint: String,
}

pub(super) fn handle_roles_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "lazycodex": { "detected": true },
            "omoJsonc": Value::Null,
            "roles": [],
            "history": st.role_history,
        }),
    )
}

pub(super) async fn handle_role_put(
    services: &Batch3Services,
    req: &Batch3Request,
    raw_role: &str,
) -> Response<RespBody> {
    let Some(role) = percent_decode(raw_role) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "role must be URL-encoded", "code": "invalid_role" }),
        );
    };
    if !is_valid_role_name(&role) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "role must be a safe non-empty role name", "code": "invalid_role" }),
        );
    }
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let model = body.get("model");
    let effort = body.get("effort");
    if model.is_none() && effort.is_none() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "send a model, an effort, or both", "code": "empty_update" }),
        );
    }
    if let Some(m) = model
        && !m.is_string()
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "model must be a string", "code": "invalid_model" }),
        );
    }
    if let Some(e) = effort
        && !e.is_null()
        && !e
            .as_str()
            .is_some_and(|s| VALID_REASONING_EFFORTS.contains(&s))
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid effort", "code": "invalid_effort" }),
        );
    }
    if let Some(batch) = body.get("batch")
        && !batch.as_str().is_some_and(is_valid_role_batch)
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "batch must be 1 to 64 letters, digits or dashes", "code": "invalid_batch" }),
        );
    }

    let mut params = serde_json::Map::new();
    params.insert("target".to_owned(), json!("role-model"));
    params.insert(
        "codexHome".to_owned(),
        json!(services.codex_home.to_string_lossy()),
    );
    params.insert("role".to_owned(), json!(role));
    if let Some(m) = model {
        params.insert("model".to_owned(), m.clone());
    }
    if let Some(e) = effort {
        params.insert("effort".to_owned(), e.clone());
    }
    if let Some(sha) = body.get("expectedPreImageSha256") {
        params.insert("expectedPreImageSha256".to_owned(), sha.clone());
    }

    match services
        .worker
        .call(
            WorkerOp::CodexSettingsApply,
            Value::Object(params),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(done) => {
            let batch_id = body
                .get("batch")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("b-{}", &generate_uuid_v4_like()[..8]));
            let fp = sha256_hex(format!("{batch_id}:{role}").as_bytes());
            let mut st = services
                .codex_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.role_history.push(RoleHistoryPoint {
                batch: batch_id.clone(),
                at: now_iso8601_utc(),
                role: role.clone(),
                model: model.and_then(Value::as_str).map(ToOwned::to_owned),
                effort: effort.and_then(Value::as_str).map(ToOwned::to_owned),
                plan_fingerprint: fp,
            });
            json_response(
                StatusCode::OK,
                &json!({
                    "ok": true,
                    "role": role,
                    "batch": batch_id,
                    "toml": { "status": if done.result.get("changed").and_then(Value::as_bool).unwrap_or(true) { "written" } else { "unchanged" } },
                    "worker": done.result,
                }),
            )
        }
        Err(err) => worker_error_to_response(&err),
    }
}

pub(super) fn handle_role_history_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({ "lazycodex": { "detected": true }, "points": st.role_history }),
    )
}

pub(super) fn handle_role_history_delete(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let Some(batch) = req.query_param("batch") else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "batch is required", "code": "invalid_batch" }),
        );
    };
    if !is_valid_role_batch(&batch) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "batch must be 1 to 64 letters, digits or dashes", "code": "invalid_batch" }),
        );
    }
    let mut st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if st.role_history.last().is_some_and(|p| p.batch == batch) {
        return json_response(
            StatusCode::CONFLICT,
            &json!({ "error": "the newest restore point cannot be deleted", "code": "role_history_newest_protected" }),
        );
    }
    let before = st.role_history.len();
    st.role_history.retain(|p| p.batch != batch);
    if st.role_history.len() == before {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "restore point not found", "code": "role_history_not_found" }),
        );
    }
    json_response(StatusCode::OK, &json!({ "ok": true, "batch": batch }))
}

pub(super) fn handle_role_history_restore_preview(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(batch) = body.get("batch").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "batch is required", "code": "invalid_batch" }),
        );
    };
    if !is_valid_role_batch(batch) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid batch", "code": "invalid_batch" }),
        );
    }
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let Some(point) = st.role_history.iter().find(|p| p.batch == batch) else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "restore point not found", "code": "role_history_not_found" }),
        );
    };
    json_response(
        StatusCode::OK,
        &json!({
            "batch": point.batch,
            "planFingerprint": point.plan_fingerprint,
            "role": point.role,
            "canApply": true,
        }),
    )
}

pub(super) async fn handle_role_history_restore(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(batch) = body.get("batch").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "batch is required", "code": "invalid_batch" }),
        );
    };
    let Some(plan_fp) = body.get("planFingerprint").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "planFingerprint is required", "code": "invalid_plan_fingerprint" }),
        );
    };
    let point = {
        let st = services
            .codex_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.role_history.iter().find(|p| p.batch == batch).cloned()
    };
    let Some(point) = point else {
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({ "error": "restore point not found", "code": "role_history_not_found" }),
        );
    };
    if point.plan_fingerprint != plan_fp {
        return json_response(
            StatusCode::CONFLICT,
            &json!({ "error": "restore plan is stale", "code": "role_restore_stale" }),
        );
    }
    let mut params = serde_json::Map::new();
    params.insert("target".to_owned(), json!("role-model"));
    params.insert(
        "codexHome".to_owned(),
        json!(services.codex_home.to_string_lossy()),
    );
    params.insert("role".to_owned(), json!(point.role));
    if let Some(m) = point.model {
        params.insert("model".to_owned(), json!(m));
    } else {
        params.insert("effort".to_owned(), Value::Null);
    }
    match services
        .worker
        .call(
            WorkerOp::CodexSettingsApply,
            Value::Object(params),
            None,
            req.cancel.clone(),
        )
        .await
    {
        Ok(done) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "restores": batch, "worker": done.result }),
        ),
        Err(err) => worker_error_to_response(&err),
    }
}

pub(super) fn handle_reasoning_retention_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "modelSwitch": st.native_reasoning_model_switch,
            "accountSwitch": st.native_reasoning_account_switch,
        }),
    )
}

pub(super) fn handle_reasoning_retention_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let val: Value = match serde_json::from_slice(&req.body) {
        Ok(v) => v,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "body must be null or an object containing only boolean modelSwitch and accountSwitch fields" }),
            );
        }
    };
    let mut st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if val.is_null() {
        st.native_reasoning_model_switch = false;
        st.native_reasoning_account_switch = false;
    } else if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            if !matches!(k.as_str(), "modelSwitch" | "accountSwitch") || !v.is_boolean() {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "body must be null or an object containing only boolean modelSwitch and accountSwitch fields" }),
                );
            }
        }
        if let Some(ms) = obj.get("modelSwitch").and_then(Value::as_bool) {
            st.native_reasoning_model_switch = ms;
        }
        if let Some(asw) = obj.get("accountSwitch").and_then(Value::as_bool) {
            st.native_reasoning_account_switch = asw;
        }
    } else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "body must be null or an object containing only boolean modelSwitch and accountSwitch fields" }),
        );
    }
    json_response(
        StatusCode::OK,
        &json!({
            "modelSwitch": st.native_reasoning_model_switch,
            "accountSwitch": st.native_reasoning_account_switch,
        }),
    )
}

pub(super) fn handle_effort_caps_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "effortCap": st.effort_cap,
            "subagentEffortCap": st.subagent_effort_cap,
            "modelPinnedEfforts": st.model_pinned_efforts,
            "efforts": VALID_REASONING_EFFORTS,
        }),
    )
}

pub(super) fn handle_effort_caps_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let mut next_cap = None;
    if let Some(v) = body.get("effortCap") {
        if v.is_null() {
            next_cap = Some(None);
        } else if let Some(s) = v.as_str().filter(|s| VALID_REASONING_EFFORTS.contains(s)) {
            next_cap = Some(Some(s.to_owned()));
        } else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid effortCap" }),
            );
        }
    }
    let mut next_sub = None;
    if let Some(v) = body.get("subagentEffortCap") {
        if v.is_null() {
            next_sub = Some(None);
        } else if let Some(s) = v.as_str().filter(|s| VALID_REASONING_EFFORTS.contains(s)) {
            next_sub = Some(Some(s.to_owned()));
        } else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "invalid subagentEffortCap" }),
            );
        }
    }
    let mut st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(c) = next_cap {
        st.effort_cap = c;
    }
    if let Some(s) = next_sub {
        st.subagent_effort_cap = s;
    }
    json_response(
        StatusCode::OK,
        &json!({
            "effortCap": st.effort_cap,
            "subagentEffortCap": st.subagent_effort_cap,
            "modelPinnedEfforts": st.model_pinned_efforts,
            "efforts": VALID_REASONING_EFFORTS,
        }),
    )
}

pub(super) fn validate_prompt_layers(layers: &[Value]) -> Result<(), Response<RespBody>> {
    if layers.len() > MAX_LAYERS {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "too_many_layers", "message": format!("at most {MAX_LAYERS} layers") }),
        ));
    }
    let mut seen = HashSet::new();
    let mut composed_bytes = 0usize;
    for item in layers {
        let Some(obj) = item.as_object() else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_body", "message": "each layer must be an object" }),
            ));
        };
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_layer_id", "message": "id must be six lowercase alphanumerics" }),
            ));
        };
        if id.len() != 6 || !id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9')) {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_layer_id", "message": "id must be six lowercase alphanumerics" }),
            ));
        }
        if !seen.insert(id.to_owned()) {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "duplicate_layer_id", "message": format!("duplicate id {id}") }),
            ));
        }
        let Some(title) = obj.get("title").and_then(Value::as_str) else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_title", "message": "title must be 1-80 characters on a single line" }),
            ));
        };
        if title.trim().is_empty()
            || title.chars().count() > MAX_TITLE_CHARS
            || title.contains('\n')
            || title.contains('\r')
        {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_title", "message": "title must be 1-80 characters on a single line" }),
            ));
        }
        let Some(layer_body) = obj.get("body").and_then(Value::as_str) else {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_body", "message": "body must be a string" }),
            ));
        };
        if layer_body.len() > MAX_BODY_BYTES {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "body_too_large", "message": format!("layer {id} exceeds {MAX_BODY_BYTES} bytes") }),
            ));
        }
        if has_invalid_prompt_control_char(layer_body) {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_characters", "message": format!("layer {id} contains disallowed control characters") }),
            ));
        }
        if obj.get("enabled").and_then(Value::as_bool).is_none() {
            return Err(json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "code": "invalid_body", "message": "enabled must be a boolean" }),
            ));
        }
        if obj.get("enabled").and_then(Value::as_bool) == Some(true) {
            composed_bytes = composed_bytes.saturating_add(layer_body.len());
        }
    }
    if composed_bytes > MAX_COMPOSED_BYTES {
        return Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "composed_too_large", "message": format!("composed prompt exceeds {MAX_COMPOSED_BYTES} bytes") }),
        ));
    }
    Ok(())
}

pub(super) fn has_invalid_prompt_control_char(s: &str) -> bool {
    s.chars()
        .any(|c| (c.is_control() && !matches!(c, '\t' | '\n' | '\r')) || c == '\u{202e}')
}
