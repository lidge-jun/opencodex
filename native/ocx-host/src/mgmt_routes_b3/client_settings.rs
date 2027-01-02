//! P13-28: Client Settings Routes (25 + 2 routes).
//!
//! Covers Claude Code, Claude Desktop, Grok, Orca, Subagent, Injection,
//! Feature Flags, and Connection Status routes + passive read routes.
//!
//! Hard architectural boundary: ZERO direct writes to user client config files
//! in `ocx-host`. Every client file mutation delegates through `worker_client`
//! (`client.prepare` -> `client.apply` / `codex-settings.apply` / `routing.restore`)
//! so comments, key ordering, and unknown keys are preserved by the TS worker.

use std::collections::BTreeMap;

use hyper::{Method, Response, StatusCode};
use serde_json::{Value, json};

use crate::management::{RespBody, json_response};
use crate::worker_client::WorkerOp;

use super::safe_io::sha256_hex;
use super::{Batch3Request, Batch3Services, parse_json_object_body, worker_error_to_response};

#[derive(Debug, Clone)]
pub struct ClientSettingsStore {
    pub claude_code_enabled: bool,
    pub claude_cli_first_party: bool,
    pub claude_model: String,
    pub claude_small_fast_model: String,
    pub claude_tier_models: BTreeMap<String, String>,
    pub claude_desktop_profile: Value,
    pub claude_desktop_bindings: Value,
    pub claude_desktop_picker_enabled: bool,
    pub grok_excluded: Vec<String>,
    pub orca_supported: bool,
    pub orca_enabled: bool,
    pub subagent_fallback_models: Vec<String>,
    pub subagent_fallback_poll_ms: u64,
    pub subagent_models: Vec<String>,
    pub subagent_force: Option<String>,
    pub picker_order: Vec<String>,
    pub picker_order_mode: Option<String>,
    pub injection_model: Option<String>,
    pub multi_agent_v2_enabled: bool,
    pub multi_agent_mode: String,
    pub default_mode_request_user_input: bool,
}

impl Default for ClientSettingsStore {
    fn default() -> Self {
        Self {
            claude_code_enabled: true,
            claude_cli_first_party: false,
            claude_model: String::new(),
            claude_small_fast_model: String::new(),
            claude_tier_models: BTreeMap::new(),
            claude_desktop_profile: json!({
                "version": 1,
                "assignments": {},
                "defaults": {}
            }),
            claude_desktop_bindings: json!({}),
            claude_desktop_picker_enabled: false,
            grok_excluded: Vec::new(),
            orca_supported: cfg!(target_os = "macos"),
            orca_enabled: false,
            subagent_fallback_models: Vec::new(),
            subagent_fallback_poll_ms: 60_000,
            subagent_models: Vec::new(),
            subagent_force: None,
            picker_order: Vec::new(),
            picker_order_mode: None,
            injection_model: None,
            multi_agent_v2_enabled: false,
            multi_agent_mode: "default".to_owned(),
            default_mode_request_user_input: false,
        }
    }
}

pub fn owns_route(method: &Method, path: &str) -> bool {
    matches!(
        (method.as_str(), path),
        // Passive reads (+2)
        ("GET", "/api/claude-code")
            | ("GET", "/api/claude-code/first-party/preview")
            // Claude Code (3)
            | ("PUT", "/api/claude-code")
            | ("GET", "/api/claude-code/model-defaults")
            | ("POST", "/api/claude-code/model-defaults")
            // Claude Desktop (7)
            | ("GET", "/api/claude-desktop")
            | ("PUT", "/api/claude-desktop")
            | ("GET", "/api/claude-desktop/status")
            | ("PUT", "/api/claude-desktop/first-party-bindings")
            | ("POST", "/api/claude-desktop/apply")
            | ("GET", "/api/claude-desktop/picker")
            | ("PUT", "/api/claude-desktop/picker")
            // Grok (3)
            | ("GET", "/api/grok")
            | ("PUT", "/api/grok/selection")
            | ("POST", "/api/grok/apply")
            // Orca (3)
            | ("GET", "/api/orca/route")
            | ("PUT", "/api/orca/route")
            | ("POST", "/api/orca/launch")
            // Subagents (4: 2 P13 PUTs + 2 read siblings)
            | ("GET", "/api/subagent-model-fallback")
            | ("PUT", "/api/subagent-model-fallback")
            | ("GET", "/api/subagent-models")
            | ("PUT", "/api/subagent-models")
            // Injection & Connections & Agent Features (7)
            | ("GET", "/api/injection-model")
            | ("PUT", "/api/injection-model")
            | ("GET", "/api/connections")
            | ("GET", "/api/v2")
            | ("PUT", "/api/v2")
            | ("GET", "/api/codex-auth/features/default-mode-request-user-input")
            | ("PUT", "/api/codex-auth/features/default-mode-request-user-input")
    )
}

pub async fn try_dispatch(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Option<Response<RespBody>> {
    match (req.method.as_str(), req.path.as_str()) {
        // --- Passive Read Routes (+2) ---
        ("GET", "/api/claude-code") => Some(handle_claude_code_get(services)),
        ("GET", "/api/claude-code/first-party/preview") => {
            Some(handle_claude_first_party_preview(services, req))
        }
        // --- Claude Code ---
        ("PUT", "/api/claude-code") => Some(handle_claude_code_put(services, req).await),
        ("GET", "/api/claude-code/model-defaults") => {
            Some(handle_claude_model_defaults_get(services))
        }
        ("POST", "/api/claude-code/model-defaults") => {
            Some(handle_claude_model_defaults_post(services, req).await)
        }
        // --- Claude Desktop ---
        ("GET", "/api/claude-desktop") => Some(
            super::client_desktop_grok::handle_claude_desktop_get(services, req),
        ),
        ("PUT", "/api/claude-desktop") => Some(
            super::client_desktop_grok::handle_claude_desktop_put(services, req),
        ),
        ("GET", "/api/claude-desktop/status") => Some(
            super::client_desktop_grok::handle_claude_desktop_status(services),
        ),
        ("PUT", "/api/claude-desktop/first-party-bindings") => Some(
            super::client_desktop_grok::handle_claude_desktop_bindings_put(services, req).await,
        ),
        ("POST", "/api/claude-desktop/apply") => {
            Some(super::client_desktop_grok::handle_claude_desktop_apply(services, req).await)
        }
        ("GET", "/api/claude-desktop/picker") => {
            Some(super::client_desktop_grok::handle_claude_desktop_picker_get(services))
        }
        ("PUT", "/api/claude-desktop/picker") => {
            Some(super::client_desktop_grok::handle_claude_desktop_picker_put(services, req).await)
        }
        // --- Grok ---
        ("GET", "/api/grok") => Some(super::client_desktop_grok::handle_grok_get(services)),
        ("PUT", "/api/grok/selection") => Some(
            super::client_desktop_grok::handle_grok_selection_put(services, req),
        ),
        ("POST", "/api/grok/apply") => {
            Some(super::client_desktop_grok::handle_grok_apply_post(services, req).await)
        }
        // --- Orca ---
        ("GET", "/api/orca/route") => Some(
            super::client_orca_subagents::handle_orca_route(
                services,
                req,
                super::client_orca_subagents::OrcaAction::Status,
            )
            .await,
        ),
        ("PUT", "/api/orca/route") => Some(
            super::client_orca_subagents::handle_orca_route(
                services,
                req,
                super::client_orca_subagents::OrcaAction::Save,
            )
            .await,
        ),
        ("POST", "/api/orca/launch") => Some(
            super::client_orca_subagents::handle_orca_route(
                services,
                req,
                super::client_orca_subagents::OrcaAction::Launch,
            )
            .await,
        ),
        // --- Subagents ---
        ("GET", "/api/subagent-model-fallback") => Some(
            super::client_orca_subagents::handle_subagent_fallback_get(services),
        ),
        ("PUT", "/api/subagent-model-fallback") => Some(
            super::client_orca_subagents::handle_subagent_fallback_put(services, req),
        ),
        ("GET", "/api/subagent-models") => Some(
            super::client_orca_subagents::handle_subagent_models_get(services),
        ),
        ("PUT", "/api/subagent-models") => Some(
            super::client_orca_subagents::handle_subagent_models_put(services, req),
        ),
        // --- Injection, Connections & Features ---
        ("GET", "/api/injection-model") => Some(
            super::client_orca_subagents::handle_injection_model_get(services),
        ),
        ("PUT", "/api/injection-model") => Some(
            super::client_orca_subagents::handle_injection_model_put(services, req),
        ),
        ("GET", "/api/connections") => Some(super::client_orca_subagents::handle_connections_get(
            services, req,
        )),
        ("GET", "/api/v2") => Some(super::client_orca_subagents::handle_v2_get(services)),
        ("PUT", "/api/v2") => {
            Some(super::client_orca_subagents::handle_v2_put(services, req).await)
        }
        ("GET", "/api/codex-auth/features/default-mode-request-user-input") => {
            Some(super::client_orca_subagents::handle_default_mode_feature_get(services))
        }
        ("PUT", "/api/codex-auth/features/default-mode-request-user-input") => {
            Some(super::client_orca_subagents::handle_default_mode_feature_put(services, req).await)
        }
        _ => None,
    }
}

/// Delegate a client file CAS patch strictly through `worker_client` (`client.prepare` -> `client.apply`).
/// Preserves unknown keys and avoids ANY direct client file write inside `ocx-host`.
pub(super) async fn delegate_client_file_cas_patch(
    services: &Batch3Services,
    target_path: &str,
    json_patch: Value,
    req: &Batch3Request,
) -> Result<Value, Response<RespBody>> {
    let prep = services
        .worker
        .call(
            WorkerOp::ClientPrepare,
            json!({
                "mode": "file-cas",
                "targetPath": target_path,
                "format": "json",
                "jsonPatch": json_patch,
            }),
            None,
            req.cancel.clone(),
        )
        .await
        .map_err(|e| worker_error_to_response(&e))?;

    let expected_existed = prep
        .result
        .pointer("/preImage/existed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let expected_sha = prep
        .result
        .pointer("/preImage/sha256")
        .cloned()
        .unwrap_or(Value::Null);

    let applied = services
        .worker
        .call(
            WorkerOp::ClientApply,
            json!({
                "mode": "file-cas",
                "targetPath": target_path,
                "format": "json",
                "jsonPatch": json_patch,
                "expectedExisted": expected_existed,
                "expectedPreImageSha256": expected_sha,
            }),
            None,
            req.cancel.clone(),
        )
        .await
        .map_err(|e| worker_error_to_response(&e))?;
    Ok(applied.result)
}

fn handle_claude_code_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "enabled": st.claude_code_enabled,
            "cliFirstParty": st.claude_cli_first_party,
            "model": st.claude_model,
            "smallFastModel": st.claude_small_fast_model,
            "tierModels": st.claude_tier_models,
            "detectionScope": "daemon",
            "autoConnectSupported": cfg!(target_os = "macos"),
            "passive": true,
        }),
    )
}

fn handle_claude_first_party_preview(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let raw = req.query_param("enabled");
    if let Some(ref val) = raw
        && val != "true"
        && val != "false"
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "enabled must be true or false", "code": "invalid_enabled" }),
        );
    }
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let enabled = match raw.as_deref() {
        Some("true") => true,
        Some("false") => false,
        _ => !st.claude_cli_first_party,
    };
    json_response(
        StatusCode::OK,
        &json!({
            "enabled": enabled,
            "path": "~/.claude/settings.json",
            "changes": [],
            "applyChecks": { "passive": true },
        }),
    )
}

async fn handle_claude_code_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let mut patch = serde_json::Map::new();
    if let Some(v) = body.get("enabled") {
        if !v.is_boolean() {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "enabled must be a boolean" }),
            );
        }
        patch.insert("enabled".to_owned(), v.clone());
    }
    if let Some(v) = body.get("model") {
        if !v.is_string() {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "model must be a string" }),
            );
        }
        patch.insert("model".to_owned(), v.clone());
    }
    if let Some(v) = body.get("smallFastModel") {
        if !v.is_string() {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "smallFastModel must be a string" }),
            );
        }
        patch.insert("smallFastModel".to_owned(), v.clone());
    }
    if body.contains_key("cliFirstParty") && body.len() > 1 {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({
                "error": "cliFirstParty must be updated by itself",
                "code": "cli_first_party_not_alone",
            }),
        );
    }
    if let Some(v) = body.get("cliFirstParty") {
        if !v.is_boolean() {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "cliFirstParty must be a boolean" }),
            );
        }
        patch.insert("cliFirstParty".to_owned(), v.clone());
    }

    // Delegate client settings file mutation to worker_client (0 direct writes in ocx-host).
    let settings_path = services
        .client_home
        .join(".claude")
        .join("settings.json")
        .to_string_lossy()
        .into_owned();
    let worker_result = if patch.is_empty() {
        json!({ "outcome": "unchanged", "changed": false })
    } else {
        match delegate_client_file_cas_patch(
            services,
            &settings_path,
            Value::Object(patch.clone()),
            req,
        )
        .await
        {
            Ok(res) => res,
            Err(resp) => return resp,
        }
    };

    let mut st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(b) = body.get("enabled").and_then(Value::as_bool) {
        st.claude_code_enabled = b;
    }
    if let Some(b) = body.get("cliFirstParty").and_then(Value::as_bool) {
        st.claude_cli_first_party = b;
    }
    if let Some(s) = body.get("model").and_then(Value::as_str) {
        st.claude_model = s.to_owned();
    }
    if let Some(s) = body.get("smallFastModel").and_then(Value::as_str) {
        st.claude_small_fast_model = s.to_owned();
    }
    json_response(
        StatusCode::OK,
        &json!({
            "ok": true,
            "enabled": st.claude_code_enabled,
            "cliFirstParty": st.claude_cli_first_party,
            "model": st.claude_model,
            "smallFastModel": st.claude_small_fast_model,
            "worker": worker_result,
        }),
    )
}

fn claude_defaults_fingerprint(st: &ClientSettingsStore) -> String {
    let bytes = serde_json::to_vec(&st.claude_tier_models).unwrap_or_default();
    sha256_hex(&bytes)
}

fn handle_claude_model_defaults_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .client_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let fingerprint = claude_defaults_fingerprint(&st);
    json_response(
        StatusCode::OK,
        &json!({
            "fingerprint": fingerprint,
            "tierModels": st.claude_tier_models,
            "changes": [],
        }),
    )
}

async fn handle_claude_model_defaults_post(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let valid_fp = body.len() == 1
        && body
            .get("fingerprint")
            .and_then(Value::as_str)
            .is_some_and(|fp| {
                fp.len() == 64 && fp.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            });
    if !valid_fp {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "fingerprint is required" }),
        );
    }
    let requested = body["fingerprint"].as_str().unwrap_or_default();
    let current = {
        let st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        claude_defaults_fingerprint(&st)
    };
    if requested != current {
        return json_response(
            StatusCode::CONFLICT,
            &json!({ "error": "settings_changed", "code": "settings_changed" }),
        );
    }
    let settings_path = services
        .client_home
        .join(".claude")
        .join("settings.json")
        .to_string_lossy()
        .into_owned();
    let tier_patch = {
        let st = services
            .client_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        json!({ "tierModels": st.claude_tier_models })
    };
    match delegate_client_file_cas_patch(services, &settings_path, tier_patch, req).await {
        Ok(worker_res) => json_response(
            StatusCode::OK,
            &json!({ "ok": true, "fingerprint": current, "worker": worker_res }),
        ),
        Err(resp) => resp,
    }
}
