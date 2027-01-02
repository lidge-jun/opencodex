//! Wave 6C Management API Batch 2 (`P13-27`, `P13-31`, `P13-32`, `P13-40`, `P13-41`).
//!
//! Self-contained dispatch surface isolated from Wave 5I (`mgmt_routes/`) so the two
//! management batches merge with zero conflicts.

pub mod codex_accounts;
pub mod config_store;
pub mod events;
pub mod keys;
pub mod lifecycle;
mod policy_eval;
pub mod pool_resets;
pub mod provider_keys;
pub mod routing;
pub mod routing_aux;
pub mod routing_aux_ops;
pub mod routing_profiles;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use hyper::header::HeaderMap;
use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value, json};

use crate::auth::principal::ManagementPrincipal;
use crate::management::{RespBody, json_response};
use crate::router::SIBLING_SKIP_MESSAGE;
use crate::security::generate_uuid_v4;

use self::config_store::{RawConfigStore, StoreError};
use self::events::{AccountEventsHub, SessionValidateFn};
use self::lifecycle::LifecycleRuntime;

pub type CodexFeatureToggleFn = Arc<dyn Fn(&str, bool) -> Result<bool, String> + Send + Sync>;
pub type DataKeyRevealCheckFn = Arc<dyn Fn() -> bool + Send + Sync>;
pub type KeychainActionFn = Arc<dyn Fn(&str, &str) -> Result<Value, (u16, String)> + Send + Sync>;

/// Request envelope passed to [`dispatch`].
pub struct Batch2Request<'a> {
    pub method: &'a Method,
    pub path: &'a str,
    pub query: Option<&'a str>,
    pub headers: &'a HeaderMap,
    pub body: &'a [u8],
    pub principal: ManagementPrincipal,
    pub session_validator: Option<SessionValidateFn>,
}

/// Self-contained runtime context for Management API Batch 2 handlers.
pub struct Batch2Context {
    pub store: RawConfigStore,
    pub codex_home: Option<PathBuf>,
    pub is_sibling: bool,
    pub catalog_available: bool,
    pub keychain_available: bool,
    pub keychain_unavailable_reason: String,
    pub keychain_action: Option<KeychainActionFn>,
    pub events_hub: Arc<AccountEventsHub>,
    pub lifecycle: LifecycleRuntime,
    pub codex_feature_toggle: Option<CodexFeatureToggleFn>,
    pub can_reveal_data_keys: DataKeyRevealCheckFn,
    combo_fence: Mutex<String>,
}

impl Batch2Context {
    pub fn new(opencodex_home: PathBuf) -> Self {
        let initial_fence = generate_uuid_v4().unwrap_or_else(|_| "fence-init".to_owned());
        Self {
            store: RawConfigStore::new(opencodex_home),
            codex_home: None,
            is_sibling: false,
            catalog_available: false,
            keychain_available: false,
            keychain_unavailable_reason:
                "OS keychain credential store is unavailable or locked on this host".to_owned(),
            keychain_action: None,
            events_hub: Arc::new(AccountEventsHub::default()),
            lifecycle: LifecycleRuntime::default(),
            codex_feature_toggle: None,
            can_reveal_data_keys: Arc::new(|| false),
            combo_fence: Mutex::new(initial_fence),
        }
    }

    pub fn combo_write_fence(&self) -> String {
        self.combo_fence
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn replace_combo_write_fence(&self) -> String {
        let next = generate_uuid_v4().unwrap_or_else(|_| "fence-next".to_owned());
        let mut guard = self.combo_fence.lock().unwrap_or_else(|e| e.into_inner());
        *guard = next.clone();
        next
    }

    pub fn combo_write_expired(&self, sent: Option<&str>) -> bool {
        let Some(sent_fence) = sent else {
            return false;
        };
        sent_fence != self.combo_write_fence()
    }

    pub fn is_client_writes_disabled(&self) -> bool {
        let path = self.store.feature_safety_path();
        self.store
            .read_sidecar_json(&path)
            .ok()
            .and_then(|m| {
                m.get("disabled")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().any(|v| v.as_str() == Some("client-writers")))
            })
            .unwrap_or(false)
    }
}

/// Dispatch a Batch 2 management route. Returns `None` for any route outside Batch 2
/// (including the 34 Phase-15 Codex token routes, which remain `501` at the caller).
pub fn dispatch(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Option<Response<RespBody>> {
    if req.method == Method::GET && req.path == "/api/accounts/events" {
        let validate = req
            .session_validator
            .clone()
            .unwrap_or_else(|| Arc::new(|| true));
        return Some(ctx.events_hub.subscribe(validate));
    }
    codex_accounts::handle_codex_account_settings(ctx, req)
        .or_else(|| lifecycle::handle_lifecycle_routes(ctx, req))
        .or_else(|| routing::handle_combo_routes(ctx, req))
        .or_else(|| routing_profiles::handle_routing_profile_routes(ctx, req))
        .or_else(|| routing_aux::handle_routing_aux_routes(ctx, req))
        .or_else(|| routing_aux_ops::handle_routing_aux_ops_routes(ctx, req))
        .or_else(|| keys::handle_data_key_routes(ctx, req))
        .or_else(|| provider_keys::handle_provider_key_routes(ctx, req))
        .or_else(|| pool_resets::handle_pool_and_reset_routes(ctx, req))
}

pub(crate) fn sibling_refused_response() -> Response<RespBody> {
    json_response(
        StatusCode::CONFLICT,
        &json!({ "error": SIBLING_SKIP_MESSAGE, "code": "sibling_instance" }),
    )
}

pub(crate) fn map_store_error(err: &StoreError) -> Response<RespBody> {
    match err {
        StoreError::NewerConfigVersion { .. } => json_response(
            StatusCode::CONFLICT,
            &json!({ "error": err.message(), "code": "CONFIG_NEWER_VERSION" }),
        ),
        StoreError::Busy(_) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({
                "error": "Configuration is busy; retry shortly",
                "code": "CONFIG_MUTATION_LOCK_UNAVAILABLE",
            }),
        ),
        StoreError::Unavailable(_) => json_response(
            StatusCode::CONFLICT,
            &json!({ "error": err.message(), "code": "config_unavailable" }),
        ),
        StoreError::Io(_) => json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({ "error": err.message(), "code": "config_io_error" }),
        ),
    }
}

pub(crate) fn catalog_refresh_disposition(ctx: &Batch2Context) -> Value {
    if ctx.catalog_available {
        json!({ "status": "completed", "reason": "converged", "retryable": false })
    } else {
        json!({ "status": "partial", "reason": "catalog_unavailable", "retryable": true })
    }
}

pub(crate) fn parse_json_object(body: &[u8]) -> Result<Map<String, Value>, &'static str> {
    let val: Value = serde_json::from_slice(body).map_err(|_| "invalid JSON")?;
    val.as_object().cloned().ok_or("body must be an object")
}

pub(crate) fn is_valid_identifier(id: &str) -> bool {
    if id.is_empty() || id.len() > 64 {
        return false;
    }
    let lower = id.to_ascii_lowercase();
    if matches!(lower.as_str(), "__proto__" | "prototype" | "constructor") {
        return false;
    }
    id.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(raw_k).as_deref() == Some(key) {
            return percent_decode(raw_v);
        }
    }
    None
}

pub(crate) fn query_params_all(query: Option<&str>, key: &str) -> Vec<String> {
    let Some(q) = query else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(raw_k).as_deref() == Some(key)
            && let Some(val) = percent_decode(raw_v)
        {
            out.push(val);
        }
    }
    out
}

fn percent_decode(raw: &str) -> Option<String> {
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
