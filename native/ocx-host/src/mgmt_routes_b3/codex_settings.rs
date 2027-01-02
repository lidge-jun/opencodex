//! P13-39: Codex Settings, Prompts, Roles, Reasoning Caps, Subagent Versions
//! & CLI Update Routes (22 routes).
//!
//! Hard architectural boundary: ZERO direct writes to `CODEX_HOME` in `ocx-host`.
//! Every prompt-layer edit, agent-role TOML mutation, and Codex CLI update delegates
//! strictly through `worker_client`, with TS-exact prompt edit conflict handling,
//! cancel-clean CLI update (0 orphan children), and `uncertain` status inspection
//! without blind retry.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::management::{RespBody, json_response};
use crate::worker_client::{WorkerError, WorkerOp};
use hyper::{Method, Response, StatusCode};
use serde_json::{Value, json};

use super::codex_cli_update::CliUpdateJobRecord;
use super::codex_roles_caps::RoleHistoryPoint;
use super::safe_io::sanitize_public_error;
use super::{
    Batch3Request, Batch3Services, parse_json_object_body, parse_optional_json_object_body,
    worker_error_to_response,
};

const MAX_LAYERS: usize = 32;
const MAX_TITLE_CHARS: usize = 80;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_COMPOSED_BYTES: usize = 128 * 1024;

#[derive(Debug, Clone)]
pub struct CodexSettingsStore {
    pub prompt_revision: String,
    pub prompt_toggles: BTreeMap<String, bool>,
    pub prompt_custom_layers: Vec<Value>,
    pub prompt_base_selection: Value,
    pub role_history: Vec<RoleHistoryPoint>,
    pub native_reasoning_model_switch: bool,
    pub native_reasoning_account_switch: bool,
    pub effort_cap: Option<String>,
    pub subagent_effort_cap: Option<String>,
    pub model_pinned_efforts: BTreeMap<String, String>,
    pub cli_update_jobs: HashMap<String, CliUpdateJobRecord>,
    pub cli_update_by_request: HashMap<String, String>,
}

impl Default for CodexSettingsStore {
    fn default() -> Self {
        Self {
            prompt_revision: "rev-00000001".to_owned(),
            prompt_toggles: BTreeMap::new(),
            prompt_custom_layers: Vec::new(),
            prompt_base_selection: json!({ "kind": "default" }),
            role_history: Vec::new(),
            native_reasoning_model_switch: false,
            native_reasoning_account_switch: false,
            effort_cap: None,
            subagent_effort_cap: None,
            model_pinned_efforts: BTreeMap::new(),
            cli_update_jobs: HashMap::new(),
            cli_update_by_request: HashMap::new(),
        }
    }
}

pub fn owns_route(method: &Method, path: &str) -> bool {
    let m = method.as_str();
    match (m, path) {
        // Codex prompt routes (9)
        ("GET", "/api/codex-prompt")
        | ("GET", "/api/codex-prompt/text")
        | ("POST", "/api/codex-prompt/adopt")
        | ("POST", "/api/codex-prompt/repair")
        | ("PUT", "/api/codex-prompt/base")
        | ("PUT", "/api/codex-prompt/base/select")
        | ("POST", "/api/codex-prompt/base/import")
        | ("PUT", "/api/codex-prompt/custom")
        | ("PUT", "/api/codex-prompt/toggle")
        // Codex agent roles + history (6)
        | ("GET", "/api/codex-agent-roles")
        | ("GET", "/api/codex-agent-roles/history")
        | ("DELETE", "/api/codex-agent-roles/history")
        | ("POST", "/api/codex-agent-roles/history/restore/preview")
        | ("POST", "/api/codex-agent-roles/history/restore")
        // Reasoning retention + effort caps (4)
        | ("GET", "/api/native-reasoning-retention")
        | ("PUT", "/api/native-reasoning-retention")
        | ("GET", "/api/effort-caps")
        | ("PUT", "/api/effort-caps")
        // Codex CLI update (3)
        | ("GET", "/api/codex/cli-update/plan")
        | ("POST", "/api/codex/cli-update/apply") => true,
        _ => {
            if m == "PUT" && path.starts_with("/api/codex-agent-roles/") {
                let tail = &path["/api/codex-agent-roles/".len()..];
                return !tail.is_empty() && !tail.contains('/');
            }
            if m == "GET" && path.starts_with("/api/codex/cli-update/jobs/") {
                let tail = &path["/api/codex/cli-update/jobs/".len()..];
                return !tail.is_empty() && !tail.contains('/');
            }
            false
        }
    }
}

pub async fn try_dispatch(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Option<Response<RespBody>> {
    match (req.method.as_str(), req.path.as_str()) {
        // --- Prompt routes (9) ---
        ("GET", "/api/codex-prompt") => Some(handle_prompt_get(services)),
        ("GET", "/api/codex-prompt/text") => Some(handle_prompt_text_get(services)),
        ("POST", "/api/codex-prompt/adopt") => Some(handle_prompt_adopt(services, req).await),
        ("POST", "/api/codex-prompt/repair") => Some(handle_prompt_repair(services, req).await),
        ("PUT", "/api/codex-prompt/base") => Some(handle_prompt_base_put(services, req).await),
        ("PUT", "/api/codex-prompt/base/select") => {
            Some(handle_prompt_base_select(services, req).await)
        }
        ("POST", "/api/codex-prompt/base/import") => {
            Some(handle_prompt_base_import(services, req).await)
        }
        ("PUT", "/api/codex-prompt/custom") => Some(handle_prompt_custom_put(services, req).await),
        ("PUT", "/api/codex-prompt/toggle") => Some(handle_prompt_toggle_put(services, req).await),
        // --- Agent roles & history (6) ---
        ("GET", "/api/codex-agent-roles") => {
            Some(super::codex_roles_caps::handle_roles_get(services))
        }
        ("GET", "/api/codex-agent-roles/history") => {
            Some(super::codex_roles_caps::handle_role_history_get(services))
        }
        ("DELETE", "/api/codex-agent-roles/history") => Some(
            super::codex_roles_caps::handle_role_history_delete(services, req),
        ),
        ("POST", "/api/codex-agent-roles/history/restore/preview") => {
            Some(super::codex_roles_caps::handle_role_history_restore_preview(services, req))
        }
        ("POST", "/api/codex-agent-roles/history/restore") => {
            Some(super::codex_roles_caps::handle_role_history_restore(services, req).await)
        }
        // --- Reasoning retention & effort caps (4) ---
        ("GET", "/api/native-reasoning-retention") => Some(
            super::codex_roles_caps::handle_reasoning_retention_get(services),
        ),
        ("PUT", "/api/native-reasoning-retention") => Some(
            super::codex_roles_caps::handle_reasoning_retention_put(services, req),
        ),
        ("GET", "/api/effort-caps") => {
            Some(super::codex_roles_caps::handle_effort_caps_get(services))
        }
        ("PUT", "/api/effort-caps") => Some(super::codex_roles_caps::handle_effort_caps_put(
            services, req,
        )),
        // --- Codex CLI update (3) ---
        ("GET", "/api/codex/cli-update/plan") => {
            Some(super::codex_cli_update::handle_cli_update_plan(services, req).await)
        }
        ("POST", "/api/codex/cli-update/apply") => {
            Some(super::codex_cli_update::handle_cli_update_apply(services, req).await)
        }
        _ => {
            if req.method == Method::PUT
                && let Some(raw_role) = req.path.strip_prefix("/api/codex-agent-roles/")
                && !raw_role.is_empty()
                && !raw_role.contains('/')
            {
                return Some(
                    super::codex_roles_caps::handle_role_put(services, req, raw_role).await,
                );
            }
            if req.method == Method::GET
                && let Some(job_id) = req.path.strip_prefix("/api/codex/cli-update/jobs/")
                && !job_id.is_empty()
                && !job_id.contains('/')
            {
                return Some(super::codex_cli_update::handle_cli_update_job_get(
                    services, job_id,
                ));
            }
            None
        }
    }
}

fn handle_prompt_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    json_response(
        StatusCode::OK,
        &json!({
            "readable": true,
            "revision": st.prompt_revision,
            "toggles": st.prompt_toggles,
            "custom": st.prompt_custom_layers,
            "baseSelection": st.prompt_base_selection,
            "extensionLayersEnumerable": false,
        }),
    )
}

fn handle_prompt_text_get(services: &Batch3Services) -> Response<RespBody> {
    let st = services
        .codex_state
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let composed: String = st
        .prompt_custom_layers
        .iter()
        .filter(|l| l.get("enabled").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|l| l.get("body").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n\n");
    json_response(
        StatusCode::OK,
        &json!({ "revision": st.prompt_revision, "text": composed }),
    )
}

/// Map worker prompt-layer errors to TS-exact HTTP status codes (`src/server/management/codex-prompt-routes.ts`).
fn map_prompt_worker_error(err: &WorkerError) -> Response<RespBody> {
    match err {
        WorkerError::Conflict {
            message, details, ..
        } => {
            let code = details
                .as_ref()
                .and_then(|d| d.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("stale_revision");
            json_response(
                StatusCode::CONFLICT,
                &json!({ "ok": false, "code": code, "message": sanitize_public_error(message) }),
            )
        }
        WorkerError::Uncertain(u) => {
            let code = u
                .details
                .as_ref()
                .and_then(|d| d.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("recovery_required");
            json_response(
                StatusCode::CONFLICT,
                &json!({
                    "ok": false,
                    "code": code,
                    "message": sanitize_public_error(&u.reason),
                    "retryable": false,
                    "requiresStatusInspection": true,
                }),
            )
        }
        WorkerError::Refused {
            message, details, ..
        } => {
            let code = details
                .as_ref()
                .and_then(|d| d.get("error"))
                .and_then(Value::as_str)
                .unwrap_or("refused");
            let status = match code {
                "unsafe" => StatusCode::UNPROCESSABLE_ENTITY,
                "unknown_layer" | "invalid_characters" | "body_too_large" => {
                    StatusCode::BAD_REQUEST
                }
                "write_failed" => StatusCode::INTERNAL_SERVER_ERROR,
                _ => StatusCode::CONFLICT,
            };
            json_response(
                status,
                &json!({ "ok": false, "code": code, "message": sanitize_public_error(message) }),
            )
        }
        other => worker_error_to_response(other),
    }
}

async fn dispatch_prompt_worker(
    services: &Batch3Services,
    req: &Batch3Request,
    mut params: serde_json::Map<String, Value>,
) -> Response<RespBody> {
    params.insert(
        "target".to_owned(),
        Value::String("prompt-layers".to_owned()),
    );
    params.insert(
        "codexHome".to_owned(),
        Value::String(services.codex_home.to_string_lossy().into_owned()),
    );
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
            let rev = done
                .result
                .get("revision")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut st = services
                .codex_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(r) = rev {
                st.prompt_revision = r;
            }
            json_response(
                StatusCode::OK,
                &json!({
                    "ok": true,
                    "changed": done.result.get("changed").and_then(Value::as_bool).unwrap_or(true),
                    "revision": st.prompt_revision,
                    "result": done.result,
                }),
            )
        }
        Err(err) => map_prompt_worker_error(&err),
    }
}

async fn handle_prompt_toggle_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(revision) = body
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "revision is required" }),
        );
    };
    let Some(toggle_id) = body
        .get("toggleId")
        .or_else(|| body.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "toggleId is required" }),
        );
    };
    let Some(enabled) = body.get("enabled") else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "enabled is required" }),
        );
    };
    if !enabled.is_boolean() && !enabled.is_null() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "enabled must be boolean or null" }),
        );
    }
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("set-toggle"));
    params.insert("revision".to_owned(), json!(revision));
    params.insert("toggleId".to_owned(), json!(toggle_id));
    params.insert("enabled".to_owned(), enabled.clone());
    dispatch_prompt_worker(services, req, params).await
}

async fn handle_prompt_custom_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(revision) = body
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "revision is required" }),
        );
    };
    let Some(layers) = body.get("layers").and_then(Value::as_array) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "layers must be an array" }),
        );
    };
    if let Err(resp) = validate_prompt_layers(layers) {
        return resp;
    }
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("write-custom-layers"));
    params.insert("revision".to_owned(), json!(revision));
    params.insert("layers".to_owned(), Value::Array(layers.clone()));
    dispatch_prompt_worker(services, req, params).await
}

fn validate_prompt_layers(layers: &[Value]) -> Result<(), Response<RespBody>> {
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

async fn handle_prompt_base_put(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(revision) = body
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "revision is required" }),
        );
    };
    let Some(title) = body
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= MAX_TITLE_CHARS)
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_title", "message": "valid title is required" }),
        );
    };
    let Some(text) = body.get("body").and_then(Value::as_str) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "body is required" }),
        );
    };
    if text.len() > MAX_BODY_BYTES {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "body_too_large", "message": "base prompt exceeds limit" }),
        );
    }
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("write-base"));
    params.insert("revision".to_owned(), json!(revision));
    params.insert("title".to_owned(), json!(title));
    params.insert("body".to_owned(), json!(text));
    if let Some(vid) = body.get("variantId").and_then(Value::as_str) {
        params.insert("variantId".to_owned(), json!(vid));
    }
    dispatch_prompt_worker(services, req, params).await
}

async fn handle_prompt_base_select(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let Some(revision) = body
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "revision is required" }),
        );
    };
    let Some(selection) = body.get("selection").filter(|v| v.is_object()) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "code": "invalid_body", "message": "selection object is required" }),
        );
    };
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("select-base"));
    params.insert("revision".to_owned(), json!(revision));
    params.insert("selection".to_owned(), selection.clone());
    dispatch_prompt_worker(services, req, params).await
}

async fn handle_prompt_base_import(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let revision = body
        .get("revision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("rev-import");
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("write-base"));
    params.insert("revision".to_owned(), json!(revision));
    params.insert(
        "title".to_owned(),
        json!(
            body.get("title")
                .and_then(Value::as_str)
                .unwrap_or("Imported base")
        ),
    );
    params.insert(
        "body".to_owned(),
        json!(body.get("body").and_then(Value::as_str).unwrap_or("")),
    );
    dispatch_prompt_worker(services, req, params).await
}

async fn handle_prompt_adopt(services: &Batch3Services, req: &Batch3Request) -> Response<RespBody> {
    let body = match parse_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("recover"));
    if let Some(rev) = body.get("revision").and_then(Value::as_str) {
        params.insert("revision".to_owned(), json!(rev));
    }
    dispatch_prompt_worker(services, req, params).await
}

async fn handle_prompt_repair(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Response<RespBody> {
    let _body = match parse_optional_json_object_body(&req.body) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let mut params = serde_json::Map::new();
    params.insert("action".to_owned(), json!("recover"));
    dispatch_prompt_worker(services, req, params).await
}
