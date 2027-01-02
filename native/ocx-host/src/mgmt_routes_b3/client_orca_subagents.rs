//! P13-28: Orca, Subagent, Injection, Connections & Agent Feature settings handlers.

use hyper::header::ORIGIN;
use hyper::{Method, Response, StatusCode};
use serde_json::{Value, json};

use crate::auth::session::GuiSessionIssuance;
use crate::management::{RespBody, json_response};
use crate::peer_scope::{has_desktop_forwarding_headers, has_forwarding_headers};
use crate::worker_client::WorkerOp;

use super::client_settings::delegate_client_file_cas_patch;
use super::safe_io::sanitize_public_error;
use super::{Batch3Request, Batch3Services, parse_json_object_body, worker_error_to_response};

const MAX_SUBAGENT_MODELS: usize = 24;

#[derive(Clone, Copy)]
pub(super) enum OrcaAction {
    Status,
    Save,
    Launch,
}

fn is_valid_orca_local_session(req: &Batch3Request) -> bool {
    let valid_issuance = matches!(
        req.gui_issuance,
        Some(GuiSessionIssuance::Loopback | GuiSessionIssuance::Pairing)
    );
    let expected_origin = format!("http://127.0.0.1:{}", req.listen_port);
    let origin_ok = req.method == Method::GET
        || req
            .headers
            .get(ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|o| o == expected_origin);
    req.has_human_gui_session()
        && valid_issuance
        && req.trusted_loopback
        && !has_desktop_forwarding_headers(&req.headers)
        && !has_forwarding_headers(&req.headers)
        && req.hostname == "127.0.0.1"
        && origin_ok
        && req.is_current_session
}

pub(super) async fn handle_orca_route(
    services: &Batch3Services,
    req: &Batch3Request,
    action: OrcaAction,
) -> Response<RespBody> {
    if !is_valid_orca_local_session(req) {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": "local_dashboard_required" }),
        );
    }
    if req.query.as_deref().is_some_and(|q| !q.is_empty()) {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    }
    let supported = {
        let st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.orca_supported
    };
    if !supported {
        return match action {
            OrcaAction::Status => json_response(StatusCode::OK, &json!({ "supported": false })),
            OrcaAction::Save | OrcaAction::Launch => {
                json_response(StatusCode::CONFLICT, &json!({ "error": "unsupported" }))
            }
        };
    }
    if matches!(action, OrcaAction::Status) {
        let enabled = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .orca_enabled;
        return json_response(
            StatusCode::OK,
            &json!({ "supported": true, "enabled": enabled }),
        );
    }
    if !req.is_json_content_type() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    }
    let Ok(body) = parse_json_object_body(&req.body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    };
    let Some(enabled) = (body.len() == 1)
        .then(|| body.get("enabled").and_then(Value::as_bool))
        .flatten()
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid_request" }),
        );
    };
    let orca_path = services
        .client_home
        .join(".orca")
        .join("route.json")
        .to_string_lossy()
        .into_owned();
    if let Err(resp) = delegate_client_file_cas_patch(
        services,
        &orca_path,
        json!({ "enabled": enabled, "port": req.listen_port }),
        req,
    )
    .await
    {
        return resp;
    }
    {
        let mut st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.orca_enabled = enabled;
    }
    match action {
        OrcaAction::Save => json_response(
            StatusCode::OK,
            &json!({ "supported": true, "enabled": enabled }),
        ),
        OrcaAction::Launch => json_response(
            StatusCode::ACCEPTED,
            &json!({ "started": true, "enabled": enabled }),
        ),
        OrcaAction::Status => unreachable!(),
    }
}

pub(super) fn handle_subagent_fallback_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "models": st.subagent_fallback_models,
            "pollMs": st.subagent_fallback_poll_ms,
            "available": [],
        }),
    )
}

pub(super) fn handle_subagent_fallback_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let mut next_models = None;
    if let Some(raw_models) = body.get("models") {
        let Some(arr) = raw_models.as_array() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "models must be an array" }),
            );
        };
        let mut parsed = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let Some(s) = item.as_str() else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": format!("models[{idx}] must be a non-empty string"), "index": idx }),
                );
            };
            if s.trim().is_empty() {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": format!("models[{idx}] must be a non-empty string"), "index": idx }),
                );
            }
            parsed.push(s.to_owned());
        }
        next_models = Some(parsed);
    }
    let mut next_poll = None;
    if let Some(raw_poll) = body.get("pollMs") {
        let Some(ms) = raw_poll.as_u64() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "pollMs must be a positive integer" }),
            );
        };
        if !(1_000..=3_600_000).contains(&ms) {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "pollMs must be between 1000 and 3600000" }),
            );
        }
        next_poll = Some(ms);
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(models) = next_models {
        st.subagent_fallback_models = models;
    }
    if let Some(poll) = next_poll {
        st.subagent_fallback_poll_ms = poll;
    }
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "models": st.subagent_fallback_models,
            "pollMs": st.subagent_fallback_poll_ms,
        }),
    )
}

pub(super) fn handle_subagent_models_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "chosen": st.subagent_models,
            "available": [],
            "unavailable": [],
            "force": st.subagent_force,
            "forceAvailable": [],
            "forceStatus": Value::Null,
            "pickerAvailable": [],
            "pickerOrder": st.picker_order,
            "pickerOrderMode": st.picker_order_mode,
        }),
    )
}

pub(super) fn handle_subagent_models_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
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
    let mut chosen = None;
    if let Some(raw) = body.get("models") {
        let Some(arr) = raw.as_array() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "models must be an array of strings" }),
            );
        };
        let mut list = Vec::new();
        for item in arr.iter().take(MAX_SUBAGENT_MODELS) {
            let Some(s) = item.as_str() else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "models must be an array of strings" }),
                );
            };
            list.push(s.to_owned());
        }
        chosen = Some(list);
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(models) = chosen {
        st.subagent_models = models;
    }
    if let Some(force) = body.get("force") {
        if force.is_null() {
            st.subagent_force = None;
        } else if let Some(s) = force.as_str() {
            st.subagent_force = Some(sanitize_public_error(s));
        } else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "force must be a string or null" }),
            );
        }
    }
    if let Some(order) = body.get("pickerOrder") {
        if order.is_null() {
            st.picker_order.clear();
            st.picker_order_mode = None;
        } else if let Some(arr) = order.as_array() {
            let mut next = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "error": "pickerOrder must contain non-empty strings" }),
                    );
                };
                next.push(s.to_owned());
            }
            st.picker_order = next;
        } else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "pickerOrder must be an array or null" }),
            );
        }
    }
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "chosen": st.subagent_models,
            "force": st.subagent_force,
            "pickerOrder": st.picker_order,
        }),
    )
}

pub(super) fn handle_injection_model_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "model": st.injection_model,
            "options": [],
        }),
    )
}

pub(super) fn handle_injection_model_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let next = match body.get("model") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "model must be a non-empty string or null" }),
            );
        }
    };
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    st.injection_model = next;
    json_response(
        StatusCode::OK,
        &json!({ "ok": true, "model": st.injection_model }),
    )
}

pub(super) fn handle_connections_get(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "connections": [
                { "client": "codex", "port": req.listen_port, "mode": st.multi_agent_mode },
                { "client": "claude-code", "enabled": st.claude_code_enabled, "firstParty": st.claude_cli_first_party },
            ]
        }),
    )
}

pub(super) fn handle_v2_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "enabled": st.multi_agent_v2_enabled,
            "multiAgentMode": st.multi_agent_mode,
            "supportsPlaintextV2Mode": true,
        }),
    )
}

pub(super) async fn handle_v2_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let enabled = body.get("enabled").and_then(Value::as_bool);
    let mode = body
        .get("multiAgentMode")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    if let Some(ref m) = mode
        && !matches!(m.as_str(), "v1" | "default" | "v2" | "v2-plaintext")
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid multiAgentMode" }),
        );
    }
    if enabled.is_some() {
        // Delegate CODEX_HOME config update strictly via worker_client (0 direct writes).
        if let Err(err) = services
            .worker
            .call(
                WorkerOp::CodexSettingsApply,
                json!({
                    "target": "config-inject",
                    "port": req.listen_port,
                    "explicitConnect": true,
                }),
                None,
                req.cancel.clone(),
            )
            .await
        {
            return worker_error_to_response(&err);
        }
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = enabled {
        st.multi_agent_v2_enabled = flag;
    }
    if let Some(m) = mode {
        st.multi_agent_mode = m;
    }
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "enabled": st.multi_agent_v2_enabled,
            "multiAgentMode": st.multi_agent_mode,
        }),
    )
}

pub(super) fn handle_default_mode_feature_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({ "enabled": st.default_mode_request_user_input }),
    )
}

pub(super) async fn handle_default_mode_feature_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "enabled must be a boolean" }),
        );
    };
    if let Err(err) = services
        .worker
        .call(
            WorkerOp::CodexSettingsApply,
            json!({
                "target": "config-inject",
                "port": req.listen_port,
                "validateOnly": false,
            }),
            None,
            req.cancel.clone(),
        )
        .await
    {
        return worker_error_to_response(&err);
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    st.default_mode_request_user_input = enabled;
    json_response(StatusCode::OK, &json!({ "ok": true, "enabled": enabled }))
}
