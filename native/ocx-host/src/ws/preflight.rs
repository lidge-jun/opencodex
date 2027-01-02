//! Inbound WebSocket upgrade preflight, capacity registry, and per-turn header derivation.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use tokio::sync::watch;

use crate::security::{is_loopback_host_header, is_loopback_origin_header};
use crate::ws::codec::{
    ParsedHttpHead, WsCodecError, header_contains_token, is_valid_header_value, is_valid_ws_key,
};

pub const MAX_WS_FRAME_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_WS_WRITE_BUFFER_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TRACKED_CODEX_WEBSOCKETS: usize = 128;

pub const HEADER_TURN_STATE: &str = "x-codex-turn-state";
pub const HEADER_TURN_METADATA: &str = "x-codex-turn-metadata";
pub const HEADER_CLIENT_REQUEST_ID: &str = "x-client-request-id";
pub const HEADER_RESPONSES_LITE: &str = "x-openai-internal-codex-responses-lite";
pub const METADATA_RESPONSES_LITE_KEY: &str =
    "ws_request_header_x_openai_internal_codex_responses_lite";

const PER_TURN_HEADERS: [&str; 3] = [
    HEADER_TURN_STATE,
    HEADER_TURN_METADATA,
    HEADER_CLIENT_REQUEST_ID,
];

const FORWARD_BASE_HEADERS: [&str; 26] = [
    "authorization",
    "chatgpt-account-id",
    "openai-beta",
    "originator",
    "session_id",
    "session-id",
    "thread-id",
    "x-client-request-id",
    "x-codex-beta-features",
    "x-codex-installation-id",
    "x-codex-parent-thread-id",
    "x-codex-turn-metadata",
    "x-codex-turn-state",
    "x-codex-window-id",
    "x-oai-attestation",
    "x-openai-subagent",
    "x-responsesapi-include-timing-metrics",
    "version",
    HEADER_RESPONSES_LITE,
    "x-codex-exclude",
    "x-codex-exclude-stream-fields",
    "x-codex-root-turn-id",
    "x-codex-cyber-access-program",
    "x-openai-memgen-request",
    "x-codex-image-turn-id",
    "user-agent",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthOutcome {
    Allowed { principal_id: Option<String> },
    Unauthorized { message: String },
    Forbidden { message: String },
}

pub trait AuthVerifier: Send + Sync {
    fn verify_upgrade(&self, headers: &[(String, String)]) -> AuthOutcome;
    fn is_principal_active(&self, principal_id: Option<&str>) -> bool;
}

#[derive(Debug, Clone)]
pub struct UpgradePreflightConfig {
    pub websockets_enabled: bool,
    pub max_sockets: usize,
    pub require_loopback_host: bool,
}

impl Default for UpgradePreflightConfig {
    fn default() -> Self {
        Self {
            websockets_enabled: false,
            max_sockets: MAX_TRACKED_CODEX_WEBSOCKETS,
            require_loopback_host: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct UpgradePreflightRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
}

impl UpgradePreflightRequest {
    pub fn from_http_head(head: &ParsedHttpHead) -> Result<Self, WsCodecError> {
        let mut parts = head.start_line.split_whitespace();
        let method = parts
            .next()
            .ok_or(WsCodecError::InvalidHandshake("missing HTTP method"))?
            .to_owned();
        let raw_target = parts
            .next()
            .ok_or(WsCodecError::InvalidHandshake("missing request target"))?;
        let version = parts
            .next()
            .ok_or(WsCodecError::InvalidHandshake("missing HTTP version"))?;
        if version != "HTTP/1.1" {
            return Err(WsCodecError::InvalidHandshake("expected HTTP/1.1 request"));
        }
        let path = raw_target
            .split_once('?')
            .map_or(raw_target, |(p, _)| p)
            .to_owned();
        Ok(Self {
            method,
            path,
            headers: head.headers.clone(),
        })
    }

    fn header_values<'a>(&'a self, name: &'a str) -> Vec<&'a str> {
        self.headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpgradePreflightRejection {
    pub status: u16,
    pub error_type: &'static str,
    pub code: &'static str,
    pub message: String,
    pub retry_after: Option<&'static str>,
}

impl UpgradePreflightRejection {
    pub fn to_http_bytes(&self) -> Vec<u8> {
        let reason = match self.status {
            401 => "Unauthorized",
            403 => "Forbidden",
            426 => "Upgrade Required",
            503 => "Service Unavailable",
            _ => "Bad Request",
        };
        let body = json!({
            "error": {
                "type": self.error_type,
                "code": self.code,
                "message": self.message,
            }
        })
        .to_string();
        let mut resp = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
            self.status,
            reason,
            body.len()
        );
        if let Some(ra) = self.retry_after {
            resp.push_str("Retry-After: ");
            resp.push_str(ra);
            resp.push_str("\r\n");
        }
        resp.push_str("\r\n");
        resp.push_str(&body);
        resp.into_bytes()
    }
}

#[derive(Debug)]
pub struct AdmittedUpgrade {
    pub sec_websocket_key: String,
    pub principal_id: Option<String>,
    pub base_forward_headers: BTreeMap<String, String>,
    pub lease: WsSlotLease,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShutdownReport {
    pub sockets_notified: usize,
    pub close_frames_sent: u64,
    pub close_acks_received: u64,
    pub remaining_active: usize,
}

struct RegisteredSocket {
    idle: bool,
    closing: bool,
    last_used: Instant,
    reclaim_tx: watch::Sender<bool>,
}

struct RegistryInner {
    capacity: usize,
    sockets: HashMap<u64, RegisteredSocket>,
    next_id: u64,
}

pub struct WsRegistry {
    draining: AtomicBool,
    close_frames_sent: AtomicU64,
    close_acks_received: AtomicU64,
    shutdown_tx: watch::Sender<bool>,
    inner: Mutex<RegistryInner>,
}

impl fmt::Debug for WsRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsRegistry")
            .field("draining", &self.is_draining())
            .field("active", &self.active_count())
            .field("close_frames_sent", &self.close_frames_sent())
            .field("close_acks_received", &self.close_acks_received())
            .finish()
    }
}

impl WsRegistry {
    pub fn new(capacity: usize) -> Arc<Self> {
        let (shutdown_tx, _) = watch::channel(false);
        Arc::new(Self {
            draining: AtomicBool::new(false),
            close_frames_sent: AtomicU64::new(0),
            close_acks_received: AtomicU64::new(0),
            shutdown_tx,
            inner: Mutex::new(RegistryInner {
                capacity,
                sockets: HashMap::new(),
                next_id: 1,
            }),
        })
    }

    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }

    pub fn active_count(&self) -> usize {
        self.inner.lock().expect("registry lock").sockets.len()
    }

    pub fn close_frames_sent(&self) -> u64 {
        self.close_frames_sent.load(Ordering::Acquire)
    }

    pub fn close_acks_received(&self) -> u64 {
        self.close_acks_received.load(Ordering::Acquire)
    }

    pub fn record_close_sent(&self) {
        self.close_frames_sent.fetch_add(1, Ordering::AcqRel);
    }

    pub fn record_close_ack(&self) {
        self.close_acks_received.fetch_add(1, Ordering::AcqRel);
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    /// Reserves a slot or fences the oldest idle socket for reclamation without
    /// releasing its slot before its actual close completes.
    pub fn try_reserve(self: &Arc<Self>) -> Option<WsSlotLease> {
        self.try_reserve_with_limit(usize::MAX)
    }

    pub fn try_reserve_with_limit(self: &Arc<Self>, max_sockets: usize) -> Option<WsSlotLease> {
        let mut guard = self.inner.lock().expect("registry lock");
        let effective_cap = guard.capacity.min(max_sockets);
        if guard.sockets.len() >= effective_cap {
            if let Some(victim_id) = guard
                .sockets
                .iter()
                .filter(|(_, s)| s.idle && !s.closing)
                .min_by_key(|(_, s)| s.last_used)
                .map(|(id, _)| *id)
                && let Some(victim) = guard.sockets.get_mut(&victim_id)
            {
                victim.closing = true;
                let _ = victim.reclaim_tx.send(true);
            }
            return None;
        }
        let id = guard.next_id;
        guard.next_id = guard.next_id.saturating_add(1);
        let (reclaim_tx, reclaim_rx) = watch::channel(false);
        guard.sockets.insert(
            id,
            RegisteredSocket {
                idle: true,
                closing: false,
                last_used: Instant::now(),
                reclaim_tx,
            },
        );
        Some(WsSlotLease {
            id,
            registry: Arc::clone(self),
            reclaim_rx: Some(reclaim_rx),
            released: false,
        })
    }

    pub fn mark_active(&self, id: u64) {
        let mut guard = self.inner.lock().expect("registry lock");
        if let Some(entry) = guard.sockets.get_mut(&id) {
            entry.idle = false;
            entry.last_used = Instant::now();
        }
    }

    pub fn mark_idle(&self, id: u64) {
        let mut guard = self.inner.lock().expect("registry lock");
        if let Some(entry) = guard.sockets.get_mut(&id) {
            entry.idle = true;
            entry.last_used = Instant::now();
        }
    }

    fn release(&self, id: u64) {
        self.inner
            .lock()
            .expect("registry lock")
            .sockets
            .remove(&id);
    }

    pub fn begin_graceful_shutdown(&self) -> usize {
        self.draining.store(true, Ordering::Release);
        let count = {
            let mut guard = self.inner.lock().expect("registry lock");
            for entry in guard.sockets.values_mut() {
                entry.closing = true;
            }
            guard.sockets.len()
        };
        let _ = self.shutdown_tx.send(true);
        count
    }

    pub async fn drain_until_closed(&self, timeout: Duration) -> ShutdownReport {
        let sockets_notified = self.begin_graceful_shutdown();
        let deadline = tokio::time::Instant::now() + timeout;
        while self.active_count() > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        ShutdownReport {
            sockets_notified,
            close_frames_sent: self.close_frames_sent(),
            close_acks_received: self.close_acks_received(),
            remaining_active: self.active_count(),
        }
    }
}

#[derive(Debug)]
pub struct WsSlotLease {
    id: u64,
    registry: Arc<WsRegistry>,
    reclaim_rx: Option<watch::Receiver<bool>>,
    released: bool,
}

impl WsSlotLease {
    pub fn id(&self) -> u64 {
        self.id
    }

    pub fn take_reclaim_rx(&mut self) -> Option<watch::Receiver<bool>> {
        self.reclaim_rx.take()
    }

    pub fn release(mut self) {
        if !self.released {
            self.released = true;
            self.registry.release(self.id);
        }
    }
}

impl Drop for WsSlotLease {
    fn drop(&mut self) {
        if !self.released {
            self.released = true;
            self.registry.release(self.id);
        }
    }
}

/// Enforces exact upgrade preflight order:
/// shutting_down (503) -> auth (401/403) -> origin (403)
/// -> feature enabled (426) -> socket capacity slot (503) -> RFC 6455 headers (426).
pub fn evaluate_upgrade_preflight(
    req: &UpgradePreflightRequest,
    cfg: &UpgradePreflightConfig,
    registry: &Arc<WsRegistry>,
    auth: &dyn AuthVerifier,
) -> Result<AdmittedUpgrade, UpgradePreflightRejection> {
    if registry.is_draining() {
        return Err(UpgradePreflightRejection {
            status: 503,
            error_type: "server_error",
            code: "server_restarting",
            message: "OpenCodex is restarting; retry this request.".to_owned(),
            retry_after: Some("5"),
        });
    }

    if req.header_values("authorization").iter().any(|v| {
        v.split_whitespace()
            .next()
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("agentassertion"))
    }) {
        return Err(UpgradePreflightRejection {
            status: 401,
            error_type: "authentication_error",
            code: "invalid_api_key",
            message: "opencodex API key required".to_owned(),
            retry_after: None,
        });
    }

    let principal_id = match auth.verify_upgrade(&req.headers) {
        AuthOutcome::Allowed { principal_id } => principal_id,
        AuthOutcome::Unauthorized { message } => {
            return Err(UpgradePreflightRejection {
                status: 401,
                error_type: "authentication_error",
                code: "invalid_api_key",
                message,
                retry_after: None,
            });
        }
        AuthOutcome::Forbidden { message } => {
            return Err(UpgradePreflightRejection {
                status: 403,
                error_type: "permission_error",
                code: "forbidden",
                message,
                retry_after: None,
            });
        }
    };

    if cfg.require_loopback_host {
        let hosts = req.header_values("host");
        if hosts.len() != 1 || !is_loopback_host_header(hosts[0]) {
            return Err(UpgradePreflightRejection {
                status: 403,
                error_type: "invalid_request_error",
                code: "origin_rejected",
                message: "WebSocket upgrade blocked: non-local Host".to_owned(),
                retry_after: None,
            });
        }
    }
    let origins = req.header_values("origin");
    if origins.len() > 1 || origins.iter().any(|o| !is_loopback_origin_header(o)) {
        return Err(UpgradePreflightRejection {
            status: 403,
            error_type: "invalid_request_error",
            code: "origin_rejected",
            message: "WebSocket upgrade blocked: non-local Origin".to_owned(),
            retry_after: None,
        });
    }

    if !cfg.websockets_enabled {
        return Err(UpgradePreflightRejection {
            status: 426,
            error_type: "upgrade_required",
            code: "upgrade_required",
            message: "Responses WebSocket transport is disabled; use HTTP".to_owned(),
            retry_after: None,
        });
    }

    let Some(lease) = registry.try_reserve_with_limit(cfg.max_sockets) else {
        return Err(UpgradePreflightRejection {
            status: 503,
            error_type: "server_error",
            code: "server_busy",
            message: "Codex WebSockets capacity reached".to_owned(),
            retry_after: Some("1"),
        });
    };

    let method_ok = req.method.eq_ignore_ascii_case("GET");
    let ws_keys = req.header_values("sec-websocket-key");
    let key_ok = if ws_keys.len() == 1 {
        Some(ws_keys[0]).filter(|k| is_valid_ws_key(k))
    } else {
        None
    };
    let upgrade_ok = req
        .header_values("upgrade")
        .iter()
        .any(|v| header_contains_token(v, "websocket"));
    let conn_ok = req
        .header_values("connection")
        .iter()
        .any(|v| header_contains_token(v, "upgrade"));
    let version_ok = req
        .header_values("sec-websocket-version")
        .iter()
        .any(|v| v.trim() == "13");

    let Some(sec_websocket_key) =
        key_ok.filter(|_| method_ok && upgrade_ok && conn_ok && version_ok)
    else {
        lease.release();
        return Err(UpgradePreflightRejection {
            status: 426,
            error_type: "upgrade_required",
            code: "upgrade_required",
            message: "WebSocket upgrade failed".to_owned(),
            retry_after: None,
        });
    };

    Ok(AdmittedUpgrade {
        sec_websocket_key: sec_websocket_key.trim().to_owned(),
        principal_id,
        base_forward_headers: select_forward_headers(&req.headers),
        lease,
    })
}

pub fn select_forward_headers(headers: &[(String, String)]) -> BTreeMap<String, String> {
    let mut selected = BTreeMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if FORWARD_BASE_HEADERS.contains(&lower.as_str()) {
            selected.insert(lower, value.clone());
        }
    }
    selected
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataHeaderError {
    pub key: String,
}

impl fmt::Display for MetadataHeaderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "client_metadata.{} cannot be sent as a header. Escape line breaks and non-ASCII characters in it.",
            self.key
        )
    }
}

/// Builds fresh per-frame turn headers without leaking Turn-1 per-turn headers
/// onto later turns or mid-socket model switches.
pub fn build_turn_forward_headers(
    base_headers: &BTreeMap<String, String>,
    frame: &Map<String, Value>,
    is_subsequent_turn: bool,
    previous_model: Option<&str>,
) -> Result<BTreeMap<String, String>, MetadataHeaderError> {
    let mut fwd = base_headers.clone();
    fwd.insert("content-type".to_owned(), "application/json".to_owned());

    let meta = frame.get("client_metadata").and_then(Value::as_object);
    let frame_lite = meta
        .and_then(|m| m.get(METADATA_RESPONSES_LITE_KEY))
        .and_then(Value::as_str);
    if matches!(frame_lite, Some("true" | "false")) {
        fwd.insert(
            HEADER_RESPONSES_LITE.to_owned(),
            frame_lite.unwrap().to_owned(),
        );
    } else if let (Some(prev), Some(curr)) =
        (previous_model, frame.get("model").and_then(Value::as_str))
        && curr != prev
    {
        fwd.remove(HEADER_RESPONSES_LITE);
    }

    for name in PER_TURN_HEADERS {
        if let Some(val) = meta.and_then(|m| m.get(name)).and_then(Value::as_str) {
            if !is_valid_header_value(val) {
                return Err(MetadataHeaderError {
                    key: name.to_owned(),
                });
            }
            fwd.insert(name.to_owned(), val.to_owned());
        } else if is_subsequent_turn {
            fwd.remove(name);
        }
    }

    Ok(fwd)
}

pub fn build_warmup_completion_frames(frame: &Map<String, Value>) -> [String; 2] {
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let mut base_resp = Map::new();
    base_resp.insert("id".to_owned(), Value::String(String::new()));
    base_resp.insert("object".to_owned(), Value::String("response".to_owned()));
    base_resp.insert("created_at".to_owned(), Value::from(created_at));
    if let Some(model) = frame.get("model").and_then(Value::as_str) {
        base_resp.insert("model".to_owned(), Value::String(model.to_owned()));
    }
    base_resp.insert("output".to_owned(), Value::Array(Vec::new()));

    let mut created_resp = base_resp.clone();
    created_resp.insert("status".to_owned(), Value::String("in_progress".to_owned()));
    let mut completed_resp = base_resp;
    completed_resp.insert("status".to_owned(), Value::String("completed".to_owned()));

    [
        json!({
            "type": "response.created",
            "sequence_number": 0,
            "response": Value::Object(created_resp),
        })
        .to_string(),
        json!({
            "type": "response.completed",
            "sequence_number": 1,
            "response": Value::Object(completed_resp),
        })
        .to_string(),
    ]
}

pub fn build_ws_error_frame(
    status: u16,
    error: Value,
    headers: Option<BTreeMap<String, String>>,
) -> String {
    let hdr_map: Map<String, Value> = headers
        .unwrap_or_default()
        .into_iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), Value::String(v)))
        .collect();
    json!({
        "type": "error",
        "status": status,
        "error": error,
        "headers": Value::Object(hdr_map),
    })
    .to_string()
}
