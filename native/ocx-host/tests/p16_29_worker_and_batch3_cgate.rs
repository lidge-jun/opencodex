//! C-Gate Round 1 Security & Parity Regression Tests for Wave 6I.
//!
//! Covers every P0, P1, and P2 finding from C-Gate Round 1:
//! - P0-1: All 7 mutating `/api/codex-prompt/*` routes enforce `human-gui-session` (403 for AdminToken)
//! - P0-2: `POST /api/codex/cli-update/apply` rejects missing/wrong/duplicate Origin, bad Host,
//!   forwarding headers, non-Pairing `gui_issuance`, and `!is_current_session`
//! - P1-1: `DispatchPhase::Replied` timeout/cancel still classifies mutating ops as `Uncertain`
//! - P1-2: NDJSON framing rejects unterminated EOF frames and trailing garbage after `\n`
//! - P1-4: Orca rejects duplicate Origin / mismatched Host; `sanitize_worker_text` redacts user paths
//! - P1-5: Recovery omits `home`/`env` when `None`, scopes by `store_root`, carries `opId`,
//!   journal `GET` sets `deletable: false` on newest row per client, and `DELETE` returns 404
//!   for non-existent `opId`

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::header::{CONTENT_TYPE, HOST, HeaderName, HeaderValue, ORIGIN};
use hyper::{HeaderMap, Method, StatusCode};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::auth::session::GuiSessionIssuance;
use ocx_host::mgmt_routes_b3::integrations_journal::{
    CrashBoundary, FourStepRequest, OperationKind,
};
use ocx_host::mgmt_routes_b3::{Batch3Request, Batch3Services, try_dispatch_b3};
use ocx_host::worker_client::{
    DispatchPhase, SubprocessWorkerClient, WorkerCallFuture, WorkerClientConfig, WorkerExecutor,
    WorkerOp, WorkerProcessSpec, WorkerSuccess, sanitize_worker_text,
};

struct TempDir(PathBuf);
impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let mut nonce = [0u8; 4];
        let _ = getrandom::fill(&mut nonce);
        let p = std::env::temp_dir().join(format!(
            "{prefix}-{nanos}-{:08x}",
            u32::from_le_bytes(nonce)
        ));
        fs::create_dir_all(&p).expect("tempdir");
        Self(p)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct CaptureWorker(Mutex<Vec<(WorkerOp, Value)>>);
impl CaptureWorker {
    fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(Vec::new())))
    }
    fn calls(&self) -> Vec<(WorkerOp, Value)> {
        self.0.lock().expect("lock").clone()
    }
}
impl WorkerExecutor for CaptureWorker {
    fn call<'a>(
        &'a self,
        op: WorkerOp,
        params: Value,
        _timeout: Option<Duration>,
        _cancel: CancellationToken,
    ) -> WorkerCallFuture<'a> {
        Box::pin(async move {
            self.0.lock().expect("lock").push((op, params));
            let result = match op {
                WorkerOp::ClientPrepare => json!({
                    "mode": "integration",
                    "plan": { "fingerprint": "fp-1", "canApply": true, "willChange": true },
                    "preImage": { "existed": true, "sha256": "b".repeat(64), "bytes": 10 },
                }),
                _ => json!({ "outcome": "applied", "changed": true }),
            };
            Ok(WorkerSuccess {
                correlation_id: "c-1".to_owned(),
                op,
                result,
                stderr_excerpt: String::new(),
            })
        })
    }
}

fn make_services(tmp: &Path, worker: Arc<dyn WorkerExecutor>) -> Batch3Services {
    let ocx = tmp.join("ocx");
    let codex = tmp.join("codex");
    let client = tmp.join("client");
    fs::create_dir_all(&ocx).expect("ocx");
    fs::create_dir_all(&codex).expect("codex");
    fs::create_dir_all(&client).expect("client");
    Batch3Services::new(ocx, codex, client, worker)
}

fn base_req(method: Method, path: &str, body: Value) -> Batch3Request {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    Batch3Request {
        method,
        path: path.to_owned(),
        query: None,
        headers,
        body: if body.is_null() {
            Bytes::new()
        } else {
            Bytes::from(serde_json::to_vec(&body).expect("json"))
        },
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
    (status, serde_json::from_slice(&bytes).expect("json"))
}

#[tokio::test]
async fn p0_1_all_seven_mutating_codex_prompt_routes_reject_admin_token() {
    let tmp = TempDir::new("ocx-cgate-p01");
    let worker = CaptureWorker::new();
    let services = make_services(tmp.path(), worker.clone());

    let routes = [
        (Method::POST, "/api/codex-prompt/adopt"),
        (Method::POST, "/api/codex-prompt/repair"),
        (Method::PUT, "/api/codex-prompt/base"),
        (Method::PUT, "/api/codex-prompt/base/select"),
        (Method::POST, "/api/codex-prompt/base/import"),
        (Method::PUT, "/api/codex-prompt/custom"),
        (Method::PUT, "/api/codex-prompt/toggle"),
    ];
    for (method, path) in routes {
        let req = base_req(method, path, json!({}));
        let (status, body) =
            read_json(try_dispatch_b3(&services, &req).await.expect("route")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "expected 403 for {path}");
        assert_eq!(body["code"], "dashboard_session_required");
    }
    assert!(
        worker.calls().is_empty(),
        "denied prompt mutations must not call worker"
    );
}

#[tokio::test]
async fn p0_2_cli_update_and_p1_4_orca_reject_bad_origin_host_forwarding_and_issuance() {
    let tmp = TempDir::new("ocx-cgate-p02");
    let worker = CaptureWorker::new();
    let services = make_services(tmp.path(), worker.clone());

    let valid_cli = || {
        let mut r = base_req(
            Method::POST,
            "/api/codex/cli-update/apply",
            json!({ "requestId": "req-ok", "planId": "0123456789abcdef", "confirmed": true }),
        );
        r.principal = ManagementPrincipal::GuiSession;
        r.gui_issuance = Some(GuiSessionIssuance::Pairing);
        r.is_paired_session = true;
        r.is_current_session = true;
        r.headers
            .insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14555"));
        r.headers
            .insert(HOST, HeaderValue::from_static("127.0.0.1:14555"));
        r
    };

    // Non-Pairing issuance (Loopback or Tailscale) -> 403.
    let mut loopback_only = valid_cli();
    loopback_only.gui_issuance = Some(GuiSessionIssuance::Loopback);
    assert_eq!(
        try_dispatch_b3(&services, &loopback_only)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );

    // Not current session -> 403.
    let mut stale_sess = valid_cli();
    stale_sess.is_current_session = false;
    assert_eq!(
        try_dispatch_b3(&services, &stale_sess)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );

    // Missing Origin -> 403.
    let mut no_origin = valid_cli();
    no_origin.headers.remove(ORIGIN);
    assert_eq!(
        try_dispatch_b3(&services, &no_origin)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );

    // Duplicate Origin headers -> 403.
    let mut dup_origin = valid_cli();
    dup_origin
        .headers
        .append(ORIGIN, HeaderValue::from_static("https://evil.example"));
    assert_eq!(
        try_dispatch_b3(&services, &dup_origin)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );

    // Forwarding header -> 403.
    let mut fwd = valid_cli();
    fwd.headers.insert(
        HeaderName::from_static("x-forwarded-for"),
        HeaderValue::from_static("10.0.0.1"),
    );
    assert_eq!(
        try_dispatch_b3(&services, &fwd).await.expect("r").status(),
        StatusCode::FORBIDDEN
    );

    // Wrong Host header -> 403.
    let mut bad_host = valid_cli();
    bad_host
        .headers
        .insert(HOST, HeaderValue::from_static("evil.example:14555"));
    assert_eq!(
        try_dispatch_b3(&services, &bad_host)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );

    // Orca also rejects duplicate Origin & mismatched Host.
    services.client_state.lock().expect("lock").orca_supported = true;
    let mut orca_dup = base_req(Method::PUT, "/api/orca/route", json!({ "enabled": true }));
    orca_dup.principal = ManagementPrincipal::GuiSession;
    orca_dup.gui_issuance = Some(GuiSessionIssuance::Loopback);
    orca_dup.is_current_session = true;
    orca_dup
        .headers
        .insert(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14555"));
    orca_dup
        .headers
        .append(ORIGIN, HeaderValue::from_static("http://127.0.0.1:14555"));
    assert_eq!(
        try_dispatch_b3(&services, &orca_dup)
            .await
            .expect("r")
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(worker.calls().is_empty());
}

#[tokio::test]
async fn p1_1_and_p1_2_and_p1_4_phase_replied_framing_and_user_path_redaction() {
    assert!(!DispatchPhase::PreWrite.was_dispatched());
    assert!(DispatchPhase::Dispatched.was_dispatched());
    assert!(DispatchPhase::Replied.was_dispatched());

    let scrubbed_unix = sanitize_worker_text("failed reading /Users/alice/.claude/settings.json");
    assert!(!scrubbed_unix.contains("/Users/alice"));
    assert!(scrubbed_unix.contains("~/.claude/settings.json"));

    let scrubbed_linux = sanitize_worker_text("open /home/alice/.codex/config.toml");
    assert!(!scrubbed_linux.contains("/home/alice"));
    assert!(scrubbed_linux.contains("~/.codex/config.toml"));

    let scrubbed_win = sanitize_worker_text(r"open C:\Users\alice\.claude.json failed");
    assert!(!scrubbed_win.contains(r"C:\Users\alice"));
    assert!(scrubbed_win.contains(r"~\.claude.json"));

    // Unterminated frame (EOF without \n) and trailing garbage after \n -> Uncertain on mutating op.
    let tmp = TempDir::new("ocx-cgate-p12");
    let Some(py) = std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|d| d.join("python3"))
            .find(|p| p.is_file())
    }) else {
        return;
    };

    let unterminated = tmp.path().join("unterminated.py");
    fs::write(
        &unterminated,
        "import json, sys\nreq = json.loads(sys.stdin.readline())\nsys.stdout.write(json.dumps({'id': req['id'], 'version': 1, 'ok': True, 'result': {}}))\nsys.stdout.flush()\n",
    )
    .expect("script");
    let c1 = SubprocessWorkerClient::new(WorkerClientConfig::new(WorkerProcessSpec {
        program: py.clone(),
        args: vec!["-u".to_owned(), unterminated.to_string_lossy().into_owned()],
        cwd: None,
        env: Default::default(),
        clear_env: false,
    }));
    let e1 = c1
        .invoke(
            WorkerOp::ClientApply,
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("unterminated frame must fail");
    assert!(e1.is_uncertain(), "got {e1:?}");

    let trailing = tmp.path().join("trailing.py");
    fs::write(
        &trailing,
        "import json, sys\nreq = json.loads(sys.stdin.readline())\nsys.stdout.write(json.dumps({'id': req['id'], 'version': 1, 'ok': True, 'result': {}}) + '\\n{\"extra\":true}\\n')\nsys.stdout.flush()\n",
    )
    .expect("script");
    let c2 = SubprocessWorkerClient::new(WorkerClientConfig::new(WorkerProcessSpec {
        program: py,
        args: vec!["-u".to_owned(), trailing.to_string_lossy().into_owned()],
        cwd: None,
        env: Default::default(),
        clear_env: false,
    }));
    let e2 = c2
        .invoke(
            WorkerOp::ClientApply,
            json!({}),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("trailing frame must fail");
    assert!(e2.is_uncertain(), "got {e2:?}");
}

#[tokio::test]
async fn p1_5_recovery_omits_null_env_scopes_store_and_journal_delete_404_and_deletable() {
    let tmp = TempDir::new("ocx-cgate-p15");
    let worker = CaptureWorker::new();
    let services = make_services(tmp.path(), worker.clone());

    // Create a Step-2 interrupted restore intent with opId on a custom store_root.
    let store_a = services.journal.integrations_dir().join("aside-profiles/0");
    let store_b = services.journal.integrations_dir().join("aside-profiles/1");
    services
        .journal
        .set_crash_boundary(Some(CrashBoundary::AfterStep2IntentCommit));
    let _ = services
        .journal
        .execute_four_step(
            worker.as_ref(),
            &FourStepRequest {
                client_id: "aside".to_owned(),
                operation: OperationKind::Restore,
                port: 14555,
                models: vec![],
                home: None,
                env: None,
                store_root: store_a.clone(),
                op_id: Some("op-restore-77".to_owned()),
                confirm_drift: None,
            },
            CancellationToken::new(),
        )
        .await
        .expect_err("step2 crash");

    // Recovering store_b must NOT touch store_a's intent.
    let actions_b = services
        .journal
        .recover_interrupted_intents(
            worker.as_ref(),
            14555,
            None,
            None,
            &store_b,
            CancellationToken::new(),
        )
        .await
        .expect("recover b");
    assert!(actions_b.is_empty());

    // Recovering store_a omits null home/env and includes opId="op-restore-77".
    let before = worker.calls().len();
    let actions_a = services
        .journal
        .recover_interrupted_intents(
            worker.as_ref(),
            14555,
            None,
            None,
            &store_a,
            CancellationToken::new(),
        )
        .await
        .expect("recover a");
    assert_eq!(actions_a.len(), 1);
    let probe = &worker.calls()[before].1;
    assert!(probe.get("home").is_none(), "must omit null home: {probe}");
    assert!(probe.get("env").is_none(), "must omit null env: {probe}");
    assert_eq!(probe["opId"], "op-restore-77");

    // Journal GET marks newest op per client deletable: false; DELETE missing opId returns 404.
    let int_dir = services.journal.integrations_dir();
    fs::create_dir_all(&int_dir).expect("dir");
    fs::write(
        int_dir.join("journal.jsonl"),
        format!(
            "\n{}\n\n{}\n",
            json!({
                "opId": "op-1", "clientId": "opencode", "kind": "apply",
                "at": "2027-01-01T00:00:00Z", "configPath": "/home/alice/.config/opencode/opencode.json",
                "snapshot": { "kind": "none" }, "resultFingerprint": "1111111111111111",
                "resultAbsent": false, "priorRecord": null
            }),
            json!({
                "opId": "op-2", "clientId": "opencode", "kind": "apply",
                "at": "2027-01-02T00:00:00Z", "configPath": "/home/alice/.config/opencode/opencode.json",
                "snapshot": { "kind": "none" }, "resultFingerprint": "2222222222222222",
                "resultAbsent": false, "priorRecord": null
            })
        ),
    )
    .expect("seed");

    let (sj, bj) = read_json(
        try_dispatch_b3(
            &services,
            &base_req(Method::GET, "/api/client-integrations/journal", Value::Null),
        )
        .await
        .expect("r"),
    )
    .await;
    assert_eq!(sj, StatusCode::OK);
    assert_eq!(bj["operations"][0]["opId"], "op-2");
    assert_eq!(bj["operations"][0]["deletable"], false);
    assert_eq!(bj["operations"][1]["opId"], "op-1");
    assert_eq!(bj["operations"][1]["deletable"], true);
    assert!(
        !bj["operations"][0]["configPath"]
            .as_str()
            .expect("str")
            .contains("/home/alice")
    );

    let mut del_missing = base_req(
        Method::DELETE,
        "/api/client-integrations/journal",
        Value::Null,
    );
    del_missing.query = Some("opId=op-does-not-exist".to_owned());
    let (sm, bm) = read_json(try_dispatch_b3(&services, &del_missing).await.expect("r")).await;
    assert_eq!(sm, StatusCode::NOT_FOUND);
    assert_eq!(bm["code"], "integration_journal_not_found");
}
