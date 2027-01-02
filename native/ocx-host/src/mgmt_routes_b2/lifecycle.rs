//! P13-31: Lifecycle Control Routes (5 routes + paired `GET /api/system/codex-app-server`):
//!
//! 1. `GET /api/stop` — stop capabilities (`ocx-stop-capabilities/1`)
//! 2. `POST /api/stop` — role/service/desktop/direct/sibling/client stop & reply-before-shutdown
//! 3. `POST /api/system/restart` — PID-checked drain-and-restart (`202` before drain)
//! 4. `POST /api/system/codex-restart` — delegates via NDJSON file-editor worker contract
//!    (`codex-app.restart`), never touching `CODEX_HOME` directly
//! 5. `POST /api/update/run` — reads existing updater check/worker contract

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use hyper::header::{CACHE_CONTROL, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::auth::principal::ManagementPrincipal;
use crate::management::{RespBody, json_response};
use crate::mgmt_routes_b2::{
    Batch2Context, Batch2Request, parse_json_object, query_param, sibling_refused_response,
};
use crate::router::SIBLING_SKIP_MESSAGE;

pub const STOP_CAPABILITIES_SCHEMA: &str = "ocx-stop-capabilities/1";
pub const SYSTEM_RESTART_EXPECTED_PID_HEADER: &str = "x-opencodex-restart-expected-pid";
pub const MEMORY_DRAIN_RESTART_MS: u64 = 60_000;
pub const DESKTOP_RESTART_EXIT_CODE: i32 = 75;
pub const FILE_EDITOR_PROTOCOL_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestartRespawnMode {
    DesktopSupervisor,
    ServiceSupervisor,
    DetachedReplacement,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartPlan {
    pub drain_timeout_ms: u64,
    pub exit_code: i32,
    pub respawn_mode: RestartRespawnMode,
    pub preserve_client_routing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceRespawnRisk {
    None,
    Respawnable,
    SelfUnload,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServiceStopOutcome {
    Absent,
    Stopped,
    Failed,
    StateUnknown,
    OwnershipMismatch(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientConnectionRole {
    None,
    ConnectedNonLink,
    ConnectedLink,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedTeardownStatus {
    Performed { success: bool, message: String },
    Deferred { handover: bool },
    NotOwned { message: String },
    Refused { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCodexRestartRequest {
    pub id: String,
    pub version: u32,
    pub op: String,
    pub params: WorkerCodexRestartParams,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCodexRestartParams {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexAppServerState {
    pub state: String,
    pub running_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRestartResult {
    pub success: bool,
    pub state_before: String,
    pub synced: bool,
    pub requested: Vec<u32>,
    pub stopped: Vec<u32>,
    pub surviving: Vec<u32>,
    pub failed: Vec<u32>,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateCheckSnapshot {
    pub can_update: bool,
    pub unsupervised_refusal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateRunOutcome {
    Started(Value),
    JobError {
        status: u16,
        code: String,
        message: String,
    },
    Failed(String),
}

pub type ReceiptCheckFn = Arc<dyn Fn(Option<&str>) -> bool + Send + Sync>;
pub type ServiceStopFn = Arc<dyn Fn(bool) -> ServiceStopOutcome + Send + Sync>;
pub type TeardownFn = Arc<dyn Fn() -> SharedTeardownStatus + Send + Sync>;
pub type ShutdownScheduleFn = Arc<dyn Fn(i32) + Send + Sync>;
pub type RestartScheduleFn = Arc<dyn Fn(&RestartPlan) + Send + Sync>;
pub type CodexRestartWorkerFn =
    Arc<dyn Fn(&WorkerCodexRestartRequest) -> Result<CodexRestartResult, String> + Send + Sync>;
pub type CodexAppServerStateFn = Arc<dyn Fn() -> CodexAppServerState + Send + Sync>;
pub type UpdateCheckFn = Arc<dyn Fn(&str) -> Result<UpdateCheckSnapshot, String> + Send + Sync>;
pub type UpdateStartFn = Arc<dyn Fn(&str, bool) -> UpdateRunOutcome + Send + Sync>;

/// Injectable lifecycle hooks enforcing reply-before-shutdown and worker isolation.
pub struct LifecycleRuntime {
    pub pid: u32,
    pub port: u16,
    pub desktop_supervised: bool,
    pub respawn_risk: ServiceRespawnRisk,
    pub connection_role: ClientConnectionRole,
    pub active_turn_count: Arc<AtomicUsize>,
    pub draining: Arc<AtomicBool>,
    pub owns_receipt: ReceiptCheckFn,
    pub is_handover_receipt: ReceiptCheckFn,
    pub preflight_ownership_refusal: Option<String>,
    pub stop_service: ServiceStopFn,
    pub perform_teardown: TeardownFn,
    pub schedule_shutdown: ShutdownScheduleFn,
    pub schedule_restart: RestartScheduleFn,
    pub codex_restart_worker: Option<CodexRestartWorkerFn>,
    pub codex_app_server_state: Option<CodexAppServerStateFn>,
    pub update_check: Option<UpdateCheckFn>,
    pub update_start: Option<UpdateStartFn>,
}

impl Default for LifecycleRuntime {
    fn default() -> Self {
        Self {
            pid: std::process::id(),
            port: 0,
            desktop_supervised: false,
            respawn_risk: ServiceRespawnRisk::None,
            connection_role: ClientConnectionRole::None,
            active_turn_count: Arc::new(AtomicUsize::new(0)),
            draining: Arc::new(AtomicBool::new(false)),
            owns_receipt: Arc::new(|_| false),
            is_handover_receipt: Arc::new(|_| false),
            preflight_ownership_refusal: None,
            stop_service: Arc::new(|_| ServiceStopOutcome::Absent),
            perform_teardown: Arc::new(|| SharedTeardownStatus::Performed {
                success: true,
                message: "Proxy stopping, native Codex restored.".to_owned(),
            }),
            schedule_shutdown: Arc::new(|_| {}),
            schedule_restart: Arc::new(|_| {}),
            codex_restart_worker: None,
            codex_app_server_state: None,
            update_check: None,
            update_start: None,
        }
    }
}

pub fn handle_lifecycle_routes(
    ctx: &Batch2Context,
    req: &Batch2Request<'_>,
) -> Option<Response<RespBody>> {
    match (req.method, req.path) {
        (&Method::GET, "/api/stop") => Some(handle_get_stop(ctx)),
        (&Method::POST, "/api/stop") => Some(handle_post_stop(ctx, req)),
        (&Method::POST, "/api/system/restart") => Some(handle_post_system_restart(ctx, req)),
        (&Method::GET, "/api/system/codex-app-server") => Some(handle_get_codex_app_server(ctx)),
        (&Method::POST, "/api/system/codex-restart") => Some(handle_post_codex_restart(ctx)),
        (&Method::POST, "/api/update/run") => Some(handle_post_update_run(ctx, req)),
        _ => None,
    }
}

fn handle_get_stop(ctx: &Batch2Context) -> Response<RespBody> {
    let mut resp = json_response(
        StatusCode::OK,
        &json!({
            "schema": STOP_CAPABILITIES_SCHEMA,
            "connectedClientOwnership": true,
            "pid": ctx.lifecycle.pid,
        }),
    );
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn handle_post_stop(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let lc = &ctx.lifecycle;
    if req.principal == ManagementPrincipal::GuiSession && lc.desktop_supervised {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "success": false,
                "code": "desktop_supervised",
                "message": "The OpenCodex desktop app runs this proxy and starts it again after it exits, so the dashboard does not stop it. Use Stop proxy in the app's tray menu, or quit the app. Nothing was changed.",
            }),
        );
    }

    let defer_flag = query_param(req.query, "deferSharedTeardown").as_deref() == Some("1");
    let nonce = query_param(req.query, "teardownNonce");
    let holds_receipt = defer_flag && (lc.owns_receipt)(nonce.as_deref());

    let risk = if holds_receipt || ctx.is_sibling {
        ServiceRespawnRisk::None
    } else {
        lc.respawn_risk
    };
    match risk {
        ServiceRespawnRisk::Respawnable => {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "success": false,
                    "code": "respawnable_service",
                    "message": "This proxy is managed by a Task Scheduler wrapper that can respawn it, so the stop must be run by `ocx stop`, which verifies the respawn window. Nothing was changed.",
                }),
            );
        }
        ServiceRespawnRisk::SelfUnload => {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "success": false,
                    "code": "self_unload_service",
                    "message": "This proxy is running as the installed service, so stopping the manager from inside it would end this process before native Codex is restored. Run `ocx stop`, which stops the service from outside and completes the restore. Nothing was changed.",
                }),
            );
        }
        ServiceRespawnRisk::Unknown => {
            return json_response(
                StatusCode::CONFLICT,
                &json!({
                    "success": false,
                    "code": "service_state_unknown",
                    "message": "The Windows Task Scheduler state could not be read, so this proxy cannot tell whether a wrapper would respawn it. Nothing was changed. Run `ocx service status` to see the query error, repair Task Scheduler access, then retry.",
                }),
            );
        }
        ServiceRespawnRisk::None => {}
    }

    if !holds_receipt
        && !ctx.is_sibling
        && let Some(msg) = &lc.preflight_ownership_refusal
    {
        return json_response(
            StatusCode::CONFLICT,
            &json!({
                "success": false,
                "message": msg,
                "sharedTeardown": "refused",
            }),
        );
    }

    if !ctx.is_sibling {
        match (lc.stop_service)(holds_receipt) {
            ServiceStopOutcome::Absent | ServiceStopOutcome::Stopped => {}
            ServiceStopOutcome::OwnershipMismatch(msg) => {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({ "success": false, "message": msg }),
                );
            }
            ServiceStopOutcome::Failed => {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({
                        "success": false,
                        "message": "The installed service manager did not stop; it may respawn the proxy. Shared client config was left alone. Run `ocx stop` from the home that owns the service.",
                    }),
                );
            }
            ServiceStopOutcome::StateUnknown => {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({
                        "success": false,
                        "code": "service_state_unknown",
                        "message": "The Windows service or process state could not be verified, so the stop could not be confirmed. Shared client config was left alone.",
                    }),
                );
            }
        }
    }

    let (success, message, shared_teardown) = if ctx.is_sibling {
        (
            true,
            format!("Proxy stopping. {SIBLING_SKIP_MESSAGE}"),
            "not-owned",
        )
    } else if lc.connection_role == ClientConnectionRole::ConnectedNonLink {
        (
            true,
            "Proxy stopping; connection-owned Codex routing, catalog and Grok config preserved. Run `ocx disconnect` to release them.".to_owned(),
            "not-owned",
        )
    } else if holds_receipt {
        let handover = (lc.is_handover_receipt)(nonce.as_deref());
        let msg = if handover {
            "Proxy stopping; Codex routing and catalog kept for the updated proxy."
        } else {
            "Proxy stopping; shared teardown deferred to the stopping client."
        };
        (true, msg.to_owned(), "deferred")
    } else {
        match (lc.perform_teardown)() {
            SharedTeardownStatus::Performed { success, message } => (success, message, "performed"),
            SharedTeardownStatus::Deferred { handover } => {
                let msg = if handover {
                    "Proxy stopping; Codex routing and catalog kept for the updated proxy."
                } else {
                    "Proxy stopping; shared teardown deferred to the stopping client."
                };
                (true, msg.to_owned(), "deferred")
            }
            SharedTeardownStatus::NotOwned { message } => (true, message, "not-owned"),
            SharedTeardownStatus::Refused { message } => {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({
                        "success": false,
                        "message": message,
                        "sharedTeardown": "refused",
                    }),
                );
            }
        }
    };

    // Build response FIRST so callers always receive the HTTP reply before shutdown runs.
    let response = json_response(
        StatusCode::OK,
        &json!({
            "success": success,
            "message": message,
            "sharedTeardown": shared_teardown,
        }),
    );
    let exit_code = if success { 0 } else { 1 };
    (lc.schedule_shutdown)(exit_code);
    response
}

fn parse_expected_pid(header: Option<&str>) -> Result<Option<u32>, ()> {
    let Some(raw) = header else {
        return Ok(None);
    };
    let bytes = raw.as_bytes();
    if bytes.is_empty() || !matches!(bytes[0], b'1'..=b'9') || !bytes.iter().all(u8::is_ascii_digit)
    {
        return Err(());
    }
    raw.parse::<u32>().map(Some).map_err(|_| ())
}

fn handle_post_system_restart(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    let lc = &ctx.lifecycle;
    let expected_pid_hdr = req
        .headers
        .get(SYSTEM_RESTART_EXPECTED_PID_HEADER)
        .and_then(|v| v.to_str().ok());
    match parse_expected_pid(expected_pid_hdr) {
        Err(()) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "success": false, "error": "Invalid restart target identity." }),
            );
        }
        Ok(Some(pid)) if pid != lc.pid => {
            return json_response(
                StatusCode::CONFLICT,
                &json!({ "success": false, "error": "Restart target identity changed." }),
            );
        }
        Ok(_) => {}
    }

    let drain_grace_ms: Option<u64> = if req.body.iter().all(|b| b.is_ascii_whitespace()) {
        None
    } else {
        let Ok(obj) = parse_json_object(req.body) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "success": false, "error": "Invalid restart JSON body." }),
            );
        };
        match obj.get("drainGraceMs") {
            None => None,
            Some(Value::Number(n)) => {
                let Some(ms) = n
                    .as_u64()
                    .filter(|v| (1..=MEMORY_DRAIN_RESTART_MS).contains(v))
                else {
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "success": false, "error": "drainGraceMs must be an integer from 1 to 60000." }),
                    );
                };
                Some(ms)
            }
            Some(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "success": false, "error": "drainGraceMs must be an integer from 1 to 60000." }),
                );
            }
        }
    };

    if drain_grace_ms.is_some() && req.principal == ManagementPrincipal::SystemRestartCapability {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "success": false, "error": "Short grace requires management authentication." }),
        );
    }

    let already_draining = lc.draining.swap(true, Ordering::AcqRel);
    let active_turn_count = lc.active_turn_count.load(Ordering::Acquire);
    let drain_timeout_ms = drain_grace_ms.unwrap_or(MEMORY_DRAIN_RESTART_MS);
    let message = if already_draining {
        "Drain already in progress."
    } else {
        "Draining in-flight requests, then restarting."
    };
    let response = json_response(
        StatusCode::ACCEPTED,
        &json!({
            "success": true,
            "message": message,
            "activeTurnCount": active_turn_count,
            "drainTimeoutMs": drain_timeout_ms,
            "alreadyDraining": already_draining,
        }),
    );
    if !already_draining {
        let (exit_code, respawn_mode) = if lc.desktop_supervised {
            (
                DESKTOP_RESTART_EXIT_CODE,
                RestartRespawnMode::DesktopSupervisor,
            )
        } else if lc.respawn_risk != ServiceRespawnRisk::None {
            (1, RestartRespawnMode::ServiceSupervisor)
        } else {
            (0, RestartRespawnMode::DetachedReplacement)
        };
        let plan = RestartPlan {
            drain_timeout_ms,
            exit_code,
            respawn_mode,
            preserve_client_routing: lc.connection_role == ClientConnectionRole::ConnectedNonLink,
        };
        (lc.schedule_restart)(&plan);
    }
    response
}

fn handle_get_codex_app_server(ctx: &Batch2Context) -> Response<RespBody> {
    if let Some(reader) = &ctx.lifecycle.codex_app_server_state {
        return json_response(StatusCode::OK, &reader());
    }
    json_response(
        StatusCode::OK,
        &CodexAppServerState {
            state: "unknown".to_owned(),
            running_count: 0,
        },
    )
}

fn validate_codex_restart_result(res: &CodexRestartResult) -> bool {
    let valid_state = matches!(
        res.state_before.as_str(),
        "fresh" | "stale" | "not_running" | "unknown"
    );
    let valid_code = matches!(
        res.code.as_str(),
        "stopped" | "nothing_running" | "enumeration_unavailable" | "partially_stopped"
    );
    if !valid_state || !valid_code {
        return false;
    }
    if res.success != (res.code != "partially_stopped") {
        return false;
    }
    if res.success && (!res.surviving.is_empty() || !res.failed.is_empty()) {
        return false;
    }
    if !res.success && res.surviving.is_empty() && res.failed.is_empty() {
        return false;
    }
    if res.code == "nothing_running" && !res.stopped.is_empty() {
        return false;
    }
    true
}

fn handle_post_codex_restart(ctx: &Batch2Context) -> Response<RespBody> {
    if ctx.is_sibling {
        return sibling_refused_response();
    }
    let Some(worker) = &ctx.lifecycle.codex_restart_worker else {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({
                "error": "codex-app.restart worker unavailable",
                "code": "worker_unavailable",
            }),
        );
    };
    let req_id = crate::security::generate_uuid_v4().unwrap_or_else(|_| "codex-restart".to_owned());
    let worker_req = WorkerCodexRestartRequest {
        id: req_id,
        version: FILE_EDITOR_PROTOCOL_VERSION,
        op: "codex-app.restart".to_owned(),
        params: WorkerCodexRestartParams {
            mode: "full".to_owned(),
            port: (ctx.lifecycle.port > 0).then_some(ctx.lifecycle.port),
        },
    };
    match worker(&worker_req) {
        Ok(res) if validate_codex_restart_result(&res) => json_response(StatusCode::OK, &res),
        Ok(_) => json_response(
            StatusCode::BAD_GATEWAY,
            &json!({
                "error": "codex-app.restart worker returned invalid restart contract",
                "code": "invalid_worker_response",
            }),
        ),
        Err(msg) => json_response(
            StatusCode::BAD_GATEWAY,
            &json!({ "error": msg, "code": "codex_restart_failed" }),
        ),
    }
}

fn handle_post_update_run(ctx: &Batch2Context, req: &Batch2Request<'_>) -> Response<RespBody> {
    if ctx.is_sibling {
        return sibling_refused_response();
    }
    let body = if req.body.iter().all(|b| b.is_ascii_whitespace()) {
        serde_json::Map::new()
    } else {
        match parse_json_object(req.body) {
            Ok(obj) => obj,
            Err(_) => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({ "error": "invalid JSON body" }),
                );
            }
        }
    };
    let channel = match body.get("tag") {
        None => "latest",
        Some(Value::String(s)) if s == "latest" || s == "preview" => s.as_str(),
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "tag must be latest or preview" }),
            );
        }
    };
    let restart = match body.get("restart") {
        None => true,
        Some(Value::Bool(flag)) => *flag,
        _ => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "restart boolean is required" }),
            );
        }
    };
    let (Some(check_fn), Some(start_fn)) =
        (&ctx.lifecycle.update_check, &ctx.lifecycle.update_start)
    else {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({
                "error": "Update runner contract is not configured on this host.",
                "code": "updater_unavailable",
            }),
        );
    };
    let checked = match check_fn(channel) {
        Ok(snap) => snap,
        Err(err) => {
            return json_response(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": err }));
        }
    };
    if checked.can_update
        && let Some(refusal) = checked.unsupervised_refusal
    {
        return json_response(
            StatusCode::CONFLICT,
            &json!({ "error": refusal, "code": "update_restart_unsupervised" }),
        );
    }
    match start_fn(channel, restart) {
        UpdateRunOutcome::Started(job) => {
            json_response(StatusCode::OK, &json!({ "ok": true, "job": job }))
        }
        UpdateRunOutcome::JobError {
            status,
            code,
            message,
        } => {
            let code_status =
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            json_response(code_status, &json!({ "error": message, "code": code }))
        }
        UpdateRunOutcome::Failed(msg) => {
            json_response(StatusCode::INTERNAL_SERVER_ERROR, &json!({ "error": msg }))
        }
    }
}
