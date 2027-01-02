//! Wave 6I Management API Batch 3 (`P13-28`, `P13-29`, `P13-39`).
//!
//! Zero overlap with Wave 5I (`mgmt_routes/`) and Wave 6C (`mgmt_routes_b2/`).
//! Hard architectural boundary: ZERO direct writes to user client config files
//! or `CODEX_HOME` in `ocx-host` — every client / `CODEX_HOME` mutation is
//! delegated through `crate::worker_client`.

pub mod client_desktop_grok;
pub mod client_orca_subagents;
pub mod client_settings;
pub mod codex_cli_update;
pub mod codex_roles_caps;
pub mod codex_settings;
pub mod integrations;
pub mod integrations_journal;
pub mod integrations_native_aside;
pub mod integrations_recovery;
pub mod safe_io;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use hyper::header::CONTENT_TYPE;
use hyper::{HeaderMap, Method, Response, StatusCode};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::auth::principal::ManagementPrincipal;
use crate::auth::session::GuiSessionIssuance;
use crate::management::{RespBody, json_response};
use crate::router::{SIBLING_SKIP_MESSAGE, sibling_refuses_management_request};
use crate::worker_client::{WorkerError, WorkerErrorCode, WorkerExecutor};

use client_settings::ClientSettingsStore;
use codex_settings::CodexSettingsStore;
use integrations_journal::IntegrationJournalCoordinator;
use safe_io::sanitize_public_error;

/// Shared services backing Batch 3 management routes.
pub struct Batch3Services {
    pub ocx_home: PathBuf,
    pub codex_home: PathBuf,
    pub client_home: PathBuf,
    pub worker: Arc<dyn WorkerExecutor>,
    pub journal: IntegrationJournalCoordinator,
    pub client_state: Mutex<ClientSettingsStore>,
    pub codex_state: Mutex<CodexSettingsStore>,
    pub worker_env: HashMap<String, String>,
}

impl Batch3Services {
    pub fn new(
        ocx_home: PathBuf,
        codex_home: PathBuf,
        client_home: PathBuf,
        worker: Arc<dyn WorkerExecutor>,
    ) -> Self {
        let journal = IntegrationJournalCoordinator::new(ocx_home.clone());
        Self {
            ocx_home,
            codex_home,
            client_home,
            worker,
            journal,
            client_state: Mutex::new(ClientSettingsStore::default()),
            codex_state: Mutex::new(CodexSettingsStore::default()),
            worker_env: HashMap::new(),
        }
    }

    pub fn with_worker_env(mut self, env: HashMap<String, String>) -> Self {
        self.worker_env = env;
        self
    }

    pub fn effective_worker_env(&self) -> HashMap<String, String> {
        let mut env = self.worker_env.clone();
        env.entry("HOME".to_owned())
            .or_insert_with(|| self.client_home.to_string_lossy().into_owned());
        env.entry("OPENCODEX_HOME".to_owned())
            .or_insert_with(|| self.ocx_home.to_string_lossy().into_owned());
        env.entry("CODEX_HOME".to_owned())
            .or_insert_with(|| self.codex_home.to_string_lossy().into_owned());
        env
    }
}

/// Request context passed to Batch 3 route dispatchers.
pub struct Batch3Request {
    pub method: Method,
    pub path: String,
    pub query: Option<String>,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub principal: ManagementPrincipal,
    pub gui_issuance: Option<GuiSessionIssuance>,
    pub trusted_loopback: bool,
    pub is_paired_session: bool,
    pub is_current_session: bool,
    pub is_sibling: bool,
    pub listen_port: u16,
    pub hostname: String,
    pub cancel: CancellationToken,
}

impl Batch3Request {
    pub fn has_human_gui_session(&self) -> bool {
        self.principal == ManagementPrincipal::GuiSession
    }

    pub fn is_json_content_type(&self) -> bool {
        self.headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
    }

    pub fn query_param(&self, key: &str) -> Option<String> {
        parse_query_pairs(self.query.as_deref())
            .into_iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    pub fn query_params_all(&self, key: &str) -> Vec<String> {
        parse_query_pairs(self.query.as_deref())
            .into_iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v)
            .collect()
    }

    pub fn principal_label(&self) -> &'static str {
        match self.principal {
            ManagementPrincipal::AdminToken => "admin-token",
            ManagementPrincipal::HubRelayRead => "hub-relay-read",
            ManagementPrincipal::GuiSession => "gui-session",
            ManagementPrincipal::GuiPairCapability => "gui-pair-capability",
            ManagementPrincipal::LocalReadCapability => "local-read-capability",
            ManagementPrincipal::LocalDesktopSnapshotCapability => {
                "local-desktop-snapshot-capability"
            }
            ManagementPrincipal::SystemRestartCapability => "system-restart-capability",
            ManagementPrincipal::LocalAccountSwitchCapability => "local-account-switch",
            ManagementPrincipal::LocalProviderReloadCapability => "local-provider-reload",
            ManagementPrincipal::LocalAsideSyncCapability => "local-aside-sync",
            ManagementPrincipal::OpencodeCatalogToken => "opencode-catalog-token",
        }
    }
}

/// Dispatch any Batch 3 management route (`P13-28`, `P13-29`, `P13-39`).
/// Enforces sibling-instance refusal (409) before delegating to domain handlers.
pub async fn try_dispatch_b3(
    services: &Batch3Services,
    req: &Batch3Request,
) -> Option<Response<RespBody>> {
    if !owns_b3_route(&req.method, &req.path) {
        return None;
    }
    if sibling_refuses_management_request(req.is_sibling, &req.method, &req.path) {
        return Some(json_response(
            StatusCode::CONFLICT,
            &json!({
                "error": SIBLING_SKIP_MESSAGE,
                "code": "sibling_instance",
            }),
        ));
    }
    if let Some(resp) = client_settings::try_dispatch(services, req).await {
        return Some(resp);
    }
    if let Some(resp) = integrations::try_dispatch(services, req).await {
        return Some(resp);
    }
    if let Some(resp) = codex_settings::try_dispatch(services, req).await {
        return Some(resp);
    }
    None
}

pub fn owns_b3_route(method: &Method, path: &str) -> bool {
    client_settings::owns_route(method, path)
        || integrations::owns_route(method, path)
        || codex_settings::owns_route(method, path)
}

pub fn parse_json_object_body(body: &Bytes) -> Result<Map<String, Value>, Response<RespBody>> {
    let value: Value = serde_json::from_slice(body).map_err(|_| {
        json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "invalid JSON body" }),
        )
    })?;
    match value {
        Value::Object(map) => Ok(map),
        _ => Err(json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "JSON body must be an object" }),
        )),
    }
}

pub fn parse_optional_json_object_body(
    body: &Bytes,
) -> Result<Map<String, Value>, Response<RespBody>> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Map::new());
    }
    parse_json_object_body(body)
}

pub fn worker_error_to_response(err: &WorkerError) -> Response<RespBody> {
    match err {
        WorkerError::InvalidRequest(msg) => json_response(
            StatusCode::BAD_REQUEST,
            &json!({
                "ok": false,
                "code": "invalid_request",
                "error": sanitize_public_error(msg),
            }),
        ),
        WorkerError::Conflict {
            message, details, ..
        } => json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "code": "concurrent_edit_conflict",
                "error": sanitize_public_error(message),
                "retryable": true,
                "details": details,
            }),
        ),
        WorkerError::Uncertain(u) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({
                "ok": false,
                "code": "uncertain_write",
                "error": sanitize_public_error(&u.reason),
                "retryable": false,
                "requiresStatusInspection": true,
                "correlationId": u.correlation_id,
                "details": u.details,
            }),
        ),
        WorkerError::Refused {
            code,
            message,
            details,
            ..
        } => {
            let status = if *code == WorkerErrorCode::InvalidRequest {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::CONFLICT
            };
            json_response(
                status,
                &json!({
                    "ok": false,
                    "code": "worker_refused",
                    "error": sanitize_public_error(message),
                    "retryable": false,
                    "details": details,
                }),
            )
        }
        WorkerError::Cancelled { .. } => json_response(
            StatusCode::CONFLICT,
            &json!({
                "ok": false,
                "code": "cancelled",
                "error": "operation cancelled before commit",
                "retryable": true,
            }),
        ),
        WorkerError::SpawnFailed(msg) | WorkerError::TransportFailed { message: msg, .. } => {
            json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({
                    "ok": false,
                    "code": "worker_unavailable",
                    "error": sanitize_public_error(msg),
                    "retryable": true,
                }),
            )
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SingleHeader<'a> {
    Missing,
    Single(&'a str),
    Invalid,
}

pub fn single_header_str<'a>(
    headers: &'a HeaderMap,
    name: &hyper::header::HeaderName,
) -> SingleHeader<'a> {
    let mut iter = headers.get_all(name).iter();
    let Some(first) = iter.next() else {
        return SingleHeader::Missing;
    };
    if iter.next().is_some() {
        return SingleHeader::Invalid;
    }
    match first.to_str() {
        Ok(s) => SingleHeader::Single(s),
        Err(_) => SingleHeader::Invalid,
    }
}

pub fn has_valid_loopback_origin_and_host(req: &Batch3Request, require_origin: bool) -> bool {
    let expected_origin = format!("http://127.0.0.1:{}", req.listen_port);
    let expected_host = format!("127.0.0.1:{}", req.listen_port);
    let origin_ok = match single_header_str(&req.headers, &hyper::header::ORIGIN) {
        SingleHeader::Single(origin) => origin == expected_origin,
        SingleHeader::Missing => !require_origin,
        SingleHeader::Invalid => false,
    };
    let host_ok = match single_header_str(&req.headers, &hyper::header::HOST) {
        SingleHeader::Single(host) => host.eq_ignore_ascii_case(&expected_host),
        SingleHeader::Missing => true,
        SingleHeader::Invalid => false,
    };
    req.hostname == "127.0.0.1" && origin_ok && host_ok
}

pub fn parse_query_pairs(query: Option<&str>) -> Vec<(String, String)> {
    let Some(q) = query else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (rk, rv) = pair.split_once('=').unwrap_or((pair, ""));
        if let (Some(k), Some(v)) = (percent_decode(rk), percent_decode(rv)) {
            out.push((k, v));
        }
    }
    out
}

pub fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_nibble(bytes[i + 1])?;
                let lo = hex_nibble(bytes[i + 2])?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
