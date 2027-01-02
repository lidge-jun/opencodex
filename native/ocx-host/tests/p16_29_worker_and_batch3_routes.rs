//! Wave 6I Batch 3 Management API Tests (`P13-28` & `P13-39` + full 88-route contract).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::header::{CONTENT_TYPE, HeaderValue, ORIGIN};
use hyper::{HeaderMap, Method, StatusCode};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::auth::session::GuiSessionIssuance;
use ocx_host::mgmt_routes_b3::{Batch3Request, Batch3Services, owns_b3_route, try_dispatch_b3};
use ocx_host::router::ManagementRouteTable;
use ocx_host::worker_client::{
    UncertainOutcome, WorkerCallFuture, WorkerError, WorkerErrorCode, WorkerExecutor, WorkerOp,
    WorkerSuccess,
};

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let mut nonce = [0u8; 4];
        let _ = getrandom::fill(&mut nonce);
        let id = u32::from_le_bytes(nonce);
        let path = std::env::temp_dir().join(format!("{prefix}-{nanos}-{id:08x}"));
        fs::create_dir_all(&path).expect("create tempdir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

type MockHandler =
    Box<dyn Fn(WorkerOp, &Value, &CancellationToken) -> Result<Value, WorkerError> + Send + Sync>;

struct RecordingWorker {
    calls: Mutex<Vec<(WorkerOp, Value)>>,
    handler: MockHandler,
}

impl RecordingWorker {
    fn new(handler: MockHandler) -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            handler,
        })
    }

    fn calls(&self) -> Vec<(WorkerOp, Value)> {
        self.calls.lock().expect("lock").clone()
    }
}

impl WorkerExecutor for RecordingWorker {
    fn call<'a>(
        &'a self,
        op: WorkerOp,
        params: Value,
        _timeout: Option<Duration>,
        cancel: CancellationToken,
    ) -> WorkerCallFuture<'a> {
        Box::pin(async move {
            self.calls.lock().expect("lock").push((op, params.clone()));
            let result = (self.handler)(op, &params, &cancel)?;
            Ok(WorkerSuccess {
                correlation_id: "mock-corr-1".to_owned(),
                op,
                result,
                stderr_excerpt: String::new(),
            })
        })
    }
}

fn default_ok_worker() -> Arc<RecordingWorker> {
    RecordingWorker::new(Box::new(|op, params, cancel| {
        if cancel.is_cancelled() {
            return Err(WorkerError::Cancelled {
                correlation_id: "mock-cancel".to_owned(),
                op,
            });
        }
        match op {
            WorkerOp::Ping => Ok(json!({
                "protocolVersion": 1,
                "engine": "ts",
                "writesDisabled": false,
            })),
            WorkerOp::ClientPrepare => {
                if params.get("mode").and_then(Value::as_str) == Some("file-cas") {
                    Ok(json!({
                        "mode": "file-cas",
                        "preImage": { "existed": false, "sha256": null, "bytes": 0 },
                        "canApply": true,
                        "willChange": true,
                    }))
                } else {
                    Ok(json!({
                        "mode": "integration",
                        "plan": { "fingerprint": "fp-abc123", "canApply": true, "willChange": true },
                        "preImage": { "existed": true, "sha256": "a".repeat(64), "bytes": 42 },
                    }))
                }
            }
            WorkerOp::ClientApply => Ok(json!({
                "outcome": "applied",
                "changed": true,
                "state": "current",
                "opId": "op-worker-001",
            })),
            WorkerOp::CodexSettingsApply => Ok(json!({
                "outcome": "applied",
                "changed": true,
                "revision": "rev-00000002",
            })),
            WorkerOp::CodexAppRestart => Ok(json!({
                "mode": "full",
                "restarted": true,
            })),
            WorkerOp::RoutingRestore => Ok(json!({
                "outcome": "restored",
                "changed": true,
            })),
        }
    }))
}

fn make_services(tmp: &Path, worker: Arc<dyn WorkerExecutor>) -> Batch3Services {
    let ocx_home = tmp.join("ocx-home");
    let codex_home = tmp.join("codex-home");
    let client_home = tmp.join("client-home");
    fs::create_dir_all(&ocx_home).expect("ocx_home");
    fs::create_dir_all(&codex_home).expect("codex_home");
    fs::create_dir_all(&client_home).expect("client_home");
    Batch3Services::new(ocx_home, codex_home, client_home, worker)
}

fn make_req(method: Method, path: &str, body: Value) -> Batch3Request {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let raw = if body.is_null() {
        Bytes::new()
    } else {
        Bytes::from(serde_json::to_vec(&body).expect("json"))
    };
    Batch3Request {
        method,
        path: path.to_owned(),
        query: None,
        headers,
        body: raw,
        principal: ManagementPrincipal::AdminToken,
        gui_issuance: None,
        trusted_loopback: true,
        is_paired_session: false,
        is_current_session: false,
        is_sibling: false,
        listen_port: 14555,
        hostname: "127.0.0.1".to_owned(),
        cancel: CancellationToken::new(),
    }
}

async fn read_json(resp: hyper::Response<ocx_host::management::RespBody>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let json = serde_json::from_slice(&bytes).expect("valid json");
    (status, json)
}

#[test]
fn contract_covers_all_p13_28_p13_29_and_p13_39_routes() {
    let table = ManagementRouteTable::global();
    let routes: &[(&str, &str)] = &[
        // P13-28 (25 + 2 + 2 subagent GET siblings)
        ("GET", "/api/claude-code"),
        ("GET", "/api/claude-code/first-party/preview"),
        ("PUT", "/api/claude-code"),
        ("GET", "/api/claude-code/model-defaults"),
        ("POST", "/api/claude-code/model-defaults"),
        ("GET", "/api/claude-desktop"),
        ("PUT", "/api/claude-desktop"),
        ("GET", "/api/claude-desktop/status"),
        ("PUT", "/api/claude-desktop/first-party-bindings"),
        ("POST", "/api/claude-desktop/apply"),
        ("GET", "/api/claude-desktop/picker"),
        ("PUT", "/api/claude-desktop/picker"),
        ("GET", "/api/grok"),
        ("PUT", "/api/grok/selection"),
        ("POST", "/api/grok/apply"),
        ("GET", "/api/orca/route"),
        ("PUT", "/api/orca/route"),
        ("POST", "/api/orca/launch"),
        ("GET", "/api/subagent-model-fallback"),
        ("PUT", "/api/subagent-model-fallback"),
        ("GET", "/api/subagent-models"),
        ("PUT", "/api/subagent-models"),
        ("GET", "/api/injection-model"),
        ("PUT", "/api/injection-model"),
        ("GET", "/api/connections"),
        ("GET", "/api/v2"),
        ("PUT", "/api/v2"),
        (
            "GET",
            "/api/codex-auth/features/default-mode-request-user-input",
        ),
        (
            "PUT",
            "/api/codex-auth/features/default-mode-request-user-input",
        ),
        // P13-29 (34 + 3 gateway-clients)
        ("GET", "/api/client-integrations"),
        ("GET", "/api/client-integrations/opencode"),
        ("PUT", "/api/client-integrations/opencode"),
        ("GET", "/api/client-integrations/journal"),
        ("DELETE", "/api/client-integrations/journal"),
        ("POST", "/api/client-integrations/preview"),
        ("POST", "/api/client-integrations/restore"),
        ("POST", "/api/client-integrations/restore/preview"),
        ("POST", "/api/client-integrations/recover"),
        ("POST", "/api/client-integrations/commandcode/restore"),
        (
            "POST",
            "/api/client-integrations/commandcode/restore/preview",
        ),
        ("POST", "/api/client-integrations/pi/sync"),
        ("GET", "/api/native-integrations"),
        ("PUT", "/api/native-integrations/claude"),
        ("PUT", "/api/native-integrations/claude-desktop"),
        ("PUT", "/api/native-integrations/codex"),
        ("PUT", "/api/native-integrations/grok"),
        ("GET", "/api/native-integrations/cursor"),
        ("GET", "/api/native-integrations/cursor/local-installer"),
        ("GET", "/api/client-integrations/aside"),
        ("PUT", "/api/client-integrations/aside"),
        ("GET", "/api/client-integrations/aside/profiles"),
        ("PUT", "/api/client-integrations/aside/profiles"),
        ("POST", "/api/client-integrations/aside/sync"),
        ("GET", "/api/client-integrations/aside/profiles/0"),
        ("PUT", "/api/client-integrations/aside/profiles/0"),
        ("GET", "/api/client-integrations/aside/profiles/journal"),
        ("DELETE", "/api/client-integrations/aside/profiles/journal"),
        ("GET", "/api/client-integrations/aside/profiles/0/journal"),
        (
            "DELETE",
            "/api/client-integrations/aside/profiles/0/journal",
        ),
        ("POST", "/api/client-integrations/aside/profiles/0/preview"),
        ("POST", "/api/client-integrations/aside/profiles/0/recover"),
        ("POST", "/api/client-integrations/aside/profiles/0/restore"),
        ("GET", "/api/client-integrations/hermes/profiles"),
        ("GET", "/api/gateway-clients"),
        ("POST", "/api/gateway-clients/antigravity/connect"),
        ("POST", "/api/gateway-clients/antigravity/disconnect"),
        // P13-39 (22 routes)
        ("GET", "/api/codex-prompt"),
        ("GET", "/api/codex-prompt/text"),
        ("POST", "/api/codex-prompt/adopt"),
        ("POST", "/api/codex-prompt/repair"),
        ("PUT", "/api/codex-prompt/base"),
        ("PUT", "/api/codex-prompt/base/select"),
        ("POST", "/api/codex-prompt/base/import"),
        ("PUT", "/api/codex-prompt/custom"),
        ("PUT", "/api/codex-prompt/toggle"),
        ("GET", "/api/codex-agent-roles"),
        ("PUT", "/api/codex-agent-roles/reviewer"),
        ("GET", "/api/codex-agent-roles/history"),
        ("DELETE", "/api/codex-agent-roles/history"),
        ("POST", "/api/codex-agent-roles/history/restore/preview"),
        ("POST", "/api/codex-agent-roles/history/restore"),
        ("GET", "/api/native-reasoning-retention"),
        ("PUT", "/api/native-reasoning-retention"),
        ("GET", "/api/effort-caps"),
        ("PUT", "/api/effort-caps"),
        ("GET", "/api/codex/cli-update/plan"),
        ("POST", "/api/codex/cli-update/apply"),
        (
            "GET",
            "/api/codex/cli-update/jobs/00000000-0000-4000-8000-000000000001",
        ),
    ];

    assert_eq!(routes.len(), 88);
    for (method_str, path) in routes {
        let method = Method::from_bytes(method_str.as_bytes()).expect("method");
        assert!(
            owns_b3_route(&method, path),
            "Batch 3 missing route ownership: {method_str} {path}"
        );
        assert!(
            table.match_route(&method, path).is_some(),
            "Route not registered in contracts/management-routes.json: {method_str} {path}"
        );
    }
}

#[tokio::test]
async fn p13_28_client_settings_delegates_writes_and_enforces_orca_and_sibling_guards() {
    let tmp = TempDir::new("ocx-w6i-p13-28");
    let worker = default_ok_worker();
    let services = make_services(tmp.path(), worker.clone());

    // Passive reads perform 0 worker invocations.
    let (s1, b1) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(Method::GET, "/api/claude-code", Value::Null),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s1, StatusCode::OK);
    assert_eq!(b1["passive"], true);
    let (s2, _) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::GET,
                "/api/claude-code/first-party/preview",
                Value::Null,
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s2, StatusCode::OK);
    assert!(worker.calls().is_empty());

    // cliFirstParty mixed with another field must fail with 400 cli_first_party_not_alone.
    let (s_mix, b_mix) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::PUT,
                "/api/claude-code",
                json!({ "cliFirstParty": true, "model": "claude-sonnet" }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_mix, StatusCode::BAD_REQUEST);
    assert_eq!(b_mix["code"], "cli_first_party_not_alone");

    // Valid PUT /api/claude-code delegates client.prepare -> client.apply (0 direct writes).
    let (s_put, b_put) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::PUT,
                "/api/claude-code",
                json!({ "model": "sonnet-4" }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_put, StatusCode::OK);
    assert_eq!(b_put["model"], "sonnet-4");
    let ops: Vec<WorkerOp> = worker.calls().into_iter().map(|(op, _)| op).collect();
    assert_eq!(ops, vec![WorkerOp::ClientPrepare, WorkerOp::ClientApply]);
    assert!(!services.client_home.join(".claude/settings.json").exists());

    // Orca refuses AdminToken (403) and succeeds only for local loopback GUI session.
    let (s_denied, _) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(Method::GET, "/api/orca/route", Value::Null),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_denied, StatusCode::FORBIDDEN);

    services.client_state.lock().expect("lock").orca_supported = true;
    let mut orca_req = make_req(Method::PUT, "/api/orca/route", json!({ "enabled": true }));
    orca_req.principal = ManagementPrincipal::GuiSession;
    orca_req.gui_issuance = Some(GuiSessionIssuance::Loopback);
    orca_req.is_current_session = true;
    orca_req
        .headers
        .insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14555"));
    let (s_orca, b_orca) =
        read_json(try_dispatch_b3(&services, &orca_req).await.expect("route")).await;
    assert_eq!(s_orca, StatusCode::OK);
    assert_eq!(b_orca["enabled"], true);

    // Sibling instance refuses mutating client settings with 409 sibling_instance.
    let mut sib_req = make_req(Method::POST, "/api/grok/apply", Value::Null);
    sib_req.is_sibling = true;
    let (s_sib, b_sib) =
        read_json(try_dispatch_b3(&services, &sib_req).await.expect("route")).await;
    assert_eq!(s_sib, StatusCode::CONFLICT);
    assert_eq!(b_sib["code"], "sibling_instance");
}

#[tokio::test]
async fn p13_39_codex_prompt_conflicts_roles_reasoning_and_cli_update_uncertain() {
    let tmp = TempDir::new("ocx-w6i-p13-39");
    let worker = RecordingWorker::new(Box::new(|op, params, cancel| {
        if cancel.is_cancelled() {
            return Err(WorkerError::Cancelled {
                correlation_id: "c-cancel".to_owned(),
                op,
            });
        }
        match op {
            WorkerOp::Ping => Ok(json!({ "engine": "ts", "writesDisabled": false })),
            WorkerOp::CodexSettingsApply => {
                if params.get("revision").and_then(Value::as_str) == Some("stale-rev") {
                    return Err(WorkerError::Conflict {
                        correlation_id: "c1".to_owned(),
                        message: "revision changed".to_owned(),
                        details: Some(json!({ "error": "stale_revision" })),
                    });
                }
                if params.get("revision").and_then(Value::as_str) == Some("recover-me") {
                    return Err(WorkerError::Uncertain(UncertainOutcome {
                        correlation_id: "c2".to_owned(),
                        op,
                        reason: "prompt journal recovery required".to_owned(),
                        details: Some(json!({ "error": "recovery_required" })),
                        stderr_excerpt: String::new(),
                    }));
                }
                if params.get("revision").and_then(Value::as_str) == Some("unsafe-path") {
                    return Err(WorkerError::Refused {
                        correlation_id: "c3".to_owned(),
                        code: WorkerErrorCode::Refused,
                        message: "symlink target".to_owned(),
                        details: Some(json!({ "error": "unsafe" })),
                    });
                }
                Ok(json!({ "outcome": "applied", "changed": true, "revision": "rev-00000002" }))
            }
            WorkerOp::CodexAppRestart => Err(WorkerError::Uncertain(UncertainOutcome {
                correlation_id: "cli-u1".to_owned(),
                op,
                reason: "worker terminated after CLI update dispatch".to_owned(),
                details: None,
                stderr_excerpt: String::new(),
            })),
            _ => Ok(json!({ "ok": true })),
        }
    }));
    let services = make_services(tmp.path(), worker.clone());

    // 1. Prompt mutations require human-gui-session; AdminToken -> 403 dashboard_session_required.
    let admin_toggle = make_req(
        Method::PUT,
        "/api/codex-prompt/toggle",
        json!({ "revision": "stale-rev", "toggleId": "fast_mode", "enabled": true }),
    );
    let (s_admin_deny, b_admin_deny) = read_json(
        try_dispatch_b3(&services, &admin_toggle)
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_admin_deny, StatusCode::FORBIDDEN);
    assert_eq!(b_admin_deny["code"], "dashboard_session_required");

    let make_gui_prompt_req = |rev: &str| {
        let mut r = make_req(
            Method::PUT,
            "/api/codex-prompt/toggle",
            json!({ "revision": rev, "toggleId": "fast_mode", "enabled": true }),
        );
        r.principal = ManagementPrincipal::GuiSession;
        r.gui_issuance = Some(GuiSessionIssuance::Loopback);
        r
    };
    let (s_stale, b_stale) = read_json(
        try_dispatch_b3(&services, &make_gui_prompt_req("stale-rev"))
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_stale, StatusCode::CONFLICT);
    assert_eq!(b_stale["code"], "stale_revision");
    let (s_rec, b_rec) = read_json(
        try_dispatch_b3(&services, &make_gui_prompt_req("recover-me"))
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_rec, StatusCode::CONFLICT);
    assert_eq!(b_rec["code"], "recovery_required");
    assert_eq!(b_rec["retryable"], false);
    assert_eq!(b_rec["requiresStatusInspection"], true);
    let (s_unsafe, _) = read_json(
        try_dispatch_b3(&services, &make_gui_prompt_req("unsafe-path"))
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_unsafe, StatusCode::UNPROCESSABLE_ENTITY);

    // 2. Role path-traversal rejection (0 CODEX_HOME writes in ocx-host).
    let (s_trav, b_trav) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::PUT,
                "/api/codex-agent-roles/..%2Fconfig",
                json!({ "model": "gpt-5" }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_trav, StatusCode::BAD_REQUEST);
    assert_eq!(b_trav["code"], "invalid_role");

    // 3. Reasoning retention & effort caps.
    let (s_rr, b_rr) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::PUT,
                "/api/native-reasoning-retention",
                json!({ "modelSwitch": true }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_rr, StatusCode::OK);
    assert_eq!(b_rr["modelSwitch"], true);
    assert_eq!(b_rr["accountSwitch"], false);

    let (s_ec, b_ec) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::PUT,
                "/api/effort-caps",
                json!({ "effortCap": "high", "subagentEffortCap": "medium" }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_ec, StatusCode::OK);
    assert_eq!(b_ec["effortCap"], "high");

    // 4. Codex CLI update: unpaired/non-GUI refused (403), paired GUI runs -> ambiguous
    // status exposed for inspection WITHOUT blind retry, and idempotency conflict -> 409.
    let (s_cli_deny, _) = read_json(
        try_dispatch_b3(
            &services,
            &make_req(
                Method::POST,
                "/api/codex/cli-update/apply",
                json!({ "requestId": "req-1", "planId": "0123456789abcdef", "confirmed": true }),
            ),
        )
        .await
        .expect("route"),
    )
    .await;
    assert_eq!(s_cli_deny, StatusCode::FORBIDDEN);

    let make_paired_cli = |plan_id: &str| {
        let mut r = make_req(
            Method::POST,
            "/api/codex/cli-update/apply",
            json!({ "requestId": "req-1", "planId": plan_id, "confirmed": true }),
        );
        r.principal = ManagementPrincipal::GuiSession;
        r.gui_issuance = Some(GuiSessionIssuance::Pairing);
        r.is_paired_session = true;
        r.is_current_session = true;
        r.headers
            .insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14555"));
        r
    };
    let (s_cli, b_cli) = read_json(
        try_dispatch_b3(&services, &make_paired_cli("0123456789abcdef"))
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_cli, StatusCode::ACCEPTED);
    assert_eq!(b_cli["job"]["status"], "ambiguous");
    assert_eq!(b_cli["job"]["lifetimeUncertain"], true);
    let job_id = b_cli["job"]["jobId"].as_str().expect("jobId").to_owned();

    // Inspect uncertain job via GET /api/codex/cli-update/jobs/{jobId} (no blind retry!).
    let calls_before_inspect = worker.calls().len();
    let job_req = make_req(
        Method::GET,
        &format!("/api/codex/cli-update/jobs/{job_id}"),
        Value::Null,
    );
    let (s_job, b_job) =
        read_json(try_dispatch_b3(&services, &job_req).await.expect("route")).await;
    assert_eq!(s_job, StatusCode::OK);
    assert_eq!(b_job["status"], "ambiguous");
    assert_eq!(worker.calls().len(), calls_before_inspect);

    // Same requestId with different planId -> 409 idempotency_conflict.
    let (s_ic, b_ic) = read_json(
        try_dispatch_b3(&services, &make_paired_cli("fedcba9876543210"))
            .await
            .expect("route"),
    )
    .await;
    assert_eq!(s_ic, StatusCode::CONFLICT);
    assert_eq!(b_ic["error"], "idempotency_conflict");

    // Zero direct CODEX_HOME files created by ocx-host.
    assert!(
        fs::read_dir(&services.codex_home)
            .expect("dir")
            .next()
            .is_none()
    );
}
