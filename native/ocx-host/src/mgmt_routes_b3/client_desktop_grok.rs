//! P13-28: Claude Desktop & Grok client settings route handlers.

use std::collections::BTreeSet;

use hyper::{Response, StatusCode};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};

use super::client_settings::delegate_client_file_cas_patch;
use super::{
    Batch3Request, Batch3Services, parse_json_object_body, parse_optional_json_object_body,
};

const MAX_GROK_EXCLUDED: usize = 2000;

pub(super) fn handle_claude_desktop_get(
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
            "profile": st.claude_desktop_profile,
            "models": [],
            "port": req.listen_port,
        }),
    )
}

pub(super) fn handle_claude_desktop_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(profile) = body.get("profile") else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "profile is required" }),
        );
    };
    if !profile.is_object() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "profile must be an object" }),
        );
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    st.claude_desktop_profile = profile.clone();
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "profile": st.claude_desktop_profile,
            "port": req.listen_port,
        }),
    )
}

pub(super) fn handle_claude_desktop_status(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "mode": if st.claude_cli_first_party { "first-party" } else { "gateway" },
            "pickerEnabled": st.claude_desktop_picker_enabled,
            "firstPartyBindings": st.claude_desktop_bindings,
        }),
    )
}

pub(super) async fn handle_claude_desktop_bindings_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let settings_path = services
        .client_home
        .join(".claude")
        .join("desktop-bindings.json")
        .to_string_lossy()
        .into_owned();
    let patch = Value::Object(body.clone());
    match delegate_client_file_cas_patch(services, &settings_path, patch.clone(), req).await {
        Ok(worker_res) => {
            let mut st = services
                .client_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.claude_desktop_bindings = patch;
            json_response(
                StatusCode::OK,
                &json!({ "ok": true, "bindings": st.claude_desktop_bindings, "worker": worker_res }),
            )
        }
        Err(resp) => resp,
    }
}

pub(super) async fn handle_claude_desktop_apply(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let _body = match parse_optional_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let desktop_path = services
        .client_home
        .join(".claude")
        .join("claude_desktop_config.json")
        .to_string_lossy()
        .into_owned();
    let profile = {
        let st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.claude_desktop_profile.clone()
    };
    match delegate_client_file_cas_patch(
        services,
        &desktop_path,
        json!({ "opencodexDesktopProfile": profile, "port": req.listen_port }),
        req,
    )
    .await
    {
        Ok(worker_res) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "applied": true, "worker": worker_res }),
        ),
        Err(resp) => resp,
    }
}

pub(super) fn handle_claude_desktop_picker_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "picker": {
                "enabled": st.claude_desktop_picker_enabled,
                "reason": if st.claude_desktop_picker_enabled { "active" } else { "disabled" },
            }
        }),
    )
}

pub(super) async fn handle_claude_desktop_picker_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    for key in body.keys() {
        if !matches!(
            key.as_str(),
            "enabled" | "persist" | "trustedLocally" | "callerAddedTrust"
        ) {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": format!("unknown field: {key}") }),
            );
        }
    }
    let Some(enabled) = body.get("enabled").and_then(Value::as_bool) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "enabled must be a boolean" }),
        );
    };
    let Some(persist) = body.get("persist").and_then(Value::as_bool) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "persist must be a boolean" }),
        );
    };
    if persist {
        let picker_path = services
            .client_home
            .join(".claude")
            .join("desktop-picker.json")
            .to_string_lossy()
            .into_owned();
        if let Err(resp) = delegate_client_file_cas_patch(
            services,
            &picker_path,
            json!({ "pickerEnabled": enabled }),
            req,
        )
        .await
        {
            return resp;
        }
    }
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    st.claude_desktop_picker_enabled = enabled;
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "picker": {
                "enabled": enabled,
                "reason": if enabled { "active" } else { "disabled" },
            }
        }),
    )
}

pub(super) fn handle_grok_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "installed": false,
            "models": [],
            "candidates": [],
            "excluded": st.grok_excluded,
        }),
    )
}

pub(super) fn handle_grok_selection_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(arr) = body.get("excluded").and_then(Value::as_array) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "excluded must be an array of model ids" }),
        );
    };
    let mut deduped = BTreeSet::new();
    for item in arr {
        let Some(s) = item.as_str() else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "excluded must be an array of model ids" }),
            );
        };
        if s.is_empty() {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "excluded must be an array of model ids" }),
            );
        }
        deduped.insert(s.to_owned());
    }
    if deduped.len() > MAX_GROK_EXCLUDED {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "excluded list is too large" }),
        );
    }
    let excluded: Vec<String> = deduped.into_iter().collect();
    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    st.grok_excluded = excluded.clone();
    json_response(StatusCode::OK, &json!({ "ok": true, "excluded": excluded }))
}

pub(super) async fn handle_grok_apply_post(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let grok_path = services
        .client_home
        .join(".grok")
        .join("user-settings.json")
        .to_string_lossy()
        .into_owned();
    let excluded = {
        let st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.grok_excluded.clone()
    };
    match delegate_client_file_cas_patch(
        services,
        &grok_path,
        json!({ "opencodexPort": req.listen_port, "excludedModels": excluded }),
        req,
    )
    .await
    {
        Ok(res) => json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "changed": res.get("changed").and_then(Value::as_bool).unwrap_or(true),
                "message": "grok settings applied via file-editor worker",
            }),
        ),
        Err(resp) => resp,
    }
}
